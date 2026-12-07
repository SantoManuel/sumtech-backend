import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';
import { VpnTunnelEntity } from '../../platform/entities/vpn-tunnel.entity';
import { NetworkNodeEntity } from '../entities/network-node.entity';
import { NetworkNodeVlanEntity } from '../entities/network-node-vlan.entity';
import { RouterOsClientResolverService } from '../services/routeros-client-resolver.service';
import { networkAddressFromGatewayCidr } from '../services/network-node-infrastructure.service';
import { DeviceOperationLogger } from '../../network-connectivity/services/device-operation-logger.service';
import { VpnTunnelsService } from './vpn-tunnels.service';

const TR069_ACS_PORT = '7547';

export interface Tr069BridgeStatus {
  managementVlanConfigured: boolean;
  bridgeIp: string | null;
  networkCidr: string | null;
  natRules: { dstNat: boolean; masquerade: boolean };
  allowedIpsIncludesBridge: boolean;
}

function bridgeComments(tunnelId: string) {
  const suffix = tunnelId.slice(0, 8);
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
 * por este túnel?".
 */
@Injectable()
export class Tr069BridgeService {
  constructor(
    @InjectRepository(VpnTunnelEntity, 'platform') private readonly tunnels: Repository<VpnTunnelEntity>,
    @InjectRepository(NetworkNodeEntity) private readonly nodes: Repository<NetworkNodeEntity>,
    @InjectRepository(NetworkNodeVlanEntity) private readonly nodeVlans: Repository<NetworkNodeVlanEntity>,
    private readonly tenant: TenantContextService,
    private readonly clientResolver: RouterOsClientResolverService,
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

  /**
   * La VLAN de gestión TR-069 ya sincronizada en el router de este nodo (vía
   * "Materializar VLAN" en la ficha del Nodo) -- null si todavía no existe.
   */
  private async managementVlan(nodeId: string): Promise<NetworkNodeVlanEntity | null> {
    const rows = await this.nodeVlans.find({ where: { nodeId }, relations: ['vlan'] });
    return rows.find((row) => row.vlan?.type === 'TR069') || null;
  }

  async status(tunnelId: string): Promise<Tr069BridgeStatus> {
    const tunnel = await this.ownedTunnel(tunnelId);
    const node = await this.node(tunnel.nodeId!);
    const nodeVlan = await this.managementVlan(node.id);
    if (!nodeVlan?.gatewayCidr) {
      return { managementVlanConfigured: false, bridgeIp: null, networkCidr: null, natRules: { dstNat: false, masquerade: false }, allowedIpsIncludesBridge: false };
    }

    const [bridgeIp] = nodeVlan.gatewayCidr.split('/');
    const networkCidr = networkAddressFromGatewayCidr(nodeVlan.gatewayCidr);
    const comments = bridgeComments(tunnel.id);
    const client = await this.clientResolver.resolveClient(node);
    const [dstNat, masquerade] = await Promise.all([
      client.findNatRuleByComment(comments.dstNat),
      client.findNatRuleByComment(comments.masquerade),
    ]);
    const allowedIps = (tunnel.allowedIps || '').split(',').map((s) => s.trim());

    return {
      managementVlanConfigured: true,
      bridgeIp,
      networkCidr,
      natRules: { dstNat: Boolean(dstNat), masquerade: Boolean(masquerade) },
      allowedIpsIncludesBridge: allowedIps.includes(networkCidr),
    };
  }

  /**
   * Idempotente -- puede llamarse varias veces sin duplicar reglas (mismo
   * patrón que el resto de NetworkNodeInfrastructureService: busca por
   * comentario antes de crear).
   */
  async ensure(tunnelId: string, actorUserId?: string): Promise<Tr069BridgeStatus> {
    const tunnel = await this.ownedTunnel(tunnelId);
    const node = await this.node(tunnel.nodeId!);
    const nodeVlan = await this.managementVlan(node.id);
    if (!nodeVlan?.gatewayCidr) {
      throw new BadRequestException(
        `El nodo "${node.name}" no tiene una VLAN de gestión TR-069 configurada todavía. ` +
          'Créala primero en su ficha ("Materializar VLAN en RouterOS", tipo "TR-069 (gestión)").',
      );
    }

    const [bridgeIp] = nodeVlan.gatewayCidr.split('/');
    const networkCidr = networkAddressFromGatewayCidr(nodeVlan.gatewayCidr);
    const comments = bridgeComments(tunnel.id);
    const client = await this.clientResolver.resolveClient(node);

    try {
      if (!(await client.findNatRuleByComment(comments.dstNat))) {
        await client.addFirewallNatRule({
          chain: 'dstnat',
          action: 'dst-nat',
          'dst-address': bridgeIp,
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

      await this.deviceOperationLogger.logEvent({
        nodeId: node.id,
        eventType: 'COMMAND',
        status: 'SUCCESS',
        message: `Puente TR-069 asegurado en "${node.name}" (${bridgeIp} -> ${tunnel.localIp}:${TR069_ACS_PORT} vía ${tunnel.interfaceName}).`,
        actorUserId,
        rawDetails: { tunnelId: tunnel.id, nodeId: node.id, bridgeIp, networkCidr, operation: 'tr069BridgeEnsure' },
      });
    } catch (err: any) {
      await this.deviceOperationLogger.logEvent({
        nodeId: node.id,
        eventType: 'COMMAND',
        status: 'FAILURE',
        message: `Error asegurando el puente TR-069 en "${node.name}": ${err.message}`,
        actorUserId,
        rawDetails: { tunnelId: tunnel.id, nodeId: node.id, operation: 'tr069BridgeEnsure' },
      });
      throw err;
    }

    return this.status(tunnelId);
  }
}
