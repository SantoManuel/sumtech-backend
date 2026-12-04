import { RouterOsBinaryTransport } from './routeros-binary.transport';
import { TransportConnectionTarget } from '../interfaces/routeros-transport.interface';

const mockConnect = jest.fn();
const mockWrite = jest.fn();
const mockClose = jest.fn();

jest.mock('node-routeros', () => ({
  RouterOSAPI: jest.fn().mockImplementation((opts: any) => ({
    __opts: opts,
    connect: mockConnect,
    write: mockWrite,
    close: mockClose,
  })),
}));

describe('RouterOsBinaryTransport', () => {
  let transport: RouterOsBinaryTransport;

  function makeTarget(overrides: Partial<TransportConnectionTarget> = {}): TransportConnectionTarget {
    return {
      host: '10.253.0.2',
      port: 443,
      username: 'admin',
      password: 'secret',
      useHttps: true,
      timeoutMs: 5000,
      ...overrides,
    };
  }

  function lastConstructorOpts(): any {
    const { RouterOSAPI } = require('node-routeros');
    const calls = (RouterOSAPI as jest.Mock).mock.calls;
    return calls[calls.length - 1][0];
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockConnect.mockResolvedValue(undefined);
    mockClose.mockResolvedValue(undefined);
    mockWrite.mockResolvedValue([{ version: '7.23.7', uptime: '1d2h3m4s', 'cpu-load': '5' }]);
    transport = new RouterOsBinaryTransport();
  });

  describe('resolución de puerto/TLS -- bug real confirmado (2026-12-03): antes SIEMPRE caía a 8728 sin importar useHttps, dejando "api-ssl" (8729) inalcanzable desde cualquier lugar del código', () => {
    it('useHttps: true con el puerto genérico 443 (default del nodo, heredado del campo pensado para REST) -> usa 8729 con TLS, no 8728', async () => {
      await transport.getSystemResource(makeTarget({ port: 443, useHttps: true }));
      expect(lastConstructorOpts()).toMatchObject({ port: 8729, tls: true });
    });

    it('useHttps: false con el puerto genérico 80 -> usa 8728 sin TLS', async () => {
      await transport.getSystemResource(makeTarget({ port: 80, useHttps: false }));
      expect(lastConstructorOpts()).toMatchObject({ port: 8728 });
      expect(lastConstructorOpts().tls).toBeUndefined();
    });

    it('useHttps: false con el puerto genérico 443 -> useHttps manda, no el valor numérico 443 por sí solo', async () => {
      await transport.getSystemResource(makeTarget({ port: 443, useHttps: false }));
      expect(lastConstructorOpts()).toMatchObject({ port: 8728 });
    });

    it('puerto explícito 8728 -> se respeta tal cual, sin TLS, sin importar useHttps', async () => {
      await transport.getSystemResource(makeTarget({ port: 8728, useHttps: true }));
      expect(lastConstructorOpts()).toMatchObject({ port: 8728 });
      expect(lastConstructorOpts().tls).toBeUndefined();
    });

    it('puerto explícito 8729 -> se respeta tal cual, con TLS', async () => {
      await transport.getSystemResource(makeTarget({ port: 8729, useHttps: false }));
      expect(lastConstructorOpts()).toMatchObject({ port: 8729, tls: true });
    });

    it('se aplica igual en testConnection() y query(), no solo en getSystemResource()', async () => {
      await transport.testConnection(makeTarget({ port: 443, useHttps: true }));
      expect(lastConstructorOpts()).toMatchObject({ port: 8729, tls: true });

      await transport.query(makeTarget({ port: 443, useHttps: true }), '/ip/address');
      expect(lastConstructorOpts()).toMatchObject({ port: 8729, tls: true });
    });
  });

  it('getSystemResource: parsea métricas reales y siempre cierra la conexión', async () => {
    const metrics = await transport.getSystemResource(makeTarget());
    expect(metrics.version).toBe('7.23.7');
    expect(mockClose).toHaveBeenCalledTimes(1);
  });

  it('getSystemResource: cierra la conexión incluso si falla', async () => {
    mockConnect.mockRejectedValue(new Error('Timed out after 5 seconds'));
    await expect(transport.getSystemResource(makeTarget())).rejects.toThrow();
    expect(mockClose).toHaveBeenCalledTimes(1);
  });

  it('testConnection: en fallo, clasifica el error en vez de relanzarlo', async () => {
    mockConnect.mockRejectedValue(new Error('Timed out after 5 seconds'));
    const result = await transport.testConnection(makeTarget());
    expect(result.success).toBe(false);
    expect(result.errorCode).toBeDefined();
  });
});
