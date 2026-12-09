import { OnuInternetStatusService } from './onu-internet-status.service';

describe('OnuInternetStatusService', () => {
  let service: OnuInternetStatusService;
  let accesses: any;
  let nodes: any;
  let clientResolver: any;
  let client: any;
  const node = { id: 'node-1', name: 'MikroTik-Azua' };

  beforeEach(() => {
    accesses = { findOneBy: jest.fn().mockResolvedValue(null) };
    nodes = { findOneBy: jest.fn().mockResolvedValue(node) };
    client = {
      findActiveSessionByName: jest.fn().mockResolvedValue(null),
      findPppSecretByName: jest.fn().mockResolvedValue(null),
    };
    clientResolver = { resolveClient: jest.fn().mockResolvedValue(client) };
    service = new OnuInternetStatusService(accesses, nodes, clientResolver);
  });

  const baseOnu = (overrides: any = {}) => ({
    id: 'onu-1',
    serialNumber: 'HWTC1234',
    contractId: null,
    olt: { viaNodeId: 'node-1' },
    serviceConfig: { wanPppoeUsername: 'cliente@sumtech' },
    ...overrides,
  });

  it('informa que no hay nodo MikroTik cuando la OLT no tiene viaNodeId', async () => {
    const result = await service.getStatus(baseOnu({ olt: { viaNodeId: null } }));
    expect(result).toMatchObject({ isConnected: false });
    expect(result.reason).toMatch(/MikroTik/);
    expect(nodes.findOneBy).not.toHaveBeenCalled();
  });

  it('informa que no hay usuario PPPoE conocido si no hay contrato ni wanPppoeUsername', async () => {
    const result = await service.getStatus(baseOnu({ serviceConfig: { wanPppoeUsername: null } }));
    expect(result).toMatchObject({ isConnected: false });
    expect(result.reason).toMatch(/usuario PPPoE/);
  });

  it('usa el usuario del contrato (NetworkAccessEntity) si existe, con prioridad sobre wanPppoeUsername', async () => {
    accesses.findOneBy.mockResolvedValue({ username: 'contrato@sumtech' });
    client.findActiveSessionByName.mockResolvedValue({
      name: 'contrato@sumtech', address: '10.0.1.20', uptime: '15m', callerId: 'AA:BB:CC:DD:EE:FF', service: 'pppoe',
    });

    const result = await service.getStatus(baseOnu({ contractId: 'contract-1' }));

    expect(accesses.findOneBy).toHaveBeenCalledWith({ contractId: 'contract-1' });
    expect(client.findActiveSessionByName).toHaveBeenCalledWith('contrato@sumtech');
    expect(result).toMatchObject({ isConnected: true, username: 'contrato@sumtech', ipAddress: '10.0.1.20' });
  });

  it('cae al wanPppoeUsername persistido cuando la ONU no tiene contrato vinculado', async () => {
    client.findActiveSessionByName.mockResolvedValue({ name: 'cliente@sumtech', address: '10.0.2.5', uptime: '1h' });

    const result = await service.getStatus(baseOnu());

    expect(client.findActiveSessionByName).toHaveBeenCalledWith('cliente@sumtech');
    expect(result).toMatchObject({ isConnected: true, ipAddress: '10.0.2.5', nodeName: 'MikroTik-Azua' });
  });

  it('señala la cuenta deshabilitada cuando no hay sesión pero el secret existe y está deshabilitado', async () => {
    client.findPppSecretByName.mockResolvedValue({ id: '*1', name: 'cliente@sumtech', disabled: true });

    const result = await service.getStatus(baseOnu());

    expect(result).toMatchObject({ isConnected: false, secretFound: true, secretDisabled: true });
    expect(result.reason).toMatch(/deshabilitada/);
  });

  it('distingue "sin sesión" de "sin secret configurado" cuando el router no tiene ese usuario', async () => {
    const result = await service.getStatus(baseOnu());
    expect(result).toMatchObject({ isConnected: false, secretFound: false });
    expect(result.reason).toMatch(/no tiene un secret/);
  });

  it('devuelve isConnected:false sin reventar si falla la consulta al router', async () => {
    clientResolver.resolveClient.mockRejectedValue(new Error('timeout'));
    const result = await service.getStatus(baseOnu());
    expect(result).toMatchObject({ isConnected: false, username: 'cliente@sumtech' });
  });
});
