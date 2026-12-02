import { VpnTunnelsService } from './vpn-tunnels.service';
import { VpnTunnelEntity } from '../../platform/entities/vpn-tunnel.entity';

const tenantId = '22222222-2222-4222-8222-222222222222';
const id = '11111111-1111-4111-8111-111111111111';
describe('VPN lifecycle and tenant isolation', () => {
  let service: VpnTunnelsService, repo: any, nodeRepo: any, agent: any, row: VpnTunnelEntity, qb: any, node: any;
  beforeEach(() => {
    row = Object.assign(new VpnTunnelEntity(), { id, tenantId, nodeId: 'n1', name: 'Router', type: 'SSTP', assignedIp: '10.253.0.2', localIp: '10.253.0.1', enabled: true,
      status: 'READY', checks: {}, allowedPorts: [], passwordEnc: null, protectedReason: null });
    node = { id: 'n1', name: 'Router', connectionMethod: 'api', managementIp: '192.0.2.1', apiPort: 8728, transportType: 'ROUTEROS_API', sshPort: 22 };
    qb = { addSelect: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), setLock: jest.fn().mockReturnThis(), getOne: jest.fn(async () => row) };
    repo = { createQueryBuilder: jest.fn(() => qb), save: jest.fn(async t => t), find: jest.fn(async () => [row]), update: jest.fn() };
    nodeRepo = { findOne: jest.fn(async () => node), find: jest.fn(async () => [node]), update: jest.fn() };
    agent = { request: jest.fn(async () => ({ connected: true })) };
    const platform = { transaction: jest.fn(async fn => fn({ getRepository: () => repo })) };
    service = new VpnTunnelsService(repo, platform as any, nodeRepo, { find: jest.fn(async () => [{ id: 'o1', name: 'OLT', natPort: 2324 }]) } as any,
      { getTenantId: () => tenantId } as any, agent, { testNode: jest.fn(async () => ({ success: true })) } as any,
      { testConnection: jest.fn(async () => ({ success: true })) } as any, {} as any, { logEvent: jest.fn() } as any,
      { resolveEndpoint: async () => ({ host: node.managementIp }) } as any);
  });
  it('constrains all detail reads to current tenant and does not leak secrets', async () => {
    row.passwordEnc = 'never-public'; row.privateKeyEnc = 'private';
    const result = await service.detail(id);
    expect(qb.where).toHaveBeenCalledWith(expect.stringContaining('tenant'), { id, tenant: tenantId });
    expect(result).not.toHaveProperty('passwordEnc'); expect(result).not.toHaveProperty('privateKeyEnc');
  });
  it('does not call the agent when a tunnel is not owned by this tenant', async () => {
    qb.getOne.mockResolvedValue(null);
    await expect(service.apply(id)).rejects.toThrow('no encontrado');
    expect(agent.request).not.toHaveBeenCalled();
  });
  it('reconciles API, SSH and OLT ports without changing the node connection', async () => {
    await service.apply(id);
    expect(agent.request).toHaveBeenCalledWith('PUT', `/vpn/tunnels/${id}`, expect.objectContaining({ tenantId, ports: [8728, 22, 2324] }));
    expect(nodeRepo.update).not.toHaveBeenCalled();
    expect(qb.setLock).toHaveBeenCalledWith('pessimistic_write');
  });
  it('preserves the same record when applying fails so retry cannot create a duplicate', async () => {
    agent.request.mockRejectedValue(new Error('Agent offline'));
    const result = await service.apply(id);
    expect(result).toMatchObject({ id, status: 'ERROR', lastError: 'Agent offline' });
    expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ id, enabled: true }));
  });
  it('blocks disabling a primary tunnel before contacting the agent', async () => {
    node.managementIp = row.assignedIp;
    await expect(service.setEnabled(id, false)).rejects.toThrow('administra');
    expect(agent.request).not.toHaveBeenCalled();
  });
  it('preserves imported management dependencies even when the tunnel is not primary', async () => {
    row.protectedReason = 'TR-069 utiliza WireGuard';
    await expect(service.setEnabled(id, false)).rejects.toThrow('TR-069');
    expect(agent.request).not.toHaveBeenCalled();
  });
  it('requires a successful API check before switching the management address', async () => {
    jest.spyOn(service, 'verify').mockResolvedValue({ checks: { api: { success: false } } } as any);
    await expect(service.activate(id)).rejects.toThrow('API');
    expect(nodeRepo.update).not.toHaveBeenCalled();
  });
  it('does not switch when an associated OLT cannot be reached', async () => {
    jest.spyOn(service, 'verify').mockResolvedValue({ checks: { api: { success: true }, olts: [{ success: false }] } } as any);
    await expect(service.activate(id)).rejects.toThrow('OLT');
    expect(nodeRepo.update).not.toHaveBeenCalled();
  });
  it('never applies the client script through the same tunnel being configured', async () => {
    node.managementIp = row.assignedIp;
    await expect(service.applyToRouter(id)).rejects.toThrow('recuperación');
    expect(agent.request).not.toHaveBeenCalled();
  });
  it('ignores foreign-tenant inventory returned by the agent', async () => {
    agent.request.mockResolvedValue([{ id, tenantId: 'foreign', nodeId: 'n1' }]);
    expect(await service.importExisting()).toEqual({ imported: 0 });
    expect(repo.save).not.toHaveBeenCalled();
  });
});
