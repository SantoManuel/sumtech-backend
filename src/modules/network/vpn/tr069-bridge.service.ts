import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';
import { VpnTunnelEntity } from '../../platform/entities/vpn-tunnel.entity';
import { NetworkNodeEntity } from '../entities/network-node.entity';
import { NetworkNodeVlanEntity } from '../entities/network-node-vlan.entity';
import { Tr069NetworkEntity } from '../../olt/entities/tr069-network.entity';
import { OnuServiceConfigEntity } from '../../olt/entities/onu-service-config.entity';
import { RouterOsClientResolverService } from '../services/routeros-client-resolver.service';
import { networkAddressFromGatewayCidr } from '../services/network-node-infrastructure.service';
import { DeviceOperationLogger } from '../../network-connectivity/services/device-operation-logger.service';
import { VpnAgentClient } from './vpn-agent.client';
import { VpnTunnelsService } from './vpn-tunnels.service';

const TR069_ACS_PORT = '7547';

/** Extrae el host de `acs_url` (ej. "http://10.46.69.1:7547" -> "10.46.69.1"). */
function acsHostFromUrl(acsUrl: string): string {
  try {
    const host = new URL(acsUrl).hostname;
    if (!host) throw new Error('empty host');
    return host;
  } catch {
    throw new BadRequestException(`La URL del ACS ("${acsUrl}") no es válida -- corrígela en la Red TR-069 antes de asegurar el puente.`);
  }
}

export interface Tr069BridgeCandidateVlan {
  nodeVlanId: string;
  vlanNumericId: number;
  vlanName: string;
  vlanType: string;
  gatewayCidr: string;
}

export interface Tr069BridgeStatus {
  managementVlanConfigured: boolean;
  nodeVlanId: string | null;
  bridgeIp: string | null;
  networkCidr: string | null;
  /** false para túneles SSTP: el peer/allowed-ips y las rutas del agente son un concepto exclusivo de WireGuard. */
  hubVerificationApplies: boolean;
  natRules: { dstNat: boolean; masquerade: boolean };
  natTraffic: { dstNatPackets: number | null; masqueradePackets: number | null };
  allowedIpsIncludesBridge: boolean;
  peerVerified: boolean | null;
  routeVerified: boolean | null;
  tr069Network: { id: string; name: string; acsUrl: string; onuCount: number } | null;
  availableVlans: Tr069BridgeCandidateVlan[];
}

function bridgeComments(tunnelId: string, vlanNumericId: number) {
  const suffix = `${tunnelId.slice(0, 8)}-${vlanNumericId}`;
  return { dstNat: `sumtech-tr069-bridge-${suffix}`, masquerade: `sumtech-tr069-nat-${suffix}` };
}

/**
 * Conecta la VLAN de gestión TR-069 de un nodo (creada en
 * "/dashboard/red/nodes/:id", ver NetworkNodeInfrastructureService) con
 * GenieACS a través de ESTE túnel VPN específico -- dst-nat + masquerade en
 * el router, y `allowedIps` en el hub para que el agente no descarte el
 * tráfico (ver el bloqueo real encontrado en producción con Las Yayas:
 * SUMTECH-VPN dropaba cualquier conexión nueva iniciada por el nodo).
 *
 * Deliberadamente NO crea la VLAN/DHCP (eso es del Nodo) ni toca la OLT/ONU
 * (eso es de la OLT) -- solo el tramo "¿cómo llega ese tráfico a GenieACS
 * por este túnel?". El operador elige explícitamente qué VLAN del nodo usar
 * como puente (sea tipo TR-069, MGMT o cualquier otra ya sincronizada) --
 * Sumtech no asume por tipo, igual que el resto del sistema (ver
 * importDiscoveredVlan). Si no se indica ninguna, se usa la primera VLAN
 * tipo TR-069 encontrada, por compatibilidad con llamadas existentes.
 */
