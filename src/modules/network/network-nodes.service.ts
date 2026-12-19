import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { NetworkNodeEntity } from './entities/network-node.entity';
import { ZoneEntity } from './entities/zone.entity';
import { NetworkAccessEntity } from './entities/network-access.entity';
import { WireguardPeerEntity } from './entities/wireguard-peer.entity';
import { NodePortalRegistryEntity } from '../platform/entities/node-portal-registry.entity';
import { VpnTunnelEntity } from '../platform/entities/vpn-tunnel.entity';
import { OltEntity } from '../olt/entities/olt.entity';
import { TenantContextService } from '../../common/tenancy/tenant-context.service';
import { CreateNetworkNodeDto } from './dto/create-network-node.dto';
import { UpdateNetworkNodeDto } from './dto/update-network-node.dto';
import { ListNetworkNodesDto } from './dto/list-network-nodes.dto';
import { ConnectionTestService, PreflightCheckOptions } from '../network-connectivity/services/connection-test.service';
import { WireguardManagerService } from '../network-connectivity/services/wireguard-manager.service';
import { WireGuardHubClient } from '../network-connectivity/services/wireguard-hub-client.service';
import { DeviceHealthService } from '../network-connectivity/services/device-health.service';
import { DeviceOperationLogger } from '../network-connectivity/services/device-operation-logger.service';
import { encryptCredential, decryptCredential } from '../network-connectivity/utils/crypto.util';

const HANDSHAKE_STALE_AFTER_MS = 180_000;

@Injectable()
export class NetworkNodesService {
  private readonly logger = new Logger(NetworkNodesService.name);

  constructor(
    @InjectRepository(NetworkNodeEntity)
    private readonly nodeRepository: Repository<NetworkNodeEntity>,
    @InjectRepository(ZoneEntity)
    private readonly zoneRepository: Repository<ZoneEntity>,
    @InjectRepository(NetworkAccessEntity)
    private readonly accessRepository: Repository<NetworkAccessEntity>,
    @InjectRepository(WireguardPeerEntity)
    private readonly wireguardPeerRepository: Repository<WireguardPeerEntity>,
    @InjectRepository(NodePortalRegistryEntity, 'platform')
    private readonly portalRegistryRepository: Repository<NodePortalRegistryEntity>,
    private readonly connectionTestService: ConnectionTestService,
    private readonly wireguardManagerService: WireguardManagerService,
    private readonly wireGuardHubClient: WireGuardHubClient,
    private readonly deviceHealthService: DeviceHealthService,
    private readonly deviceOperationLogger: DeviceOperationLogger,
    private readonly tenantContext: TenantContextService,
    @InjectRepository(VpnTunnelEntity, 'platform') private readonly vpnRepository: Repository<VpnTunnelEntity>,
    @InjectRepository(OltEntity) private readonly oltRepository: Repository<OltEntity>,
  ) {}

