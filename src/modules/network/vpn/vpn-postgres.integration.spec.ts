import { DataSource } from 'typeorm';
import { readFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { VpnTunnelEntity } from '../../platform/entities/vpn-tunnel.entity';
import { NetworkNodeEntity } from '../entities/network-node.entity';
import { VpnTunnelsService } from './vpn-tunnels.service';

/** Opt-in PostgreSQL test. The harness must create a disposable, explicitly named database. */
const suite = process.env.VPN_TEST_DB_DATABASE ? describe : describe.skip;
jest.setTimeout(30000);
suite('VPN PostgreSQL allocation and isolation', () => {
  let db: DataSource;
  const tenants = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  beforeAll(async () => {
    const name = process.env.VPN_TEST_DB_DATABASE!;
    if (!/^sumtech_vpn_test_[a-z0-9_]+$/.test(name)) throw new Error('Only disposable VPN test databases are allowed.');
    db = new DataSource({ type: 'postgres', host: '127.0.0.1', port: Number(process.env.VPN_TEST_DB_PORT),
      username: process.env.VPN_TEST_DB_USER, password: process.env.VPN_TEST_DB_PASSWORD,
      database: name, entities: [VpnTunnelEntity], synchronize: false });
    await db.initialize();
    await db.query('CREATE SCHEMA platform; CREATE TABLE platform.tenants(id uuid PRIMARY KEY); CREATE TABLE platform.tenant_tunnel_allocations(assigned_ip varchar(45) UNIQUE)');
    for (const id of tenants) await db.query('INSERT INTO platform.tenants(id) VALUES ($1)', [id]);
    const migration = readFileSync(join(__dirname, '../../../database/platform-migrations/005_vpn_tunnels.sql'), 'utf8');
    await db.query(migration);
    await db.query(migration); // Fresh bootstrap and runner repetition both remain safe.
    await db.query("INSERT INTO platform.tenant_tunnel_allocations(assigned_ip) VALUES ('10.253.0.5')");
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });
  const service = (tenantId: string) => {
    const nodes = new Map<string, NetworkNodeEntity>();
    const nodeRepo: any = {
      create: (data: any) => Object.assign(new NetworkNodeEntity(), { id: randomUUID() }, data),
      save: async (node: NetworkNodeEntity) => { nodes.set(node.id, node); return node; },
      findOne: async ({ where }: any) => nodes.get(where.id), find: async () => [...nodes.values()], update: async () => undefined,
    };
    const agent: any = { request: async (method: string) => method === 'GET' ? { sstp: { host: 'vpn.example', port: 4443, localIp: '10.253.0.1', caPem: 'public-ca' }, reservedAddresses: ['10.253.0.2'] } : {} };
    return new VpnTunnelsService(db.getRepository(VpnTunnelEntity), db, nodeRepo, { find: async () => [] } as any,
      { getTenantId: () => tenantId } as any, agent, {} as any, {} as any, {} as any, { logEvent: async () => undefined } as any, {} as any);
  };
  it('allocates globally unique addresses across concurrent tenants and keeps secrets out of reads', async () => {
    const a = service(tenants[0]), b = service(tenants[1]);
    const dto = { name: 'router', type: 'SSTP' as const, apiUser: 'test', apiPassword: 'never-in-response' };
    const rows = await Promise.all([a.create(dto), b.create(dto)]);
    expect(new Set(rows.map(r => r.assignedIp)).size).toBe(2);
    expect(rows.map(r => r.assignedIp).sort()).toEqual(['10.253.0.3', '10.253.0.4']);
    expect(rows.every(r => r.status === 'READY' && r.primary === false)).toBe(true);
    expect(await a.list()).toHaveLength(1);
    await expect(a.detail(rows[1].id)).rejects.toThrow('no encontrado');
    expect(JSON.stringify(await a.list())).not.toMatch(/passwordEnc|privateKeyEnc|never-in-response/);
    const raw = await db.getRepository(VpnTunnelEntity).findOneByOrFail({ id: rows[0].id });
    expect(raw.passwordEnc).toBeUndefined();
    expect(raw.privateKeyEnc).toBeUndefined();
  });
});