@Injectable()
export class Tr069BridgeService {
  constructor(
    @InjectRepository(VpnTunnelEntity, 'platform') private readonly tunnels: Repository<VpnTunnelEntity>,
    @InjectRepository(NetworkNodeEntity) private readonly nodes: Repository<NetworkNodeEntity>,
    @InjectRepository(NetworkNodeVlanEntity) private readonly nodeVlans: Repository<NetworkNodeVlanEntity>,
    @InjectRepository(Tr069NetworkEntity) private readonly tr069Networks: Repository<Tr069NetworkEntity>,
    @InjectRepository(OnuServiceConfigEntity) private readonly onuServiceConfigs: Repository<OnuServiceConfigEntity>,
    private readonly tenant: TenantContextService,
    private readonly clientResolver: RouterOsClientResolverService,
    private readonly agent: VpnAgentClient,
    private readonly vpnTunnels: VpnTunnelsService,
    private readonly deviceOperationLogger: DeviceOperationLogger,
  ) {}

  private async ownedTunnel(id: string): Promise<VpnTunnelEntity> {
    const t = await this.tunnels.findOne({ where: { id, tenantId: this.tenant.getTenantId() } });
    if (!t) throw new NotFoundException('Túnel no encontrado.');
    if (!t.nodeId) throw new BadRequestException('Este túnel no está asociado a un MikroTik.');
    return t;
  }

  private async node(nodeId: string): Promise<NetworkNodeEntity> {
    const node = await this.nodes.findOneBy({ id: nodeId });
    if (!node || node.deletedAt) throw new NotFoundException('Nodo de red no encontrado.');
    return node;
  }

  /** VLANs del nodo que ya tienen IP de gateway sincronizada en el router -- las únicas utilizables como puente. */
  private async candidateVlans(nodeId: string): Promise<NetworkNodeVlanEntity[]> {
    const rows = await this.nodeVlans.find({ where: { nodeId }, relations: ['vlan'] });
    return rows.filter((row) => Boolean(row.gatewayCidr) && Boolean(row.vlan));
  }

  /**
   * Sin `nodeVlanId` explícito, prefiere una VLAN tipo TR069 si existe, pero
   * NO lo exige -- el puente puede reutilizar cualquier VLAN ya sincronizada
   * del nodo (así lo dice la propia UI: "no hace falta que sea tipo
   * TR-069"). Bug real (2026-12-22): antes, si la única VLAN sincronizada
   * era de otro tipo (ej. INTERNET), este fallback devolvía `null` y el
   * error resultante ("no tiene ninguna VLAN de gestión sincronizada") era
   * engañoso -- sí había una, solo que de un tipo que este fallback ignoraba.
   */
  private resolveVlan(candidates: NetworkNodeVlanEntity[], nodeVlanId?: string): NetworkNodeVlanEntity | null {
    if (nodeVlanId) {
      const match = candidates.find((row) => row.id === nodeVlanId);
      if (!match) throw new BadRequestException('Esa VLAN no está sincronizada en este nodo, o no tiene IP de gateway configurada.');
      return match;
    }
    return candidates.find((row) => row.vlan.type === 'TR069') || candidates[0] || null;
  }

  private toCandidateView(row: NetworkNodeVlanEntity): Tr069BridgeCandidateVlan {
    return { nodeVlanId: row.id, vlanNumericId: row.vlan.vlanId, vlanName: row.vlan.name, vlanType: row.vlan.type, gatewayCidr: row.gatewayCidr! };
  }

  /** `null` = el agente no respondió (no verificable) -- nunca se interpreta como "falso". */
  private async getPeerStatus(publicKey: string): Promise<{ allowedIps: string } | null> {
    try {
      const res = await this.agent.request<{ peers: Array<{ publicKey: string; allowedIps: string }> }>('GET', '/peers/status');
      return res.peers?.find((p) => p.publicKey === publicKey) || null;
    } catch {
      return null;
    }
  }

  private async checkRoutes(cidrs: string[]): Promise<Record<string, boolean> | null> {
    if (!cidrs.length) return null;
    try {
      const res = await this.agent.request<{ routes: Record<string, boolean> }>('GET', `/diagnostics/routes?cidrs=${encodeURIComponent(cidrs.join(','))}`);
      return res.routes || null;
    } catch {
      return null;
    }
  }

