import { ZteC320Driver, ZteTelnetSession, REBOOT_ONU_SENTINEL } from './zte-c320.driver';
import { verifyOnuTypeProfileWithSession } from './zte-c320-profiles';
import { ZteSessionLike } from './zte-telnet-session';
import { Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';

describe('ZteC320Driver', () => {
  let driver: ZteC320Driver;

  beforeEach(() => {
    driver = new ZteC320Driver();
    jest.spyOn<any, any>(driver, 'delay').mockResolvedValue(undefined);
  });

  it('aborts Bridge authorization when a primary LAN VLAN command is rejected', async () => {
    const executeCommand = jest.fn(async (cmd: string) => cmd.startsWith('vlan port eth_0/') ? '%Error 20202: Invalid input' : 'TEST OLT#');
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({ connectAndLogin: jest.fn(), executeCommand, close: jest.fn() });
    const result = await driver.authorizeOnu({ host: '192.0.2.1', port: 23, username: 'test', password: 'test' }, {
      ponInterface: 'gpon-olt_1/1/1', onuId: 1, modelTypeName: 'TEST', serialNumber: 'TEST00000001',
      serviceVlan: 400, managementMethod: 'OMCI', operationMode: 'BRIDGE', ethPorts: 1,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('vlan port eth_0/1');
    const rejectedAt = executeCommand.mock.calls.findIndex(([cmd]) => cmd.startsWith('vlan port eth_0/'));
    expect(executeCommand.mock.calls.slice(rejectedAt + 1).some(([cmd]) => cmd === 'write')).toBe(false);
  });

  it('debe estar definido', () => {
    expect(driver).toBeDefined();
  });

  describe('comprobación física antes de autorización', () => {
    const params = { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' };
    const config = { ponInterface: 'gpon-olt_1/2/1', onuId: 1, modelTypeName: 'ZTE-F660', serialNumber: 'HWTC5F4A209A', serviceVlan: 200, managementMethod: 'OMCI' as const, operationMode: 'ROUTER' as const };
    const fixture = fs.readFileSync(path.join(__dirname, '../../../../test/fixtures/zte-c320/show_gpon_onu_baseinfo.txt'), 'utf8');

    it.each([
      ['otro serial', fixture.replace('HWTC5F4A209A', 'HWTC00000000')],
    ])('bloquea %s sin ejecutar comandos de configuración', async (_case, output) => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) =>
        Promise.resolve(cmd.startsWith('show gpon onu by sn') ? '' : output));
      const close = jest.fn();
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({ connectAndLogin: jest.fn(), executeCommand, close });
      const result = await driver.authorizeOnu(params, config);
      expect(result.ok).toBe(false);
      // +1 vs. antes: ahora hay una verificación previa de "¿este serial ya
      // está autorizado en otro lado?" (show gpon onu by sn) antes de la
      // comprobación de ocupación del slot destino.
      expect(executeCommand).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalled();
    });

    it.each([
      ['respuesta vacía', ''],
      ['error CLI', '%Error 20202: Invalid input'],
      ['fila incompleta', 'gpon-onu_1/2/1:1 ZTE-F660 sn'],
      ['fila duplicada', fixture + '\ngpon-onu_1/2/1:1 ZTE-F660 sn SN:HWTC5F4A209A ready'],
      ['otra interfaz', fixture.replace('gpon-onu_1/2/1:1', 'gpon-onu_1/2/10:1')],
    ])('trata %s como ocupación desconocida y continúa', async (_case, output) => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => Promise.resolve(
        cmd.startsWith('show gpon onu by sn') ? '' : cmd.startsWith('show gpon onu baseinfo') ? output : '%Error 20202: Invalid input',
      ));
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({ connectAndLogin: jest.fn(), executeCommand, close: jest.fn() });
      await driver.authorizeOnu(params, config);
      expect(executeCommand.mock.calls[2][0]).toContain('show onu-type');
    });

    it('acepta la identidad de la captura real y continúa con la verificación del perfil', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => Promise.resolve(
        cmd.startsWith('show gpon onu by sn') ? '' : cmd.startsWith('show gpon onu baseinfo') ? fixture : '%Error 20202: Invalid input',
      ));
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({ connectAndLogin: jest.fn(), executeCommand, close: jest.fn() });
      await driver.authorizeOnu(params, config);
      expect(executeCommand.mock.calls[2][0]).toContain('show onu-type');
    });

    it('aborta ANTES de tocar nada si el serial ya está autorizado en OTRO índice de la OLT -- bug real confirmado (HWTC25E66F9D, 2026-12-21): una migración desde SmartOLT dejó la ONU autorizada-pero-deshabilitada en otro índice, y el alta nueva colisionaba con un error confuso varios comandos después', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) =>
        Promise.resolve(cmd.startsWith('show gpon onu by sn') ? 'Search result\n-----------------\ngpon-onu_1/2/1:70' : 'OLT#'));
      const close = jest.fn();
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({ connectAndLogin: jest.fn(), executeCommand, close });

      const result = await driver.authorizeOnu(params, config); // config pide onuId: 1, no 70

      expect(result.ok).toBe(false);
      expect(result.error).toContain('gpon-onu_1/2/1:70');
      expect(result.error).toContain('gpon-onu_1/2/1:1');
      expect(executeCommand).toHaveBeenCalledTimes(1); // nunca llega a "onu <id> type ... sn ..."
      expect(close).toHaveBeenCalled();
    });

    it('continúa normalmente si el serial ya existe pero EN EL MISMO índice solicitado (reautorización legítima)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => Promise.resolve(
        cmd.startsWith('show gpon onu by sn') ? 'Search result\n-----------------\ngpon-onu_1/2/1:1'
          : cmd.startsWith('show gpon onu baseinfo') ? fixture : '%Error 20202: Invalid input',
      ));
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({ connectAndLogin: jest.fn(), executeCommand, close: jest.fn() });
      await driver.authorizeOnu(params, config); // config pide onuId: 1, igual al reportado
      expect(executeCommand.mock.calls[2][0]).toContain('show onu-type');
    });
  });

  it('devuelve ok:false con mensaje legible si el host OLT no es alcanzable', async () => {
    const result = await driver.testConnection({
      host: '192.0.2.1', // Test net ip no alcanzable
      port: 23,
      username: 'admin',
      password: 'wrong',
      timeoutMs: 300,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();
  });

  it('genera correctamente los comandos CLI de autorización y provisión, incluido TODO el bloque TR-069/ACS en la misma sesión atómica (canal de internet + canal de gestión) -- CONFIRMADO EN VIVO (2026-10-24, ONU CMDCDD4D131E) que dividir esto en 2 sesiones Telnet separadas dejaba gemport 2 sin existir cuando pon-onu-mng intentaba enlazar "flow 2" a él, causa raíz real de que la ONU no obtuviera IP de gestión ni contactara GenieACS', () => {
    const commands = driver.generateAuthorizationScript({
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 5,
      modelTypeName: 'ZTE-F660',
      serialNumber: 'ZTEGC0123456',
      clientName: 'CLI-001-JuanPerez',
      description: 'zone_Tabara Abajo_lat_18.65_long_-71.03_authd_20261020',
      serviceVlan: 200,
      tr069Vlan: 46,
      tr069Url: 'http://10.46.0.1:7547/',
      tcontProfile: 'UP-50M',
      managementMethod: 'TR069',
      operationMode: 'ROUTER',
    });

    expect(commands).toContain('configure terminal');
    expect(commands).toContain('interface gpon-olt_1/1/1');
    // "no onu 5" ANTES de crearla -- confirmado en vivo (2026-10-23) que
    // autorizar sobre un registro parcial/corrupto de un intento anterior
    // causaba rechazos intermitentes o un bloque OMCI incompleto sin ningún
    // error visible. Debe ir justo antes de "onu <id> type ... sn ...".
    const noOnuIdx = commands.indexOf('no onu 5');
    const createOnuIdx = commands.indexOf('onu 5 type ZTE-F660 sn ZTEGC0123456');
    expect(noOnuIdx).toBeGreaterThanOrEqual(0);
    expect(createOnuIdx).toBeGreaterThan(noOnuIdx);
    expect(commands).toContain('onu 5 type ZTE-F660 sn ZTEGC0123456');
    // La sub-interfaz lógica de la ONU usa el prefijo "gpon-onu_", DISTINTO
    // del puerto físico "gpon-olt_" -- bug real confirmado en vivo contra
    // OLT_Tabara_Abajo (2026-10-20), ver toOnuInterfaceName().
    expect(commands).toContain('interface gpon-onu_1/1/1:5');
    expect(commands).toContain('name CLI-001-JuanPerez');
    // "description" se sanea igual que "name" (espacios -> "_") por el mismo
    // patrón de bug real ya documentado para "onu-type ... description".
    expect(commands).toContain('description zone_Tabara_Abajo_lat_18.65_long_-71.03_authd_20261020');
    const nameIdx = commands.indexOf('name CLI-001-JuanPerez');
    expect(commands[nameIdx + 1]).toBe('description zone_Tabara_Abajo_lat_18.65_long_-71.03_authd_20261020');
    expect(commands).toContain('tcont 1 profile UP-50M');
    expect(commands).toContain('gemport 1 tcont 1');
    // CONFIRMADO EN VIVO contra OLT_Tabara_Abajo (2026-10-24, ONU
    // CMDCDD4D131E): techo genérico de GEM port del canal de Internet, mismo
    // patrón que "gemport 2 traffic-limit downstream SMARTOLT-VOIPMNG-10M"
    // del canal de gestión -- faltaba su equivalente acá.
    expect(commands).toContain('gemport 1 traffic-limit downstream SMARTOLT-1G-DOWN');
    // CONFIRMADO EN VIVO (2026-10-30, ONU CMDCDD4D131E): "no service-port <N>"
    // ANTES de crearlo -- sin esto, reautorizar con una VLAN distinta dejaba
    // el service-port apuntando a la VLAN VIEJA mientras el cableado OMCI ya
    // usaba la nueva, un desajuste silencioso entre capas.
    const noServicePort1Idx = commands.indexOf('no service-port 1');
    const createServicePort1Idx = commands.indexOf('service-port 1 vport 1 user-vlan 200 vlan 200');
    expect(noServicePort1Idx).toBeGreaterThanOrEqual(0);
    expect(createServicePort1Idx).toBeGreaterThan(noServicePort1Idx);
    expect(commands).toContain('write');

    // Cableado OMCI del canal de INTERNET -- tomado de un running-config real
    // y FUNCIONANDO de otra ONU en la misma OLT (M0761/HWTCDE64BA7C,
    // 2026-10-22): antes el gemport 1 (internet) solo existía a nivel OLT
    // (tcont/gemport/service-port), sin ningún puente OMCI hacia un iphost --
    // espejo exacto de lo que ya se hacía para el canal de gestión.
    expect(commands).toContain('pon-onu-mng gpon-onu_1/1/1:5');
    // BUG REAL CONFIRMADO EN VIVO (2026-11-03, ONU CMDCDD4D131E): "flow 1
    // switch switch_0/1" -- que sí se mandaba antes -- es justo lo que
    // SmartOLT (referencia funcionando) NO manda; con ese comando de más la
    // ONU no levantaba IP en el canal de servicio.
    expect(commands).toContain('flow 1 switch switch_0/1');
    expect(commands).toContain('flow mode 1 tag-filter vlan-filter untag-filter discard');
    expect(commands).toContain('flow 1 pri 0 vlan 200');
    expect(commands).toContain('gemport 1 flow 1');
    expect(commands).toContain('switchport-bind switch_0/1 iphost 1');
    // CONFIRMADO EN VIVO contra SmartOLT (2026-11-01):
    // ip-host 1 (tráfico de usuario) NO lleva dhcp-enable, solo se cablea su vlan-filter.
    expect(commands).not.toContain('ip-host 1 dhcp-enable enable ping-response enable traceroute-response enable');
    expect(commands).toContain('vlan-filter-mode iphost 1 tag-filter vlan-filter untag-filter discard');
    expect(commands).toContain('vlan-filter iphost 1 pri 0 vlan 200');

    // Canal de gestión TR-069 (tcont 2 / gemport 2 / service-port 2) -- va
    // junto al canal de internet en la MISMA interfaz "interface gpon-onu_X:Y"
    // y la MISMA llamada a "pon-onu-mng", no en una sesión separada.
    expect(commands).toContain('tcont 2 profile SMARTOLT-VOIPMNG-10M');
    expect(commands).toContain('gemport 2 tcont 2');
    expect(commands).toContain('gemport 2 traffic-limit downstream SMARTOLT-VOIPMNG-10M');
    const noServicePort2Idx = commands.indexOf('no service-port 2');
    const createServicePort2Idx = commands.indexOf('service-port 2 vport 2 user-vlan 46 vlan 46');
    expect(noServicePort2Idx).toBeGreaterThanOrEqual(0);
    expect(createServicePort2Idx).toBeGreaterThan(noServicePort2Idx);
    // NO se usa "switchport mode hybrid vport N" -- ese comando no aparece en
    // la sesión real que funcionó y puede causar rechazo en este firmware.
    expect(commands.some((c) => c.includes('switchport mode hybrid'))).toBe(false);

    // Cableado OMCI del canal de gestión -- mismo bloque pon-onu-mng que el
    // canal de internet (flow 1/iphost 1 verificados arriba).
    expect(commands).not.toContain('voip protocol sip');
    // Mismo fix que el canal 1 (ver arriba): "flow 2 switch switch_0/1" ya
    // no se manda.
    expect(commands).toContain('flow 2 switch switch_0/1');
    expect(commands).toContain('flow mode 2 tag-filter vlan-filter untag-filter discard');
    expect(commands).toContain('flow 2 pri 2 vlan 46');
    // "no flow 2 pri 2 vlan 46"/"no vlan-filter iphost 2 pri 2 vlan 46" ANTES
    // de asignarlos -- mismo criterio que "no service-port 2": valor de VLAN
    // embebido, mismo riesgo (no verificado) que el bug real de service-port.
    expect(commands.indexOf('no flow 2 pri 2 vlan 46')).toBeLessThan(commands.indexOf('flow 2 pri 2 vlan 46'));
    expect(commands).toContain('gemport 2 flow 2');
    expect(commands).toContain('switchport-bind switch_0/1 iphost 2');
    expect(commands).toContain('switchport-bind switch_0/1 veip 1');
    expect(commands).toContain('ip-host 2 dhcp-enable enable ping-response enable traceroute-response enable');
    expect(commands).toContain('vlan-filter-mode iphost 2 tag-filter vlan-filter untag-filter discard');
    expect(commands).toContain('vlan-filter iphost 2 pri 2 vlan 46');
    expect(commands.indexOf('no vlan-filter iphost 2 pri 2 vlan 46')).toBeLessThan(
      commands.indexOf('vlan-filter iphost 2 pri 2 vlan 46'),
    );
    // CONFIRMADO EN VIVO SmartOLT (2026-11-01): veip 1 port udp 1232 host 2 es necesario para
    // que la HG8546M enrute el DHCP de gestión hacia iphost 2.
    expect(commands).toContain('veip 1 port udp 1232 host 2');

    // CONFIRMADO EN VIVO contra SmartOLT (2026-11-01): solo ip-host 2 tiene dhcp-enable
    const ipHost2Idx = commands.indexOf('ip-host 2 dhcp-enable enable ping-response enable traceroute-response enable');
    const vlanFilterModeIphost1Idx = commands.indexOf('vlan-filter-mode iphost 1 tag-filter vlan-filter untag-filter discard');
    const vlanFilterIphost1Idx = commands.indexOf('vlan-filter iphost 1 pri 0 vlan 200');
    const vlanFilterModeIphost2Idx = commands.indexOf('vlan-filter-mode iphost 2 tag-filter vlan-filter untag-filter discard');
    const vlanFilterIphost2Idx = commands.indexOf('vlan-filter iphost 2 pri 2 vlan 46');
    expect(ipHost2Idx).toBeLessThan(vlanFilterModeIphost1Idx);
    expect(vlanFilterModeIphost1Idx).toBeLessThan(vlanFilterIphost1Idx);
    expect(vlanFilterIphost1Idx).toBeLessThan(vlanFilterModeIphost2Idx);
    expect(vlanFilterModeIphost2Idx).toBeLessThan(vlanFilterIphost2Idx);

    // Bloque TR-069/ACS -- ahora en la misma sesión atómica, tratado como
    // mejor esfuerzo por authorizeOnu() (ver inTr069Block ahí).
    expect(commands).toContain('tr069-mgmt 1 state unlock');
    // Sin tr069AcsUsername/Password en este config, "validate" se omite.
    expect(commands).toContain('tr069-mgmt 1 acs http://10.46.0.1:7547/');
    expect(commands).toContain('tr069-mgmt 1 tag pri 2 vlan 46');
    expect(commands.indexOf('no tr069-mgmt 1 tag pri 2 vlan 46')).toBeLessThan(
      commands.indexOf('tr069-mgmt 1 tag pri 2 vlan 46'),
    );
    expect(commands).toContain('security-mgmt 998 state enable mode forward ingress-type lan protocol web https');
    expect(commands).toContain('security-mgmt 999 state enable ingress-type lan protocol tr069');

    // El reinicio OMCI sigue siendo exclusivo de generateTr069ManagementScript
    // (Etapa 2, reintentable) -- authorizeOnu() nunca reinicia el ONT.
    expect(commands).not.toContain(REBOOT_ONU_SENTINEL);

    expect(commands.slice(-3)).toEqual(['exit', 'exit', 'write']);
  });

  describe('generateAuthorizationScript: delegacion DHCP condicionada por capacidad OMCI', () => {
    const baseConfig = {
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 5,
      modelTypeName: 'HUAWEY-BT546XG-TR069',
      serialNumber: 'ECOM0F91DF9B',
      serviceVlan: 200,
      tr069Vlan: 46,
      tr069Url: 'http://10.46.0.1:7547/',
      tcontProfile: 'UP-50M',
      managementMethod: 'TR069' as const,
      operationMode: 'ROUTER' as const,
      ethPorts: 4,
    };

    it('omite siempre las líneas "dhcp-ip ethuni ... from-onu" para evitar rechazos OMCI ("%Code 63993 : unknown ME")', () => {
      const commandsWithTrue = driver.generateAuthorizationScript({
        ...baseConfig,
        ethuniDhcpDelegationSupported: true,
      });
      expect(commandsWithTrue.filter((c) => c.includes('dhcp-ip ethuni'))).toEqual([1, 2, 3, 4].map(p => `dhcp-ip ethuni eth_0/${p} from-onu`));
      expect(commandsWithTrue).toContain('veip 1 port udp 1232 host 2');
      expect(commandsWithTrue).toContain('tr069-mgmt 1 state unlock');

      const commandsWithFalse = driver.generateAuthorizationScript({
        ...baseConfig,
        ethuniDhcpDelegationSupported: false,
      });
      expect(commandsWithFalse.some((c) => c.includes('dhcp-ip ethuni'))).toBe(false);

      const commandsDefault = driver.generateAuthorizationScript(baseConfig);
      expect(commandsDefault.some((c) => c.includes('dhcp-ip ethuni'))).toBe(false);
    });
  });

  describe('generateAuthorizationScript: "security-mgmt ..." según soporte OMCI del modelo (net.onu_types.supports_security_mgmt)', () => {
    const baseConfig = {
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 5,
      modelTypeName: 'HUAWEY-BT546XG-TR069',
      serialNumber: 'ECOM0F91DF9B',
      serviceVlan: 200,
      tr069Vlan: 46,
      tr069Url: 'http://10.46.0.1:7547/',
      tcontProfile: 'UP-50M',
      managementMethod: 'TR069' as const,
      operationMode: 'ROUTER' as const,
      ethPorts: 4,
    };

    it('securityMgmtSupported: false -- omite las 3 líneas "security-mgmt ..." (modelo que las rechaza por OMCI con "%Code 63993 : unknown ME", ej. HUAWEY-BT546XG)', () => {
      const commands = driver.generateAuthorizationScript({
        ...baseConfig,
        securityMgmtSupported: false,
      });
      expect(commands.some((c) => c.includes('security-mgmt'))).toBe(false);
      // El resto del canal de gestión (incluido el registro TR-069) debe
      // seguir generándose igual -- security-mgmt no es parte de esa ruta.
      // CONFIRMADO EN VIVO SmartOLT (2026-11-01): veip 1 port udp 1232 host 2 siempre se incluye.
      expect(commands).toContain('veip 1 port udp 1232 host 2');
      expect(commands).toContain('tr069-mgmt 1 state unlock');
      expect(commands).toContain(`tr069-mgmt 1 acs ${baseConfig.tr069Url}`);
    });

    it('securityMgmtSupported: true -- genera las 3 líneas "security-mgmt ..."', () => {
      const commands = driver.generateAuthorizationScript({
        ...baseConfig,
        securityMgmtSupported: true,
      });
      expect(commands).toContain('security-mgmt 998 state enable mode forward ingress-type lan protocol web https');
      expect(commands).toContain('security-mgmt 999 state enable ingress-type lan protocol tr069');
    });

    it('securityMgmtSupported no especificado (undefined) -- default seguro, sigue generando las líneas para no alterar modelos ya confirmados en vivo (ej. HUAWEI HG8546M)', () => {
      const commands = driver.generateAuthorizationScript(baseConfig);
      expect(commands).toContain('security-mgmt 998 state enable mode forward ingress-type lan protocol web https');
    });
  });

  it('sin managementMethod TR069 (ej. ONU gestionado por OMCI puro, sin Red TR-069 asignada) NO genera el canal de gestión ni el bloque tr069-mgmt -- bug real evitado: antes esto mandaba literalmente "tr069-mgmt 1 acs undefined" a la OLT porque OnuAuthorizeModal.tsx (Etapa 1 del frontend) no recolecta tr069NetworkId', () => {
    const commands = driver.generateAuthorizationScript({
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 5,
      modelTypeName: 'ZTE-F660',
      serialNumber: 'ZTEGC0123456',
      serviceVlan: 200,
      tcontProfile: 'UP-50M',
      managementMethod: 'OMCI',
      operationMode: 'ROUTER',
      // tr069Vlan/tr069Url deliberadamente ausentes -- escenario real cuando
      // el frontend todavía no manda una Red TR-069 en Etapa 1.
    } as any);

    // El canal de internet sigue intacto.
    expect(commands).toContain('tcont 1 profile UP-50M');
    expect(commands).toContain('gemport 1 tcont 1');
    expect(commands).toContain('service-port 1 vport 1 user-vlan 200 vlan 200');
    expect(commands).toContain('flow 1 switch switch_0/1');
    expect(commands).toContain('switchport-bind switch_0/1 iphost 1');
    expect(commands).not.toContain('switchport-bind switch_0/1 veip 1');

    // Nada del canal de gestión ni del bloque TR-069/ACS.
    expect(commands.some((c) => c.includes('tcont 2'))).toBe(false);
    expect(commands.some((c) => c.includes('gemport 2'))).toBe(false);
    expect(commands.some((c) => c.includes('service-port 2'))).toBe(false);
    expect(commands.some((c) => c.includes('flow 2'))).toBe(false);
    expect(commands.some((c) => c.includes('iphost 2'))).toBe(false);
    expect(commands.some((c) => c.includes('tr069-mgmt'))).toBe(false);
    // Clave: jamás "undefined" en ningún comando generado.
    expect(commands.some((c) => c.includes('undefined'))).toBe(false);

    expect(commands.slice(-3)).toEqual(['exit', 'exit', 'write']);
  });

  it('con managementMethod TR069 pero SIN tr069Url (Red TR-069 sin acsUrl configurado) tampoco genera el canal de gestión -- misma guardia, otro disparador', () => {
    const commands = driver.generateAuthorizationScript({
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 5,
      modelTypeName: 'ZTE-F660',
      serialNumber: 'ZTEGC0123456',
      serviceVlan: 200,
      tcontProfile: 'UP-50M',
      managementMethod: 'TR069',
      operationMode: 'ROUTER',
      tr069Vlan: 46,
      // tr069Url ausente a propósito.
    } as any);

    expect(commands.some((c) => c.includes('tr069-mgmt'))).toBe(false);
    expect(commands.some((c) => c.includes('undefined'))).toBe(false);
  });

  describe('generateTr069ManagementScript (Etapa 2: RE-apuntar la ONU al ACS, reintento aislado -- asume que tcont 2/gemport 2/service-port 2 ya existen de generateAuthorizationScript, Etapa 1)', () => {
    const baseConfig = {
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 5,
      modelTypeName: 'ZTE-F660',
      serialNumber: 'ZTEGC0123456',
      serviceVlan: 200,
      tr069Vlan: 46,
      tr069Url: 'http://10.46.0.1:7547/',
      tcontProfile: 'UP-50M',
      managementMethod: 'TR069' as const,
      operationMode: 'ROUTER' as const,
    };

    it('nunca genera "tr069-mgmt 1 acs" en blanco -- falla alto y claro si falta tr069Url, en vez de mandarle a la OLT un comando inválido', () => {
      expect(() => driver.generateTr069ManagementScript({ ...baseConfig, tr069Url: undefined })).toThrow(
        /falta la URL del ACS/i,
      );
      expect(() => driver.generateTr069ManagementScript({ ...baseConfig, tr069Url: '' })).toThrow(
        /falta la URL del ACS/i,
      );
    });

    it('genera el bloque OMCI de RE-apuntado al ACS (reintento) -- ya NO crea tcont 2/gemport 2/service-port 2 (eso ahora vive en generateAuthorizationScript, Etapa 1); asume que ya existen de una autorización previa', () => {
      const commands = driver.generateTr069ManagementScript(baseConfig);

      expect(commands).toContain('configure terminal');
      expect(commands).toContain('pon-onu-mng gpon-onu_1/1/1:5');
      // Ya NO crea el segundo camino de datos GPON -- eso se movió a
      // generateAuthorizationScript() tras confirmar en vivo (2026-10-24) que
      // crearlo en una sesión Telnet separada dejaba gemport 2 sin existir
      // cuando este bloque intentaba enlazar "flow 2" a él.
      expect(commands.some((c) => c.includes('tcont 2'))).toBe(false);
      expect(commands.some((c) => c.includes('service-port 2'))).toBe(false);
      expect(commands.some((c) => c.includes('switchport mode hybrid'))).toBe(false);
      expect(commands).toContain('flow 2 switch switch_0/1');
      expect(commands).toContain('flow mode 2 tag-filter vlan-filter untag-filter discard');
      // pri 2 (no 0) -- confirmado en vivo (2026-10-22) contra las mismas dos
      // referencias reales de arriba, consistente con "tr069-mgmt 1 tag pri
      // 2 vlan ...".
      expect(commands).toContain('flow 2 pri 2 vlan 46');
      // "no flow 2 pri 2 vlan 46" ANTES de asignarlo -- mismo criterio que
      // "no service-port 2" (destruir y recrear limpio): este valor de VLAN
      // está embebido igual que "service-port ... vlan ..." (el bug real
      // confirmado en vivo, 2026-10-30), riesgo no verificado pero análogo.
      expect(commands.indexOf('no flow 2 pri 2 vlan 46')).toBeLessThan(commands.indexOf('flow 2 pri 2 vlan 46'));
      expect(commands).toContain('gemport 2 flow 2');
      expect(commands).toContain('switchport-bind switch_0/1 iphost 2');
      // CONFIRMADO EN VIVO SmartOLT (2026-11-01): veip 1 también debe vincularse --
      // la HG8546M usa veip 1 port udp 1232 host 2 para enrutar DHCP hacia iphost 2.
      expect(commands).toContain('switchport-bind switch_0/1 veip 1');
      expect(commands).not.toContain('no switchport-bind switch_0/1 veip 1');
      expect(commands).toContain('ip-host 2 dhcp-enable enable ping-response enable traceroute-response enable');
      expect(commands).toContain('vlan-filter-mode iphost 2 tag-filter vlan-filter untag-filter discard');
      expect(commands).toContain('vlan-filter iphost 2 pri 2 vlan 46');
      // "no vlan-filter iphost 2 pri 2 vlan 46" ANTES de asignarlo -- mismo
      // riesgo de valor VLAN embebido que "flow 2 pri 2 vlan 46" de arriba.
      expect(commands.indexOf('no vlan-filter iphost 2 pri 2 vlan 46')).toBeLessThan(
        commands.indexOf('vlan-filter iphost 2 pri 2 vlan 46'),
      );
      // En Etapa 2 NO se envían dhcp-ip ethuni de los puertos LAN (eso es de Etapa 1)
      expect(commands.some((c) => c.includes('dhcp-ip ethuni'))).toBe(false);
      // CONFIRMADO EN VIVO SmartOLT (2026-11-01): veip 1 port udp 1232 host 2 SÍ va en Etapa 2.
      // Sin él la ONU no envía DISCOVER en VLAN gestión.
      expect(commands).toContain('veip 1 port udp 1232 host 2');
      expect(commands.some((c) => c.includes('voip protocol sip'))).toBe(false);
      expect(commands).toContain('tr069-mgmt 1 state unlock');
      // "acs <url>" y "tag pri <n> vlan <n>" son DOS comandos separados --
      // confirmado en vivo contra OLT_Tabara_Abajo (2026-10-20) vía ayuda
      // contextual ("tr069-mgmt 1 ?"): antes se mandaban como uno solo
      // ("tr069-mgmt 1 acs <url> tag pri 2 vlan 46"), rechazado con "%Error
      // 20201: Invalid input detected ... Invalid command key word".
      // Sin tr069AcsUsername/Password en baseConfig, "validate" se omite.
      expect(commands).toContain('tr069-mgmt 1 acs http://10.46.0.1:7547/');
      // "tr069-mgmt 1 tag pri <n> vlan <n>" -- confirmado presente en los
      // running-config reales y funcionando de SmartOLT (X2251, M1382); usa
      // tr069Vlan (46 en baseConfig), nunca un valor fijo.
      expect(commands).toContain('tr069-mgmt 1 tag pri 2 vlan 46');
      // "no tr069-mgmt 1 tag pri 2 vlan 46" ANTES de asignarlo -- mismo
      // riesgo de valor VLAN embebido que "flow 2 pri 2 vlan 46"/
      // "vlan-filter iphost 2 pri 2 vlan 46" de arriba.
      expect(commands.indexOf('no tr069-mgmt 1 tag pri 2 vlan 46')).toBeLessThan(
        commands.indexOf('tr069-mgmt 1 tag pri 2 vlan 46'),
      );
      // CONFIRMADO EN VIVO SmartOLT (2026-11-01): ambas reglas 998+999 en Etapa 2
      expect(commands).toContain('security-mgmt 998 state enable mode forward ingress-type lan protocol web https');
      expect(commands).toContain('security-mgmt 999 state enable ingress-type lan protocol tr069');

      // El cableado OMCI (flow/iphost/state unlock) va ANTES de "acs" --
      // orden confirmado en vivo, cambiarlo rompería la secuencia real.
      const unlockIdx = commands.indexOf('tr069-mgmt 1 state unlock');
      const acsIdx = commands.indexOf('tr069-mgmt 1 acs http://10.46.0.1:7547/');
      expect(unlockIdx).toBeLessThan(acsIdx);

      // Cierre estándar CLI sin sentinels falsos
      expect(commands.slice(-2)).toEqual(['end', 'write']);
      expect(commands).not.toContain(REBOOT_ONU_SENTINEL);
    });

    it('agrega "validate basic username/password" solo si la Red TR-069 tiene credenciales de ACS -- confirmado en vivo (2026-10-22) en el running-config real de X2251/HWTCBC05BF9C', () => {
      const withCreds = driver.generateTr069ManagementScript({
        ...baseConfig,
        tr069AcsUsername: 'soltcpe',
        tr069AcsPassword: 'FiEpcY4srQj6',
      });
      expect(withCreds).toContain(
        'tr069-mgmt 1 acs http://10.46.0.1:7547/ validate basic username soltcpe password FiEpcY4srQj6',
      );
      expect(withCreds).not.toContain('tr069-mgmt 1 acs http://10.46.0.1:7547/');

      const withoutCreds = driver.generateTr069ManagementScript(baseConfig);
      expect(withoutCreds).toContain('tr069-mgmt 1 acs http://10.46.0.1:7547/');
    });

    it('en Etapa 2 nunca genera "dhcp-ip ethuni ... from-onu" para no competir con el cliente DHCP de ip-host 2', () => {
      const commands = driver.generateTr069ManagementScript(baseConfig);
      expect(commands.some((c) => c.includes('dhcp-ip ethuni'))).toBe(false);
      expect(commands).toContain('tr069-mgmt 1 state unlock');
      expect(commands.slice(-2)).toEqual(['end', 'write']);
    });

    it('omite "security-mgmt ..." cuando securityMgmtSupported es false -- modelos como HUAWEY-BT546XG rechazan esa ME por OMCI con "%Code 63993 : unknown ME"', () => {
      const commands = driver.generateTr069ManagementScript({
        ...baseConfig,
        securityMgmtSupported: false,
      });
      expect(commands.some((c) => c.includes('security-mgmt'))).toBe(false);
      expect(commands).toContain('tr069-mgmt 1 state unlock');
      expect(commands.slice(-2)).toEqual(['end', 'write']);
    });

    it('no especificar securityMgmtSupported (undefined) sigue generando "security-mgmt ..." -- default seguro para no alterar modelos ya confirmados en vivo (ej. HUAWEI HG8546M)', () => {
      const commands = driver.generateTr069ManagementScript(baseConfig);
      // CONFIRMADO EN VIVO SmartOLT (2026-11-01): se generan ambas reglas 998+999
      expect(commands).toContain('security-mgmt 998 state enable mode forward ingress-type lan protocol web https');
      expect(commands).toContain('security-mgmt 999 state enable ingress-type lan protocol tr069');
    });
  });

  describe('generateTr069ProfileScript (vista previa COMPLETA de Etapa 2 -- pedida explícitamente para el modal "Aplicar Perfil TR-069", igual que "Previsualizar Script CLI" ya existe en Etapa 1/OnuAuthorizeModal): capa de transporte (tcont2/gemport2/service-port2) + capa OMCI, en ese orden, cada una con su propio ciclo configure-terminal/write', () => {
    const tr069Config = {
      ponInterface: 'gpon-olt_1/2/15',
      onuId: 1,
      modelTypeName: 'HUAWEY-HG8546M',
      serialNumber: 'CMDCDD4D131E',
      serviceVlan: 400,
      tr069Url: 'http://acs.sumtech.com.do:7547',
      tr069Vlan: 46,
      managementMethod: 'TR069' as const,
      operationMode: 'ROUTER' as const,
    };

    it('concatena la capa de transporte (con "no service-port 2" antes de crearlo) y luego la capa OMCI, cada una con su propio "configure terminal"/"write"', () => {
      const commands = driver.generateTr069ProfileScript!(tr069Config);

      // Capa de transporte primero.
      const ifaceIdx = commands.indexOf('interface gpon-onu_1/2/15:1');
      const tcontIdx = commands.indexOf('tcont 2 profile SMARTOLT-VOIPMNG-10M');
      const noServicePortIdx = commands.indexOf('no service-port 2');
      const servicePortIdx = commands.indexOf('service-port 2 vport 2 user-vlan 46 vlan 46');
      expect(ifaceIdx).toBeGreaterThanOrEqual(0);
      expect(tcontIdx).toBeGreaterThan(ifaceIdx);
      expect(noServicePortIdx).toBeGreaterThan(tcontIdx);
      expect(servicePortIdx).toBeGreaterThan(noServicePortIdx);

      // Luego la capa OMCI, en una sesión aparte (otro "configure terminal").
      const pomIdx = commands.indexOf('pon-onu-mng gpon-onu_1/2/15:1');
      expect(pomIdx).toBeGreaterThan(servicePortIdx);
      expect(commands).toContain('tr069-mgmt 1 acs http://acs.sumtech.com.do:7547');

      // Exactamente dos "configure terminal" -- uno por capa, igual que las
      // dos sesiones reales que ejecuta applyTr069ManagementWithSession().
      expect(commands.filter((c) => c === 'configure terminal')).toHaveLength(2);
    });

    it('es exactamente la concatenación de generateTr069TransportScript() + generateTr069ManagementScript() -- fuente única de verdad, sin duplicar literales de comando', () => {
      const commands = driver.generateTr069ProfileScript!(tr069Config);
      const transport = [
        'configure terminal',
        'interface gpon-onu_1/2/15:1',
        'tcont 2 profile SMARTOLT-VOIPMNG-10M',
        'gemport 2 tcont 2',
        'gemport 2 traffic-limit downstream SMARTOLT-VOIPMNG-10M',
        'no service-port 2',
        'service-port 2 vport 2 user-vlan 46 vlan 46',
        'exit',
        'exit',
        'write',
      ];
      expect(commands.slice(0, transport.length)).toEqual(transport);
      expect(commands.slice(transport.length)).toEqual(driver.generateTr069ManagementScript(tr069Config));
    });
  });

  it('sin "description", no agrega esa línea -- opcional, no rompe compatibilidad con llamadas existentes', () => {
    const commands = driver.generateAuthorizationScript({
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 5,
      modelTypeName: 'ZTE-F660',
      serialNumber: 'ZTEGC0123456',
      clientName: 'JuanPerez',
      serviceVlan: 200,
      managementMethod: 'OMCI',
      operationMode: 'ROUTER',
    });

    expect(commands.some((c) => c.startsWith('description '))).toBe(false);
  });

  it('NO manda "traffic-profile <nombre> vport 1 direction egress" (deshabilitado temporalmente para prueba, 2026-12-09, ver comentario en zte-c320-provisioning-scripts.ts) incluso con config.trafficProfile presente', () => {
    // Antes de deshabilitarlo, este test exigía que el comando SÍ apareciera.
    // Se invierte mientras dure el experimento: `show running-config` real de
    // OLT_Tabara_Abajo (cientos de ONUs ya autorizadas) nunca tiene este
    // comando aplicado -- el límite real de bajada lo cubre
    // "gemport 1 traffic-limit downstream <perfil>", que sí se manda siempre.
    const withTraffic = driver.generateAuthorizationScript({
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 5,
      modelTypeName: 'ZTE-F660',
      serialNumber: 'ZTEGC0123456',
      serviceVlan: 200,
      trafficProfile: 'TRAFFIC-50M',
      managementMethod: 'OMCI',
      operationMode: 'ROUTER',
    });
    expect(withTraffic.some((c) => c.startsWith('traffic-profile'))).toBe(false);

    const withoutTraffic = driver.generateAuthorizationScript({
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 5,
      modelTypeName: 'ZTE-F660',
      serialNumber: 'ZTEGC0123456',
      serviceVlan: 200,
      managementMethod: 'OMCI',
      operationMode: 'ROUTER',
    });
    expect(withoutTraffic.some((c) => c.startsWith('traffic-profile'))).toBe(false);
  });

  it('generateAuthorizationScript siempre cierra con "end" + "write" (prompt top-level "#"), sin importar managementMethod -- desde que entra a "(gpon-onu-mng)#" para el cableado iphost 1/flow 1 del canal de internet (2026-10-22), "end" es lo que deja la sesión en el prompt top-level de un solo golpe (nunca "exit" ahí, ver bloque TR-069 para el bug real de por qué)', () => {
    const omciCommands = driver.generateAuthorizationScript({
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 5,
      modelTypeName: 'ZTE-F660',
      serialNumber: 'ZTEGC0123456',
      serviceVlan: 200,
      managementMethod: 'OMCI',
      operationMode: 'ROUTER',
    });
    expect(omciCommands.slice(-3)).toEqual(['exit', 'exit', 'write']);

    const tr069Commands = driver.generateAuthorizationScript({
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 5,
      modelTypeName: 'ZTE-F660',
      serialNumber: 'ZTEGC0123456',
      serviceVlan: 200,
      tr069Url: 'http://10.46.0.1:7547/',
      managementMethod: 'TR069',
      operationMode: 'ROUTER',
    });
    expect(tr069Commands.slice(-3)).toEqual(['exit', 'exit', 'write']);
  });

  it('parsea correctamente las ONUs no configuradas y extrae serial y fabricante (RF-OLT-014)', async () => {
    const fixturePath = path.join(__dirname, '../../../../test/fixtures/zte-c320/show_gpon_onu_uncfg.txt');
    const fixtureContent = fs.readFileSync(fixturePath, 'utf8');

    // Hacemos mock de createSession para devolver el fixture en executeCommand
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(fixtureContent),
      close: jest.fn(),
    });

    const result = await driver.getUnconfiguredOnus({
      host: '10.0.0.10',
      port: 23,
      username: 'admin',
      password: 'password',
    });

    expect(result).toHaveLength(2);
    expect(result[0].onuIndex).toBe('gpon-onu_1/1/1:1');
    expect(result[0].serialNumber).toBe('ZTEGC0123456');
    expect(result[0].vendor).toBe('ZTE');
    expect(result[0].ponInterface).toBe('gpon-olt_1/1/1');

    expect(result[1].onuIndex).toBe('gpon-onu_1/1/1:2');
    expect(result[1].serialNumber).toBe('HWTCA9876543');
    expect(result[1].vendor).toBe('Huawei');
  });

  it('discoverInterfaces() detecta el slot/puertos GPON reales -- no cae al fallback hardcodeado (bug real: Tarjetas Rack/Shelf/Slot desalineadas)', async () => {
    const fixturesDir = path.join(__dirname, '../../../../test/fixtures/zte-c320');
    const cardList = fs.readFileSync(path.join(fixturesDir, 'show_card_tabara_abajo.txt'), 'utf8');

    // La tarjeta GPON real de este chasis es slot 2 (GTGH, 16 puertos) -- NO
    // el slot 1/GTGO/8-puertos del fallback. Devolvemos un "show interface"
    // sintético solo para satisfacer el parseo posterior (adminState/operState),
    // no es una captura real -- lo que se está probando es que el método
    // consulta el slot/puerto correcto, no el formato exacto de esa salida.
    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show card') return Promise.resolve(cardList);
      if (cmd.startsWith('show interface gpon-olt_1/2/')) {
        return Promise.resolve('gpon-olt_1/2/1 is up, line protocol is up\nNumber of registered onus is 3\nInput rate: 1000 Bps\nOutput rate: 2000 Bps');
      }
      return Promise.resolve('Invalid input');
    });

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.discoverInterfaces({
      host: '10.0.0.10',
      port: 23,
      username: 'admin',
      password: 'password',
    });

    const ponInterfaces = result.filter((i) => i.type === 'PON');
    expect(ponInterfaces).toHaveLength(16); // portCount real de la tarjeta GTGH, no el fallback de 8
    expect(ponInterfaces[0].name).toBe('gpon-olt_1/2/1');
    expect(ponInterfaces[0].slot).toBe(2);
    expect(ponInterfaces[0].registeredOnus).toBe(3);

    // Nunca debió consultar el slot 1 (fallback) -- la tarjeta GPON real está en el slot 2
    expect(executeCommand).not.toHaveBeenCalledWith('show interface gpon-olt_1/1/1', expect.anything());
  });

  it('discoverInterfaces() descubre uplinks GEI reales en vez del bloque hardcodeado (bug real: gei_1/3 fijo no existe en este chasis)', async () => {
    const fixturesDir = path.join(__dirname, '../../../../test/fixtures/zte-c320');
    const cardList = fs.readFileSync(path.join(fixturesDir, 'show_card_tabara_abajo.txt'), 'utf8');
    const geiUp = fs.readFileSync(path.join(fixturesDir, 'show_interface_gei_1_4_1_up.txt'), 'utf8');
    const geiDown = fs.readFileSync(path.join(fixturesDir, 'show_interface_gei_1_4_3_down.txt'), 'utf8');
    const geiInvalid = '\n                                       ^\n%Error 20202: Invalid input detected at \'^\' marker.Invalid parameter\n';

    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show card') return Promise.resolve(cardList);
      if (cmd === 'show interface gei_1/4/1') return Promise.resolve(geiUp);
      if (cmd === 'show interface gei_1/4/3') return Promise.resolve(geiDown);
      // slot 3 (PRAM) y el resto de puertos de slot 4 no existen en este chasis real
      return Promise.resolve(geiInvalid);
    });

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.discoverInterfaces({
      host: '10.0.0.10',
      port: 23,
      username: 'admin',
      password: 'password',
    });

    const uplinks = result.filter((i) => i.type === 'UPLINK');
    expect(uplinks).toHaveLength(2); // solo los puertos 1 y 3 existen de verdad -- el 2 no
    expect(uplinks.map((u) => u.name).sort()).toEqual(['gei_1/4/1', 'gei_1/4/3']);

    const portUp = uplinks.find((u) => u.name === 'gei_1/4/1')!;
    expect(portUp.slot).toBe(4);
    expect(portUp.adminState).toBe('UP');
    expect(portUp.operState).toBe('UP');

    const portDown = uplinks.find((u) => u.name === 'gei_1/4/3')!;
    expect(portDown.adminState).toBe('DOWN');
    expect(portDown.operState).toBe('DOWN');

    // Nunca debió reportar el bloque hardcodeado del slot 3 (PRAM no tiene interfaces GEI reales)
    expect(uplinks.some((u) => u.slot === 3)).toBe(false);
  });

  it('getAuthorizedOnus() importa ONUs ya autorizadas con serial real desde "show gpon onu baseinfo" + estado desde "show gpon onu state" (RF: brownfield)', async () => {
    const fixturesDir = path.join(__dirname, '../../../../test/fixtures/zte-c320');
    const baseInfo = fs.readFileSync(path.join(fixturesDir, 'show_gpon_onu_baseinfo.txt'), 'utf8');
    const stateInfo = fs.readFileSync(path.join(fixturesDir, 'show_gpon_onu_state.txt'), 'utf8');

    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show gpon onu baseinfo gpon-olt_1/2/1') return Promise.resolve(baseInfo);
      if (cmd === 'show gpon onu state gpon-olt_1/2/1') return Promise.resolve(stateInfo);
      throw new Error(`comando inesperado: ${cmd}`);
    });

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.getAuthorizedOnus(
      { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
      'gpon-olt_1/2/1',
    );

    expect(result).toHaveLength(4);

    const onu1 = result.find((r) => r.onuIndex === 'gpon-onu_1/2/1:1')!;
    expect(onu1.serialNumber).toBe('HWTC5F4A209A');
    expect(onu1.vendor).toBe('Huawei');
    expect(onu1.adminState).toBe('ENABLE');
    expect(onu1.phaseState).toBe('OffLine');

    const onu3 = result.find((r) => r.onuIndex === 'gpon-onu_1/2/1:3')!;
    expect(onu3.serialNumber).toBe('RMTGCB52DE3A');
    expect(onu3.vendor).toBe('Desconocido'); // prefijo no reconocido -- no se inventa un fabricante
    expect(onu3.adminState).toBe('DISABLE'); // deshabilitada por el otro sistema

    const onu2 = result.find((r) => r.onuIndex === 'gpon-onu_1/2/1:2')!;
    expect(onu2.phaseState).toBe('working');
  });

  it('getAuthorizedOnus() lanza error si la OLT no reconoce el puerto PON', async () => {
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue('\n   ^\n%Error 20202: Invalid input detected at \'^\' marker.Invalid parameter\n'),
      close: jest.fn(),
    });

    await expect(
      driver.getAuthorizedOnus({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' }, 'gpon-olt_1/9/9'),
    ).rejects.toThrow('no reconoce el puerto PON');
  });

  describe('findOnuBySerial() -- "show gpon onu by sn <serial>" (ver incidente HWTC25E66F9D)', () => {
    it('devuelve la ubicación real cuando el serial SÍ está autorizado -- salida real capturada en vivo (V-Pando#, 2026-12-21)', async () => {
      const executeCommand = jest.fn().mockResolvedValue('V-Pando#\nSearch result          \n-----------------\ngpon-onu_1/1/16:70\nV-Pando#');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.findOnuBySerial(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'HWTC25E66F9D',
      );

      expect(result).toEqual({ ponInterface: 'gpon-olt_1/1/16', onuIndex: 'gpon-onu_1/1/16:70', onuId: 70 });
      expect(executeCommand).toHaveBeenCalledWith('show gpon onu by sn HWTC25E66F9D');
    });

    it('devuelve null cuando el serial no se encuentra', async () => {
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn().mockResolvedValue('V-Pando#\nSearch result\n-----------------\nV-Pando#'),
        close: jest.fn(),
      });

      const result = await driver.findOnuBySerial(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'NOEXISTE0000',
      );

      expect(result).toBeNull();
    });
  });

  describe('parseOnuRunningConfig / getOnuRunningConfig', () => {
    it('parseOnuRunningConfig() extrae name y description de la configuración activa de la ONU', () => {
      const output = `
Building configuration...
interface gpon-onu_1/2/15:1
  name Test_3
  description zone_Azua_Tabara_Abajo_authd_20261027
  tcont 1 profile SMARTOLT-VOIPMNG-10M-UP
  tcont 2 profile SMARTOLT-VOIPMNG-10M
  gemport 1 tcont 1
  gemport 1 traffic-limit downstream SMARTOLT-1G-DOWN
  gemport 2 tcont 2
  gemport 2 traffic-limit downstream SMARTOLT-VOIPMNG-10M
  service-port 1 vport 1 user-vlan 400 vlan 400
  service-port 2 vport 2 user-vlan 4069 vlan 4069
  traffic-profile TRAFFIC-10M vport 1 direction egress
!
end`;

      const parsed = driver.parseOnuRunningConfig(output);
      expect(parsed.name).toBe('Test_3');
      expect(parsed.description).toBe('zone_Azua_Tabara_Abajo_authd_20261027');
      expect(parsed.tconts).toEqual([
        { id: 1, profile: 'SMARTOLT-VOIPMNG-10M-UP' },
        { id: 2, profile: 'SMARTOLT-VOIPMNG-10M' },
      ]);
      expect(parsed.gemports).toEqual([
        { id: 1, tcont: 1, trafficLimit: 'SMARTOLT-1G-DOWN' },
        { id: 2, tcont: 2, trafficLimit: 'SMARTOLT-VOIPMNG-10M' },
      ]);
      expect(parsed.servicePorts).toEqual([
        { id: 1, vport: 1, userVlan: 400, vlan: 400 },
        { id: 2, vport: 2, userVlan: 4069, vlan: 4069 },
      ]);
    });

    it('parseOnuRunningConfig() extrae metadatos GPS, zona y fecha desde description con formato SmartOLT', () => {
      const output = `
interface gpon-onu_1/2/14:43
  name M1449
  description zone_Tabara Abajo_lat_18.4690866_long_-70.8743567_authd_20261109
  sn-bind enable sn
  tcont 1 profile SMARTOLT-200M-UP
  tcont 2 profile SMARTOLT-VOIPMNG-10M
  gemport 1 tcont 1
  gemport 1 traffic-limit downstream SMARTOLT-1G-DOWN 
  gemport 2 tcont 2
  gemport 2 traffic-limit downstream SMARTOLT-VOIPMNG-10M 
  service-port 1 vport 1 user-vlan 400 vlan 400 
  service-port 2 vport 2 user-vlan 46 vlan 46 
!`;
      const parsed = driver.parseOnuRunningConfig(output);
      expect(parsed.name).toBe('M1449');
      expect(parsed.description).toBe('zone_Tabara Abajo_lat_18.4690866_long_-70.8743567_authd_20261109');
      expect(parsed.metadata).toEqual({
        zone: 'Tabara Abajo',
        latitude: '18.4690866',
        longitude: '-70.8743567',
        authorizedAt: '2026-11-09',
      });
      expect(parsed.servicePorts).toHaveLength(2);
      expect(parsed.servicePorts![0]).toEqual({ id: 1, vport: 1, userVlan: 400, vlan: 400 });
      expect(parsed.servicePorts![1]).toEqual({ id: 2, vport: 2, userVlan: 46, vlan: 46 });
    });

    it('parseOnuRunningConfig() maneja salidas sin name ni description limpiamente', () => {
      const output = `
interface gpon-onu_1/2/15:1
  tcont 1 profile DEFAULT
!`;
      const parsed = driver.parseOnuRunningConfig(output);
      expect(parsed.name).toBeUndefined();
      expect(parsed.description).toBeUndefined();
    });

    it('getOnuRunningConfig() ejecuta "show running-config interface <iface>" y devuelve los campos parseados', async () => {
      const mockConfig = `
interface gpon-onu_1/2/15:1
  name Juan_Perez
  description Sector_Norte
!`;
      const mockOmciConfig = `
pon-onu-mng gpon-onu_1/2/15:1
  pppoe 1 nat enable user tt4 password tt4
!`;
      const executeCommand = jest.fn(async (cmd: string) =>
        cmd.startsWith('show onu running config') ? mockOmciConfig : mockConfig,
      );
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const res = await driver.getOnuRunningConfig!(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-onu_1/2/15:1',
      );

      expect(executeCommand).toHaveBeenCalledWith('show running-config interface gpon-onu_1/2/15:1', 15000);
      expect(executeCommand).toHaveBeenCalledWith('show onu running config gpon-onu_1/2/15:1', 10000);
      expect(res.name).toBe('Juan_Perez');
      expect(res.description).toBe('Sector_Norte');
      expect(res.raw).toBe(mockConfig);
      expect(res.omciConfigRaw).toBe(mockOmciConfig);
    });

    it('getOnuRunningConfig(): si "show onu running config" falla, no afecta la lectura principal (name/description/raw) -- best-effort', async () => {
      const mockConfig = `
interface gpon-onu_1/2/15:1
  name Juan_Perez
!`;
      const executeCommand = jest.fn(async (cmd: string) => {
        if (cmd.startsWith('show onu running config')) throw new Error('timeout');
        return mockConfig;
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const res = await driver.getOnuRunningConfig!(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-onu_1/2/15:1',
      );

      expect(res.name).toBe('Juan_Perez');
      expect(res.raw).toBe(mockConfig);
      expect(res.omciConfigRaw).toBeUndefined();
    });

    it('updateOnuOltInfo() ejecuta la secuencia CLI para actualizar name y description', async () => {
      const executeCommand = jest.fn().mockResolvedValue('OLT#');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const res = await driver.updateOnuOltInfo!(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-onu_1/2/14:43',
        { name: 'Wandy Bido', description: 'zone_Tabara Abajo' },
      );

      expect(res.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('configure terminal');
      expect(executeCommand).toHaveBeenCalledWith('interface gpon-onu_1/2/14:43');
      expect(executeCommand).toHaveBeenCalledWith('name Wandy_Bido');
      expect(executeCommand).toHaveBeenCalledWith('description zone_Tabara_Abajo');
      expect(executeCommand).toHaveBeenCalledWith('exit');
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('updateOnuOltInfo() ejecuta "no description" si la descripcion se pasa como cadena vacia', async () => {
      const executeCommand = jest.fn().mockResolvedValue('OLT#');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const res = await driver.updateOnuOltInfo!(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-onu_1/2/14:43',
        { description: '' },
      );

      expect(res.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('no description');
    });
  });

  it('getVlanConfigForInterface() expande rangos con guión en la lista de VLANs reales (RF: brownfield -- confirmado en vivo contra OLT_Tabara_Abajo)', async () => {
    const fixturePath = path.join(__dirname, '../../../../test/fixtures/zte-c320/show_vlan_port_uplink_tagged.txt');
    const fixtureContent = fs.readFileSync(fixturePath, 'utf8');

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(fixtureContent),
      close: jest.fn(),
    });

    const result = await driver.getVlanConfigForInterface(
      { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
      'gei_1/4/1',
    );

    // "1,46,400-405,700" -- el rango 400-405 debe expandirse completo, no
    // interpretarse como un solo valor "400" perdiendo 401-404 en silencio.
    expect(result).toEqual([
      { vlanId: 1, mode: 'TAG' },
      { vlanId: 46, mode: 'TAG' },
      { vlanId: 400, mode: 'TAG' },
      { vlanId: 401, mode: 'TAG' },
      { vlanId: 402, mode: 'TAG' },
      { vlanId: 403, mode: 'TAG' },
      { vlanId: 404, mode: 'TAG' },
      { vlanId: 405, mode: 'TAG' },
      { vlanId: 700, mode: 'TAG' },
    ]);
  });

  it('getVlanConfigForInterface() devuelve lista vacía para un puerto PON sin VLANs trunk (modo access real)', async () => {
    const fixturePath = path.join(__dirname, '../../../../test/fixtures/zte-c320/show_vlan_port_pon_empty.txt');
    const fixtureContent = fs.readFileSync(fixturePath, 'utf8');

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(fixtureContent),
      close: jest.fn(),
    });

    const result = await driver.getVlanConfigForInterface(
      { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
      'gpon-olt_1/2/1',
    );

    expect(result).toEqual([]);
  });

  it('getVlanConfigForInterface() lanza error si la OLT rechaza la interfaz', async () => {
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue('%Error 20202: Invalid input detected'),
      close: jest.fn(),
    });

    await expect(
      driver.getVlanConfigForInterface({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' }, 'gei_9/9/9'),
    ).rejects.toThrow('rechazó la interfaz');
  });

  it('getTcontProfiles() parsea perfiles TCONT reales de los 5 tipos documentados, usando max(FBW,ABW,MBW) como velocidad (RF: brownfield -- confirmado en vivo contra OLT_Tabara_Abajo)', async () => {
    const fixturePath = path.join(__dirname, '../../../../test/fixtures/zte-c320/show_gpon_profile_tcont.txt');
    const fixtureContent = fs.readFileSync(fixturePath, 'utf8');

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(fixtureContent),
      close: jest.fn(),
    });

    const result = await driver.getTcontProfiles({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });

    expect(result).toEqual([
      { name: 'default', type: 1, fbwKbps: 10000, abwKbps: 0, mbwKbps: 0, speedKbps: 10000 },
      { name: 'voip', type: 2, fbwKbps: 0, abwKbps: 2048, mbwKbps: 0, speedKbps: 2048 },
      { name: 'internet', type: 4, fbwKbps: 0, abwKbps: 0, mbwKbps: 100240, speedKbps: 100240 },
      { name: 'SMARTOLT-VOIPMNG-10M', type: 5, fbwKbps: 512, abwKbps: 1024, mbwKbps: 11264, speedKbps: 11264 },
      { name: 'SMARTOLT-100M-UP', type: 5, fbwKbps: 64, abwKbps: 64, mbwKbps: 110080, speedKbps: 110080 },
    ]);
  });

  it('parsea correctamente el inventario de tarjetas del chasis (show card)', async () => {
    const fixturePath = path.join(__dirname, '../../../../test/fixtures/zte-c320/show_card.txt');
    const fixtureContent = fs.readFileSync(fixturePath, 'utf8');

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(fixtureContent),
      close: jest.fn(),
    });

    const result = await driver.getCards({
      host: '10.0.0.10',
      port: 23,
      username: 'admin',
      password: 'password',
    });

    expect(result).toHaveLength(5);
    expect(result[0]).toEqual({
      slot: 1,
      cardType: 'GTGH',
      realType: 'GTGH',
      portCount: 16,
      hardVer: 'V1.2.0',
      softVer: 'V2.1.0',
      status: 'INSERVICE',
    });
    expect(result[3].status).toBe('STANDBY');
    expect(result[4].portCount).toBe(1);
  });

  it('lee CPU/memoria/uptime/temperatura reales -- recorre tarjetas EN SERVICIO hasta encontrar la que trae CPU (RF-OLT-005)', async () => {
    const fixturesDir = path.join(__dirname, '../../../../test/fixtures/zte-c320');
    const cardList = fs.readFileSync(path.join(fixturesDir, 'show_card_tabara_abajo.txt'), 'utf8');
    const pramDetail = fs.readFileSync(path.join(fixturesDir, 'show_card_slotno_pram_no_cpu.txt'), 'utf8');
    const smxaDetail = fs.readFileSync(path.join(fixturesDir, 'show_card_slotno_smxa_control.txt'), 'utf8');
    const fanOutput = fs.readFileSync(path.join(fixturesDir, 'show_fan.txt'), 'utf8');

    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show card') return Promise.resolve(cardList);
      if (cmd === 'show card slotno 2') return Promise.resolve(pramDetail); // GTGH: sin Cpu-Usage tampoco, misma forma vacia
      if (cmd === 'show card slotno 3') return Promise.resolve(pramDetail);
      if (cmd === 'show card slotno 4') return Promise.resolve(smxaDetail);
      if (cmd === 'show fan') return Promise.resolve(fanOutput);
      throw new Error(`comando inesperado en el test: ${cmd}`);
    });

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.getSystemHealth({
      host: '10.0.0.10',
      port: 23,
      username: 'admin',
      password: 'password',
    });

    expect(result.cpuUsagePercent).toBe(9);
    expect(result.memoryUsagePercent).toBe(26);
    expect(result.temperatureCelsius).toBe(36);
    // 122 dias, 3 horas, 37 minutos, 13 segundos
    expect(result.uptimeSeconds).toBe(122 * 86400 + 3 * 3600 + 37 * 60 + 13);

    // Se detuvo en el primer slot con CPU real (4): no debió consultar mas alla
    expect(executeCommand).toHaveBeenCalledWith('show card slotno 4');
    expect(executeCommand).not.toHaveBeenCalledWith('show card slotno 5');
  });

  it('reporta campos undefined (no inventa datos) si ninguna tarjeta trae Cpu-Usage real', async () => {
    const fixturesDir = path.join(__dirname, '../../../../test/fixtures/zte-c320');
    const cardList = fs.readFileSync(path.join(fixturesDir, 'show_card_tabara_abajo.txt'), 'utf8');
    const pramDetail = fs.readFileSync(path.join(fixturesDir, 'show_card_slotno_pram_no_cpu.txt'), 'utf8');
    const fanOutput = fs.readFileSync(path.join(fixturesDir, 'show_fan.txt'), 'utf8');

    // Todas las tarjetas devuelven el mismo detalle sin CPU -- simula un
    // chasis donde ninguna tarjeta reporta Cpu-Usage (nunca inventar un valor).
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockImplementation((cmd: string) =>
        cmd === 'show card' ? Promise.resolve(cardList) : cmd === 'show fan' ? Promise.resolve(fanOutput) : Promise.resolve(pramDetail),
      ),
      close: jest.fn(),
    });

    const result = await driver.getSystemHealth({
      host: '10.0.0.10',
      port: 23,
      username: 'admin',
      password: 'password',
    });

    expect(result.cpuUsagePercent).toBeUndefined();
    expect(result.memoryUsagePercent).toBeUndefined();
    expect(result.uptimeSeconds).toBeUndefined();
    // La temperatura es independiente de las tarjetas -- sigue viniendo de "show fan"
    expect(result.temperatureCelsius).toBe(36);
  });

  it('parsea correctamente la telemetría de potencia óptica en dBm (RF-OLT-015)', async () => {
    const fixturePath = path.join(__dirname, '../../../../test/fixtures/zte-c320/show_pon_power_attenuation.txt');
    const fixtureContent = fs.readFileSync(fixturePath, 'utf8');

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(fixtureContent),
      close: jest.fn(),
    });

    const result = await driver.getOnuOpticalPower(
      { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
      'gpon-onu_1/1/1:1',
    );

    // Fixture CONFIRMADA EN VIVO (2026-10-23, CMDCDD4D131E / OLT_Tabara_Abajo):
    // en la fila "down" el orden real es Tx antes que Rx (al revés que en la
    // fila "up"), y la atenuación es un número suelto en "(dB)" al final de
    // cada línea, no la palabra literal "attenuation:". El parser viejo
    // asumía el mismo orden Rx/Tx en ambas filas y la palabra "attenuation:",
    // por lo que rxDbm/txDbm/attenuationDb -- los 3 campos que muestra el
    // modal "Ficha 360" -- quedaban SIEMPRE undefined para cualquier ONU.
    expect(result.upRxDbm).toBe(-13.404);
    expect(result.txDbm).toBe(1.376); // Potencia TX = láser propio de la ONU (fila "up")
    expect(result.downRxDbm).toBe(-21.25);
    expect(result.rxDbm).toBe(-21.25); // Potencia recibida en la ONU (fila "down")
    expect(result.attenuationDb).toBe(27.969); // Atenuación real OLT->ONU (fila "down")
  });

  it.each([
    ['DOWN', 'shutdown'],
    ['UP', 'no shutdown'],
  ])('setInterfaceAdminState(%s) usa "%s" sobre la interfaz física (puerto PON/uplink, no un ONU)', async (state, expectedCmd) => {
    const executeCommand = jest.fn().mockResolvedValue('');
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.setInterfaceAdminState(
      { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
      'gpon-olt_1/1/1',
      state as 'UP' | 'DOWN',
    );

    expect(result.ok).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith('interface gpon-olt_1/1/1');
    expect(executeCommand).toHaveBeenCalledWith(expectedCmd);
  });

  it('setInterfaceAdminState() responde ok:false si el equipo rechaza el comando', async () => {
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockRejectedValue(new Error('% Invalid input')),
      close: jest.fn(),
    });

    const result = await driver.setInterfaceAdminState(
      { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
      'gpon-olt_1/1/1',
      'DOWN',
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe('% Invalid input');
  });

  describe('findTcontProfileByName / ensureTcontProfile (confirmado en vivo contra OLT_Tabara_Abajo, 2026-10-19)', () => {
    const fixturePath = path.join(__dirname, '../../../../test/fixtures/zte-c320/show_gpon_profile_tcont.txt');
    const fixtureContent = fs.readFileSync(fixturePath, 'utf8');

    it('findTcontProfileByName devuelve null si el nombre no aparece en "show gpon profile tcont"', async () => {
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn().mockResolvedValue(fixtureContent),
        close: jest.fn(),
      });

      const result = await driver.findTcontProfileByName(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'NO-EXISTE',
      );

      expect(result).toBeNull();
    });

    it('findTcontProfileByName encuentra el perfil real y usa max(FBW,ABW,MBW) como fixedKbps', async () => {
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn().mockResolvedValue(fixtureContent),
        close: jest.fn(),
      });

      const result = await driver.findTcontProfileByName(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'SMARTOLT-100M-UP',
      );

      expect(result).toEqual({ name: 'SMARTOLT-100M-UP', fixedKbps: 110080 });
    });

    it('ensureTcontProfile crea el perfil entrando a "configure terminal"/"gpon" y usando "type 5 fixed 64 assured 64 maximum <kbps>" si no existe', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show gpon profile tcont') return Promise.resolve('');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.ensureTcontProfile(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { name: 'SUMTECH-NUEVO-5M', fixedKbps: 5000 },
      );

      expect(result.ok).toBe(true);
      expect(executeCommand.mock.calls.map((c: any[]) => c[0])).toEqual([
        'show gpon profile tcont',
        'configure terminal',
        'gpon',
        'profile tcont SUMTECH-NUEVO-5M type 5 fixed 64 assured 64 maximum 5000',
        'exit',
        'exit',
        'write',
      ]);
    });

    it('ensureTcontProfile es idempotente: no vuelve a crear si el perfil ya existe', async () => {
      const executeCommand = jest.fn().mockResolvedValue(fixtureContent);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.ensureTcontProfile(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { name: 'SMARTOLT-100M-UP', fixedKbps: 110080 },
      );

      expect(result.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledTimes(1);
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
    });
  });

  describe('ensureTrafficProfile y getTrafficProfiles (bajada/downstream) -- comando y parser corregidos (2026-11-07): "show traffic-profile" nunca fue el comando real de este firmware, el real es "show gpon profile traffic" (confirmado en vivo por el operador)', () => {
    const REAL_TRAFFIC_OUTPUT = `
Profile name  :default
  SIR(kbps)           PIR(kbps)           CBS(kbytes)         PBS(kbytes)

 9953280             9953280             default             default


Profile name  :SMARTOLT-1G-DOWN
  SIR(kbps)           PIR(kbps)           CBS(kbytes)         PBS(kbytes)

 1024000             1024000             512                 1023


Profile name  :SMARTOLT-VOIPMNG-10M
  SIR(kbps)           PIR(kbps)           CBS(kbytes)         PBS(kbytes)

 10240               20480               500                 500
`;

    it('parseTrafficProfilesFromOutput parsea correctamente la salida real de "show gpon profile traffic" (downKbps = PIR)', () => {
      const parsed = driver.parseTrafficProfilesFromOutput(REAL_TRAFFIC_OUTPUT);
      expect(parsed).toHaveLength(3);
      expect(parsed[0]).toEqual({ name: 'default', downKbps: 9953280 });
      expect(parsed[1]).toEqual({ name: 'SMARTOLT-1G-DOWN', downKbps: 1024000 });
      expect(parsed[2]).toEqual({ name: 'SMARTOLT-VOIPMNG-10M', downKbps: 20480 });
    });

    it('getTrafficProfiles ejecuta "show gpon profile traffic" y devuelve los perfiles descubiertos', async () => {
      const executeCommand = jest.fn().mockResolvedValue(REAL_TRAFFIC_OUTPUT);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const profiles = await driver.getTrafficProfiles({
        host: '10.0.0.10',
        port: 23,
        username: 'admin',
        password: 'password',
      });

      expect(executeCommand).toHaveBeenCalledWith('show gpon profile traffic');
      expect(profiles).toHaveLength(3);
      expect(profiles.find((p) => p.name === 'SMARTOLT-1G-DOWN')).toBeDefined();
    });

    it('ensureTrafficProfile no ejecuta configure terminal ni write si el perfil ya existe en show gpon profile traffic', async () => {
      const executeCommand = jest.fn().mockResolvedValue(REAL_TRAFFIC_OUTPUT);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.ensureTrafficProfile(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { name: 'SMARTOLT-1G-DOWN', downKbps: 1024000 },
      );

      expect(result.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('show gpon profile traffic');
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
      expect(executeCommand).not.toHaveBeenCalledWith('write');
    });

    it('ensureTrafficProfile declara el perfil si no existe en show gpon profile traffic', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.ensureTrafficProfile(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { name: 'TRAFFIC-NUEVO-5M', downKbps: 5000 },
      );

      expect(result.ok).toBe(true);
      expect(executeCommand.mock.calls.map((c: any[]) => c[0])).toEqual([
        'show gpon profile traffic',
        'configure terminal',
        'traffic-profile TRAFFIC-NUEVO-5M ip cir 5000 cbs 1000 pir 5000 pbs 1000',
        'exit',
        'write',
      ]);
    });
  });

  describe('getOnuTypes / parseOnuTypesFromOutput -- "show onu-type", listado completo confirmado en vivo (2026-11-07)', () => {
    const REAL_ONU_TYPE_OUTPUT = fs.readFileSync(
      path.join(__dirname, '../../../../test/fixtures/zte-c320/show_onu_type.txt'),
      'utf8',
    );

    it('parseOnuTypesFromOutput parsea los 28 tipos reales (EPON y GPON mezclados)', () => {
      const parsed = driver.parseOnuTypesFromOutput(REAL_ONU_TYPE_OUTPUT);
      expect(parsed).toHaveLength(28);
    });

    it('parseOnuTypesFromOutput parsea los 28 tipos incluso cuando executeCommand eliminó las líneas en blanco', () => {
      const cleanLines = REAL_ONU_TYPE_OUTPUT.split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.includes('show onu-type') && !l.endsWith('#'));
      const parsed = driver.parseOnuTypesFromOutput(cleanLines.join('\n'));
      expect(parsed).toHaveLength(28);
      const f601 = parsed.find((t) => t.name === 'ZTE-F601');
      expect(f601).toEqual({ name: 'ZTE-F601', ponType: 'gpon', description: '1ETH', maxTcont: 8, maxVeip: 0, speed: undefined });
    });

    it('parsea un bloque GPON con Max T-CONT y Max VEIP (sufijo "(default: 1 VEIP)" cuando vale 0)', () => {
      const parsed = driver.parseOnuTypesFromOutput(REAL_ONU_TYPE_OUTPUT);
      const all = parsed.find((t) => t.name === 'ALL');
      expect(all).toEqual({ name: 'ALL', ponType: 'gpon', description: undefined, maxTcont: 255, maxVeip: 0, speed: undefined });

      const f601 = parsed.find((t) => t.name === 'ZTE-F601');
      expect(f601).toEqual({ name: 'ZTE-F601', ponType: 'gpon', description: '1ETH', maxTcont: 8, maxVeip: 0, speed: undefined });
    });

    it('parsea un bloque GPON con Max VEIP:1 (sin el sufijo "(default: 1 VEIP)")', () => {
      const parsed = driver.parseOnuTypesFromOutput(REAL_ONU_TYPE_OUTPUT);
      const huawei = parsed.find((t) => t.name === 'HUAWEY-HG8546M');
      expect(huawei).toEqual({ name: 'HUAWEY-HG8546M', ponType: 'gpon', description: '4ETH,1POTS', maxTcont: 8, maxVeip: 1, speed: undefined });
    });

    it('parsea un bloque EPON (sin Max T-CONT/Max VEIP, con Speed)', () => {
      const parsed = driver.parseOnuTypesFromOutput(REAL_ONU_TYPE_OUTPUT);
      const epon = parsed.find((t) => t.name === 'ZTE-D420');
      expect(epon).toEqual({ name: 'ZTE-D420', ponType: 'epon', description: '4FE, 2POTS', maxTcont: undefined, maxVeip: undefined, speed: '1g' });
    });

    it('ignora el prompt final "ZXAN#" y cualquier bloque sin "ONU type name"', () => {
      const parsed = driver.parseOnuTypesFromOutput(REAL_ONU_TYPE_OUTPUT);
      expect(parsed.some((t) => (t.name as string).includes('ZXAN'))).toBe(false);
    });

    it('getOnuTypes ejecuta "show onu-type" y devuelve los tipos descubiertos', async () => {
      const executeCommand = jest.fn().mockResolvedValue(REAL_ONU_TYPE_OUTPUT);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const types = await driver.getOnuTypes({
        host: '10.0.0.10',
        port: 23,
        username: 'admin',
        password: 'password',
      });

      expect(executeCommand).toHaveBeenCalledWith('show onu-type');
      expect(types.find((t) => t.name === 'ZTE-F622')).toBeDefined();
    });
  });

  describe('ensureOnuTypeProfile (perfil de capacidades OMCI -- max-tcont/max-gemport/etc. diseñados por analogía, AÚN NO verificados en vivo; "max-veip 1" sí confirmado en vivo, 2026-10-22, ver zte-c320.driver.ts)', () => {
    it('no crea nada si "show onu-type gpon <nombre>" ya reporta el perfil existente', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon HUAWEY-HG8546M') {
          return Promise.resolve('Onu Type Name :HUAWEY-HG8546M\r\nMax-Tcont :8');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.ensureOnuTypeProfile(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { name: 'HUAWEY-HG8546M', ethPorts: 4, potsPorts: 2 },
      );

      expect(result.ok).toBe(true);
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
    });

    it('repara "max-veip" en caliente si el onu-type YA EXISTE con "Max VEIP: 0" (caso real: HUAWEY-HG8145V5 preexistente)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon HUAWEY-HG8145V5') {
          return Promise.resolve(
            'ONU type name:          HUAWEY-HG8145V5\r\nPON type:               gpon\r\nMax VEIP:               0(default: 1 VEIP)\r\n',
          );
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.ensureOnuTypeProfile(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { name: 'HUAWEY-HG8145V5' },
      );

      expect(result.ok).toBe(true);
      expect(executeCommand.mock.calls.map((c: any[]) => c[0])).toEqual([
        'show onu-type gpon HUAWEY-HG8145V5',
        'configure terminal',
        'pon',
        'onu-type HUAWEY-HG8145V5 gpon max-veip 1',
        'exit',
        'exit',
        'write',
      ]);
    });

    it('NO toca nada si el onu-type ya existe y ya tiene "Max VEIP: 1" o más', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon ZTEG-F660') {
          return Promise.resolve('ONU type name:          ZTEG-F660\r\nMax VEIP:               1\r\n');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      await driver.ensureOnuTypeProfile(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { name: 'ZTEG-F660' },
      );

      expect(executeCommand).toHaveBeenCalledTimes(1);
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
    });

    it('responde ok:true (mejor esfuerzo) aunque la OLT rechace la reparación de "max-veip" -- ej. "Profile is being used" porque otras ONUs ya usan ese onu-type (bug real confirmado: esto tumbaba toda la autorización antes de este fix)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon HUAWEY-HG8145V5') {
          return Promise.resolve('ONU type name:          HUAWEY-HG8145V5\r\nMax VEIP:               0(default: 1 VEIP)\r\n');
        }
        if (cmd === 'onu-type HUAWEY-HG8145V5 gpon max-veip 1') {
          return Promise.resolve('%Code 70296 : Profile is being used.');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.ensureOnuTypeProfile(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { name: 'HUAWEY-HG8145V5' },
      );

      expect(result.ok).toBe(true);
      // No debe mandar "write" si la corrección fue rechazada...
      expect(executeCommand).not.toHaveBeenCalledWith('write');
      // ...pero SÍ debe salir limpio de "configure terminal"/"pon" (no dejar
      // la sesión colgada en modo config para los comandos que vienen después
      // en el mismo script de autorización).
      expect(executeCommand.mock.calls.map((c: any[]) => c[0])).toEqual([
        'show onu-type gpon HUAWEY-HG8145V5',
        'configure terminal',
        'pon',
        'onu-type HUAWEY-HG8145V5 gpon max-veip 1',
        'exit',
        'exit',
      ]);
    });

    it('crea el perfil entrando a "configure terminal"/"pon" y declarando max-tcont/max-gemport/etc. + puertos eth/pots si no existe', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.ensureOnuTypeProfile(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { name: 'HUAWEY-HG8546M', ethPorts: 4, potsPorts: 2 },
      );

      expect(result.ok).toBe(true);
      expect(executeCommand.mock.calls.map((c: any[]) => c[0])).toEqual([
        'show onu-type gpon HUAWEY-HG8546M',
        'configure terminal',
        'pon',
        'onu-type HUAWEY-HG8546M gpon description 4ETH,2POTS max-tcont 8 max-gemport 32 max-switch-perslot 8 max-flow-perswitch 8 max-veip 1 max-iphost 2',
        'onu-type-if HUAWEY-HG8546M eth_0/1-4',
        'onu-type-if HUAWEY-HG8546M pots_0/1-2',
        'exit',
        'exit',
        'write',
      ]);
    });

    it('omite "onu-type-if" para eth/pots si ethPorts/potsPorts no vienen definidos', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      await driver.ensureOnuTypeProfile(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { name: 'ZTE-F660' },
      );

      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('onu-type-if'));
    });

    it('responde ok:false si la OLT rechaza la creación del onu-type, sin llegar a "write"', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('onu-type ')) return Promise.resolve('%Error 20200: Invalid input detected');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.ensureOnuTypeProfile(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { name: 'BROKEN-TYPE' },
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('Invalid input detected');
      expect(executeCommand).not.toHaveBeenCalledWith('write');
    });
  });

  describe('verifyOnuTypeProfileWithSession (verificación SIN creación -- decisión de negocio 2026-10-29: authorizeOnu() ya no crea onu-types a ciegas, ver ensureOnuTypeProfile arriba para la creación deliberada)', () => {
    const makeSession = (executeCommand: jest.Mock): ZteSessionLike => ({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      rebootOnu: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
    });
    const silentLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as unknown as Logger;

    it('no lanza y no manda ningún comando de creación si "show onu-type gpon <nombre>" ya reporta el perfil existente', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon HUAWEY-HG8546M') {
          return Promise.resolve('Onu Type Name :HUAWEY-HG8546M\r\nMax VEIP: 1\r\n');
        }
        return Promise.resolve('');
      });

      await expect(
        verifyOnuTypeProfileWithSession(makeSession(executeCommand), 'HUAWEY-HG8546M', silentLogger),
      ).resolves.toBeUndefined();

      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('onu-type-if'));
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
    });

    it('lanza un error claro mencionando el nombre del tipo si "show onu-type gpon <nombre>" no lo reporta -- NUNCA lo crea', async () => {
      const executeCommand = jest.fn().mockResolvedValue('\r\n%Error: no such onu-type\r\nOLT#');

      await expect(
        verifyOnuTypeProfileWithSession(makeSession(executeCommand), 'INEXISTENTE-999', silentLogger),
      ).rejects.toThrow(/INEXISTENTE-999/);

      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('onu-type-if'));
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
    });

    it('repara "Max VEIP" en caliente si el tipo existe pero reporta "Max VEIP: 0"', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon HUAWEY-HG8145V5') {
          return Promise.resolve(
            'ONU type name:          HUAWEY-HG8145V5\r\nPON type:               gpon\r\nMax VEIP:               0(default: 1 VEIP)\r\n',
          );
        }
        return Promise.resolve('');
      });

      await verifyOnuTypeProfileWithSession(makeSession(executeCommand), 'HUAWEY-HG8145V5', silentLogger);

      expect(executeCommand.mock.calls.map((c: any[]) => c[0])).toEqual([
        'show onu-type gpon HUAWEY-HG8145V5',
        'configure terminal',
        'pon',
        'onu-type HUAWEY-HG8145V5 gpon max-veip 1',
        'exit',
        'exit',
        'write',
      ]);
    });

    it('no toca nada si el tipo existe y ya tiene "Max VEIP: 1" o más', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon ZTEG-F660') {
          return Promise.resolve('ONU type name:          ZTEG-F660\r\nMax VEIP:               1\r\n');
        }
        return Promise.resolve('');
      });

      await verifyOnuTypeProfileWithSession(makeSession(executeCommand), 'ZTEG-F660', silentLogger);

      expect(executeCommand).toHaveBeenCalledTimes(1);
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
    });

    it('BUG REAL CONFIRMADO comparando el running-config real de OLT_Tabara_Abajo (2026-11-03): repara "Max IP Host" en caliente si el tipo existe pero reporta menos de 2 (ej. HUAWEY-HG8546M, el tipo de CMDCDD4D131E, sin "max-iphost" configurado)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon HUAWEY-HG8546M') {
          return Promise.resolve(
            'ONU type name:          HUAWEY-HG8546M\r\nPON type:               gpon\r\nMax VEIP:               1\r\nMax IP Host:            1(default: 1 IP Host)\r\n',
          );
        }
        return Promise.resolve('');
      });

      await verifyOnuTypeProfileWithSession(makeSession(executeCommand), 'HUAWEY-HG8546M', silentLogger);

      expect(executeCommand.mock.calls.map((c: any[]) => c[0])).toEqual([
        'show onu-type gpon HUAWEY-HG8546M',
        'configure terminal',
        'pon',
        'onu-type HUAWEY-HG8546M gpon max-iphost 2',
        'exit',
        'exit',
        'write',
      ]);
    });

    it('repara "Max VEIP" Y "Max IP Host" en la MISMA sesión si ambos están por debajo del mínimo', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon HUAWEY-HG8546M') {
          return Promise.resolve(
            'ONU type name:          HUAWEY-HG8546M\r\nMax VEIP:               0(default: 1 VEIP)\r\nMax IP Host:            1(default: 1 IP Host)\r\n',
          );
        }
        return Promise.resolve('');
      });

      await verifyOnuTypeProfileWithSession(makeSession(executeCommand), 'HUAWEY-HG8546M', silentLogger);

      expect(executeCommand.mock.calls.map((c: any[]) => c[0])).toEqual([
        'show onu-type gpon HUAWEY-HG8546M',
        'configure terminal',
        'pon',
        'onu-type HUAWEY-HG8546M gpon max-veip 1',
        'onu-type HUAWEY-HG8546M gpon max-iphost 2',
        'exit',
        'exit',
        'write',
      ]);
    });

    it('NUNCA degrada "max-iphost" de un tipo que ya tiene capacidad suficiente -- no toca nada si ya reporta 5 (ej. HUAWEY-BT546XG)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon HUAWEY-BT546XG') {
          return Promise.resolve('ONU type name:          HUAWEY-BT546XG\r\nMax VEIP:               1\r\nMax IP Host:            5\r\n');
        }
        return Promise.resolve('');
      });

      await verifyOnuTypeProfileWithSession(makeSession(executeCommand), 'HUAWEY-BT546XG', silentLogger);

      expect(executeCommand).toHaveBeenCalledTimes(1);
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
    });

    it('si "show onu-type gpon <nombre>" no trae ninguna etiqueta reconocible de IP Host, no toca nada (mismo criterio seguro que "Max VEIP" indefinido) -- nunca arriesgarse a adivinar', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon HUAWEY-HG8546M') {
          return Promise.resolve('ONU type name:          HUAWEY-HG8546M\r\nMax VEIP:               1\r\n');
        }
        return Promise.resolve('');
      });

      await verifyOnuTypeProfileWithSession(makeSession(executeCommand), 'HUAWEY-HG8546M', silentLogger);

      expect(executeCommand).toHaveBeenCalledTimes(1);
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
    });

    it('nunca lanza (mejor esfuerzo) aunque la OLT rechace la reparación de "Max VEIP" -- ej. "Profile is being used" porque otras ONUs ya usan ese onu-type', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu-type gpon HUAWEY-HG8145V5') {
          return Promise.resolve('ONU type name:          HUAWEY-HG8145V5\r\nMax VEIP:               0(default: 1 VEIP)\r\n');
        }
        if (cmd === 'onu-type HUAWEY-HG8145V5 gpon max-veip 1') {
          return Promise.resolve('%Code 70296 : Profile is being used.');
        }
        return Promise.resolve('');
      });

      await expect(
        verifyOnuTypeProfileWithSession(makeSession(executeCommand), 'HUAWEY-HG8145V5', silentLogger),
      ).resolves.toBeUndefined();

      expect(executeCommand).not.toHaveBeenCalledWith('write');
    });
  });

  describe('authorizeOnu() asegura los perfiles hardcodeados de generateAuthorizationScript() -- bug real confirmado (2026-10-30): se mandaban sin verificar que existieran en la OLT', () => {
    const baseConfig = {
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 1,
      modelTypeName: 'ZTE-F660',
      serialNumber: 'ZTEGC0123456',
      serviceVlan: 400,
      managementMethod: 'OMCI' as const,
      operationMode: 'ROUTER' as const,
    };

    it('siempre asegura "SMARTOLT-1G-DOWN" (techo de bajada del canal de SERVICIO) ANTES del script, incluso sin TR-069', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(true);
      const calledCommands = executeCommand.mock.calls.map((c: any[]) => c[0]);
      expect(calledCommands.indexOf('show gpon profile traffic')).toBeGreaterThanOrEqual(0);
      expect(calledCommands.indexOf('traffic-profile SMARTOLT-1G-DOWN ip cir 1048576 cbs 1000 pir 1048576 pbs 1000')).toBeGreaterThan(
        calledCommands.indexOf('show gpon profile traffic'),
      );
      // Verificado ANTES del script principal (que empieza con "configure terminal" / "interface gpon-olt_...").
      expect(calledCommands.indexOf('show gpon profile traffic')).toBeLessThan(calledCommands.indexOf('interface gpon-olt_1/1/1'));
    });

    it('no vuelve a crear "SMARTOLT-1G-DOWN" si ya existe en la OLT', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        if (cmd === 'show gpon profile traffic') return Promise.resolve('Profile name :SMARTOLT-1G-DOWN\n 1024000 1024000 512 1023');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      await driver.authorizeOnu({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' }, baseConfig);

      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('traffic-profile SMARTOLT-1G-DOWN ip cir'));
    });

    it('responde ok:false si la OLT rechaza crear "SMARTOLT-1G-DOWN" -- fatal, igual que antes (ese perfil nunca estuvo en la zona de mejor esfuerzo)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        if (cmd.startsWith('traffic-profile SMARTOLT-1G-DOWN')) return Promise.resolve('%Error 10: Invalid parameter!');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('SMARTOLT-1G-DOWN');
      // Nunca llegó a tocar el puerto físico de la ONU.
      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('onu 1 type'));
    });

    it('con TR-069, además asegura "SMARTOLT-VOIPMNG-10M" como TCONT y como Traffic Profile', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { ...baseConfig, managementMethod: 'TR069', tr069Url: 'http://acs.sumtech.com.do:7547', tr069Vlan: 46 },
      );

      expect(result.ok).toBe(true);
      const calledCommands = executeCommand.mock.calls.map((c: any[]) => c[0]);
      expect(calledCommands).toContain('profile tcont SMARTOLT-VOIPMNG-10M type 5 fixed 64 assured 64 maximum 10240');
      expect(calledCommands).toContain('traffic-profile SMARTOLT-VOIPMNG-10M ip cir 10240 cbs 1000 pir 10240 pbs 1000');
    });

    it('sin TR-069 (OMCI), NO intenta asegurar "SMARTOLT-VOIPMNG-10M"', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      await driver.authorizeOnu({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' }, baseConfig);

      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('SMARTOLT-VOIPMNG-10M'));
    });

    it('si la OLT rechaza crear "SMARTOLT-VOIPMNG-10M" (TCONT o Traffic), es MEJOR ESFUERZO -- no aborta la autorización, devuelve ok:true con warning', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        if (cmd.startsWith('profile tcont SMARTOLT-VOIPMNG-10M')) return Promise.resolve('%Error 10: Invalid parameter!');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { ...baseConfig, managementMethod: 'TR069', tr069Url: 'http://acs.sumtech.com.do:7547', tr069Vlan: 46 },
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('SMARTOLT-VOIPMNG-10M');
      expect(result.warning).toContain('canal de internet sí quedó activo');
      // Sigue intentando asegurar el traffic-profile y corriendo el resto del script.
      expect(executeCommand).toHaveBeenCalledWith(expect.stringContaining('traffic-profile SMARTOLT-VOIPMNG-10M'));
    });
  });

  describe('authorizeOnu() + TCONT', () => {
    it('verifica que el perfil TCONT elegido ya exista en la OLT antes de correr el script de autorización -- ya NO lo crea (decisión de negocio 2026-12-04, mismo criterio que onu-types)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        if (cmd === 'show gpon profile tcont') return Promise.resolve('Profile name :FIXED5M\n 5 64 64 5000 1 1');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        {
          ponInterface: 'gpon-olt_1/1/1',
          onuId: 1,
          modelTypeName: 'ZTE-F660',
          serialNumber: 'ZTEGC0123456',
          serviceVlan: 400,
          tcontProfile: 'FIXED5M',
          managementMethod: 'OMCI',
          operationMode: 'ROUTER',
        },
      );

      expect(result.ok).toBe(true);
      const calledCommands = executeCommand.mock.calls.map((c) => c[0]);
      expect(calledCommands).toContain('show gpon profile tcont');
      expect(calledCommands.some((c) => c.startsWith('profile tcont FIXED5M'))).toBe(false);
    });

    it('falla claro, sin tocar la ONU, si el perfil TCONT elegido no existe todavía en esta OLT -- en vez de crearlo a ciegas', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        if (cmd === 'show gpon profile tcont') return Promise.resolve('Profile name :OTRO-PERFIL\n 5 64 64 20000 1 1');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        {
          ponInterface: 'gpon-olt_1/1/1',
          onuId: 1,
          modelTypeName: 'ZTE-F660',
          serialNumber: 'ZTEGC0123456',
          serviceVlan: 400,
          tcontProfile: 'FIXED5M',
          managementMethod: 'OMCI',
          operationMode: 'ROUTER',
        },
      );
      expect(result.ok).toBe(false);
      expect(result.error).toContain('El perfil TCONT "FIXED5M" no existe en esta OLT');
      const calledCommands = executeCommand.mock.calls.map((c) => c[0]);
      expect(calledCommands.some((c) => c.startsWith('onu '))).toBe(false);
    });

    it('no intenta verificar ningún perfil TCONT si no se eligió tcontProfile', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        {
          ponInterface: 'gpon-olt_1/1/1',
          onuId: 1,
          modelTypeName: 'ZTE-F660',
          serialNumber: 'ZTEGC0123456',
          serviceVlan: 400,
          managementMethod: 'OMCI',
          operationMode: 'ROUTER',
        },
      );

      expect(executeCommand).not.toHaveBeenCalledWith('show gpon profile tcont');
    });

    it('verifica que el traffic-profile de bajada elegido ya exista en la OLT -- ya NO lo crea', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        if (cmd === 'show gpon profile traffic') return Promise.resolve('Profile name :TRAFFIC5M\n 5000 5000 default default');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        {
          ponInterface: 'gpon-olt_1/1/1',
          onuId: 1,
          modelTypeName: 'ZTE-F660',
          serialNumber: 'ZTEGC0123456',
          serviceVlan: 400,
          trafficProfile: 'TRAFFIC5M',
          managementMethod: 'OMCI',
          operationMode: 'ROUTER',
        },
      );

      expect(result.ok).toBe(true);
      const calledCommands = executeCommand.mock.calls.map((c) => c[0]);
      expect(calledCommands.some((c) => c === 'show gpon profile traffic')).toBe(true);
      expect(calledCommands.some((c) => c.startsWith('traffic-profile TRAFFIC5M ip cir'))).toBe(false);
    });

    it('falla claro, sin tocar la ONU, si el traffic-profile elegido no existe todavía en esta OLT -- en vez de crearlo a ciegas', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        if (cmd === 'show gpon profile traffic') return Promise.resolve('Profile name :OTRO-TRAFFIC\n 20000 20000 default default');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        {
          ponInterface: 'gpon-olt_1/1/1',
          onuId: 1,
          modelTypeName: 'ZTE-F660',
          serialNumber: 'ZTEGC0123456',
          serviceVlan: 400,
          trafficProfile: 'TRAFFIC5M',
          managementMethod: 'OMCI',
          operationMode: 'ROUTER',
        },
      );
      expect(result.ok).toBe(false);
      expect(result.error).toContain('El traffic-profile "TRAFFIC5M" no existe en esta OLT');
      const calledCommands = executeCommand.mock.calls.map((c) => c[0]);
      expect(calledCommands.some((c) => c.startsWith('onu '))).toBe(false);
    });

    it('no intenta verificar ningún traffic-profile DEL PLAN si no se eligió trafficProfile -- el techo "SMARTOLT-1G-DOWN" SÍ se verifica/asegura siempre (ver describe aparte), pero ya existe en este mock y no se crea de nuevo', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        if (cmd === 'show gpon profile traffic') return Promise.resolve('Profile name :SMARTOLT-1G-DOWN\n 1024000 1024000 512 1023');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        {
          ponInterface: 'gpon-olt_1/1/1',
          onuId: 1,
          modelTypeName: 'ZTE-F660',
          serialNumber: 'ZTEGC0123456',
          serviceVlan: 400,
          managementMethod: 'OMCI',
          operationMode: 'ROUTER',
        },
      );

      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('traffic-profile SMARTOLT-1G-DOWN ip cir'));
    });
  });

  describe('authorizeOnu() detecta rechazos reales de la OLT (bug real confirmado en vivo contra OLT_Tabara_Abajo, 2026-10-19: antes se reportaba éxito sin haber autorizado nada)', () => {
    const baseConfig = {
      ponInterface: 'gpon-olt_1/1/1',
      onuId: 2,
      modelTypeName: 'Generico',
      serialNumber: 'TEST0000FA11',
      serviceVlan: 400,
      managementMethod: 'OMCI' as const,
      operationMode: 'ROUTER' as const,
    };

    it('falla con ok:false si la OLT rechaza con formato "%Code <n>-<módulo> : <mensaje>" (ej. Tipo de ONU inválido)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        // El onu-type y el techo "SMARTOLT-1G-DOWN" ya existen -- esta
        // prueba es sobre el rechazo del script principal de autorización,
        // no sobre el aprovisionamiento de tipo/perfiles.
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :Generico');
        if (cmd === 'show gpon profile traffic') return Promise.resolve('Profile name :SMARTOLT-1G-DOWN\n 1024000 1024000 512 1023');
        if (cmd.startsWith('onu ')) return Promise.resolve('\r\n%Code 63904-GPONRM : Not support this ONU.\r\nOLT#');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('Not support this ONU');
      // No debe seguir ejecutando el resto del script tras el rechazo.
      expect(executeCommand).not.toHaveBeenCalledWith('write');
    });

    it('falla con ok:false si la OLT rechaza con formato "%Error <n>: <mensaje>"', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :Generico');
        if (cmd.startsWith('onu ')) return Promise.resolve('\r\n%Error 10: Invalid parameter!\r\nOLT#');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('Invalid parameter');
    });

    it('tolera "%Code 62391-GPONSRV : The entry is existed. This is a re-create operation." en "onu <id> type ... sn ..." y sigue con el resto del script -- bug real confirmado en vivo contra OLT_Tabara_Abajo (2026-10-20): un reintento tras una autorización previa que falló DESPUÉS de este paso dejaba el ONU ya registrado, y tratar esto como rechazo fatal nunca llegaba a aplicar tcont/vlan/service-port', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :Generico');
        if (cmd.startsWith('onu ')) {
          return Promise.resolve('\r\n%Code 62391-GPONSRV : The entry is existed. This is a re-create operation.\r\nOLT#');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('tolera "%Code 66661: The service is already existed." en "service-port ..." y sigue con el resto del script -- segundo mensaje real distinto confirmado en vivo contra OLT_Tabara_Abajo (2026-10-20), mismo significado que el "entry is existed" del paso "onu type sn": un reintento tras un fallo posterior a este paso no debe abortar de nuevo aquí', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :Generico');
        if (cmd.startsWith('service-port ')) {
          return Promise.resolve('\r\n%Code 66661: The service is already existed.\r\nOLT#');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('CONFIRMADO EN VIVO (2026-10-30, ONU CMDCDD4D131E): "no service-port <N>" nunca es fatal, sin importar lo que responda la OLT -- es puramente preparatorio para destruir y recrear el service-port con la VLAN correcta, evitando el desajuste silencioso entre capas (service-port en una VLAN vieja mientras el cableado OMCI ya usa la nueva)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :Generico');
        if (cmd === 'no service-port 1') return Promise.resolve('%Error 10: Invalid parameter!');
        return Promise.resolve('\r\n.[Successful]\r\nOLT#');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('no service-port 1');
      // Sigue creando el service-port de todas formas, pese al rechazo del "no" previo.
      expect(executeCommand).toHaveBeenCalledWith('service-port 1 vport 1 user-vlan 400 vlan 400');
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('tolera "%Code 63873-GPONRM : GEM port already exists." en "gemport 1 flow 1" (y comandos similares) sin abortar', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :Generico');
        if (cmd === 'gemport 1 flow 1') {
          return Promise.resolve('\r\n%Code 63873-GPONRM : GEM port already exists.\r\nOLT#');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('CONFIRMADO EN VIVO (2026-11-03, ONU CMDCDD4D131E): si "switchport-bind switch_0/1 iphost 1" ya existía, fuerza un re-enlace limpio (no switchport-bind ... -> switchport-bind ...) en vez de confiar ciegamente -- el running-config real de esta ONU no traía ese bind pese a que la OLT había tolerado "already exists"', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :Generico');
        if (cmd === 'switchport-bind switch_0/1 iphost 1') {
          return Promise.resolve('\r\n%Code 63869-GPONRM : Record already exists.\r\nOLT#');
        }
        return Promise.resolve('\r\n.[Successful]\r\nOLT#');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(true);
      const calledCommands = executeCommand.mock.calls.map((c: any[]) => c[0]);
      const firstAttemptIdx = calledCommands.indexOf('switchport-bind switch_0/1 iphost 1');
      const noBindIdx = calledCommands.indexOf('no switchport-bind switch_0/1 iphost 1');
      expect(firstAttemptIdx).toBeGreaterThanOrEqual(0);
      expect(noBindIdx).toBeGreaterThan(firstAttemptIdx);
      // Debe reintentar "switchport-bind switch_0/1 iphost 1" una SEGUNDA vez después del "no".
      expect(calledCommands.filter((c) => c === 'switchport-bind switch_0/1 iphost 1')).toHaveLength(2);
    });

    it('responde ok:false si el re-enlace de "switchport-bind switch_0/1 iphost 1" (canal de SERVICIO) también es rechazado con un error real (no "already exists")', async () => {
      let bindAttempts = 0;
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :Generico');
        if (cmd === 'show gpon profile traffic') return Promise.resolve('Profile name :SMARTOLT-1G-DOWN\n 1024000 1024000 512 1023');
        if (cmd === 'switchport-bind switch_0/1 iphost 1') {
          bindAttempts++;
          if (bindAttempts === 1) return Promise.resolve('\r\n%Code 63869-GPONRM : Record already exists.\r\nOLT#');
          return Promise.resolve('\r\n%Error 10: Invalid parameter!\r\nOLT#');
        }
        return Promise.resolve('\r\n.[Successful]\r\nOLT#');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('switchport-bind switch_0/1 iphost 1');
      expect(executeCommand).not.toHaveBeenCalledWith('write');
    });

    it('tolera rechazo OMCI en comandos secundarios como "security-mgmt" (unknown ME) sin abortar la autorización ni omitir el write', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :Generico');
        if (cmd === 'show gpon profile traffic') return Promise.resolve('Profile name :SMARTOLT-1G-DOWN\n 1024000 1024000 512 1023');
        if (cmd.startsWith('security-mgmt')) {
          return Promise.resolve('\r\n%Code 63993-GPONRM : ONT return error:unknown ME.\r\nOLT#');
        }
        return Promise.resolve('\r\n.[Successful]\r\nOLT#');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('security-mgmt');
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('un "%Code" que NO menciona "existed" sigue tratándose como rechazo fatal, sin importar el comando', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :Generico');
        if (cmd === 'show gpon profile traffic') return Promise.resolve('Profile name :SMARTOLT-1G-DOWN\n 1024000 1024000 512 1023');
        if (cmd.startsWith('tcont ')) {
          return Promise.resolve('\r\n%Code 10: Invalid parameter!\r\nOLT#');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        baseConfig,
      );

      expect(result.ok).toBe(false);
      expect(executeCommand).not.toHaveBeenCalledWith('write');
    });

    it('tiene éxito y ejecuta "write" cuando ningún comando es rechazado', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        return Promise.resolve('\r\n.[Successful]\r\nOLT#');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { ...baseConfig, modelTypeName: 'ZTE-F660' },
      );

      expect(result.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('tolera que la OLT rechace "no onu <id>" (ej. "does not exist" si la ONU nunca existió) sin abortar la autorización -- mejor esfuerzo a propósito: nada que borrar no es un error', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        if (cmd.startsWith('no onu ')) {
          return Promise.resolve('\r\n%Code 63905-GPONRM : ONU does not exist.\r\nOLT#');
        }
        return Promise.resolve('\r\n.[Successful]\r\nOLT#');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { ...baseConfig, modelTypeName: 'ZTE-F660' },
      );

      expect(result.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('no onu 2');
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('borra la ONU antes de recrearla -- "no onu <id>" se manda ANTES de "onu <id> type ... sn ..." dentro de la misma sesión', async () => {
      const callOrder: string[] = [];
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        callOrder.push(cmd);
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        return Promise.resolve('\r\n.[Successful]\r\nOLT#');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { ...baseConfig, modelTypeName: 'ZTE-F660' },
      );

      const noOnuIdx = callOrder.indexOf('no onu 2');
      const createOnuIdx = callOrder.indexOf('onu 2 type ZTE-F660 sn TEST0000FA11');
      expect(noOnuIdx).toBeGreaterThanOrEqual(0);
      expect(createOnuIdx).toBeGreaterThan(noOnuIdx);
    });

    it('trata rechazos en el canal secundario de gestión (ej. flow mode 2 con "%Code 63953 Flow does not exist") como advertencia no fatal, preservando la provisión de internet y ejecutando write', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :HUAWEY-HG8546M');
        if (cmd.startsWith('flow mode 2')) {
          return Promise.resolve('\r\n%Code 63953-GPONRM : Flow does not exist.\r\nOLT#');
        }
        return Promise.resolve('\r\n.[Successful]\r\nOLT#');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        {
          ...baseConfig,
          modelTypeName: 'HUAWEY-HG8546M',
          managementMethod: 'TR069',
          tr069Url: 'http://10.46.0.1:7547/',
          tr069Vlan: 46,
        },
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('Flow does not exist');
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('simula operador humano y reintenta automáticamente un comando si la OLT devuelve "%Error 20200: Invalid input detected"', async () => {
      let attempts = 0;
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        if (cmd === 'interface gpon-olt_1/1/1') {
          attempts++;
          if (attempts === 1) {
            return Promise.resolve('\r\n%Error 20200: Invalid input detected at \'^\' marker.Invalid command\r\nOLT#');
          }
          return Promise.resolve('\r\nOLT(config-if)#');
        }
        return Promise.resolve('\r\n.[Successful]\r\nOLT#');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { ...baseConfig, modelTypeName: 'ZTE-F660' },
      );

      expect(result.ok).toBe(true);
      expect(attempts).toBe(2);
      expect(executeCommand).toHaveBeenCalledWith('write');
    });
  });

  describe('applyTr069Management() trata el push OMCI de TR-069/ACS como mejor esfuerzo, no crítico (bug real confirmado en vivo contra OLT_Tabara_Abajo, 2026-10-20: "%Code 63990-GPONRM : ONT return error: command processing error." en "tr069-mgmt 1 acs <url>") -- Etapa 2 del flujo de 3 etapas, separada de authorizeOnu()', () => {
    const tr069Config = {
      ponInterface: 'gpon-olt_1/2/15',
      onuId: 1,
      modelTypeName: 'HUAWEY-HG8546M',
      serialNumber: 'CMDCDD4D131E',
      serviceVlan: 404,
      tr069Url: 'http://acs.sumtech.com.do:7547',
      tr069Vlan: 46,
      managementMethod: 'TR069' as const,
      operationMode: 'ROUTER' as const,
    };

    it('si el ONT rechaza "tr069-mgmt ... acs ..." a nivel OMCI, el resto del script (incluido "write") igual se ejecuta y el resultado es ok:true con "warning"', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('tr069-mgmt') && cmd.includes(' acs ')) {
          return Promise.resolve('\r\n%Code 63990-GPONRM : ONT return error:command processing error.\r\nOLT#');
        }
        return Promise.resolve('');
      });
      const rebootOnu = jest.fn().mockResolvedValue(undefined);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('TR-069/ACS');
      expect(result.warning).toContain('ONT return error');
      // CONFIRMADO EN VIVO SmartOLT (2026-11-01): ambas reglas 998+999 deben ejecutarse.
      expect(executeCommand).toHaveBeenCalledWith('security-mgmt 998 state enable mode forward ingress-type lan protocol web https');
      expect(executeCommand).toHaveBeenCalledWith('security-mgmt 999 state enable ingress-type lan protocol tr069');
      expect(rebootOnu).not.toHaveBeenCalled();
      expect(executeCommand).toHaveBeenCalledWith('end');
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('si TODO el bloque TR-069 tiene éxito, guarda y verifica SIN reiniciar la ONU', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      const rebootOnu = jest.fn().mockResolvedValue(undefined);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(rebootOnu).not.toHaveBeenCalled();
      expect(executeCommand).not.toHaveBeenCalledWith('reboot');
      expect(executeCommand).toHaveBeenCalledWith('show gpon onu detail-info gpon-onu_1/2/15:1');
      expect(executeCommand).toHaveBeenCalledWith('ip dhcp snooping enable');
      expect(executeCommand).toHaveBeenCalledWith('ip dhcp snooping vlan 46');
      expect(executeCommand).toHaveBeenCalledWith('ip dhcp snooping control-port disable');
      // Aplicar configuración no envía comandos ni sentinels de reinicio.
      expect(executeCommand).not.toHaveBeenCalledWith(REBOOT_ONU_SENTINEL);
    });

    it('CONFIRMADO EN VIVO (2026-11-03, ONU CMDCDD4D131E): si "switchport-bind switch_0/1 iphost 2" ya existía, fuerza un re-enlace limpio -- la ONU quedaba con "ip-host 2 dhcp-enable" aplicado pero SIN este bind, así que el canal de gestión nunca recibía el DHCP', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'switchport-bind switch_0/1 iphost 2') {
          return Promise.resolve('\r\n%Code 63869-GPONRM : Record already exists.\r\nOLT#');
        }
        return Promise.resolve('');
      });
      const rebootOnu = jest.fn().mockResolvedValue(undefined);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      const calledCommands = executeCommand.mock.calls.map((c: any[]) => c[0]);
      expect(calledCommands).toContain('no switchport-bind switch_0/1 iphost 2');
      expect(calledCommands.filter((c) => c === 'switchport-bind switch_0/1 iphost 2')).toHaveLength(2);
    });

    it('si el re-enlace de "switchport-bind switch_0/1 iphost 2" también es rechazado con un error real, lo reporta como warning (mejor esfuerzo) en vez de abortar', async () => {
      let bindAttempts = 0;
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'switchport-bind switch_0/1 iphost 2') {
          bindAttempts++;
          if (bindAttempts === 1) return Promise.resolve('\r\n%Code 63869-GPONRM : Record already exists.\r\nOLT#');
          return Promise.resolve('\r\n%Error 20202: Invalid input detected!\r\nOLT#');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('switchport-bind switch_0/1 iphost 2');
    });

    it('tolera "%Code 63873-GPONRM : GEM port already exists." en "gemport 2 flow 2" sin generar warning (paso ya aplicado previamente)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'gemport 2 flow 2') {
          return Promise.resolve('\r\n%Code 63873-GPONRM : GEM port already exists.\r\nOLT#');
        }
        return Promise.resolve('');
      });
      const rebootOnu = jest.fn().mockResolvedValue(undefined);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(executeCommand).toHaveBeenCalledWith('gemport 2 flow 2');
      expect(executeCommand).toHaveBeenCalledWith('write');
      expect(rebootOnu).not.toHaveBeenCalled();
    });

    it('aplica y guarda sin invocar la API de reinicio aunque esta no esté disponible', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      const rebootOnu = jest.fn().mockRejectedValue(new Error('Timeout esperando confirmación de reinicio OMCI del ONT.'));
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(rebootOnu).not.toHaveBeenCalled();
      expect(executeCommand).toHaveBeenCalledWith('end');
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('un rechazo en un comando del bloque (ej. "flow mode 2" inválido) también es mejor esfuerzo -- el script completo generado por generateTr069ManagementScript() ES el bloque TR-069 (bug real corregido 2026-10-23: antes esto abortaba toda la Etapa 2 sin reportar warning)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'flow mode 2 tag-filter vlan-filter untag-filter discard') return Promise.resolve('\r\n%Code 10: Invalid parameter!\r\nOLT#');
        return Promise.resolve('');
      });
      const rebootOnu = jest.fn().mockResolvedValue(undefined);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('flow mode 2');
      // El resto del script y el write final siguen sin reiniciar la ONU.
      expect(executeCommand).toHaveBeenCalledWith('write');
      expect(rebootOnu).not.toHaveBeenCalled();
    });

    it('dos comandos rechazados en la MISMA corrida aparecen AMBOS en el warning final -- bug real corregido (2026-10-28): antes solo se reportaba el primer rechazo ("if (!warning)"), y los siguientes ni siquiera quedaban en los logs del servidor', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('tr069-mgmt 1 state unlock')) return Promise.resolve('\r\n%Code 63993-GPONRM : ONT return error:unknown ME.\r\nOLT#');
        if (cmd.startsWith('security-mgmt')) return Promise.resolve('\r\n%Code 63993-GPONRM : ONT return error:unknown ME.\r\nOLT#');
        return Promise.resolve('');
      });
      const rebootOnu = jest.fn().mockResolvedValue(undefined);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('tr069-mgmt 1 state unlock');
      expect(result.warning).toContain('security-mgmt');
      // El script completo debe seguir corriendo pese a ambos rechazos.
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('reporta el rechazo del ACS tras un intento y continúa hasta guardar sin reiniciar', async () => {
      const acsCommand = 'tr069-mgmt 1 acs ' + tr069Config.tr069Url;
      const executeCommand = jest.fn().mockImplementation((cmd: string) =>
        Promise.resolve(cmd === acsCommand
          ? '%Code 63990-GPONRM : ONT return error:command processing error.'
          : ''),
      );
      const rebootOnu = jest.fn().mockRejectedValue(new Error('No se debe reiniciar al configurar'));
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('ONT return error');
      expect(executeCommand.mock.calls.filter(([cmd]) => cmd === acsCommand)).toHaveLength(1);
      expect(rebootOnu).not.toHaveBeenCalled();
      expect(executeCommand).not.toHaveBeenCalledWith('reboot');
      const commands = executeCommand.mock.calls.map(([cmd]) => cmd);
      const acsIndex = commands.indexOf(acsCommand);
      expect(commands.indexOf('tr069-mgmt 1 tag pri 2 vlan 46')).toBeGreaterThan(acsIndex);
      expect(commands.indexOf('security-mgmt 999 state enable ingress-type lan protocol tr069')).toBeGreaterThan(acsIndex);
      expect(commands.lastIndexOf('write')).toBeGreaterThan(acsIndex);
      // El ACS ahora participa en el mismo pacing genérico que los demás
      // comandos (recortado a 100ms el 2026-11-06, requisito de <=10s).
      const acsCallOrder = executeCommand.mock.invocationCallOrder[acsIndex];
      const delayMock = jest.spyOn<any, any>(driver, 'delay').mock;
      const pacingIndex = delayMock.invocationCallOrder.findIndex((order) => order > acsCallOrder);
      expect(delayMock.calls[pacingIndex]).toEqual([100]);
    });

    it('tolera un ACS ya existente sin reintentar ni reiniciar', async () => {
      const acsCommand = 'tr069-mgmt 1 acs ' + tr069Config.tr069Url;
      const executeCommand = jest.fn().mockImplementation((cmd: string) =>
        Promise.resolve(cmd === acsCommand ? '%Code 63869-GPONRM : Record already exists.' : ''),
      );
      const rebootOnu = jest.fn();
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(executeCommand.mock.calls.filter(([cmd]) => cmd === acsCommand)).toHaveLength(1);
      expect(rebootOnu).not.toHaveBeenCalled();
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('reporta un warning real si "Config state" queda en "fail" tras aplicar, aunque NINGÚN comando individual haya sido rechazado -- bug real confirmado (2026-10-23) comparando running-config reales: una ONU terminó con "tr069-mgmt"/"veip ... host 2" apuntando a un iphost 2 que nunca se creó, sin ningún %Error/%Code visible', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show gpon onu detail-info')) {
          return Promise.resolve('\r\nONU interface: gpon-onu_1/2/15:1\r\n  Config state:        fail\r\n  Phase state:         working\r\nOLT#');
        }
        return Promise.resolve('');
      });
      const rebootOnu = jest.fn().mockResolvedValue(undefined);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('Config state');
      expect(result.warning).toContain('fail');
      expect(executeCommand).toHaveBeenCalledWith('show gpon onu detail-info gpon-onu_1/2/15:1');
    });

    it('hace polling de la convergencia OMCI sin reiniciar; si pasa de fail a success no reporta warning', async () => {
      let detailInfoAttempts = 0;
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show gpon onu detail-info')) {
          detailInfoAttempts++;
          const state = detailInfoAttempts < 3 ? 'fail' : 'success';
          return Promise.resolve(`\r\nONU interface: gpon-onu_1/2/15:1\r\n  Config state:        ${state}\r\n  Phase state:         working\r\nOLT#`);
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });
      const delaySpy = jest.spyOn<any, any>(driver, 'delay');

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(detailInfoAttempts).toBe(3);
      // 3 esperas antes de los 3 intentos de detail-info (recortadas a
      // 0.5s/1s/1.5s el 2026-11-06, requisito de <=10s) -- debe cortar en
      // cuanto ve "success" en el 3er y último intento del presupuesto.
      const detailInfoDelays = delaySpy.mock.calls.map((c: any[]) => c[0]).filter((ms: number) => [500, 1000, 1500].includes(ms));
      expect(detailInfoDelays).toEqual([500, 1000, 1500]);
    });

    it('si "Config state" sigue en "fail" tras agotar el presupuesto completo de polling (3 intentos), reporta el warning -- ahora como señal confiable, no una carrera perdida de antemano', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show gpon onu detail-info')) {
          return Promise.resolve('\r\nONU interface: gpon-onu_1/2/15:1\r\n  Config state:        fail\r\n  Phase state:         working\r\nOLT#');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('Config state');
      expect(result.warning).toContain('fail');
      const detailInfoCalls = executeCommand.mock.calls.filter((c: any[]) => c[0].startsWith('show gpon onu detail-info'));
      expect(detailInfoCalls).toHaveLength(3);
    });

    it('si un intento intermedio de lectura falla (ej. timeout de Telnet), sigue intentando en vez de abortar el polling', async () => {
      let detailInfoAttempts = 0;
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show gpon onu detail-info')) {
          detailInfoAttempts++;
          if (detailInfoAttempts === 1) {
            return Promise.reject(new Error('Timeout de Telnet'));
          }
          return Promise.resolve('\r\nONU interface: gpon-onu_1/2/15:1\r\n  Config state:        success\r\n  Phase state:         working\r\nOLT#');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(detailInfoAttempts).toBe(2);
    });

    it('NO agrega ningún warning si "Config state" queda en "success" y nada fue rechazado', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show gpon onu detail-info')) {
          return Promise.resolve('\r\nONU interface: gpon-onu_1/2/15:1\r\n  Config state:        success\r\n  Phase state:         working\r\nOLT#');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
    });

    it('no tumba el resultado si "show gpon onu detail-info" falla al verificar -- mejor esfuerzo, igual que el resto de la verificación', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show gpon onu detail-info')) {
          return Promise.reject(new Error('Timeout de Telnet'));
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
    });
  });

  describe('applyTr069Management() es AUTOSUFICIENTE: asegura tcont2/gemport2/service-port2 ella misma (ensureTr069TransportWithSession) -- decisión de negocio (2026-10-30): "Autorizar ONU en la OLT" (Etapa 1) ya no crea esta capa (se quitó el selector de Red TR-069 de ese modal para que Etapa 1 sea siempre solo Internet), así que Etapa 2 ya no puede asumir que existe', () => {
    const tr069Config = {
      ponInterface: 'gpon-olt_1/2/15',
      onuId: 1,
      modelTypeName: 'HUAWEY-HG8546M',
      serialNumber: 'CMDCDD4D131E',
      serviceVlan: 400,
      tr069Url: 'http://acs.sumtech.com.do:7547',
      tr069Vlan: 46,
      managementMethod: 'TR069' as const,
      operationMode: 'ROUTER' as const,
    };

    beforeEach(() => {
      jest.spyOn<any, any>(driver, 'delay').mockResolvedValue(undefined);
    });

    it('crea tcont2/gemport2/service-port2 ANTES de entrar a "pon-onu-mng", con "no service-port 2" antes de crearlo (mismo criterio que Etapa 1)', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      const calledCommands = executeCommand.mock.calls.map((c: any[]) => c[0]);
      const ifaceIdx = calledCommands.indexOf('interface gpon-onu_1/2/15:1');
      const tcontIdx = calledCommands.indexOf('tcont 2 profile SMARTOLT-VOIPMNG-10M');
      const gemportIdx = calledCommands.indexOf('gemport 2 tcont 2');
      const noServicePortIdx = calledCommands.indexOf('no service-port 2');
      const servicePortIdx = calledCommands.indexOf('service-port 2 vport 2 user-vlan 46 vlan 46');
      const pomIdx = calledCommands.indexOf('pon-onu-mng gpon-onu_1/2/15:1');

      expect(ifaceIdx).toBeGreaterThanOrEqual(0);
      expect(tcontIdx).toBeGreaterThan(ifaceIdx);
      expect(gemportIdx).toBeGreaterThan(tcontIdx);
      expect(noServicePortIdx).toBeGreaterThan(gemportIdx);
      expect(servicePortIdx).toBeGreaterThan(noServicePortIdx);
      // La capa de transporte se cierra ("exit") y se escribe ANTES de pasar al bloque OMCI.
      expect(pomIdx).toBeGreaterThan(servicePortIdx);

      // BUG REAL CONFIRMADO EN VIVO (2026-10-30, ONU CMDCDD4D131E): la capa
      // de transporte debe cerrar con DOS "exit" (interface -> configure
      // terminal -> EXEC) antes de "write" -- con uno solo, la sesión se
      // quedaba en "(config)#" y el "configure terminal" del bloque OMCI de
      // abajo se rechazaba con "%Error 20200: Invalid input detected at
      // '^' marker" por ejecutarse en el nivel de CLI incorrecto. El
      // segmento INMEDIATAMENTE después de crear "service-port 2" (no
      // cualquier "exit" de la sesión -- ensureTcontProfileWithSession/
      // ensureTrafficProfileWithSession también usan "exit"/"write" al
      // crear sus perfiles, antes de este punto) debe ser exactamente
      // ["exit", "exit", "write"] antes de entrar a "pon-onu-mng". Entre
      // "write" y el "configure terminal" del bloque OMCI se intercala una
      // lectura acotada ("show onu running config <iface>", 2026-11-06) que
      // decide si ese bloque hace falta reenviar o ya está aplicado.
      expect(calledCommands.slice(servicePortIdx + 1, pomIdx)).toEqual([
        'exit', 'exit', 'write', 'show onu running config gpon-onu_1/2/15:1', 'configure terminal',
      ]);
    });

    it('responde ok:false (FATAL, no mejor esfuerzo) si la OLT rechaza "service-port 2 ..." con un error real -- a diferencia del resto del bloque TR-069, esto no puede tratarse como mejor esfuerzo: sin esto "gemport 2" nunca podría existir', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('service-port 2')) return Promise.resolve('%Error 10: Invalid parameter!');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('service-port 2');
      // Nunca debe haber llegado a entrar al bloque OMCI.
      expect(executeCommand).not.toHaveBeenCalledWith('pon-onu-mng gpon-onu_1/2/15:1');
    });

    it('responde ok:false si falta tr069Vlan -- no se puede crear "service-port 2 vport 2 user-vlan ... vlan ..." sin saber qué VLAN usar', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { ...tr069Config, tr069Vlan: undefined },
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('tr069Vlan');
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
    });

    it('aplica pacing humano (this.delay) entre CADA comando de la capa de transporte -- BUG REAL CONFIRMADO EN VIVO (2026-10-30, ONU CMDCDD4D131E): antes ensureTr069TransportWithSession no tenía NINGÚN pacing, así que su "write" final quedaba seguido de inmediato por el "configure terminal" del bloque OMCI y la OLT lo rechazaba con "%Error 20200: Invalid input detected at \'^\' marker"', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });
      const delaySpy = jest.spyOn<any, any>(driver, 'delay');

      await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      // Antes del fix, "delay" nunca se llamaba durante la capa de
      // transporte -- ahora debe llamarse al menos una vez por cada
      // comando real de esa capa (configure terminal/interface/tcont/
      // gemport/no service-port/service-port/exit/write).
      expect(delaySpy.mock.calls.length).toBeGreaterThanOrEqual(9);
    });

    it('reintenta UNA vez un comando de la capa de transporte si la OLT responde "%Error 20200" (glitch de buffer, no un rechazo lógico real)', async () => {
      let ifaceAttempts = 0;
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'interface gpon-onu_1/2/15:1') {
          ifaceAttempts += 1;
          if (ifaceAttempts === 1) {
            return Promise.resolve("^ %Error 20200: Invalid input detected at '^' marker.Invalid command.");
          }
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });
      jest.spyOn<any, any>(driver, 'delay').mockResolvedValue(undefined);

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(ifaceAttempts).toBe(2);
    });

    it('reintenta UNA vez el "configure terminal" del bloque OMCI si la OLT responde "%Error 20200" justo después de la capa de transporte -- reproduce EXACTAMENTE el error real reportado en producción', async () => {
      let transportConfigTerminalSeen = false;
      let omciConfigTerminalAttempts = 0;
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        // Perfiles ya existentes -- ensureTcontProfileWithSession/
        // ensureTrafficProfileWithSession no deben mandar su PROPIO
        // "configure terminal" (solo nos interesa contar el de la capa de
        // transporte y el del bloque OMCI).
        if (cmd === 'show gpon profile tcont') return Promise.resolve('Profile name :SMARTOLT-VOIPMNG-10M\r\n5 64 64 10240 1 low\r\n');
        if (cmd === 'show gpon profile traffic') return Promise.resolve('Profile name :SMARTOLT-1G-DOWN\n 1024000 1024000 512 1023');
        if (cmd === 'configure terminal') {
          if (!transportConfigTerminalSeen) {
            transportConfigTerminalSeen = true;
            return Promise.resolve('');
          }
          omciConfigTerminalAttempts += 1;
          if (omciConfigTerminalAttempts === 1) {
            return Promise.resolve("^ %Error 20200: Invalid input detected at '^' marker.Invalid command.");
          }
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });
      jest.spyOn<any, any>(driver, 'delay').mockResolvedValue(undefined);

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(omciConfigTerminalAttempts).toBe(2);
    });
  });

  describe('applyTr069Management()/authorizeOnu() tratan "no flow 2 pri 2 vlan"/"no vlan-filter iphost 2 pri 2 vlan"/"no tr069-mgmt 1 tag pri 2 vlan" como PURAMENTE PREPARATORIOS (isPreparatoryTeardownCommand) -- mismo criterio que "no service-port N": nunca generan warning ni abortan, sin importar lo que responda la OLT (típicamente "no existe" la primera vez que se aplica TR-069 a esta ONU)', () => {
    const tr069Config = {
      ponInterface: 'gpon-olt_1/2/15',
      onuId: 1,
      modelTypeName: 'HUAWEY-HG8546M',
      serialNumber: 'CMDCDD4D131E',
      serviceVlan: 400,
      tr069Url: 'http://acs.sumtech.com.do:7547',
      tr069Vlan: 46,
      managementMethod: 'TR069' as const,
      operationMode: 'ROUTER' as const,
    };

    beforeEach(() => {
      jest.spyOn<any, any>(driver, 'delay').mockResolvedValue(undefined);
    });

    it('applyTr069Management(): un rechazo en "no flow 2 pri 2 vlan 46"/"no vlan-filter iphost 2 pri 2 vlan 46"/"no tr069-mgmt 1 tag pri 2 vlan 46" (ej. "no existe" en la primera aplicación) NO genera warning', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (
          cmd === 'no flow 2 pri 2 vlan 46' ||
          cmd === 'no vlan-filter iphost 2 pri 2 vlan 46' ||
          cmd === 'no tr069-mgmt 1 tag pri 2 vlan 46'
        ) {
          return Promise.resolve('%Error 10: Invalid parameter!');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        tr069Config,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      const calledCommands = executeCommand.mock.calls.map((c: any[]) => c[0]);
      expect(calledCommands).toContain('no flow 2 pri 2 vlan 46');
      expect(calledCommands).toContain('no vlan-filter iphost 2 pri 2 vlan 46');
      expect(calledCommands).toContain('no tr069-mgmt 1 tag pri 2 vlan 46');
    });

    it('authorizeOnu(): el mismo rechazo en esos 3 comandos "no ..." (canal de gestión fusionado, ruta heredada) tampoco genera warning', async () => {
      const authConfig = {
        ponInterface: 'gpon-olt_1/1/1',
        onuId: 1,
        modelTypeName: 'ZTE-F660',
        serialNumber: 'ZTEGC0123456',
        serviceVlan: 400,
        tr069Url: 'http://acs.sumtech.com.do:7547',
        tr069Vlan: 46,
        managementMethod: 'TR069' as const,
        operationMode: 'ROUTER' as const,
      };
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :ZTE-F660');
        if (
          cmd === 'no flow 2 pri 2 vlan 46' ||
          cmd === 'no vlan-filter iphost 2 pri 2 vlan 46' ||
          cmd === 'no tr069-mgmt 1 tag pri 2 vlan 46'
        ) {
          return Promise.resolve('%Error 10: Invalid parameter!');
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.authorizeOnu(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        authConfig,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('no onu podría borrar otra ONU');
      const calledCommands = executeCommand.mock.calls.map((c: any[]) => c[0]);
      expect(calledCommands).toContain('no flow 2 pri 2 vlan 46');
      expect(calledCommands).toContain('no vlan-filter iphost 2 pri 2 vlan 46');
      expect(calledCommands).toContain('no tr069-mgmt 1 tag pri 2 vlan 46');
    });
  });

  describe('updateTr069AcsUrl() -- a diferencia de applyTr069Management(), un rechazo de "tr069-mgmt ... acs ..." es un error DURO, no un warning (solo toca el ACS, no re-cablea el resto del canal de gestión)', () => {
    const acsConfig = {
      ponInterface: 'gpon-olt_1/2/15',
      onuId: 1,
      tr069Url: 'http://10.254.0.1:7547',
    };

    it('si la OLT rechaza "tr069-mgmt 1 acs ..." el resultado es ok:false con el error real, y nunca llega a "write"', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('tr069-mgmt') && cmd.includes(' acs ')) {
          return Promise.resolve('\r\n%Code 63990-GPONRM : ONT return error:command processing error.\r\nOLT#');
        }
        return Promise.resolve('');
      });
      const rebootOnu = jest.fn().mockResolvedValue(undefined);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.updateTr069AcsUrl(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        acsConfig,
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('ONT return error');
      expect(executeCommand).not.toHaveBeenCalledWith('write');
      expect(rebootOnu).not.toHaveBeenCalled();
    });

    it('si la OLT acepta el cambio, manda solo "configure terminal"/"pon-onu-mng"/"tr069-mgmt 1 acs ..."/"end"/"write" -- sin re-tocar tcont/gemport/service-port/flow/vlan-filter/veip', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      const rebootOnu = jest.fn().mockResolvedValue(undefined);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.updateTr069AcsUrl(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        acsConfig,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(executeCommand.mock.calls.map((c: any[]) => c[0])).toEqual([
        'configure terminal',
        'pon-onu-mng gpon-onu_1/2/15:1',
        'tr069-mgmt 1 acs http://10.254.0.1:7547',
        'end',
        'write',
      ]);
      expect(rebootOnu).not.toHaveBeenCalled();
    });

    it('agrega "validate basic username/password" en el mismo comando cuando la Red TR-069 tiene credenciales de ACS', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });

      await driver.updateTr069AcsUrl(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        { ...acsConfig, tr069AcsUsername: 'soltcpe', tr069AcsPassword: 'FiEpcY4srQj6' },
      );

      expect(executeCommand).toHaveBeenCalledWith(
        'tr069-mgmt 1 acs http://10.254.0.1:7547 validate basic username soltcpe password FiEpcY4srQj6',
      );
    });

    it('actualiza el ACS sin invocar la API de reinicio aunque esta no esté disponible', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      const rebootOnu = jest.fn().mockRejectedValue(new Error('Timeout esperando confirmación de reinicio OMCI del ONT.'));
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu,
        close: jest.fn(),
      });

      const result = await driver.updateTr069AcsUrl(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        acsConfig,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(rebootOnu).not.toHaveBeenCalled();
      expect(executeCommand).not.toHaveBeenCalledWith('reboot');
      expect(executeCommand).toHaveBeenCalledWith('end');
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('si la OLT rechaza entrar a "pon-onu-mng" (ej. ONU inexistente), el resultado es ok:false y nunca intenta el comando del ACS', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('pon-onu-mng')) return Promise.resolve('\r\n%Error 20202: Invalid input detected.\r\nOLT#');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
      });

      const result = await driver.updateTr069AcsUrl(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        acsConfig,
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('pon-onu-mng');
      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('tr069-mgmt'));
    });
  });

  it('configureVlanTranslation() sigue señalando DRIVER_NOT_IMPLEMENTED: solo se confirmó el nombre del comando, no la sintaxis completa', async () => {
    const result = await driver.configureVlanTranslation(
      { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
      { interfaceName: 'gpon-olt_1/1/1', customerVlanId: 100, networkVlanId: 400 },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('no está implementada');
  });

  it('getAlarms() sigue señalando DRIVER_NOT_IMPLEMENTED: sin reconocimiento real de un comando de log para C320 todavía', async () => {
    await expect(
      driver.getAlarms({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' }),
    ).rejects.toThrow('no está implementada');
    expect(driver.getCapabilities().alarms).toBe(false);
  });

  it('tr069AutoProvisioning ya está en true -- CONFIRMADO EN VIVO (2026-10-24, ONU CMDCDD4D131E): el bloque completo (canal de gestión + TR-069) en una sola sesión atómica terminó registrándose en GenieACS', () => {
    expect(driver.getCapabilities().tr069AutoProvisioning).toBe(true);
  });

  it('dbaProfile (TCONT) ya está en true -- confirmado en vivo contra OLT_Tabara_Abajo (2026-10-19)', () => {
    expect(driver.getCapabilities().dbaProfile).toBe(true);
  });

  it('downstreamTrafficProfile ya está en true -- confirmado en vivo contra OLT_Tabara_Abajo (2026-10-19)', () => {
    expect(driver.getCapabilities().downstreamTrafficProfile).toBe(true);
  });

  it('onuTypeProfileProvisioning ya está en true -- sintaxis confirmada contra el manual oficial y corregida en vivo', () => {
    expect(driver.getCapabilities().onuTypeProfileProvisioning).toBe(true);
  });

  it('authorizeOnu() verifica que el onu-type ya exista en la OLT ANTES de correr el script de autorización, sin crearlo', async () => {
    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('Onu Type Name :HUAWEY-HG8546M');
      return Promise.resolve('\r\n.[Successful]\r\nOLT#');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.authorizeOnu(
      { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
      {
        ponInterface: 'gpon-olt_1/1/1',
        onuId: 1,
        modelTypeName: 'HUAWEY-HG8546M',
        ethPorts: 4,
        potsPorts: 2,
        serialNumber: 'ZTEGC0123456',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(true);
    const calledCommands = executeCommand.mock.calls.map((c) => c[0]);
    // Índice 2, no 1: el comando 0 es la verificación de seguridad "¿este
    // serial ya está autorizado en otro lado?" (show gpon onu by sn), y el 1
    // es "show gpon onu baseinfo" (comprobación de ocupación del slot).
    expect(calledCommands.indexOf('show onu-type gpon HUAWEY-HG8546M')).toBe(2);
    // Decisión de negocio (2026-10-29): ya NO se crea el onu-type aquí si
    // falta -- authorizeOnu() nunca debe mandar "onu-type-if ...".
    expect(calledCommands).not.toContain('onu-type-if HUAWEY-HG8546M eth_0/1-4');
    expect(calledCommands).not.toContain('onu-type-if HUAWEY-HG8546M pots_0/1-2');
  });

  it('authorizeOnu() falla rápido con ok:false si el onu-type NO existe todavía en la OLT -- ya no lo crea a ciegas con límites OMCI genéricos adivinados', async () => {
    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd.startsWith('show onu-type gpon')) return Promise.resolve('\r\n%Error: no such onu-type\r\nOLT#');
      return Promise.resolve('\r\n.[Successful]\r\nOLT#');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.authorizeOnu(
      { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
      {
        ponInterface: 'gpon-olt_1/1/1',
        onuId: 1,
        modelTypeName: 'HUAWEY-HG8546M',
        ethPorts: 4,
        potsPorts: 2,
        serialNumber: 'ZTEGC0123456',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('HUAWEY-HG8546M');
    expect(result.error).toContain('no existe');
    const calledCommands = executeCommand.mock.calls.map((c) => c[0]);
    // No debe haber intentado crear el onu-type ni tocar el puerto físico.
    expect(calledCommands).not.toContain('onu-type-if HUAWEY-HG8546M eth_0/1-4');
    expect(calledCommands).not.toEqual(expect.arrayContaining([expect.stringContaining('onu 1 type')]));
  });

  describe('verifyOnuProvisioning()', () => {
    it('valida exitosamente cuando Host ID: 2 tiene IP válida y se aprenden MACs en las VLANs esperadas', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show gpon remote-onu ip-host')) {
          return Promise.resolve(`
Onu interface: gpon-onu_1/2/15:1
Host ID: 1
  IP: 0.0.0.0
Host ID: 2
  IP: 10.46.10.15
  Mask: 255.255.255.0
  Gateway: 10.46.10.1
  MAC: b4:54:59:6f:12:04
OLT#`);
        }
        if (cmd.startsWith('show mac gpon onu')) {
          return Promise.resolve(`
Total mac address : 2
Mac Address       Port                   Vlan  Type
-----------------------------------------------------
b454.596f.1204    gpon-onu_1/2/15:1      400   Dynamic
c850.e912.3456    gpon-onu_1/2/15:1      46    Dynamic
OLT#`);
        }
        return Promise.resolve('');
      });

      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const verification = await driver.verifyOnuProvisioning(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/15',
        1,
        { expectedVlans: [400, 46] },
      );

      expect(verification.ok).toBe(true);
      expect(verification.mgmtIp).toBe('10.46.10.15');
      expect(verification.ipHostFound).toBe(true);
      expect(verification.learnedMacs).toHaveLength(2);
      expect(verification.warnings).toHaveLength(0);
    });

    it('genera warning si Host ID: 2 tiene IP 0.0.0.0 y falta una de las VLANs esperadas', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('show gpon remote-onu ip-host')) {
          return Promise.resolve(`
Host ID: 2
  IP: 0.0.0.0
OLT#`);
        }
        if (cmd.startsWith('show mac gpon onu')) {
          return Promise.resolve(`
b454.596f.1204    gpon-onu_1/2/15:1      400   Dynamic
OLT#`);
        }
        return Promise.resolve('');
      });

      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const verification = await driver.verifyOnuProvisioning(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/15',
        1,
        { expectedVlans: [400, 46] },
      );

      expect(verification.ok).toBe(false);
      expect(verification.mgmtIp).toBeUndefined();
      expect(verification.warnings.some((w) => w.includes('0.0.0.0'))).toBe(true);
      expect(verification.warnings.some((w) => w.includes('46'))).toBe(true);
    });
  });

  describe('getOnuMacTable() -- "show mac gpon onu" como método independiente, extraído de verifyOnuProvisioningWithSession para la pestaña de Auditoría de Aprovisionamiento', () => {
    it('parsea la tabla MAC sin depender del resto de verifyOnuProvisioning', async () => {
      const executeCommand = jest.fn().mockResolvedValue(`
Total mac address : 2
Mac Address       Port                   Vlan  Type
-----------------------------------------------------
b454.596f.1204    gpon-onu_1/2/15:1      400   Dynamic
c850.e912.3456    gpon-onu_1/2/15:1      46    Dynamic
OLT#`);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const macTable = await driver.getOnuMacTable(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/15',
        1,
      );

      expect(macTable).toEqual([
        { mac: 'b454.596f.1204', vlan: 400 },
        { mac: 'c850.e912.3456', vlan: 46 },
      ]);
      expect(executeCommand).toHaveBeenCalledWith('show mac gpon onu gpon-onu_1/2/15:1');
    });
  });

  describe('getOnuDetailInfo() -- "show gpon onu detail-info", campos confirmados en vivo (2026-10-28, OLT_Tabara_Abajo, ONU ECOM0F91DF9B)', () => {
    it('parsea Type y Config state de una salida real', async () => {
      const executeCommand = jest.fn().mockResolvedValue(`
Interface: gpon-onu_1/2/6:3
Type: EG8141A5-TR069
Config state: fail
Online Duration: 0h 11m 48s
OLT#`);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const info = await driver.getOnuDetailInfo(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        3,
      );

      expect(info.type).toBe('EG8141A5-TR069');
      expect(info.configState).toBe('fail');
      expect(info.onlineDuration).toBe('0h 11m 48s');
      expect(info.raw).toContain('EG8141A5-TR069');
      expect(executeCommand).toHaveBeenCalledWith('show gpon onu detail-info gpon-onu_1/2/6:3');
    });

    it('CONFIRMADO EN VIVO (2026-10-29, ONU ECOM0F91DF9B): parsea "Phase state: LOS" -- gap real del audit original, que nunca rastreaba la capa física y podía sugerir "Reaplicar TR-069" sobre una ONU sin señal óptica', async () => {
      const executeCommand = jest.fn().mockResolvedValue(`
ONU interface:         gpon-onu_1/2/6:2
Type:                HUAWEY-BT546XG-TR069
Phase state:         LOS
Config state:        success
Online Duration:     0h 0m 0s
OLT#`);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const info = await driver.getOnuDetailInfo(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        2,
      );

      expect(info.phaseState).toBe('LOS');
    });

    it('campos ausentes en la salida quedan undefined en vez de inventar un valor', async () => {
      const executeCommand = jest.fn().mockResolvedValue('Salida inesperada sin los campos conocidos\r\nOLT#');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const info = await driver.getOnuDetailInfo(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        3,
      );

      expect(info.type).toBeUndefined();
      expect(info.configState).toBeUndefined();
      expect(info.raw).toContain('Salida inesperada');
    });
  });

  describe('getOnuIpHost() -- "show gpon remote-onu ip-host" como método independiente, fuente REAL de IP de gestión para el camino ip-host/dhcp-ip ethuni (NO confundir con getOnuWanIp)', () => {
    it('parsea la IP de gestión del Host ID: 2', async () => {
      const executeCommand = jest.fn().mockResolvedValue(`
Host ID: 1
  IP: 0.0.0.0
Host ID: 2
  IP: 10.46.0.247
  MAC: e42d.7b0f.91e1
OLT#`);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const ipHost = await driver.getOnuIpHost(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        3,
      );

      expect(ipHost.mgmtIp).toBe('10.46.0.247');
      expect(ipHost.serviceIp).toBeUndefined();
      expect(ipHost.ipHostFound).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('show gpon remote-onu ip-host gpon-onu_1/2/6:3');
    });

    it('también parsea la IP de SERVICIO del Host ID: 1, por separado del Host ID: 2 -- gap real del audit original, que solo rastreaba gestión y dejaba invisible una falla en el canal de internet del cliente', async () => {
      const executeCommand = jest.fn().mockResolvedValue(`
Host ID: 1
  IP: 10.46.10.15
Host ID: 2
  IP: 10.46.0.247
OLT#`);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const ipHost = await driver.getOnuIpHost(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        3,
      );

      expect(ipHost.serviceIp).toBe('10.46.10.15');
      expect(ipHost.mgmtIp).toBe('10.46.0.247');
    });

    it('IP 0.0.0.0 en Host ID: 2 queda sin mgmtIp (sin IP real asignada)', async () => {
      const executeCommand = jest.fn().mockResolvedValue('\r\nHost ID: 2\r\n  IP: 0.0.0.0\r\nOLT#');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const ipHost = await driver.getOnuIpHost(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        3,
      );

      expect(ipHost.mgmtIp).toBeUndefined();
    });

    it('CONFIRMADO EN VIVO (2026-10-29, ONU ECOM0F91DF9B): formato real del firmware usa "IP addres:" (typo real del fabricante, sin la "s" final) y "Current IP address:" -- bug real corregido: el regex anterior esperaba "IP address:" pegado al ":" y nunca matcheaba ninguno de los dos, fallando en silencio para CUALQUIER IP real, no solo 0.0.0.0', async () => {
      const executeCommand = jest.fn().mockResolvedValue(`
Host ID:            1
IP addres:          0.0.0.0
Current IP address: 0.0.0.0
Host ID:            2
IP addres:          0.0.0.0
MAC address:        e42d.7b0f.91e1
Current IP address: 10.46.0.247
Current mask:       255.255.255.0
OLT#`);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const ipHost = await driver.getOnuIpHost(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        3,
      );

      // Prioriza "Current IP address" (valor realmente negociado por DHCP)
      // sobre "IP addres" (que puede quedar en 0.0.0.0 aun con DHCP activo).
      expect(ipHost.mgmtIp).toBe('10.46.0.247');
    });

    it('formato real sin ninguna IP asignada (ambos campos en 0.0.0.0 en Host ID: 2) sigue reportando sin IP de gestión', async () => {
      const executeCommand = jest.fn().mockResolvedValue(`
Host ID:            2
IP addres:          0.0.0.0
MAC address:        e42d.7b0f.91e1
Current IP address: 0.0.0.0
OLT#`);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const ipHost = await driver.getOnuIpHost(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        3,
      );

      expect(ipHost.mgmtIp).toBeUndefined();
    });
  });

  describe('applyWanIpFix() -- Opción A de recuperación de IP, CONFIRMADA EN VIVO (2026-10-30, OLT_Tabara_Abajo, ONU ECOM0F91DF9B): re-aplica "wan-ip" sin tocar el resto del cableado', () => {
    const connParams = { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' };

    // Salida real confirmada en vivo (2026-10-30, OLT_Tabara_Abajo): CVLAN
    // 400 tiene TRES nombres distintos de vlan-profile.
    const realVlanProfilesOutput = `
Profile name:  datavlan
Tag mode:      tag
CVLAN:         500
CVLAN priority:0

Profile name:  datadhcp
Tag mode:      tag
CVLAN:         400
CVLAN priority:0

Profile name:  videodhcp
Tag mode:      tag
CVLAN:         101
CVLAN priority:0

Profile name:  SMARTOLT-vlan46
Tag mode:      tag
CVLAN:         46
CVLAN priority:0

Profile name:  SMARTOLT-vlan400
Tag mode:      tag
CVLAN:         400
CVLAN priority:0

Profile name:  SMARTOLT-vlan4069
Tag mode:      tag
CVLAN:         4069
CVLAN priority:0

Profile name:  SMARTOLT-VLAN400
Tag mode:      tag
CVLAN:         400
CVLAN priority:0
`;

    it('lee "show gpon onu profile vlan" primero, prefiere el nombre que sigue la convención "SMARTOLT-vlan<N>" pese a que hay otros nombres para la misma CVLAN, y manda la secuencia exacta confirmada en vivo', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show gpon onu profile vlan') return Promise.resolve(realVlanProfilesOutput);
        if (cmd === 'configure terminal') return Promise.resolve('%Info 20272: Enter configuration commands, one per line. End with CTRL/Z.');
        if (cmd.startsWith('pon-onu-mng')) return Promise.resolve('');
        if (cmd.startsWith('wan-ip')) return Promise.resolve('');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyWanIpFix(connParams, 'gpon-olt_1/2/6', 2, { serviceVlan: 400, tr069Vlan: 4069 });

      expect(result.ok).toBe(true);
      expect(executeCommand.mock.calls.map((c: any[]) => c[0])).toEqual([
        'show gpon onu profile vlan',
        'show gpon onu profile vlan',
        'configure terminal',
        'pon-onu-mng gpon-onu_1/2/6:2',
        'wan-ip 1 mode dhcp vlan-profile SMARTOLT-vlan400 host 1',
        'wan-ip 2 mode dhcp vlan-profile SMARTOLT-vlan4069 host 2',
        'end',
        'write',
      ]);
    });

    it('omite "wan-ip 2" si la ONU no tiene VLAN de gestión (solo canal de servicio)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show gpon onu profile vlan') return Promise.resolve(realVlanProfilesOutput);
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      await driver.applyWanIpFix(connParams, 'gpon-olt_1/2/6', 2, { serviceVlan: 400 });

      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('wan-ip 2'));
    });

    it('responde ok:false con el mensaje de la OLT si rechaza "wan-ip 1", sin llegar a "write"', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show gpon onu profile vlan') return Promise.resolve(realVlanProfilesOutput);
        if (cmd.startsWith('wan-ip 1')) return Promise.resolve('%Error 10: Invalid parameter!');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyWanIpFix(connParams, 'gpon-olt_1/2/6', 2, { serviceVlan: 400, tr069Vlan: 4069 });

      expect(result.ok).toBe(false);
      expect(result.error).toContain('Invalid parameter');
      expect(executeCommand).not.toHaveBeenCalledWith('write');
    });

    it('responde ok:false SIN tocar la ONU si no existe ningún vlan-profile para la VLAN de servicio -- falla rápido antes de "configure terminal"', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show gpon onu profile vlan') return Promise.resolve(realVlanProfilesOutput);
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyWanIpFix(connParams, 'gpon-olt_1/2/6', 2, { serviceVlan: 999 });

      expect(result.ok).toBe(false);
      expect(result.error).toContain('999');
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
    });

    it('responde ok:false si hay varios vlan-profiles para la misma CVLAN y ninguno sigue la convención "SMARTOLT-vlan<N>" -- no adivina cuál usar', async () => {
      const ambiguousOutput = `
Profile name:  datavlan
Tag mode:      tag
CVLAN:         500
CVLAN priority:0

Profile name:  otravlan500
Tag mode:      tag
CVLAN:         500
CVLAN priority:0
`;
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show gpon onu profile vlan') return Promise.resolve(ambiguousOutput);
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyWanIpFix(connParams, 'gpon-olt_1/2/6', 2, { serviceVlan: 500 });

      expect(result.ok).toBe(false);
      expect(result.error).toContain('datavlan');
      expect(result.error).toContain('otravlan500');
    });
  });

  describe('applyServiceGemportFix() -- Opción B ("último recurso") de recuperación de IP, CONFIRMADA EN VIVO (2026-10-30, OLT_Tabara_Abajo, ONU ECOM0F91DF9B): borra flow/switchport-bind/veip de ambos canales y los reemplaza por "service/gemport"', () => {
    const connParams = { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' };

    it('manda primero el desmontaje (mejor esfuerzo) y luego "service/gemport", terminando en ok:true', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyServiceGemportFix(connParams, 'gpon-olt_1/2/6', 2, { serviceVlan: 400, tr069Vlan: 4069 });

      expect(result.ok).toBe(true);
            expect(executeCommand.mock.calls.map((c: any[]) => c[0])).toEqual([
        'configure terminal',
        'pon-onu-mng gpon-onu_1/2/6:2',
        'no wan 1',
        'no vlan wan 1',
        'no pppoe 1',
        'no wan-ip 1',
        'no wan-ip 2',
        'no tr069-mgmt 1 tag pri 2 vlan 4069',
        'no tr069-mgmt 1 acs',
        'no security-mgmt 998',
        'no security-mgmt 999',
        'no switchport-bind switch_0/1 iphost 1',
        'no switchport-bind switch_0/1 iphost 2',
        'no switchport-bind switch_0/1 veip 1',
        'no vlan-filter iphost 1 pri 0 vlan 400',
        'no vlan-filter iphost 1',
        'no vlan-filter-mode iphost 1',
        'no vlan-filter iphost 2 pri 2 vlan 4069',
        'no vlan-filter iphost 2',
        'no vlan-filter-mode iphost 2',
        'no ip-host 1',
        'no ip-host 2',
        'no gemport 1 flow 1',
        'no gemport 2 flow 2',
        'no flow 1 pri 0 vlan 400',
        'no flow 2 pri 2 vlan 4069',
        'no flow 1 switch switch_0/1',
        'no flow 2 switch switch_0/1',
        'no flow mode 1',
        'no flow mode 2',
        'no flow 1',
        'no flow 2',
        'service 1 gemport 1 vlan 400',
        'service 2 gemport 2 vlan 4069',
        'end',
        'write',
      ]);
    });

    it('tolera que la OLT rechace un "no ..." de desmontaje (ej. nada que borrar) sin abortar -- mejor esfuerzo a propósito', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('no flow 2 switch')) return Promise.resolve('%Error: no existe');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyServiceGemportFix(connParams, 'gpon-olt_1/2/6', 2, { serviceVlan: 400, tr069Vlan: 4069 });

      expect(result.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('CONFIRMADO EN VIVO (2026-10-30, ONU 699addf7-a473-430c-aa38-8ecc1ecaecd9): desenlaza "flow 1 switch switch_0/1" ADEMÁS de "flow 2" -- bug real: faltaba el de flow 1, dejando datos de flow asociados al gemport 1 y causando que la OLT rechazara "service 1 gemport 1 vlan ..." con "%Code 64010-GPONRM : Operation is forbidden for conflicting with flow data" (ZTE no permite mezclar flow-based y service/gemport-based en el mismo gemport)', async () => {
      const executeCommand = jest.fn().mockResolvedValue('');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyServiceGemportFix(connParams, 'gpon-olt_1/2/6', 2, { serviceVlan: 400, tr069Vlan: 4069 });

      expect(result.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('no flow 1 switch switch_0/1');
      // Debe desenlazarse ANTES de intentar crear "service 1 gemport 1 ...".
      const calledCommands = executeCommand.mock.calls.map((c: any[]) => c[0]);
      expect(calledCommands.indexOf('no flow 1 switch switch_0/1')).toBeLessThan(
        calledCommands.indexOf('service 1 gemport 1 vlan 400'),
      );
    });

    it('responde ok:false con el mensaje de la OLT si rechaza "service 1 gemport 1 vlan ..." (comando de reemplazo, no de desmontaje), sin llegar a "write"', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd.startsWith('service 1 gemport')) return Promise.resolve('%Error 10: Invalid parameter!');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyServiceGemportFix(connParams, 'gpon-olt_1/2/6', 2, { serviceVlan: 400, tr069Vlan: 4069 });

      expect(result.ok).toBe(false);
      expect(result.error).toContain('Invalid parameter');
      expect(executeCommand).not.toHaveBeenCalledWith('write');
    });
  });

  describe('getOnuWanIp() / getOnuTr069MgmtInfo() -- parseo mejor-esfuerzo, SIN muestra real confirmada en vivo (ver Plan_Implementacion_WanIp_VlanProfile_HGU.md Fase 0); "raw" siempre se devuelve completo', () => {
    it('getOnuWanIp: asigna la primera IP/MAC encontrada a host1 y la segunda a host2', async () => {
      const executeCommand = jest.fn().mockResolvedValue(`
WAN index: 1 (CVLAN 400)
  MAC: aabb.ccdd.eeff  IP: 192.168.1.50
WAN index: 2 (CVLAN 4069)
  MAC: 1122.3344.5566  IP: 10.46.0.247
OLT#`);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const wanIp = await driver.getOnuWanIp(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        3,
      );

      expect(wanIp.host1).toEqual({ ip: '192.168.1.50', mac: 'aabb.ccdd.eeff' });
      expect(wanIp.host2).toEqual({ ip: '10.46.0.247', mac: '1122.3344.5566' });
      expect(wanIp.raw).toContain('WAN index: 2');
      expect(executeCommand).toHaveBeenCalledWith('show gpon remote-onu wan-ip gpon-onu_1/2/6:3');
    });

    it('getOnuWanIp: CONFIRMADO EN VIVO (2026-10-29, ONU ECOM0F91DF9B) -- "%Code 64040-GPONRM : No relate information to show" para una ONU aprovisionada por ip-host (no por "wan-ip") no revienta, host1/host2 quedan undefined, raw conserva el mensaje de la OLT', async () => {
      const executeCommand = jest.fn().mockResolvedValue('\r\n%Code 64040-GPONRM : No relate information to show.\r\nOLT#');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const wanIp = await driver.getOnuWanIp(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        3,
      );

      expect(wanIp.host1).toBeUndefined();
      expect(wanIp.host2).toBeUndefined();
      expect(wanIp.raw).toContain('64040');
    });

    it('getOnuWanIp: sin ninguna IP en la salida (ej. 0.0.0.0 sin match numérico útil o equipo sin WAN asignada), host1/host2 quedan undefined', async () => {
      const executeCommand = jest.fn().mockResolvedValue('Sin datos de WAN para esta ONU\r\nOLT#');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const wanIp = await driver.getOnuWanIp(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        3,
      );

      expect(wanIp.host1).toBeUndefined();
      expect(wanIp.host2).toBeUndefined();
    });

    it('getOnuTr069MgmtInfo: extrae la URL del ACS y el admin status', async () => {
      const executeCommand = jest.fn().mockResolvedValue(`
Admin status: unlock
ACS: http://10.254.0.1:7547
Tag: priority: 2, vlan: 4069
OLT#`);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const info = await driver.getOnuTr069MgmtInfo(
        { host: '10.0.0.10', port: 23, username: 'admin', password: 'password' },
        'gpon-olt_1/2/6',
        3,
      );

      expect(info.adminStatus).toBe('unlock');
      expect(info.acsUrl).toBe('http://10.254.0.1:7547');
      expect(info.vlanTag).toBe('4069');
      expect(executeCommand).toHaveBeenCalledWith('show gpon remote-onu tr069-mgmt gpon-onu_1/2/6:3');
    });
  });

  describe('Secuencia y plantilla estricta de aprovisionamiento', () => {
    it('genera exactamente la secuencia de 6 fases y orden jerárquico OMCI según plantilla', () => {
      const commands = driver.generateAuthorizationScript({
        ponInterface: 'gpon-olt_1/2/15',
        onuId: 1,
        modelTypeName: 'HUAWEY-HG8546M',
        serialNumber: 'CMDCDD4D131E',
        clientName: 'Test_3',
        description: 'zone_Azua_Tabara_Abajo_authd_20261027',
        serviceVlan: 400,
        tcontProfile: 'SMARTOLT-100M-UP',
        trafficProfile: undefined,
        managementMethod: 'TR069',
        operationMode: 'ROUTER',
        tr069Vlan: 46,
        tr069Url: 'http://10.69.69.1:14501',
        tr069AcsUsername: 'soltcpe',
        tr069AcsPassword: 'FiEpcY4srQj6',
      });

      // Validar fases
      const p1 = commands.indexOf('interface gpon-olt_1/2/15');
      const p2 = commands.indexOf('interface gpon-onu_1/2/15:1');
      const p3 = commands.indexOf('pon-onu-mng gpon-onu_1/2/15:1');
      expect(p1).toBeGreaterThanOrEqual(0);
      expect(p2).toBeGreaterThan(p1);
      expect(p3).toBeGreaterThan(p2);

      // Fase 3 Flows -- ya NO manda "flow 1 switch switch_0/1" (ver
      // generateAuthorizationScript, BUG REAL CONFIRMADO EN VIVO
      // 2026-11-03): ese comando de más impedía que la ONU levantara IP.
      expect(commands).toContain('flow 1 switch switch_0/1');
      const f1Mode = commands.indexOf('flow mode 1 tag-filter vlan-filter untag-filter discard');
      const f1Pri = commands.indexOf('flow 1 pri 0 vlan 400');
      const f1Gem = commands.indexOf('gemport 1 flow 1');
      expect(f1Pri).toBeGreaterThan(f1Mode);
      expect(f1Gem).toBeGreaterThan(f1Pri);

      // Fase 4 Switchport bind
      const bind1 = commands.indexOf('switchport-bind switch_0/1 iphost 1');
      const bind2 = commands.indexOf('switchport-bind switch_0/1 iphost 2');
      const bindVeip = commands.indexOf('switchport-bind switch_0/1 veip 1');
      expect(bind1).toBeGreaterThan(f1Gem);
      expect(bind2).toBeGreaterThan(bind1);
      expect(bindVeip).toBeGreaterThan(bind2);

      // Fase 5 IP-Host (solo ip-host 2 tiene dhcp-enable, ip-host 1 no lleva DHCP)
      expect(commands).not.toContain('ip-host 1 dhcp-enable enable ping-response enable traceroute-response enable');
      const iph2 = commands.indexOf('ip-host 2 dhcp-enable enable ping-response enable traceroute-response enable');
      const iph1Vlan = commands.indexOf('vlan-filter iphost 1 pri 0 vlan 400');
      expect(iph2).toBeGreaterThan(bind2);
      expect(iph1Vlan).toBeGreaterThan(iph2);

      // Fase 6 App / TR-069
      const acs = commands.indexOf(
        'tr069-mgmt 1 acs http://10.69.69.1:14501 validate basic username soltcpe password FiEpcY4srQj6',
      );
      expect(acs).toBeGreaterThan(iph1Vlan);

      // Cierre
      expect(commands.slice(-3)).toEqual(['exit', 'exit', 'write']);
    });
  });

  describe('rebootOnu() y factoryResetOnu()', () => {
    it('rebootOnu() ejecuta configure terminal, entra a pon-onu-mng, llama a session.rebootOnu() y hace exit', async () => {
      const driver = new ZteC320Driver();
      const executeCommand = jest.fn().mockResolvedValue('OLT#');
      const rebootOnuMock = jest.fn().mockResolvedValue(undefined);
      const close = jest.fn().mockResolvedValue(undefined);

      (driver as any).createSession = jest.fn().mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        rebootOnu: rebootOnuMock,
        close,
      });

      const res = await driver.rebootOnu({ host: '10.0.0.1', port: 23, username: 'u', password: 'p' }, '1/1/1', 1);

      expect(res.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('configure terminal');
      expect(executeCommand).toHaveBeenCalledWith('pon-onu-mng gpon-onu_1/1/1:1');
      expect(rebootOnuMock).toHaveBeenCalled();
      expect(close).toHaveBeenCalled();
    });

    it('factoryResetOnu() ejecuta configure terminal, entra a pon-onu-mng, llama a session.factoryResetOnu() y hace exit', async () => {
      const driver = new ZteC320Driver();
      const executeCommand = jest.fn().mockResolvedValue('OLT#');
      const factoryResetMock = jest.fn().mockResolvedValue(undefined);
      const close = jest.fn().mockResolvedValue(undefined);

      (driver as any).createSession = jest.fn().mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        factoryResetOnu: factoryResetMock,
        close,
      });

      const res = await driver.factoryResetOnu({ host: '10.0.0.1', port: 23, username: 'u', password: 'p' }, '1/1/1', 1);

      expect(res.ok).toBe(true);
      expect(executeCommand).toHaveBeenCalledWith('configure terminal');
      expect(executeCommand).toHaveBeenCalledWith('pon-onu-mng gpon-onu_1/1/1:1');
      expect(factoryResetMock).toHaveBeenCalled();
      expect(close).toHaveBeenCalled();
    });
  });

});

