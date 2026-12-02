/**
 * ARCHIVO: src/modules/network/routeros/node-routeros-empty-reply.patch.ts
 * CAPA: Infraestructura (Red / RouterOS)
 *
 * node-routeros@1.6.8 solo reconoce las respuestas '!re', '!done' y '!trap'
 * del protocolo binario de RouterOS (puerto 8728/8729). Cuando el router
 * responde '!empty' -- una respuesta legítima que algunos comandos "print"
 * usan quando no hay resultados -- Channel.onUnknown() lanza una excepción
 * SÍNCRONA dentro de un callback del socket (Channel.processPacket, llamado
 * desde Receiver), fuera de cualquier try/catch de nuestro código: eso tumba
 * el proceso completo del backend (visible en producción como un 502 del
 * proxy, ya que el proceso muere a mitad de la respuesta).
 *
 * Este parche hace que '!empty' se trate igual que '!done' con datos vacíos
 * (resuelve el canal normalmente) en vez de lanzar. Debe importarse una sola
 * vez, antes de que se abra cualquier conexión RouterOS -- ver main.ts.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Channel, RosException } = require('node-routeros');

const PATCH_MARKER = '__sumtechEmptyReplyPatch';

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

export {};