  private async linkedTr069Network(vlanId: string): Promise<Tr069BridgeStatus['tr069Network']> {
    const network = await this.tr069Networks.findOneBy({ vlanId });
    if (!network) return null;
    const onuCount = await this.onuServiceConfigs.count({ where: { tr069NetworkId: network.id } });
    return { id: network.id, name: network.name, acsUrl: network.acsUrl, onuCount };
  }

  /**
   * Igual que `linkedTr069Network`, pero exige que exista -- usado por
   * `ensure()` para construir el dst-nat con la IP REAL del ACS. Antes el
   * dst-nat usaba por error la IP del propio gateway de la VLAN (`bridgeIp`),
   * que nunca coincide con el tráfico real de las ONUs (ver incidente
   * villarpando-magueyal: la regla quedaba con 0 paquetes para siempre).
   */
  private async requireLinkedTr069Network(vlanId: string): Promise<Tr069NetworkEntity> {
    const network = await this.tr069Networks.findOneBy({ vlanId });
    if (!network) {
      throw new BadRequestException(
        'Esta VLAN no tiene una Red TR-069 vinculada (con la URL real del ACS). ' +
          'Vincúlala en "Redes TR-069" antes de asegurar el puente.',
      );
    }
    return network;
  }

  async status(tunnelId: string, nodeVlanId?: string): Promise<Tr069BridgeStatus> {
    const tunnel = await this.ownedTunnel(tunnelId);
    const node = await this.node(tunnel.nodeId!);
    const candidates = await this.candidateVlans(node.id);
    const availableVlans = candidates.map((row) => this.toCandidateView(row));
    const nodeVlan = this.resolveVlan(candidates, nodeVlanId);
    if (!nodeVlan) {
      return {
        managementVlanConfigured: false, nodeVlanId: null, bridgeIp: null, networkCidr: null, hubVerificationApplies: tunnel.type === 'WIREGUARD',
        natRules: { dstNat: false, masquerade: false }, natTraffic: { dstNatPackets: null, masqueradePackets: null },
        allowedIpsIncludesBridge: false, peerVerified: null, routeVerified: null, tr069Network: null, availableVlans,
      };
    }

    const [bridgeIp] = nodeVlan.gatewayCidr!.split('/');
    const networkCidr = networkAddressFromGatewayCidr(nodeVlan.gatewayCidr!);
    const comments = bridgeComments(tunnel.id, nodeVlan.vlan.vlanId);
    const client = await this.clientResolver.resolveClient(node);
    // El peer/allowed-ips y las rutas del agente son un concepto exclusivo de
    // WireGuard -- un túnel SSTP no tiene clave pública ni allowed-ips, y el
    // agente nunca gestiona rutas para SSTP (ver upsertTunnel/reconcileAll:
    // esa parte solo corre en la rama WireGuard). Pedirlo igual no rompería
    // nada (devolvería null), pero sería una llamada sin sentido -- mejor no
    // confundir "no verificable por tipo de túnel" con "agente no responde".
    const hubVerificationApplies = tunnel.type === 'WIREGUARD';
    const [dstNat, masquerade, dstNatStats, masqueradeStats, peerStatus, routeCheck, tr069Network] = await Promise.all([
      client.findNatRuleByComment(comments.dstNat),
      client.findNatRuleByComment(comments.masquerade),
      client.getNatRuleStats(comments.dstNat),
      client.getNatRuleStats(comments.masquerade),
      hubVerificationApplies ? this.getPeerStatus(tunnel.publicKey!) : Promise.resolve(null),
      hubVerificationApplies ? this.checkRoutes([networkCidr]) : Promise.resolve(null),
      this.linkedTr069Network(nodeVlan.vlanId),
    ]);
    const allowedIps = (tunnel.allowedIps || '').split(',').map((s) => s.trim());

    return {
      managementVlanConfigured: true,
      nodeVlanId: nodeVlan.id,
      bridgeIp,
      networkCidr,
      hubVerificationApplies,
      natRules: { dstNat: Boolean(dstNat), masquerade: Boolean(masquerade) },
      natTraffic: { dstNatPackets: dstNatStats?.packets ?? null, masqueradePackets: masqueradeStats?.packets ?? null },
      allowedIpsIncludesBridge: allowedIps.includes(networkCidr),
      peerVerified: peerStatus ? peerStatus.allowedIps.split(',').map((s) => s.trim()).includes(networkCidr) : null,
      routeVerified: routeCheck ? Boolean(routeCheck[networkCidr]) : null,
      tr069Network,
      availableVlans,
    };
  }

