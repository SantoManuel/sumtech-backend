import './node-routeros-resilience.patch';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Channel, Receiver, RosException } = require('node-routeros');

/** Conector mínimo: Channel solo necesita poder "escribir" y "dejar de leer" sin un socket real. */
function makeFakeConnector() {
  return {
    read: jest.fn(),
    write: jest.fn(),
    stopRead: jest.fn(),
  };
}

describe('node-routeros-resilience.patch — Channel.onUnknown ("!empty")', () => {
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

describe('node-routeros-resilience.patch — Receiver.sendTagData (tag huérfano)', () => {
  it('no lanza si llega un paquete para un tag ya cerrado/desregistrado (lo descarta en vez de tumbar el proceso)', () => {
    const receiver = new Receiver({} as any);
    expect(() => (receiver as any).sendTagData('tag-tardio-sin-dueno')).not.toThrow();
  });

  it('sigue entregando el paquete con normalidad si el tag SÍ está registrado (no regresiona el caso feliz)', () => {
    const receiver = new Receiver({} as any);
    const callback = jest.fn();
    receiver.read('tag-1', callback);
    (receiver as any).currentPacket = ['!done'];

    (receiver as any).sendTagData('tag-1');

    expect(callback).toHaveBeenCalledWith(['!done']);
  });

  it('limpia el estado (currentPacket) tanto si el tag existe como si no', () => {
    const receiver = new Receiver({} as any);
    (receiver as any).currentPacket = ['!done'];
    (receiver as any).sendTagData('tag-huerfano');
    expect((receiver as any).currentPacket).toEqual([]);
  });
});

describe('node-routeros-resilience.patch — red de seguridad uncaughtException', () => {
  it('una RosException no controlada se registra y NO tumba el proceso', () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    process.emit('uncaughtException', new RosException('ALGUN_ERROR_NUEVO_DE_NODE_ROUTEROS'));

    expect(exitSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Excepción no controlada de RouterOS ignorada'),
      expect.anything(),
    );

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('una excepción que NO es de node-routeros sigue el comportamiento por defecto (log + process.exit(1))', () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    process.emit('uncaughtException', new TypeError('bug real nuestro, no de node-routeros'));

    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
