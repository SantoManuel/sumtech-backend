import './node-routeros-empty-reply.patch';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Channel } = require('node-routeros');

/** Conector mínimo: Channel solo necesita poder "escribir" y "dejar de leer" sin un socket real. */
function makeFakeConnector() {
  return {
    read: jest.fn(),
    write: jest.fn(),
    stopRead: jest.fn(),
  };
}

describe('node-routeros-empty-reply.patch', () => {
  it('resuelve el canal (en vez de lanzar) cuando el router responde "!empty"', async () => {
    const channel = new Channel(makeFakeConnector());

    const result = channel.write(['/ppp/profile/print']);
    // Simula la respuesta real del socket: RouterOS devolvió "!empty" (sin resultados).
    (channel as any).processPacket(['!empty']);

    await expect(result).resolves.toEqual([]);
  });

  it('sigue lanzando RosException para una respuesta realmente desconocida (no regresiona el comportamiento original)', () => {
    const channel = new Channel(makeFakeConnector());
    channel.write(['/ppp/profile/print']);

    expect(() => (channel as any).processPacket(['!bogus-reply-type'])).toThrow(/unknown reply/i);
  });

  it('"!done" normal sigue resolviendo con los datos acumulados (no regresiona el caso feliz)', async () => {
    const channel = new Channel(makeFakeConnector());
    const result = channel.write(['/ppp/profile/print']);

    (channel as any).processPacket(['!re', '=name=default']);
    (channel as any).processPacket(['!done']);

    await expect(result).resolves.toEqual([{ name: 'default' }]);
  });
});