  /**
   * Idempotente -- puede llamarse varias veces sin duplicar reglas (mismo
   * patrón que el resto de NetworkNodeInfrastructureService: busca por
   * comentario antes de crear). Las reglas quedan identificadas por túnel
   * Y por VLAN, para poder tener puentes independientes hacia distintas
   * VLANs del mismo nodo sin pisarse entre sí.
   */
  async ensure(tunnelId: string, actorUserId?: string, nodeVlanId?: string): Promise<Tr069BridgeStatus> {
    const tunnel = await this.ownedTunnel(tunnelId);
    const node = await this.node(tunnel.nodeId!);
    const nodeVlan = this.resolveVlan(await this.candidateVlans(node.id), nodeVlanId);
    if (!nodeVlan) {
      throw new BadRequestException(
        `El nodo "${node.name}" no tiene ninguna VLAN de gestión sincronizada todavía. ` +
          'Créala primero en su ficha ("Materializar VLAN en RouterOS") y elige cuál usar como puente.',
      );
    }

    const [bridgeIp] = nodeVlan.gatewayCidr!.split('/');
    const networkCidr = networkAddressFromGatewayCidr(nodeVlan.gatewayCidr!);
    const comments = bridgeComments(tunnel.id, nodeVlan.vlan.vlanId);
    const client = await this.clientResolver.resolveClient(node);
    const tr069Network = await this.requireLinkedTr069Network(nodeVlan.vlanId);
    const acsIp = acsHostFromUrl(tr069Network.acsUrl);

    try {
      if (!(await client.findNatRuleByComment(comments.dstNat))) {
        await client.addFirewallNatRule({
          chain: 'dstnat',
          action: 'dst-nat',
          'dst-address': acsIp,
          'dst-port': TR069_ACS_PORT,
          protocol: 'tcp',
          'to-addresses': tunnel.localIp,
          'to-ports': TR069_ACS_PORT,
          comment: comments.dstNat,
        });
      }
      if (!(await client.findNatRuleByComment(comments.masquerade))) {
        await client.addFirewallNatRule({
          chain: 'srcnat',
          action: 'masquerade',
          'src-address': networkCidr,
          'out-interface': tunnel.interfaceName,
          comment: comments.masquerade,
        });
      }

      const existingAllowedIps = new Set((tunnel.allowedIps || `${tunnel.assignedIp}/32`).split(',').map((s) => s.trim()).filter(Boolean));
      existingAllowedIps.add(`${tunnel.assignedIp}/32`);
      existingAllowedIps.add(networkCidr);
      await this.tunnels.update({ id: tunnel.id, tenantId: this.tenant.getTenantId() }, { allowedIps: Array.from(existingAllowedIps).join(',') });
      await this.vpnTunnels.apply(tunnel.id, actorUserId);

      // El `allowedIps` de arriba solo gobierna el peer del HUB (lo que el
      // servidor VPN acepta/enruta hacia este nodo). El propio MikroTik del
      // nodo tiene SU peer, con SU `allowed-address` -- y WireGuard descarta
      // en silencio cualquier paquete saliente cuyo destino no esté ahí,
      // sin importar lo que diga la tabla de rutas. `vpn-script.ts` solo le
      // asigna la IP de gestión del túnel (`localIp/32`); sin este paso, el
      // dst-nat de arriba reescribe el destino correctamente pero el router
      // nunca llega a enviarlo por el túnel (ver incidente villarpando-magueyal).
      if (tunnel.type === 'WIREGUARD') {
        await client.ensureWireguardPeerAllowedAddress(tunnel.interfaceName, `${acsIp}/32`);
      }

      await this.deviceOperationLogger.logEvent({
        nodeId: node.id,
        eventType: 'COMMAND',
        status: 'SUCCESS',
        message: `Puente TR-069 asegurado en "${node.name}" (VLAN ${nodeVlan.vlan.vlanId}: ACS ${acsIp}:${TR069_ACS_PORT} -> ${tunnel.localIp}:${TR069_ACS_PORT} vía ${tunnel.interfaceName}).`,
        actorUserId,
        rawDetails: { tunnelId: tunnel.id, nodeId: node.id, nodeVlanId: nodeVlan.id, bridgeIp, acsIp, networkCidr, operation: 'tr069BridgeEnsure' },
      });
    } catch (err: any) {
      await this.deviceOperationLogger.logEvent({
        nodeId: node.id,
        eventType: 'COMMAND',
        status: 'FAILURE',
        message: `Error asegurando el puente TR-069 en "${node.name}": ${err.message}`,
        actorUserId,
        rawDetails: { tunnelId: tunnel.id, nodeId: node.id, nodeVlanId: nodeVlan.id, operation: 'tr069BridgeEnsure' },
      });
      throw err;
    }

    return this.status(tunnelId, nodeVlan.id);
  }

