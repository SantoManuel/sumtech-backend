/**
 * ARCHIVO: src/modules/network/routeros/node-routeros-resilience.patch.ts
 * CAPA: Infraestructura (Red / RouterOS)
 *
 * node-routeros@1.6.8 (protocolo binario RouterOS, puerto 8728/8729) tiene
 * varios puntos donde una respuesta legítima -- pero no prevista por la
 * librería -- del router se convierte en una excepción SÍNCRONA lanzada
 * dentro de un callback del socket (evento 'data'), fuera de cualquier
 * try/catch nuestro. Una excepción no controlada ahí tumba el proceso
 * completo del backend (visto en producción como 502 del proxy + caída
 * simultánea de WebSocket/notificaciones, ya que se va todo el proceso, no
 * solo la petición en curso).
 *
 * Van apareciendo una por una en producción porque solo se disparan con
 * ciertas respuestas reales del router (vacías, tardías, etc.) que no
 * salen en pruebas de escritorio. Esto cubre las conocidas hasta ahora
 * con el comportamiento correcto para cada caso, y además deja una red de
 * seguridad de último recurso para cualquier otra excepción de
 * node-routeros (RosException) que se nos haya escapado -- sin enmascarar
 * bugs de OTRO origen, que sí deben tumbar el proceso como siempre.
 *
 * Debe importarse una sola vez, antes de que cualquier módulo abra una
 * conexión RouterOS real -- ver main.ts.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Channel, Receiver, RosException } = require('node-routeros');

const PATCH_MARKER = '__sumtechPatched';

// 1) Channel.onUnknown: RouterOS puede responder '!empty' en comandos
//    "print" sin resultados -- una respuesta legítima que node-routeros no
//    reconoce (solo espera '!re'/'!done'/'!trap'). Se trata igual que
//    '!done' con datos vacíos en vez de lanzar.
if (!Channel.prototype.onUnknown[PATCH_MARKER]) {
  const patchedOnUnknown = function (this: any, reply: string) {
    if (reply === '!empty') {
      if (!this.trapped) {
        this.emit('done', this.data);
      }
      return;
    }
    throw new RosException('UNKNOWNREPLY', { reply });
  };
  (patchedOnUnknown as any)[PATCH_MARKER] = true;
  Channel.prototype.onUnknown = patchedOnUnknown;
}

// 2) Receiver.sendTagData: si llega un paquete tardío para un tag que el
//    Channel ya cerró (p. ej. el router manda una línea de más después del
//    '!done' que ya resolvimos), no hay nadie escuchando ese tag -- no es un
//    error del cliente, es un paquete huérfano que se puede descartar con
//    seguridad en vez de tumbar el proceso.
if (!Receiver.prototype.sendTagData[PATCH_MARKER]) {
  const patchedSendTagData = function (this: any, currentTag: string) {
    const tag = this.tags.get(currentTag);
    if (tag) {
      tag.callback(this.currentPacket);
    }
    this.cleanUp();
  };
  (patchedSendTagData as any)[PATCH_MARKER] = true;
  Receiver.prototype.sendTagData = patchedSendTagData;
}

// 3) Red de seguridad de último recurso: cualquier OTRA RosException de
//    node-routeros que se nos haya escapado (p. ej. un reply que
//    construyamos mañana y todavía no conocemos) se registra en vez de
//    tumbar el proceso. Cualquier excepción que NO sea de node-routeros
//    sigue el comportamiento por defecto de Node (log + salir) -- esto NO
//    enmascara bugs nuestros, solo los de esta librería específica.
if (!(process as any)[`${PATCH_MARKER}UncaughtHandler`]) {
  (process as any)[`${PATCH_MARKER}UncaughtHandler`] = true;
  process.on('uncaughtException', (err: any) => {
    if (err instanceof RosException) {
      // eslint-disable-next-line no-console
      console.error(
        `[node-routeros] Excepción no controlada de RouterOS ignorada (no se interrumpe el proceso): ${err.message}`,
        err.stack,
      );
      return;
    }
    // eslint-disable-next-line no-console
    console.error('Uncaught Exception (fatal):', err);
    process.exit(1);
  });
}

export {};
