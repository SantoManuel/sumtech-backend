import { Logger } from '@nestjs/common';
import { applyTr069ManagementWithSession, updateTr069AcsUrlWithSession } from './zte-c320-tr069';
import { buildTr069Plan, parseTr069State, validateTr069Input } from './zte-c320-tr069-state';
import { tr069Input, tr069Snapshot, tr069Session } from './__fixtures__/tr069-state.fixture';

describe('TR069 observed provisioning', () => {
  const logger = { warn: jest.fn(), log: jest.fn() } as unknown as Logger;
  const delay = jest.fn().mockResolvedValue(undefined);
  const iface = 'gpon-onu_1/2/15:1';
  beforeEach(() => jest.clearAllMocks());
  it('applies, reads back and saves without reboot or global DHCP', async () => {
    const session = tr069Session();
    const result = await applyTr069ManagementWithSession(session, tr069Input, logger, delay);
    expect(result).toMatchObject({ ok: true, status: 'applied_unverified', configurationStatus: 'confirmed', persistenceStatus: 'confirmed', rebootCount: 0 });
    expect(result.evidence.ip.status).toBe('confirmed');
    expect(result.evidence.acs.status).toBe('unknown');
    expect(session.rebootOnu).not.toHaveBeenCalled();
    expect(session.executeCommand).not.toHaveBeenCalledWith(expect.stringMatching(/^(?:reboot\b|(?:no )?ip dhcp snooping\b|no service-port 1\b)/), expect.anything());
  });
  // "write" y "configure terminal" se mandan dos veces en el flujo completo
  // (capa de transporte y, si esta no rechaza nada, de nuevo en el bloque
  // OMCI) -- aquí solo interesa la PRIMERA vez que cada uno aparece, que es
  // en la capa de transporte (ensureTr069TransportWithSession corre antes
  // del bloque OMCI), así que un rechazo ahí siempre es fatal (hardFail).
  it.each([
    // Capa de transporte (ensureTr069TransportWithSession): un rechazo aquí
    // SIEMPRE es fatal -- no hay reintento humano/compensación posible, el
    // canal de gestión no quedaría operativo.
    { cmd: 'configure terminal', hardFail: true },
    { cmd: 'interface gpon-onu_1/2/15:1', hardFail: true },
    { cmd: 'tcont 2 profile SMARTOLT-VOIPMNG-10M', hardFail: true },
    { cmd: 'gemport 2 tcont 2', hardFail: true },
    { cmd: 'service-port 2 vport 2 user-vlan 50 vlan 50', hardFail: true },
    { cmd: 'write', hardFail: true },
    // Bloque OMCI (applyTr069ManagementWithSession, generateTr069ManagementScript):
    // un rechazo aquí es MEJOR ESFUERZO por decisión de negocio explícita
    // (commit 9727978, 2026-11-05: distintos modelos de ONT rechazan comandos
    // opcionales de este bloque sin que eso implique que el canal de gestión
    // completo falló) -- se reporta como warning, el resultado sigue ok:true.
    { cmd: 'pon-onu-mng gpon-onu_1/2/15:1', hardFail: false },
    { cmd: 'tr069-mgmt 1 acs ' + tr069Input.tr069Url, hardFail: false },
  ])('reports rejection of $cmd ($hardFail ? "fatal" : "best-effort")', async ({ cmd: reject, hardFail }) => {
    const session = tr069Session({ reject });
    const result = await applyTr069ManagementWithSession(session, tr069Input, logger, delay);
    expect(session.rebootOnu).not.toHaveBeenCalled();
    if (hardFail) {
      expect(result.ok).toBe(false);
      expect(result.error).toContain('rechazó');
    } else {
      expect(result.ok).toBe(true);
      expect(result.warning).toContain('rechazó');
    }
    // El glitch de pacing "%Error 20200" (confirmado en vivo, ver
    // getTr069PacingDelay) se reintenta UNA sola vez -- 2 llamadas totales,
    // nunca más (eso sería un reintento ciego indefinido).
    expect(session.executeCommand.mock.calls.filter(([cmd]) => cmd === reject)).toHaveLength(2);
  });
  // NOTA (2026-12-03): "unknown readback never reports applied configuration"
  // y "does not mutate when the initial snapshot is empty/incomplete/belongs
  // to another ONU" se eliminaron de aquí -- probaban el mecanismo de "show
  // running-config" de chasis completo (vía `before`/`after` del fixture),
  // eliminado deliberadamente en el commit 9727978 (2026-11-05) por bloquear
  // el plano de control de la OLT real. Desde entonces ambos fixtures no
  // tienen NINGÚN efecto sobre applyTr069ManagementWithSession (que ya no
  // llama a "show running-config" a secas), así que ambas pruebas pasaban
  // ejecutando en silencio el camino feliz normal mientras afirmaban un
  // resultado de fallo que nunca ocurría -- quedaban verdes por una razón
  // distinta a la que describían. La verificación equivalente hoy es
  // acotada por interfaz (isTr069TransportAlreadyApplied/
  // isTr069ManagementAlreadyApplied) y la evidencia OMCI/IP post-aplicación
  // (ver "empty OMCI evidence..." debajo); no existe un lector de chasis
  // completo que reemplazar.
  it('empty OMCI evidence is visible as evidence.omci.status="unknown" (not as a warning, best-effort)', async () => {
    const result = await applyTr069ManagementWithSession(tr069Session({ detail: '', host: '' }), tr069Input, logger, delay);
    // La verificación de "Config state" es MEJOR ESFUERZO -- mismo criterio
    // que el resto del bloque OMCI (confirmado extensamente en
    // zte-c320.driver.spec.ts, ej. "no tumba el resultado si 'show gpon onu
    // detail-info' falla al verificar"): una lectura vacía/sin formato no
    // genera result.warning, solo queda visible de forma estructurada en
    // evidence.omci.status. Este test en una versión anterior esperaba un
    // warning textual aquí -- corregido (2026-12-03) para no contradecir el
    // diseño ya confirmado en vivo en el otro archivo.
    expect(result.status).toBe('applied_unverified'); expect(result.evidence.omci.status).toBe('unknown'); expect(result.warning).toBeUndefined();
  });
  it('migration deletes VLAN 46 rather than VLAN 50 and leaves Internet alone', () => {
    const plan = buildTr069Plan(tr069Input, parseTr069State(tr069Snapshot(46), iface, tr069Input.serialNumber));
    const commands = plan.map(s => s.command);
    expect(commands).toEqual(expect.arrayContaining(['no flow 2 pri 2 vlan 46', 'no vlan-filter iphost 2 pri 2 vlan 46', 'no tr069-mgmt 1 tag pri 2 vlan 46', 'service-port 2 vport 2 user-vlan 50 vlan 50']));
    expect(commands).not.toContain('no flow 2 pri 2 vlan 50');
    expect(commands.some(cmd => /(?:service-port|gemport|tcont|iphost) 1\b/.test(cmd))).toBe(false);
    expect(plan.find(s => s.command === 'no service-port 2')?.undo).toEqual(['service-port 2 vport 2 user-vlan 46 vlan 46']);
  });
  it('an equivalent configuration produces no mutations', () => {
    expect(buildTr069Plan(tr069Input, parseTr069State(tr069Snapshot(50), iface))).toEqual([]);
  });
  it('a transport channel with no management ownership evidence is not adopted', () => {
    const state = parseTr069State(tr069Snapshot(46), iface);
    state.management = [];
    expect(() => buildTr069Plan(tr069Input, state)).toThrow('acreditar');
  });
  it('resource 2 owned by another service fails preflight', () => {
    expect(() => buildTr069Plan(tr069Input, parseTr069State(tr069Snapshot(46).replace('gemport 2 tcont 2', 'gemport 2 tcont 1'), iface))).toThrow('otro servicio');
  });
  it('an indeterminate command stops all mutations and sanitizes the error', async () => {
    const session = tr069Session({ failIo: 'gemport 2 tcont 2' });
    const result = await applyTr069ManagementWithSession(session, { ...tr069Input, tr069AcsUsername: 'user', tr069AcsPassword: 'PRIVATE-ACS' }, logger, delay);
    // Un error de I/O (ej. timeout de Telnet, no un simple rechazo de la
    // OLT) propaga como falla dura -- 'partial' ya no existe como status
    // desde la reconstrucción de este flujo (commit 053ee8f, 2026-11-04);
    // el equivalente actual es 'failed', que comunica el corte sin ambigüedad.
    expect(result.status).toBe('failed'); expect(JSON.stringify(result)).not.toContain('PRIVATE-ACS');
    expect(session.executeCommand).not.toHaveBeenCalledWith('write', expect.anything());
  });
  it('ACS-only changes no transport and follows the same readback/save policy', async () => {
    const session = tr069Session({ before: tr069Snapshot(50, 'http://old.example.test/'), after: tr069Snapshot(50) });
    const result = await updateTr069AcsUrlWithSession(session, tr069Input, logger, delay);
    expect(result.ok).toBe(true);
    expect(session.executeCommand).not.toHaveBeenCalledWith(expect.stringMatching(/^(?:no )?(?:tcont|gemport|service-port|flow|vlan-filter)/), expect.anything());
    expect(session.rebootOnu).not.toHaveBeenCalled();
  });
  it.each([{ tr069Vlan: 5000 }, { tr069Url: 'http://acs/\nreboot' }, { tr069AcsUsername: 'user' }])('rejects unsafe or incomplete input %j', change => {
    expect(() => validateTr069Input({ ...tr069Input, ...change })).toThrow();
  });
});
