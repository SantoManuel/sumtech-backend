import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomBytes, randomUUID } from 'crypto';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';
import { VpnTunnelEntity } from '../../platform/entities/vpn-tunnel.entity';
import { NetworkNodeEntity } from '../entities/network-node.entity';
import { OltEntity } from '../../olt/entities/olt.entity';
import { ConnectionTestService } from '../../network-connectivity/services/connection-test.service';
import { RouterOsSshTransport } from '../../network-connectivity/transports/routeros-ssh.transport';
import { WireguardManagerService } from '../../network-connectivity/services/wireguard-manager.service';
import { decryptCredential, encryptCredential } from '../../network-connectivity/utils/crypto.util';
import { VpnAgentClient } from './vpn-agent.client';
import { CreateVpnTunnelDto } from './vpn-tunnel.dto';
import { buildVpnScript } from './vpn-script';
import { connect } from 'net';
import { DeviceOperationLogger } from '../../network-connectivity/services/device-operation-logger.service';
import { ReachabilityResolver } from '../../network-connectivity/services/reachability-resolver.service';

@Injectable()
export class VpnTunnelsService {
  constructor(
    @InjectRepository(VpnTunnelEntity, 'platform') private readonly tunnels: Repository<VpnTunnelEntity>,
    @InjectDataSource('platform') private readonly platform: DataSource,
    @InjectRepository(NetworkNodeEntity) private readonly nodes: Repository<NetworkNodeEntity>,
    @InjectRepository(OltEntity) private readonly olts: Repository<OltEntity>,
    private readonly tenant: TenantContextService,
    private readonly agent: VpnAgentClient,
    private readonly connection: ConnectionTestService,
    private readonly ssh: RouterOsSshTransport,
    private readonly wg: WireguardManagerService,
    private readonly auditLog: DeviceOperationLogger,
    private readonly resolver: ReachabilityResolver,
  ) {}

  private async audit(t: VpnTunnelEntity, action: string, actorUserId?: string) {
    if (!actorUserId || !t.nodeId) return;
    await this.auditLog.logEvent({ nodeId: t.nodeId, eventType: 'COMMAND', status: t.status === 'ERROR' ? 'FAILURE' : 'SUCCESS', actorUserId,
      message: `VPN ${t.type}: ${action}`, ipAddress: t.assignedIp,
      rawDetails: { tunnelId: t.id, action, type: t.type } });
  }

  private async node(id: string) {
    const node = await this.nodes.findOne({ where: { id } });
    if (!node || node.deletedAt) throw new NotFoundException('MikroTik no encontrado en esta empresa.');
    return node;
  }

  private async owned(id: string, secrets = false) {
    const qb = this.tunnels.createQueryBuilder('t').where('t.id = :id AND t.tenantId = :tenant', { id, tenant: this.tenant.getTenantId() });
    if (secrets) qb.addSelect(['t.passwordEnc', 't.privateKeyEnc']);
    const tunnel = await qb.getOne();
    if (!tunnel) throw new NotFoundException('Túnel no encontrado.');
    return tunnel;
  }

  private async exclusive<T>(id: string, action: (t: VpnTunnelEntity, repo: Repository<VpnTunnelEntity>) => Promise<T>) {
    const tenantId = this.tenant.getTenantId();
    return this.platform.transaction(async manager => {
      const repo = manager.getRepository(VpnTunnelEntity);
      const t = await repo.createQueryBuilder('t').addSelect(['t.passwordEnc', 't.privateKeyEnc'])
        .where('t.id = :id AND t.tenantId = :tenantId', { id, tenantId }).setLock('pessimistic_write').getOne();
      if (!t) throw new NotFoundException('Túnel no encontrado.');
      return action(t, repo);
    });
  }