  /** Desarma el puente hacia una VLAN puntual: quita las reglas NAT y angosta `allowedIps`, conservando cualquier otra entrada que ya tuviera. */
  async remove(tunnelId: string, actorUserId?: string, nodeVlanId?: string): Promise<{ success: true }> {
    const tunnel = await this.ownedTunnel(tunnelId);
    const node = await this.node(tunnel.nodeId!);
    const nodeVlan = this.resolveVlan(await this.candidateVlans(node.id), nodeVlanId);
    if (!nodeVlan) throw new BadRequestException('No hay un puente TR-069 configurado para esa VLAN en este túnel.');

    const networkCidr = networkAddressFromGatewayCidr(nodeVlan.gatewayCidr!);
    const comments = bridgeComments(tunnel.id, nodeVlan.vlan.vlanId);
    const client = await this.clientResolver.resolveClient(node);

    try {
      for (const comment of [comments.dstNat, comments.masquerade]) {
        const existing = await client.findNatRuleByComment(comment);
        if (existing) await client.removeFirewallNatRule(existing.id);
      }

      const remainingAllowedIps = (tunnel.allowedIps || '').split(',').map((s) => s.trim()).filter((cidr) => cidr && cidr !== networkCidr);
      if (!remainingAllowedIps.includes(`${tunnel.assignedIp}/32`)) remainingAllowedIps.unshift(`${tunnel.assignedIp}/32`);
      await this.tunnels.update({ id: tunnel.id, tenantId: this.tenant.getTenantId() }, { allowedIps: remainingAllowedIps.join(',') });
      await this.vpnTunnels.apply(tunnel.id, actorUserId);

      await this.deviceOperationLogger.logEvent({
        nodeId: node.id, eventType: 'COMMAND', status: 'SUCCESS',
        message: `Puente TR-069 removido en "${node.name}" (VLAN ${nodeVlan.vlan.vlanId}).`,
        actorUserId, rawDetails: { tunnelId: tunnel.id, nodeId: node.id, nodeVlanId: nodeVlan.id, operation: 'tr069BridgeRemove' },
      });
    } catch (err: any) {
      await this.deviceOperationLogger.logEvent({
        nodeId: node.id, eventType: 'COMMAND', status: 'FAILURE',
        message: `Error removiendo el puente TR-069 en "${node.name}": ${err.message}`,
        actorUserId, rawDetails: { tunnelId: tunnel.id, nodeId: node.id, nodeVlanId: nodeVlan.id, operation: 'tr069BridgeRemove' },
      });
      throw err;
    }

    return { success: true };
  }
}