describe('ZteTelnetSession.executeCommand() -- bug real de producción (2026-10-17)', () => {
  // Fake socket mínimo: EventEmitter + write(), igual a la interfaz que
  // net.Socket expone y que executeCommand() consume.
  function createFakeSocket() {
    const emitter = new EventEmitter() as EventEmitter & { write: jest.Mock; destroy: jest.Mock; removeListener: any };
    emitter.write = jest.fn();
    emitter.destroy = jest.fn();
    return emitter;
  }

  it('resuelve aunque el "--More--" final y el prompt de retorno lleguen en el MISMO chunk (la OLT no siempre espera la tecla de avance)', async () => {
    const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
    const fakeSocket = createFakeSocket();
    (session as any).socket = fakeSocket;

    // Reproduce exactamente el log real: 3 páginas "--More--" seguidas del
    // contenido final + el prompt, todo en una sola emisión de 'data' (tal
    // como ocurrió contra OLT_Tabara_Abajo, puerto 1/2/5).
    const finalChunk =
      'gpon-onu_1/2/5:40   HUAWEY-BT54 sn      SN:HWTC469FB39E         ready\r\n' +
      '                    6XG                                         \r\n' +
      '--More--' +
      ' \b \b\b \b\b \b\b \b\b \b\b \b\b \b\b \b\b \bOLT-TABARA-ABAJO#';

    const promise = session.executeCommand('show gpon onu baseinfo gpon-olt_1/2/5', 5000);

    fakeSocket.emit('data', Buffer.from('gpon-onu_1/2/5:1 ... ready\r\n--More--'));
    fakeSocket.emit('data', Buffer.from(finalChunk));

    const result = await promise;

    expect(result).toContain('HWTC469FB39E');
    // La corrección clave: NO debe quedar colgado esperando un chunk que
    // nunca llega porque la OLT ya mandó todo (incluido el prompt).
  });

  it('sigue funcionando en el caso normal: "--More--" en un chunk, contenido+prompt en el siguiente', async () => {
    const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
    const fakeSocket = createFakeSocket();
    (session as any).socket = fakeSocket;

    const promise = session.executeCommand('show card', 5000);

    fakeSocket.emit('data', Buffer.from('Rack Shelf Slot ...\r\n--More--'));
    fakeSocket.emit('data', Buffer.from('Rack Shelf Slot resto...\r\nOLT-TABARA-ABAJO#'));

    const result = await promise;

    expect(result).toContain('resto');
    expect(fakeSocket.write).toHaveBeenCalledWith(' ');
  });

  it('falla de inmediato (sin esperar el timeout completo) si la OLT pide una confirmación interactiva inesperada', async () => {
    const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
    const fakeSocket = createFakeSocket();
    (session as any).socket = fakeSocket;

    // Reproduce el bug real: "exit" en vez de "end" al salir de
    // "pon-onu-mng" dispara esta pregunta, que el driver no puede responder
    // genéricamente (la OLT quedaría pendiente del yes/no para siempre).
    const promise = session.executeCommand('exit', 20000);

    fakeSocket.emit(
      'data',
      Buffer.from('\r\nThe configuration is changed,confirm to logout without saving? [yes/no]:'),
    );

    await expect(promise).rejects.toThrow(/confirmación interactiva/i);
  });

  it('rebootOnu() responde el prompt interactivo "[yes/no]:" con "yes" y resuelve cuando vuelve el prompt de la OLT -- CONFIRMADO EN VIVO contra OLT_Tabara_Abajo (2026-10-20, ONU CMDCDD4D131E): a diferencia de executeCommand(), este SÍ debe responder esa confirmación en vez de rechazar', async () => {
    const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
    const fakeSocket = createFakeSocket();
    (session as any).socket = fakeSocket;

    const promise = session.rebootOnu(5000);

    fakeSocket.emit('data', Buffer.from('\r\nConfirm to reboot? [yes/no]:'));
    expect(fakeSocket.write).toHaveBeenCalledWith('yes\r\n');

    fakeSocket.emit('data', Buffer.from('\r\n(gpon-onu-mng)#'));

    await expect(promise).resolves.toBeUndefined();
    expect(fakeSocket.write).toHaveBeenCalledWith('reboot\r\n');
  });

  it('rebootOnu() rechaza si el prompt "[yes/no]:" nunca llega (timeout) -- quien llame esto debe tratarlo como mejor esfuerzo, igual que el resto del bloque TR-069', async () => {
    const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
    const fakeSocket = createFakeSocket();
    (session as any).socket = fakeSocket;

    const promise = session.rebootOnu(50);

    await expect(promise).rejects.toThrow(/timeout/i);
  });

  it('factoryResetOnu() responde el prompt interactivo "[yes/no]:" con "yes" y resuelve cuando vuelve el prompt de la OLT', async () => {
    const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
    const fakeSocket = createFakeSocket();
    (session as any).socket = fakeSocket;

    const promise = session.factoryResetOnu(5000);

    fakeSocket.emit('data', Buffer.from('\r\nConfirm to restore factory? [yes/no]:'));
    expect(fakeSocket.write).toHaveBeenCalledWith('yes\r\n');

    fakeSocket.emit('data', Buffer.from('\r\n(gpon-onu-mng)#'));

    await expect(promise).resolves.toBeUndefined();
    expect(fakeSocket.write).toHaveBeenCalledWith('restore factory\r\n');
  });

  it('factoryResetOnu() resuelve directamente si la OLT devuelve el prompt sin pedir confirmacion interactiva', async () => {
    const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
    const fakeSocket = createFakeSocket();
    (session as any).socket = fakeSocket;

    const promise = session.factoryResetOnu(5000);

    fakeSocket.emit('data', Buffer.from('\r\n(gpon-onu-mng)#'));

    await expect(promise).resolves.toBeUndefined();
    expect(fakeSocket.write).toHaveBeenCalledWith('restore factory\r\n');
  });

  it('factoryResetOnu() rechaza inmediatamente si la OLT devuelve error', async () => {
    const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
    const fakeSocket = createFakeSocket();
    (session as any).socket = fakeSocket;

    const promise = session.factoryResetOnu(5000);

    fakeSocket.emit('data', Buffer.from('\r\n%Error 10100: Invalid command\r\n(gpon-onu-mng)#'));

    await expect(promise).rejects.toThrow(/%Error 10100/);
  });

  it('factoryResetOnu() rechaza si el prompt "[yes/no]:" nunca llega (timeout)', async () => {
    const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
    const fakeSocket = createFakeSocket();
    (session as any).socket = fakeSocket;

    const promise = session.factoryResetOnu(50);

    await expect(promise).rejects.toThrow(/timeout/i);
  });


  describe('close() -- bug real corregido (2026-10-29): antes escribía "exit\\r\\n" y destruía el socket de inmediato, sin esperar el prompt interactivo "[yes/no]:" que la OLT dispara si hay cambios sin guardar, dejando potencialmente la sesión colgada del lado del equipo', () => {
    it('sesión "dirty" (tras "configure terminal"): si la OLT pregunta "[yes/no]:" al hacer exit, responde "yes" antes de destruir el socket', async () => {
      const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
      const fakeSocket = createFakeSocket();
      (session as any).socket = fakeSocket;
      (session as any).dirty = true;

      const closePromise = session.close();

      expect(fakeSocket.write).toHaveBeenCalledWith('exit\r\n');
      fakeSocket.emit(
        'data',
        Buffer.from('\r\nThe configuration is changed,confirm to logout without saving? [yes/no]:'),
      );

      await closePromise;

      expect(fakeSocket.write).toHaveBeenCalledWith('yes\r\n');
      expect(fakeSocket.destroy).toHaveBeenCalled();
    });

    it('sesión "dirty" sin prompt interactivo (caso normal, ya se hizo "write" antes): destruye tras el margen de gracia, sin quedarse esperando para siempre', async () => {
      const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
      const fakeSocket = createFakeSocket();
      (session as any).socket = fakeSocket;
      (session as any).dirty = true;

      await session.close();

      expect(fakeSocket.write).toHaveBeenCalledWith('exit\r\n');
      expect(fakeSocket.destroy).toHaveBeenCalled();
    });

    it('sesión de solo lectura (nunca entró a "configure terminal"): destruye de inmediato, sin mandar "exit" ni esperar ningún margen de gracia -- no debe penalizar con latencia extra a operaciones de solo lectura (show *)', async () => {
      const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
      const fakeSocket = createFakeSocket();
      (session as any).socket = fakeSocket;
      (session as any).dirty = false;

      await session.close();

      expect(fakeSocket.write).not.toHaveBeenCalled();
      expect(fakeSocket.destroy).toHaveBeenCalled();
    });

    it('marca la sesión como "dirty" al ejecutar "configure terminal"', async () => {
      const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
      const fakeSocket = createFakeSocket();
      (session as any).socket = fakeSocket;

      const promise = session.executeCommand('configure terminal', 5000);
      fakeSocket.emit('data', Buffer.from('\r\nOLT-TABARA-ABAJO(config)#'));
      await promise;

      expect((session as any).dirty).toBe(true);
    });

    it('no revienta si el socket ya es null (close() llamado dos veces)', async () => {
      const session = new ZteTelnetSession({ host: '10.0.0.10', port: 23, username: 'admin', password: 'password' });
      (session as any).socket = null;

      await expect(session.close()).resolves.toBeUndefined();
    });
  });
});
