import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Tr069BridgeService } from './tr069-bridge.service';
import { VpnTunnelEntity } from '../../platform/entities/vpn-tunnel.entity';
import { NetworkNodeEntity } from '../entities/network-node.entity';
import { NetworkNodeVlanEntity } from '../entities/network-node-vlan.entity';
import { Tr069NetworkEntity } from '../../olt/entities/tr069-network.entity';
import { OnuServiceConfigEntity } from '../../olt/entities/onu-service-config.entity';
import { RouterOsClientResolverService } from '../services/routeros-client-resolver.service';
import { VpnTunnelsService } from './vpn-tunnels.service';
import { DeviceOperationLogger } from '../../network-connectivity/services/device-operation-logger.service';
import { VpnAgentClient } from './vpn-agent.client';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';

describe('Tr069BridgeService', () => {
  let service: Tr069BridgeService;
  let tunnelRepo: any;
  let nodeRepo: any;
  let nodeVlanRepo: any;
  let tr069NetworkRepo: any;
  let onuServiceConfigRepo: any;
  let client: any;
  let agent: any;
  let vpnTunnels: any;
  let deviceOperationLogger: any;

  const tunnel = {
    id: '34ebb9f1-ad85-4d38-8a6a-6f34c317cddc', tenantId: 'tenant-1', nodeId: 'node-1', type: 'WIREGUARD', publicKey: 'pubkey-1',
    assignedIp: '10.254.1.10', localIp: '10.254.0.1', interfaceName: 'wg-34ebb9f1', allowedIps: null,
  } as unknown as VpnTunnelEntity;
  const node = { id: 'node-1', name: 'Las Yayas', deletedAt: null } as unknown as NetworkNodeEntity;
  // gatewayCidr deliberadamente DISTINTO de la IP real del ACS (10.46.69.1):
  // antes de corregir el bug #1, este fixture usaba '10.46.69.1/24' aquí, lo
  // que hacía que `bridgeIp` (el valor erróneo que de verdad usaba el código)
  // coincidiera por casualidad con la IP real del ACS -- ocultando el bug.
  // '10.15.167.1/22' refleja el caso real (villarpando-magueyal / VLAN 46).
  const tr069NodeVlan = {
    id: 'nv-444', nodeId: 'node-1', gatewayCidr: '10.15.167.1/22', vlanId: 'vlan-cat-444',
    vlan: { vlanId: 444, name: 'TR-069 Las Yayas', type: 'TR069' },
  } as unknown as NetworkNodeVlanEntity;
  const mgmtNodeVlan = {
    id: 'nv-46', nodeId: 'node-1', gatewayCidr: '10.15.156.1/22', vlanId: 'vlan-cat-46',
    vlan: { vlanId: 46, name: 'VLAN46', type: 'MGMT' },
  } as unknown as NetworkNodeVlanEntity;
  const tr069Network = { id: 'net-1', name: 'RedTR-069', acsUrl: 'http://10.46.69.1:7547', vlanId: 'vlan-cat-444' };

  beforeEach(async () => {
    tunnelRepo = { findOne: jest.fn().mockResolvedValue(tunnel), update: jest.fn().mockResolvedValue(undefined) };
    nodeRepo = { findOneBy: jest.fn().mockResolvedValue(node) };
    nodeVlanRepo = { find: jest.fn().mockResolvedValue([tr069NodeVlan]) };
    tr069NetworkRepo = { findOneBy: jest.fn().mockResolvedValue(tr069Network) };
    onuServiceConfigRepo = { count: jest.fn().mockResolvedValue(0) };
    client = {
      findNatRuleByComment: jest.fn().mockResolvedValue(null),
      addFirewallNatRule: jest.fn().mockResolvedValue(undefined),
      removeFirewallNatRule: jest.fn().mockResolvedValue(undefined),
      getNatRuleStats: jest.fn().mockResolvedValue(null),
      ensureWireguardPeerAllowedAddress: jest.fn().mockResolvedValue(undefined),
    };
    agent = { request: jest.fn().mockRejectedValue(new Error('El agente VPN no respondió.')) };
    vpnTunnels = { apply: jest.fn().mockResolvedValue(undefined) };
    deviceOperationLogger = { logEvent: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        Tr069BridgeService,
        { provide: getRepositoryToken(VpnTunnelEntity, 'platform'), useValue: tunnelRepo },
        { provide: getRepositoryToken(NetworkNodeEntity), useValue: nodeRepo },
        { provide: getRepositoryToken(NetworkNodeVlanEntity), useValue: nodeVlanRepo },
        { provide: getRepositoryToken(Tr069NetworkEntity), useValue: tr069NetworkRepo },
        { provide: getRepositoryToken(OnuServiceConfigEntity), useValue: onuServiceConfigRepo },
        { provide: TenantContextService, useValue: { getTenantId: () => 'tenant-1' } },
        { provide: RouterOsClientResolverService, useValue: { resolveClient: jest.fn().mockResolvedValue(client) } },
        { provide: VpnAgentClient, useValue: agent },
        { provide: VpnTunnelsService, useValue: vpnTunnels },
        { provide: DeviceOperationLogger, useValue: deviceOperationLogger },
      ],
    }).compile();

    service = module.get(Tr069BridgeService);
  });

  it('rejects a tunnel not owned by this tenant, and one without a MikroTik node', async () => {
    tunnelRepo.findOne.mockResolvedValueOnce(null);
    await expect(service.status(tunnel.id)).rejects.toThrow(NotFoundException);
    tunnelRepo.findOne.mockResolvedValueOnce({ ...tunnel, nodeId: null });
    await expect(service.status(tunnel.id)).rejects.toThrow(BadRequestException);
  });

  it('reports an unconfigured bridge (with the empty VLAN list) when the node has no synced VLAN at all', async () => {
    nodeVlanRepo.find.mockResolvedValueOnce([]);
    const status = await service.status(tunnel.id);
    expect(status).toEqual({
      managementVlanConfigured: false, nodeVlanId: null, bridgeIp: null, networkCidr: null, hubVerificationApplies: true,
      natRules: { dstNat: false, masquerade: false }, natTraffic: { dstNatPackets: null, masqueradePackets: null },
      allowedIpsIncludesBridge: false, peerVerified: null, routeVerified: null, tr069Network: null, availableVlans: [],
    });
  });

  it('lists every synced VLAN with a gateway as a bridge candidate, not just type TR-069', async () => {
    nodeVlanRepo.find.mockResolvedValueOnce([tr069NodeVlan, mgmtNodeVlan]);
    const status = await service.status(tunnel.id);
    expect(status.availableVlans).toEqual([
      { nodeVlanId: 'nv-444', vlanNumericId: 444, vlanName: 'TR-069 Las Yayas', vlanType: 'TR069', gatewayCidr: '10.15.167.1/22' },
      { nodeVlanId: 'nv-46', vlanNumericId: 46, vlanName: 'VLAN46', vlanType: 'MGMT', gatewayCidr: '10.15.156.1/22' },
    ]);
  });

  it('lets the operator target a specific VLAN explicitly, even one not typed TR-069 (the Las Yayas / VLAN46 case)', async () => {
    nodeVlanRepo.find.mockResolvedValue([tr069NodeVlan, mgmtNodeVlan]);
    const status = await service.status(tunnel.id, 'nv-46');
    expect(status.bridgeIp).toBe('10.15.156.1');
    expect(status.networkCidr).toBe('10.15.156.0/22');
  });

  it('rejects an explicit nodeVlanId that is not synced on this node', async () => {
    await expect(service.status(tunnel.id, 'not-a-real-vlan')).rejects.toThrow(/no está sincronizada/);
  });

  it('refuses to ensure the bridge before any Node VLAN exists, with an actionable message', async () => {
    nodeVlanRepo.find.mockResolvedValueOnce([]);
    await expect(service.ensure(tunnel.id)).rejects.toThrow(/VLAN de gestión/);
  });

  it('bug real (2026-12-22, Azua-Centro): sin nodeVlanId explícito, SÍ usa la única VLAN sincronizada aunque no sea tipo TR-069 -- antes fallaba con "no tiene ninguna VLAN sincronizada" pese a tener una (la UI ya aclara que el tipo no importa)', async () => {
    nodeVlanRepo.find.mockResolvedValue([mgmtNodeVlan]);
    const result = await service.ensure(tunnel.id, 'actor-1');
    expect(result.availableVlans).toEqual([
      { nodeVlanId: 'nv-46', vlanNumericId: 46, vlanName: 'VLAN46', vlanType: 'MGMT', gatewayCidr: '10.15.156.1/22' },
    ]);
    expect(client.addFirewallNatRule).toHaveBeenCalledWith(expect.objectContaining({
      comment: 'sumtech-tr069-bridge-34ebb9f1-46',
    }));
  });

  it('creates both NAT rules once (dst-nat targeting the REAL ACS IP, not the bridge gateway), widens allowedIps preserving the existing /32, and reapplies the tunnel', async () => {
    const result = await service.ensure(tunnel.id, 'actor-1');

    expect(client.addFirewallNatRule).toHaveBeenCalledWith(expect.objectContaining({
      chain: 'dstnat', action: 'dst-nat', 'dst-address': '10.46.69.1', 'dst-port': '7547', 'to-addresses': '10.254.0.1', 'to-ports': '7547',
      comment: 'sumtech-tr069-bridge-34ebb9f1-444',
    }));
    expect(client.addFirewallNatRule).toHaveBeenCalledWith(expect.objectContaining({
      chain: 'srcnat', action: 'masquerade', 'src-address': '10.15.164.0/22', 'out-interface': 'wg-34ebb9f1',
      comment: 'sumtech-tr069-nat-34ebb9f1-444',
    }));
    expect(tunnelRepo.update).toHaveBeenCalledWith({ id: tunnel.id, tenantId: 'tenant-1' }, { allowedIps: '10.254.1.10/32,10.15.164.0/22' });
    expect(vpnTunnels.apply).toHaveBeenCalledWith(tunnel.id, 'actor-1');
    expect(result.natRules).toEqual({ dstNat: false, masquerade: false }); // status() re-reads from the (mocked, still-empty) router
  });

  it('widens the allowed-address of the NODE\'S OWN WireGuard peer with the real ACS IP (bug #2: vpn-script.ts otherwise hardcodes it to localIp/32 on every run)', async () => {
    await service.ensure(tunnel.id, 'actor-1');
    expect(client.ensureWireguardPeerAllowedAddress).toHaveBeenCalledWith('wg-34ebb9f1', '10.46.69.1/32');
  });

  it('does not touch the node-side WireGuard peer for an SSTP tunnel (no peers/allowed-address concept there)', async () => {
    tunnelRepo.findOne.mockResolvedValue({ ...tunnel, type: 'SSTP', publicKey: null });
    await service.ensure(tunnel.id);
    expect(client.ensureWireguardPeerAllowedAddress).not.toHaveBeenCalled();
  });

  it('refuses to ensure the bridge when the chosen VLAN has no Tr069Network linked, instead of silently NAT-ing to the bridge gateway (the original bug)', async () => {
    tr069NetworkRepo.findOneBy.mockResolvedValueOnce(null);
    await expect(service.ensure(tunnel.id)).rejects.toThrow(/Red TR-069 vinculada/);
    expect(client.addFirewallNatRule).not.toHaveBeenCalled();
  });

  it('does not duplicate NAT rules that already exist, and preserves unrelated allowedIps entries', async () => {
    client.findNatRuleByComment.mockResolvedValue({ id: '*1' });
    tunnelRepo.findOne.mockResolvedValue({ ...tunnel, allowedIps: '10.254.1.10/32,10.15.156.0/22' });

    await service.ensure(tunnel.id);

    expect(client.addFirewallNatRule).not.toHaveBeenCalled();
    expect(tunnelRepo.update).toHaveBeenCalledWith({ id: tunnel.id, tenantId: 'tenant-1' }, { allowedIps: '10.254.1.10/32,10.15.156.0/22,10.15.164.0/22' });
  });

  it('logs failure and rethrows when the router rejects a NAT rule', async () => {
    client.addFirewallNatRule.mockRejectedValueOnce(new Error('router rechazó la regla'));
    await expect(service.ensure(tunnel.id)).rejects.toThrow('router rechazó la regla');
    expect(deviceOperationLogger.logEvent).toHaveBeenCalledWith(expect.objectContaining({ status: 'FAILURE' }));
  });

  it('reports real NAT packet counters, peer verification and route verification from the hub, not just local DB state', async () => {
    client.findNatRuleByComment.mockResolvedValue({ id: '*1' });
    client.getNatRuleStats.mockImplementation((comment: string) => Promise.resolve(comment.startsWith('sumtech-tr069-bridge') ? { packets: 12, bytes: 720 } : { packets: 9, bytes: 540 }));
    agent.request.mockImplementation((_method: string, path: string) => {
      if (path === '/peers/status') return Promise.resolve({ peers: [{ publicKey: 'pubkey-1', allowedIps: '10.254.1.10/32,10.15.164.0/22' }] });
      if (path.startsWith('/diagnostics/routes')) return Promise.resolve({ routes: { '10.15.164.0/22': true } });
      return Promise.reject(new Error('unexpected path'));
    });
    tunnelRepo.findOne.mockResolvedValue({ ...tunnel, allowedIps: '10.254.1.10/32,10.15.164.0/22' });

    const status = await service.status(tunnel.id);

    expect(status.natTraffic).toEqual({ dstNatPackets: 12, masqueradePackets: 9 });
    expect(status.peerVerified).toBe(true);
    expect(status.routeVerified).toBe(true);
    expect(agent.request).toHaveBeenCalledWith('GET', expect.stringContaining('/diagnostics/routes?cidrs='));
  });

  it('reports peerVerified/routeVerified as null (not false) when the hub agent cannot be reached, instead of claiming failure', async () => {
    // agent.request rejects by default (see beforeEach) -- simulates VPN_AGENT_URL/TOKEN not configured, or the agent being down.
    const status = await service.status(tunnel.id);
    expect(status.peerVerified).toBeNull();
    expect(status.routeVerified).toBeNull();
    expect(status.hubVerificationApplies).toBe(true);
  });

  it('skips the WireGuard-only peer/route verification entirely for an SSTP tunnel, without even calling the agent', async () => {
    tunnelRepo.findOne.mockResolvedValue({ ...tunnel, type: 'SSTP', publicKey: null });
    const status = await service.status(tunnel.id);
    expect(status.hubVerificationApplies).toBe(false);
    expect(status.peerVerified).toBeNull();
    expect(status.routeVerified).toBeNull();
    expect(agent.request).not.toHaveBeenCalled();
  });

  it('surfaces the linked Tr069Network and how many ONUs are configured to use it', async () => {
    tr069NetworkRepo.findOneBy.mockResolvedValue({ id: 'net-1', name: 'Red TR-069 Las Yayas', acsUrl: 'http://10.46.69.1:7547', vlanId: 'vlan-cat-444' });
    onuServiceConfigRepo.count.mockResolvedValue(37);
    const status = await service.status(tunnel.id);
    expect(status.tr069Network).toEqual({ id: 'net-1', name: 'Red TR-069 Las Yayas', acsUrl: 'http://10.46.69.1:7547', onuCount: 37 });
    expect(onuServiceConfigRepo.count).toHaveBeenCalledWith({ where: { tr069NetworkId: 'net-1' } });
  });

  it('removes both NAT rules, narrows allowedIps back and reapplies the tunnel', async () => {
    client.findNatRuleByComment.mockResolvedValue({ id: '*7' });
    tunnelRepo.findOne.mockResolvedValue({ ...tunnel, allowedIps: '10.254.1.10/32,10.15.164.0/22,10.15.156.0/22' });

    await service.remove(tunnel.id, 'actor-1');

    expect(client.removeFirewallNatRule).toHaveBeenCalledWith('*7');
    expect(client.removeFirewallNatRule).toHaveBeenCalledTimes(2);
    expect(tunnelRepo.update).toHaveBeenCalledWith({ id: tunnel.id, tenantId: 'tenant-1' }, { allowedIps: '10.254.1.10/32,10.15.156.0/22' });
    expect(vpnTunnels.apply).toHaveBeenCalledWith(tunnel.id, 'actor-1');
  });

  it('rejects removing a bridge for a VLAN this node never had synced', async () => {
    nodeVlanRepo.find.mockResolvedValueOnce([]);
    await expect(service.remove(tunnel.id)).rejects.toThrow(/No hay un puente/);
  });
});