  private view(t: VpnTunnelEntity, node?: NetworkNodeEntity | null) {
    return {
      id: t.id, name: t.name, nodeId: t.nodeId, nodeName: node?.name, type: t.type,
      assignedIp: t.assignedIp, localIp: t.localIp, status: t.status, enabled: t.enabled,
      serverHost: t.serverHost, serverPort: t.serverPort, interfaceName: t.interfaceName,
      protectedReason: t.protectedReason, lastError: t.lastError, lastSeenAt: t.lastSeenAt,
      lastCheckedAt: t.lastCheckedAt, checks: t.checks, allowedPorts: t.allowedPorts,
      primary: Boolean(node && (node.connectionMethod === 'wireguard' ? node.wireguardIp : node.managementIp) === t.assignedIp),
      canApplyToRouter: Boolean(node && !t.protectedReason && (node.connectionMethod === 'wireguard' ? node.wireguardIp : node.connectionMethod === 'ddns' ? node.ddnsHostname : node.managementIp) && (node.connectionMethod === 'wireguard' ? node.wireguardIp : node.managementIp) !== t.assignedIp),
      createdAt: t.createdAt,
    };
  }

  async list() {
    const [rows, nodes] = await Promise.all([
      this.tunnels.find({ where: { tenantId: this.tenant.getTenantId() }, order: { createdAt: 'DESC' } }),
      this.nodes.find(),
    ]);
    return rows.map(t => this.view(t, nodes.find(n => n.id === t.nodeId && !n.deletedAt)));
  }

  async detail(id: string) {
    const t = await this.owned(id);
    return this.view(t, t.nodeId ? await this.node(t.nodeId) : null);
  }

  async capabilities() {
    const c = await this.agent.request('GET', '/vpn/capabilities');
    return { wireguard: Boolean(c.wireguard?.publicKey && c.wireguard?.host), sstp: Boolean(c.sstp?.caPem && c.sstp?.host),
      message: 'WireGuard requiere RouterOS 7. SSTP debe validarse con la versión exacta del equipo; v6 usa API binaria.' };
  }