  async findAll(dto?: ListNetworkNodesDto, activeOnly = false) {
    const page = dto?.page || 1;
    const limit = dto?.limit || 20;
    const skip = (page - 1) * limit;

    const query = this.nodeRepository
      .createQueryBuilder('node')
      .leftJoinAndSelect('node.zone', 'zone')
      .where('node.deletedAt IS NULL')
      .skip(skip)
      .take(limit);

    if (activeOnly) {
      query.andWhere('node.isActive = :active', { active: true });
    }

    if (dto?.zoneId) {
      query.andWhere('node.zoneId = :zoneId', { zoneId: dto.zoneId });
    }

    if (dto?.status) {
      query.andWhere('node.status = :status', { status: dto.status });
    }

    if (dto?.connectionMethod) {
      query.andWhere('node.connectionMethod = :method', { method: dto.connectionMethod });
    }

    if (dto?.search) {
      query.andWhere('(node.name ILIKE :search OR node.managementIp ILIKE :search OR node.wireguardIp ILIKE :search)', {
        search: `%${dto.search}%`,
      });
    }

    const [data, total] = await query.orderBy('node.name', 'ASC').getManyAndCount();
    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async findById(id: string): Promise<NetworkNodeEntity> {
    const node = await this.nodeRepository.findOne({
      where: { id },
      relations: ['zone'],
    });
    if (!node || node.deletedAt) {
      throw new NotFoundException(`Nodo de red con ID ${id} no encontrado`);
    }
    return node;
  }

  async create(dto: CreateNetworkNodeDto): Promise<NetworkNodeEntity> {
    await this.assertNameAvailable(dto.name);
    if (dto.zoneId) {
      await this.assertZoneExists(dto.zoneId);
    }

    const apiPasswordEnc = dto.apiPassword ? encryptCredential(dto.apiPassword) : undefined;
    const wanPppoePasswordEnc = dto.wanPppoePassword ? encryptCredential(dto.wanPppoePassword) : undefined;
    const { apiPassword: _apiPassword, wanPppoePassword: _wanPppoePassword, ...createDto } = dto;

    const node = this.nodeRepository.create({
      ...createDto,
      apiPort: dto.apiPort ?? 443,
      useHttps: dto.useHttps ?? true,
      provisioningMode: 'MANUAL',
      lastSyncStatus: 'NEVER',
      status: 'PROVISIONING',
      isActive: true,
      apiPasswordEnc,
      wanPppoePasswordEnc,
    });

    const saved = await this.nodeRepository.save(node);
    await this.syncPortalRegistry(saved);
    return saved;
  }

  async update(id: string, dto: UpdateNetworkNodeDto): Promise<NetworkNodeEntity> {
    const node = await this.findById(id);

    if (dto.name !== undefined && dto.name !== node.name) {
      await this.assertNameAvailable(dto.name);
    }

    if (dto.zoneId !== undefined && dto.zoneId !== null && dto.zoneId !== node.zoneId) {
      await this.assertZoneExists(dto.zoneId);
    }

    if (dto.apiPassword) {
      node.apiPasswordEnc = encryptCredential(dto.apiPassword);
    }
    if (dto.wanPppoePassword) {
      node.wanPppoePasswordEnc = encryptCredential(dto.wanPppoePassword);
    }

    const { apiPassword, wanPppoePassword, ...cleanDto } = dto;
    Object.assign(node, cleanDto);

    const saved = await this.nodeRepository.save(node);
    await this.syncPortalRegistry(saved);
    return saved;
  }

  async delete(id: string): Promise<{ success: boolean; message: string }> {
    const node = await this.findById(id);

    // RF-MKT-009: Validación de dependencias antes de eliminar -- estas SÍ
    // deben bloquear, porque dejar de poder ver/gestionar el nodo rompería
    // algo que sigue en producción sin ninguna vía de recuperación.
    const activeAccessesCount = await this.accessRepository.count({
      where: {
        nodeId: id,
      },
    });

    if (activeAccessesCount > 0) {
      throw new ConflictException(
        `No se puede eliminar el nodo "${node.name}" porque tiene ${activeAccessesCount} acceso(s) de red asignados. Reasigne o desaprovisione los contratos primero.`,
      );
    }

    const dependentOlts = await this.oltRepository.find({
      where: { viaNodeId: id, connectionMethod: 'VIA_MIKROTIK' as any },
    });
    if (dependentOlts.length > 0) {
      throw new ConflictException(
        `No se puede eliminar el nodo "${node.name}" porque ${dependentOlts.length} OLT(s) (${dependentOlts.map((o) => o.name).join(', ')}) dependen de él para su conectividad NAT. Reasigne esas OLT a otro MikroTik primero.`,
      );
    }

    // Un túnel VPN, en cambio, no necesita bloquear el borrado -- se
    // desvincula (nodeId = null) en vez de impedirlo. El túnel sigue
    // operable desde /dashboard/red/tuneles como "sin MikroTik asignado"
    // (mismo estado que uno recién creado) y el peer físico en el hub no se
    // toca para nada; nadie le hace DELETE al agente VPN por esto.
    await this.vpnRepository.update(
      { tenantId: this.tenantContext.getTenantId(), nodeId: id },
      { nodeId: null },
    );

    node.deletedAt = new Date();
    node.isActive = false;
    await this.nodeRepository.save(node);
    await this.removeFromPortalRegistry(node.id);

    return { success: true, message: `Nodo ${node.name} eliminado correctamente` };
  }

  /**
   * Replica `node.publicIp` a `platform.node_portal_registry` -- índice
   * central cross-tenant que usa el redirector público del portal cautivo
   * (`/platform/portal-redirect`) para saber a qué tenant pertenece un
   * cliente suspendido SOLO por la IP de origen del router. Best-effort:
   * si falla, no revierte el guardado del nodo (ya persistido) -- el portal
   * cautivo de ESE nodo específico simplemente no resolverá hasta la
   * próxima edición exitosa, que es preferible a bloquear la gestión normal
   * del nodo por un problema en la DB de plataforma.
   */
  private async syncPortalRegistry(node: NetworkNodeEntity): Promise<void> {
    try {
      if (!node.publicIp) {
        await this.removeFromPortalRegistry(node.id);
        return;
      }

      const tenantId = this.tenantContext.getTenantId();

      // La IP pública es UNIQUE a nivel de plataforma: si otro nodo (de este
      // tenant o de otro) ya la tenía registrada, se reasigna a este -- un
      // router cambiando de IP pública es un caso real, no un error.
      const existingByIp = await this.portalRegistryRepository.findOneBy({ publicIp: node.publicIp });
      if (existingByIp && existingByIp.nodeId !== node.id) {
        await this.portalRegistryRepository.remove(existingByIp);
      }

      const existingForNode = await this.portalRegistryRepository.findOneBy({ nodeId: node.id });
      if (existingForNode) {
        existingForNode.publicIp = node.publicIp;
        existingForNode.tenantId = tenantId;
        await this.portalRegistryRepository.save(existingForNode);
      } else {
        await this.portalRegistryRepository.save(
          this.portalRegistryRepository.create({
            tenantId,
            nodeId: node.id,
            publicIp: node.publicIp,
          }),
        );
      }
    } catch (err: any) {
      this.logger.warn(
        `No se pudo sincronizar la IP pública del nodo "${node.name}" con el registro de portal cautivo: ${err.message}`,
      );
    }
  }

  private async removeFromPortalRegistry(nodeId: string): Promise<void> {
    try {
      const existing = await this.portalRegistryRepository.findOneBy({ nodeId });
      if (existing) {
        await this.portalRegistryRepository.remove(existing);
      }
    } catch (err: any) {
      this.logger.warn(`No se pudo limpiar el registro de portal cautivo del nodo ${nodeId}: ${err.message}`);
    }
  }

  async deactivate(id: string): Promise<NetworkNodeEntity> {
    const node = await this.findById(id);
    if (!node.isActive) {
      return node;
    }
    node.isActive = false;
    return this.nodeRepository.save(node);
  }

  async reactivate(id: string): Promise<NetworkNodeEntity> {
    const node = await this.findById(id);
    if (node.isActive) {
      return node;
    }
    node.isActive = true;
    return this.nodeRepository.save(node);
  }

  async testConnection(options: PreflightCheckOptions) {
    return await this.connectionTestService.executePreflight(options);
  }

  async testExistingNode(id: string) {
    const node = await this.findById(id);
    return await this.connectionTestService.testNode(node);
  }

  async triggerHealthCheck(id: string, actorUserId?: string) {
    return await this.deviceHealthService.checkNodeHealth(id, actorUserId);
  }

  async getWireguardScript(id: string) {
    const node = await this.findById(id);
    if (node.connectionMethod !== 'wireguard') {
      throw new BadRequestException(`El nodo ${node.name} no está configurado con método WireGuard`);
    }
    const managed = await this.vpnRepository.findOne({ where: { assignedIp: node.wireguardIp || '10.254.1.2' } });
    if (managed) {
      throw new ConflictException('La dirección está reservada por un túnel administrado. Usa la vista Túneles VPN para generar su configuración y conservar sus dependencias.');
    }

    const serverEndpoint = process.env.WIREGUARD_SERVER_ENDPOINT;
    const serverPublicKey = process.env.WIREGUARD_SERVER_PUBLIC_KEY;
    if (!serverEndpoint || !serverPublicKey) {
      throw new BadRequestException(
        'El servidor WireGuard central no está configurado en esta plataforma (faltan WIREGUARD_SERVER_ENDPOINT / WIREGUARD_SERVER_PUBLIC_KEY). Contacte al administrador antes de generar scripts.',
      );
    }
    if (!this.isValidWireguardKey(serverPublicKey)) {
      throw new BadRequestException(
        'WIREGUARD_SERVER_PUBLIC_KEY no tiene el formato de una clave WireGuard válida (Base64 de 44 caracteres, p. ej. salida de "wg genkey | wg pubkey").',
      );
    }

    const clientIp = node.wireguardIp || '10.254.1.2';

    // Genera el par de llaves UNA sola vez por nodo y lo incrusta explícito en el
    // script: así el ERP y el router siempre coinciden, y el admin del hub central
    // puede registrar el peer con una clave que el ERP ya conoce (RF Fase A WireGuard).
    if (!node.wireguardPublicKey || !node.wireguardPrivateKeyEnc) {
      const { privateKey, publicKey } = this.wireguardManagerService.generateKeyPair();
      node.wireguardPublicKey = publicKey;
      node.wireguardPrivateKeyEnc = encryptCredential(privateKey);
      await this.nodeRepository.save(node);
    }

    const clientPrivateKey = decryptCredential(node.wireguardPrivateKeyEnc);

    const script = this.wireguardManagerService.generateRouterOsScript({
      nodeName: node.name,
      nodeId: node.id,
      tenantSlug: 'sumtech',
      assignedClientIp: clientIp,
      serverEndpoint,
      serverPublicKey,
      clientPrivateKey,
      clientPublicKey: node.wireguardPublicKey,
      transportType: node.transportType,
      useHttps: node.useHttps,
    });

    // Fase B: intenta registrar el peer automáticamente en el hub vía
    // sumtech-wg-agent. Si el agente no está configurado o no responde, el
    // flujo manual de la Fase A (hubPeerCommand, ya en `script`) sigue
    // disponible como respaldo — esto nunca debe romper la generación del script.
    const allowedIps = `${clientIp}/32`;
    const registration = await this.wireGuardHubClient.registerPeer(node.wireguardPublicKey, allowedIps);

    await this.wireguardPeerRepository.upsert(
      {
        nodeId: node.id,
        publicKey: node.wireguardPublicKey,
        tunnelIp: clientIp,
        allowedIps,
        status: registration.success ? 'REGISTERED' : 'PENDING_MANUAL',
        lastRegistrationError: registration.errorMessage,
      },
      { conflictPaths: ['nodeId'] },
    );

    return { ...script, hubRegistered: registration.success };
  }

  /**
   * Consulta sumtech-wg-agent por el estado real del peer (último handshake) y
   * actualiza `wireguard_peers`. No toca `network_nodes.status`: esa columna la
   * gobierna DeviceHealthService (alcanzabilidad de la API RouterOS), un
   * concepto distinto de "¿el túnel WireGuard tiene handshake reciente?".
   */
  async verifyWireguardPeer(id: string) {
    const node = await this.findById(id);
    if (node.connectionMethod !== 'wireguard' || !node.wireguardPublicKey) {
      throw new BadRequestException(`El nodo ${node.name} no tiene un peer WireGuard configurado`);
    }

    const peer = await this.wireguardPeerRepository.findOneBy({ nodeId: node.id });
    if (!peer) {
      throw new NotFoundException(`El nodo ${node.name} aún no generó su script WireGuard`);
    }

    const hubStatus = await this.wireGuardHubClient.getPeerStatus(node.wireguardPublicKey);
    if (!hubStatus) {
      return { connected: false, reason: 'sumtech-wg-agent no configurado o sin respuesta', peer };
    }

    const lastHandshakeAt = hubStatus.lastHandshakeAt ? new Date(hubStatus.lastHandshakeAt) : undefined;
    const connected = Boolean(lastHandshakeAt && Date.now() - lastHandshakeAt.getTime() < HANDSHAKE_STALE_AFTER_MS);

    peer.status = connected ? 'CONNECTED' : 'DISCONNECTED';
    peer.lastHandshakeAt = lastHandshakeAt;
    const saved = await this.wireguardPeerRepository.save(peer);

    return { connected, peer: saved };
  }

  private isValidWireguardKey(key: string): boolean {
    return /^[A-Za-z0-9+/]{43}=$/.test(key);
  }

  async getNodeLogs(id: string, page = 1, limit = 20) {
    await this.findById(id);
    return await this.deviceOperationLogger.getLogs({ nodeId: id, page, limit });
  }

  private async assertNameAvailable(name: string): Promise<void> {
    const existing = await this.nodeRepository.findOneBy({ name });
    if (existing && !existing.deletedAt) {
      throw new ConflictException(`Ya existe un nodo de red con el nombre "${name}"`);
    }
  }

  private async assertZoneExists(zoneId: string): Promise<void> {
    const zone = await this.zoneRepository.findOneBy({ id: zoneId });
    if (!zone) {
      throw new NotFoundException(`Zona con ID ${zoneId} no encontrada`);
    }
  }
}
