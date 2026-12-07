import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Tr069BridgeService } from './tr069-bridge.service';
import { VpnTunnelEntity } from '../../platform/entities/vpn-tunnel.entity';
import { NetworkNodeEntity } from '../entities/network-node.entity';
import { NetworkNodeVlanEntity } from '../entities/network-node-vlan.entity';
import { RouterOsClientResolverService } from '../services/routeros-client-resolver.service';
import { VpnTunnelsService } from './vpn-tunnels.service';
import { DeviceOperationLogger } from '../../network-connectivity/services/device-operation-logger.service';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';

describe('Tr069BridgeService', () => {
  let service: Tr069BridgeService;
  let tunnelRepo: any;
  let nodeRepo: any;
  let nodeVlanRepo: any;
  let client: any;
  let vpnTunnels: any;
  let deviceOperationLogger: any;

  const tunnel = {
    id: '34ebb9f1-ad85-4d38-8a6a-6f34c317cddc', tenantId: 'tenant-1', nodeId: 'node-1',
    assignedIp: '10.254.1.10', localIp: '10.254.0.1', interfaceName: 'wg-34ebb9f1', allowedIps: null,
  } as unknown as VpnTunnelEntity;
  const node = { id: 'node-1', name: 'Las Yayas', deletedAt: null } as unknown as NetworkNodeEntity;
  const tr069NodeVlan = { nodeId: 'node-1', gatewayCidr: '10.46.69.1/24', vlan: { type: 'TR069' } } as unknown as NetworkNodeVlanEntity;

  beforeEach(async () => {
    tunnelRepo = { findOne: jest.fn().mockResolvedValue(tunnel), update: jest.fn().mockResolvedValue(undefined) };
    nodeRepo = { findOneBy: jest.fn().mockResolvedValue(node) };
    nodeVlanRepo = { find: jest.fn().mockResolvedValue([tr069NodeVlan]) };
    client = { findNatRuleByComment: jest.fn().mockResolvedValue(null), addFirewallNatRule: jest.fn().mockResolvedValue(undefined) };
    vpnTunnels = { apply: jest.fn().mockResolvedValue(undefined) };
    deviceOperationLogger = { logEvent: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        Tr069BridgeService,
        { provide: getRepositoryToken(VpnTunnelEntity, 'platform'), useValue: tunnelRepo },
        { provide: getRepositoryToken(NetworkNodeEntity), useValue: nodeRepo },
        { provide: getRepositoryToken(NetworkNodeVlanEntity), useValue: nodeVlanRepo },
        { provide: TenantContextService, useValue: { getTenantId: () => 'tenant-1' } },
        { provide: RouterOsClientResolverService, useValue: { resolveClient: jest.fn().mockResolvedValue(client) } },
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

  it('reports an unconfigured bridge when the node has no TR-069 management VLAN', async () => {
    nodeVlanRepo.find.mockResolvedValueOnce([]);
    const status = await service.status(tunnel.id);
    expect(status).toEqual({ managementVlanConfigured: false, bridgeIp: null, networkCidr: null, natRules: { dstNat: false, masquerade: false }, allowedIpsIncludesBridge: false });
  });

  it('refuses to ensure the bridge before the Node VLAN exists, with an actionable message', async () => {
    nodeVlanRepo.find.mockResolvedValueOnce([]);
    await expect(service.ensure(tunnel.id)).rejects.toThrow(/VLAN de gestión TR-069/);
  });

  it('creates both NAT rules once, widens allowedIps preserving the existing /32, and reapplies the tunnel', async () => {
    const result = await service.ensure(tunnel.id, 'actor-1');

    expect(client.addFirewallNatRule).toHaveBeenCalledWith(expect.objectContaining({
      chain: 'dstnat', action: 'dst-nat', 'dst-address': '10.46.69.1', 'dst-port': '7547', 'to-addresses': '10.254.0.1', 'to-ports': '7547',
    }));
    expect(client.addFirewallNatRule).toHaveBeenCalledWith(expect.objectContaining({
      chain: 'srcnat', action: 'masquerade', 'src-address': '10.46.69.0/24', 'out-interface': 'wg-34ebb9f1',
    }));
    expect(tunnelRepo.update).toHaveBeenCalledWith({ id: tunnel.id, tenantId: 'tenant-1' }, { allowedIps: '10.254.1.10/32,10.46.69.0/24' });
    expect(vpnTunnels.apply).toHaveBeenCalledWith(tunnel.id, 'actor-1');
    expect(result.natRules).toEqual({ dstNat: false, masquerade: false }); // status() re-reads from the (mocked, still-empty) router
  });

  it('does not duplicate NAT rules that already exist, and preserves unrelated allowedIps entries', async () => {
    client.findNatRuleByComment.mockResolvedValue({ id: '*1' });
    tunnelRepo.findOne.mockResolvedValue({ ...tunnel, allowedIps: '10.254.1.10/32,10.15.156.0/22' });

    await service.ensure(tunnel.id);

    expect(client.addFirewallNatRule).not.toHaveBeenCalled();
    expect(tunnelRepo.update).toHaveBeenCalledWith({ id: tunnel.id, tenantId: 'tenant-1' }, { allowedIps: '10.254.1.10/32,10.15.156.0/22,10.46.69.0/24' });
  });

  it('logs failure and rethrows when the router rejects a NAT rule', async () => {
    client.addFirewallNatRule.mockRejectedValueOnce(new Error('router rechazó la regla'));
    await expect(service.ensure(tunnel.id)).rejects.toThrow('router rechazó la regla');
    expect(deviceOperationLogger.logEvent).toHaveBeenCalledWith(expect.objectContaining({ status: 'FAILURE' }));
  });
});