  async create(dto: CreateVpnTunnelDto, actorId?: string) {
    if (!dto.name.trim()) throw new BadRequestException('Indica un nombre.');
    const node = dto.nodeId ? await this.node(dto.nodeId) : null;
    if (dto.type === 'WIREGUARD' && node?.routerosVersion?.startsWith('6.')) throw new BadRequestException('WireGuard requiere RouterOS 7; utiliza SSTP para este equipo.');
    if (!node && (!dto.apiUser?.trim() || !dto.apiPassword)) throw new BadRequestException('Para registrar un MikroTik nuevo indica sus credenciales RouterOS existentes.');
    if (node && await this.tunnels.findOne({ where: { tenantId: this.tenant.getTenantId(), nodeId: node.id, type: dto.type, enabled: true } })) {
      throw new ConflictException('Este MikroTik ya tiene un túnel activo de ese tipo. Usa su ficha para reintentar.');
    }
    const caps = await this.agent.request('GET', '/vpn/capabilities');
    const server = dto.type === 'SSTP' ? caps.sstp : caps.wireguard;
    if (!server?.host || (dto.type === 'SSTP' ? !server.caPem : !server.publicKey)) throw new BadRequestException('Ese tipo de VPN no está preparado en el servidor.');
    const keys = dto.type === 'WIREGUARD' ? this.wg.generateKeyPair() : null;
    const id = randomUUID();
    const tenantId = this.tenant.getTenantId();
    const t = await this.platform.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(72480133)');
      const rows = await manager.getRepository(VpnTunnelEntity).find({ select: ['assignedIp'] });
      const legacy = await manager.query('SELECT assigned_ip FROM platform.tenant_tunnel_allocations');
      const used = new Set([...rows.map(r => r.assignedIp), ...legacy.map((r: any) => r.assigned_ip), ...(caps.reservedAddresses || [])]);
      let ip = '';
      const prefix = dto.type === 'SSTP' ? '10.253' : '10.254';
      for (let subnet = dto.type === 'WIREGUARD' ? 1 : 0; subnet < 255 && !ip; subnet++) {
        for (let host = 2; host < 255; host += dto.type === 'WIREGUARD' ? 4 : 1) {
          if (!used.has(`${prefix}.${subnet}.${host}`)) { ip = `${prefix}.${subnet}.${host}`; break; }
        }
      }
      if (!ip) throw new ConflictException('No quedan direcciones VPN disponibles.');
      return manager.getRepository(VpnTunnelEntity).save(manager.getRepository(VpnTunnelEntity).create({
        id, tenantId, nodeId: node?.id || null, name: dto.name.trim(), type: dto.type, assignedIp: ip,
        localIp: server.localIp, serverHost: server.host, serverPort: server.port, serverPublicKey: server.publicKey || null,
        publicKey: keys?.publicKey || null, privateKeyEnc: keys ? encryptCredential(keys.privateKey) : null,
        username: dto.type === 'SSTP' ? `st-${id}` : null,
        passwordEnc: dto.type === 'SSTP' ? encryptCredential(randomBytes(24).toString('hex')) : null,
        interfaceName: `${dto.type === 'SSTP' ? 'st' : 'wg'}-${id.slice(0, 8)}`, enabled: true,
        status: 'PENDING', checks: {}, allowedPorts: [], protectedReason: null, lastError: null,
      }));
    });
    if (!node) {
      try {
        const n = await this.nodes.save(this.nodes.create({
          name: dto.name.trim(), connectionMethod: 'api',
          transportType: dto.transportType || 'ROUTEROS_API', apiPort: dto.apiPort || (dto.transportType === 'REST' ? 80 : 8728),
          useHttps: dto.transportType === 'REST' && dto.useHttps === true, apiUser: dto.apiUser!.trim(),
          apiPasswordEnc: encryptCredential(dto.apiPassword!), sshPort: 22, provisioningMode: 'MANUAL',
          status: 'PROVISIONING', isActive: true, lastSyncStatus: 'NEVER',
        }));
        t.nodeId = n.id;
        await this.tunnels.update(t.id, { nodeId: n.id });
      } catch {
        await this.tunnels.delete({ id: t.id, tenantId });
        throw new ConflictException('No se pudo registrar el MikroTik. Revisa si el nombre ya está en uso.');
      }
    }
    await this.audit(t, 'CREATE', actorId);
    return this.apply(t.id);
  }

  private async ports(t: VpnTunnelEntity) {
    if (!t.nodeId) return [];
    const node = await this.node(t.nodeId);
    const olts = await this.olts.find({ where: { viaNodeId: node.id, connectionMethod: 'VIA_MIKROTIK' } });
    return [...new Set([node.transportType === 'SSH' ? node.sshPort || 22 : node.apiPort || 8728, node.sshPort || 22,
      ...olts.map(o => o.natPort || 2323)])].filter(p => Number.isInteger(p) && p > 0 && p <= 65535);
  }

  async apply(id: string, actorId?: string) {
    return this.exclusive(id, async (t, repo) => {
      if (!t.enabled) throw new BadRequestException('Activa el túnel antes de aplicar.');
      t.allowedPorts = await this.ports(t);
      try {
        await this.agent.request('PUT', `/vpn/tunnels/${t.id}`, {
          id: t.id, tenantId: t.tenantId, nodeId: t.nodeId, type: t.type, assignedIp: t.assignedIp,
          localIp: t.localIp, publicKey: t.publicKey, username: t.username,
          password: t.passwordEnc ? decryptCredential(t.passwordEnc) : undefined,
          ports: t.allowedPorts, enabled: true,
          // Sin esto, el agente reduce las allowed-ips del peer WireGuard al
          // /32 por defecto en cuanto nadie más lo haya tocado antes (ver
          // [[sumtech_wg_agent]] upsertTunnel: allowedIps nunca viajaba en
          // este payload, así que un túnel importado con redes extra
          // (gestión de OLT, portal) las perdía en la primera reconciliación
          // futura -- apply() corre en CADA "Verificar", de cualquier túnel).
          ...(t.allowedIps ? { allowedIps: t.allowedIps } : {}),
        });
        t.lastError = null;
        if (t.status === 'ERROR' || t.status === 'PENDING' || t.status === 'DISABLED') t.status = 'READY';
      } catch (e: any) { t.status = 'ERROR'; t.lastError = e.message; }
      await repo.save(t);
      await this.audit(t, 'APPLY', actorId);
      return this.view(t, t.nodeId ? await this.node(t.nodeId) : null);
    });
  }

  async script(id: string, actorId?: string) {
    const t = await this.owned(id, true);
    if (!t.enabled) throw new BadRequestException('El túnel está desactivado.');
    if (t.protectedReason) throw new ConflictException('Este túnel importado conserva dependencias. No se regenera su configuración hasta auditar esas rutas.');
    if (!t.nodeId) throw new BadRequestException('Asocia un MikroTik primero.');
    const node = await this.node(t.nodeId);
    const caps = await this.agent.request('GET', '/vpn/capabilities');
    const secret = t.type === 'SSTP' ? t.passwordEnc : t.privateKeyEnc;
    if (!secret) throw new BadRequestException('No hay credencial disponible para generar el script.');
    await this.audit(t, 'SCRIPT', actorId);
    return { filename: `sumtech-${t.type.toLowerCase()}-${t.id.slice(0, 8)}.rsc`, script: buildVpnScript(t, decryptCredential(secret), {
      transport: node.transportType, port: node.apiPort, https: node.useHttps, sshPort: node.sshPort || 22,
    }, t.type === 'SSTP' ? { pem: caps.sstp.caPem, commonName: caps.sstp.caCommonName } : undefined) };
  }

  async verify(id: string) {
    await this.apply(id); // Reconcile OLT ports before probing, including newly associated OLTs.
    return this.exclusive(id, async (t, repo) => {
      if (!t.enabled) throw new BadRequestException('El túnel está desactivado.');
      const status = await this.agent.request('GET', `/vpn/tunnels/${t.id}?tenantId=${t.tenantId}`);
      const node = t.nodeId ? await this.node(t.nodeId) : null;
      const checks: any = { vpn: { success: Boolean(status.connected), message: status.message || '' } };
      if (status.connected && node) {
        const target = Object.assign(new NetworkNodeEntity(), node, { connectionMethod: 'api', managementIp: t.assignedIp });
        const api = await this.connection.testNode(target).catch((e: any) => ({ success: false, errorMessage: e.message }));
        checks.api = { success: api.success, message: api.errorMessage || '', version: 'detectedVersion' in api ? api.detectedVersion : null,
          recommendedTransport: 'recommendedTransport' in api ? api.recommendedTransport : node.transportType,
          resolvedEndpoint: 'resolvedEndpoint' in api ? api.resolvedEndpoint : null };
        const ssh = await this.ssh.testConnection({ host: t.assignedIp, port: node.sshPort || 22, useHttps: false,
          username: node.apiUser || 'admin', password: node.apiPasswordEnc ? decryptCredential(node.apiPasswordEnc) : '', timeoutMs: 5000 });
        checks.ssh = { success: ssh.success, message: ssh.errorMessage || '' };
        const olts = await this.olts.find({ where: { viaNodeId: node.id, connectionMethod: 'VIA_MIKROTIK' } });
        checks.olts = await Promise.all(olts.map(async o => ({ id: o.id, name: o.name, port: o.natPort || 2323, success: await this.tcp(t.assignedIp, o.natPort || 2323) })));
      }
      t.checks = checks;
      t.status = status.connected ? 'CONNECTED' : 'DISCONNECTED';
      t.lastCheckedAt = new Date();
      if (status.connected) t.lastSeenAt = new Date();
      t.lastError = null;
      await repo.save(t);
      return this.view(t, node);
    });
  }

  async applyToRouter(id: string, actorId?: string) {
    const tunnel = await this.owned(id);
    if (!tunnel.nodeId || !tunnel.enabled || tunnel.protectedReason) throw new ConflictException('No se puede aplicar automáticamente este túnel.');
    const node = await this.node(tunnel.nodeId);
    const endpoint = await this.resolver.resolveEndpoint(node);
    if (!endpoint.host || endpoint.host === tunnel.assignedIp) throw new ConflictException('Usa otro acceso de administración o copia el script en la consola para conservar una vía de recuperación.');
    const prepared = await this.apply(id);
    if (prepared.status === 'ERROR') throw new BadRequestException(prepared.lastError || 'No se pudo preparar el servidor.');
    const generated = await this.script(id, actorId);
    // Do not use RouterConsoleService here: its command audit contains the full command,
    // whereas a VPN script contains a password/private key. Audit metadata only.
    let output: string;
    try {
      output = String(await this.ssh.query({ host: endpoint.host, port: node.sshPort || 22, useHttps: false,
        username: node.apiUser || 'admin', password: node.apiPasswordEnc ? decryptCredential(node.apiPasswordEnc) : '', timeoutMs: 25000 }, generated.script));
    } catch {
      throw new BadRequestException('No se pudo aplicar el script por SSH. Comprueba el acceso y los permisos o ejecútalo desde la consola del MikroTik.');
    }
    if (/not enough permissions|expected end of command|failure:|syntax error/i.test(output)) throw new BadRequestException('El MikroTik rechazó parte de la configuración. Revisa permisos y versión o ejecuta el script como administrador desde la consola.');
    for (let attempt = 0; attempt < 5; attempt++) {
      const status = await this.agent.request('GET', `/vpn/tunnels/${id}?tenantId=${tunnel.tenantId}`);
      if (status.connected) break;
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    await this.audit(tunnel, 'APPLY_ROUTER', actorId);
    return this.verify(id);
  }

  private tcp(host: string, port: number): Promise<boolean> {
    return new Promise(resolve => {
      const socket = connect({ host, port });
      const finish = (ok: boolean) => { socket.destroy(); resolve(ok); };
      socket.setTimeout(4000);
      socket.once('connect', () => finish(true)); socket.once('error', () => finish(false)); socket.once('timeout', () => finish(false));
    });
  }

  async activate(id: string, actorId?: string) {
    const verified = await this.verify(id);
    if (!(verified.checks as any).api?.success) throw new BadRequestException('La API debe responder antes de usar este túnel para administrar el nodo.');
    if ((verified.checks as any).olts?.some((o: any) => !o.success)) throw new BadRequestException('Hay OLT asociadas sin acceso por este túnel. Revisa sus reglas NAT antes de cambiar.');
    return this.exclusive(id, async (t) => {
      if (!t.enabled || !(t.checks as any).api?.success || !t.lastCheckedAt || Date.now() - t.lastCheckedAt.getTime() > 60000) throw new ConflictException('El estado cambió durante la comprobación. Vuelve a verificar antes de seleccionar el túnel.');
      const node = await this.node(t.nodeId!);
      const api = (t.checks as any).api;
      const transport = api.recommendedTransport || node.transportType;
      const port = Number(String(api.resolvedEndpoint || '').split(':').pop()) || node.apiPort;
      await this.nodes.update(node.id, { connectionMethod: 'api', managementIp: t.assignedIp,
        transportType: transport, apiPort: port, useHttps: transport === 'ROUTEROS_API' ? false : node.useHttps,
        status: 'ACTIVE', lastHeartbeatAt: new Date(), lastErrorCode: '', lastErrorMessage: '',
        ...(api.version ? { routerosVersion: api.version } : {}) });
      await this.audit(t, 'SELECT_MANAGEMENT', actorId);
      return this.view(t, Object.assign(node, { connectionMethod: 'api', managementIp: t.assignedIp }));
    });
  }

  async setEnabled(id: string, enabled: boolean, actorId?: string) {
    await this.exclusive(id, async (t, repo) => {
      if (enabled === t.enabled) return;
      if (enabled && t.nodeId) {
        const existing = await repo.find({ where: { tenantId: t.tenantId, nodeId: t.nodeId, type: t.type, enabled: true } });
        if (existing.some(row => row.id !== t.id)) throw new ConflictException('Ya hay otro túnel activo de ese tipo para este MikroTik.');
      }
      if (!enabled) {
        const node = t.nodeId ? await this.node(t.nodeId) : null;
        if (t.protectedReason) throw new ConflictException(t.protectedReason);
        if (node && this.view(t, node).primary) throw new ConflictException('Este túnel administra el MikroTik. Verifica y selecciona otro antes de desactivarlo.');
        await this.agent.request('DELETE', `/vpn/tunnels/${t.id}?tenantId=${t.tenantId}`);
      }
      t.enabled = enabled; t.status = enabled ? 'PENDING' : 'DISABLED'; t.checks = {}; t.lastError = null;
      await repo.save(t);
      await this.audit(t, enabled ? 'ENABLE' : 'DISABLE', actorId);
    });
    return enabled ? this.apply(id) : this.detail(id);
  }

  async rotate(id: string, actorId?: string) {
    await this.exclusive(id, async (t, repo) => {
      const node = t.nodeId ? await this.node(t.nodeId) : null;
      if (!t.enabled || t.protectedReason || (node && this.view(t, node).primary)) throw new ConflictException('Selecciona otro túnel de administración y resuelve sus dependencias antes de rotar las credenciales.');
      if (t.status === 'PENDING' || t.status === 'ERROR') throw new ConflictException('Aplica primero la configuración pendiente.');
      if (t.type === 'SSTP') t.passwordEnc = encryptCredential(randomBytes(24).toString('hex'));
      else {
        const keys = this.wg.generateKeyPair();
        t.privateKeyEnc = encryptCredential(keys.privateKey); t.publicKey = keys.publicKey;
      }
      t.status = 'PENDING'; t.checks = {};
      await repo.save(t);
      await this.audit(t, 'ROTATE', actorId);
    });
    return this.apply(id);
  }

  /** Only records explicitly assigned by the platform operator are eligible for adoption. */
  async importExisting() {
    const tenantId = this.tenant.getTenantId();
    const inventory = await this.agent.request<any[]>('GET', `/vpn/tunnels?tenantId=${tenantId}`);
    let imported = 0;
    for (const item of inventory) {
      if (item.tenantId !== tenantId || !item.nodeId) continue;
      if (await this.tunnels.findOne({ where: { id: item.id, tenantId } })) continue;
      const node = await this.node(item.nodeId);
      const secret = item.type === 'SSTP' ? await this.agent.request('GET', `/vpn/tunnels/${item.id}/secret?tenantId=${tenantId}`) : null;
      await this.tunnels.save(this.tunnels.create({ id: item.id, tenantId, nodeId: node.id, name: `${node.name} · ${item.type}`,
        type: item.type, assignedIp: item.assignedIp, localIp: item.localIp, serverHost: item.serverHost,
        serverPort: item.serverPort, interfaceName: item.interfaceName, publicKey: item.publicKey || null,
        serverPublicKey: item.serverPublicKey || null, privateKeyEnc: item.type === 'WIREGUARD' ? node.wireguardPrivateKeyEnc || null : null,
        username: item.username || null, passwordEnc: secret?.password ? encryptCredential(secret.password) : null,
        status: 'READY', enabled: item.enabled, protectedReason: item.protectedReason || null, checks: {}, allowedPorts: item.ports || [], lastError: null,
      }));
      imported++;
    }
    return { imported };
  }

  /** Called inside each tenant context. No RouterOS writes, no automatic primary switch. */
  async reconcileTenant() {
    const rows = await this.tunnels.find({ where: { tenantId: this.tenant.getTenantId(), enabled: true } });
    for (const row of rows) {
      try {
        const desired = await this.ports(row);
        if (row.status === 'ERROR' || JSON.stringify([...desired].sort((a, b) => a - b)) !== JSON.stringify([...row.allowedPorts].sort((a, b) => a - b))) {
          await this.apply(row.id);
        }
        const status = await this.agent.request('GET', `/vpn/tunnels/${row.id}?tenantId=${row.tenantId}`);
        await this.tunnels.update({ id: row.id, tenantId: row.tenantId, enabled: true }, {
          status: status.connected ? 'CONNECTED' : row.lastSeenAt ? 'DISCONNECTED' : 'READY',
          ...(status.connected ? { lastSeenAt: new Date() } : {}), lastError: null,
        });
      } catch {
        // Background failures never persist transport credentials or raw agent responses.
        await this.tunnels.update({ id: row.id, tenantId: row.tenantId, enabled: true }, { status: 'ERROR', lastError: 'No se pudo sincronizar el túnel. Usa Verificar para consultar el diagnóstico.' });
      }
    }
  }
}
