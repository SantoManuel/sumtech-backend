import { buildZteWanCommands, configureOnuWanWithSession, matchesZteWanConfiguration, parseZteWanConfiguration, validateOmciWanParams, verifyZteVlanProfile } from './zte-c320-wan';
import { ConfigureOnuWanParams } from '../ports/onu-wan.types';

const input: ConfigureOnuWanParams = {
  onuInterface: 'gpon-onu_1/2/1:4', serialNumber: 'HWTC1234', username: 'cliente@example', password: 'private-123!',
  profile: { oltId: 'olt-1', enabled: true, validation: 'PILOT', serialNumber: 'HWTC1234', oltFirmware: 'V2', onuFirmware: 'V1', vendorTypeName: 'HG8546M', vlanProfile: 'Internet400', serviceVlan: 400, wanIndex: 3, hostId: 1, auth: 'auto', evidence: 'Laboratorio de pruebas' },
};
const config = (line = '') => `pon-onu-mng ${input.onuInterface}\n ${line}\n!\npon-onu-mng gpon-onu_1/2/1:5\n wan-ip 3 mode dhcp\n!`;
const configured = config('wan-ip 3 mode pppoe username cliente@example password private-123! vlan-profile Internet400 host 1');
const detail = 'Serial number: HWTC1234\nType: HG8546M\nConfig state: success';
const vlanProfileOutput = 'Profile name: Internet400\nTag mode: tag\nCVLAN: 400\nCVLAN priority: 0';

describe('ZTE C320 OMCI WAN pilot recipe', () => {
  it('parses only the target block and redacts the password', () => {
    const result = parseZteWanConfiguration(configured, input.onuInterface, 3);
    expect(result).toMatchObject({ mode: 'pppoe', username: 'cliente@example', hostId: 1 });
    expect(JSON.stringify(result)).not.toContain(input.password);
    expect(result.evidence).toContain('password ***');
  });

  it('does not interpret unknown output as an absent WAN', () => {
    expect(() => parseZteWanConfiguration('ONU table not available', input.onuInterface, 3)).toThrow('no contiene');
  });

  it('rejects a named VLAN profile that maps to another service VLAN', () => {
    expect(() => verifyZteVlanProfile(vlanProfileOutput, 'Internet400', 401)).toThrow('no coincide');
    expect(() => verifyZteVlanProfile(vlanProfileOutput, 'Internet400', 400)).not.toThrow();
  });

  it.each(['injected\nwrite', 'bad;token', 'white space', '"quoted"'])('rejects unrepresentable credentials before I/O: %s', password => {
    expect(() => validateOmciWanParams({ ...input, password })).toThrow('caracteres');
  });

  it('applies the selected WAN index without deleting or reauthorizing an ONU', async () => {
    let reads = 0;
    const session: any = { executeCommand: jest.fn(async command => {
      if (command.startsWith('show gpon onu detail-info')) return detail;
      if (command === 'show gpon onu profile vlan') return vlanProfileOutput;
      if (command === 'show running-config') return reads++ ? configured : config();
      return '';
    }) };
    const result = await configureOnuWanWithSession(session, input);
    expect(result.status).toBe('APPLIED');
    const commands = session.executeCommand.mock.calls.map(c => c[0]);
    expect(commands).toContain('wan-ip 3 mode pppoe username cliente@example password private-123! vlan-profile Internet400 host 1');
    expect(commands).toContain('write');
    expect(commands.some(c => /^no onu|tr069-mgmt|reboot/.test(c))).toBe(false);
  });

  it('fails before writing when the physical slot belongs to a different serial', async () => {
    const session: any = { executeCommand: jest.fn().mockResolvedValue(detail.replace('HWTC1234', 'OTHER')) };
    await expect(configureOnuWanWithSession(session, input)).rejects.toThrow('no coincide');
    expect(session.executeCommand).toHaveBeenCalledTimes(1);
  });

  it('reports an uncertain outcome after a disconnect while writing and does not retry', async () => {
    const session: any = { executeCommand: jest.fn(async command => {
      if (command.startsWith('show gpon onu detail-info')) return detail;
      if (command === 'show gpon onu profile vlan') return vlanProfileOutput;
      if (command === 'show running-config') return config();
      if (command.startsWith('wan-ip')) throw new Error(`timeout password ${input.password}`);
      return '';
    }) };
    const result = await configureOnuWanWithSession(session, input);
    expect(result.status).toBe('UNKNOWN');
    expect(JSON.stringify(result)).not.toContain(input.password);
    expect(session.executeCommand.mock.calls.filter(c => c[0].startsWith('wan-ip'))).toHaveLength(1);
  });

  it('un binding wan-ip sobrante de un intento anterior ("%Code 63869: Record already exists.") se re-enlaza limpio y completa el resto del script (estilo WAN_IP legado)', async () => {
    let reads = 0;
    let firstAttempt = true;
    const wanIpLine = 'wan-ip 3 mode pppoe username cliente@example password private-123! vlan-profile Internet400 host 1';
    const session: any = { executeCommand: jest.fn(async command => {
      if (command.startsWith('show gpon onu detail-info')) return detail;
      if (command === 'show gpon onu profile vlan') return vlanProfileOutput;
      if (command === 'show running-config') return reads++ ? configured : config();
      if (command === wanIpLine && firstAttempt) {
        firstAttempt = false;
        return '%Code 63869-GPONRM : Record already exists.';
      }
      return '';
    }) };
    const result = await configureOnuWanWithSession(session, input);
    expect(result.status).toBe('APPLIED');
    const commands = session.executeCommand.mock.calls.map(c => c[0]);
    expect(commands).toContain('no wan-ip 3');
    expect(commands.filter(c => c === wanIpLine)).toHaveLength(2);
  });

  it('un binding wan-ip que sigue rechazado con un error real tras el re-enlace sigue siendo fatal (estilo WAN_IP legado)', async () => {
    const wanIpLine = 'wan-ip 3 mode pppoe username cliente@example password private-123! vlan-profile Internet400 host 1';
    let attempts = 0;
    const session: any = { executeCommand: jest.fn(async command => {
      if (command.startsWith('show gpon onu detail-info')) return detail;
      if (command === 'show gpon onu profile vlan') return vlanProfileOutput;
      if (command === 'show running-config') return config();
      if (command === wanIpLine) {
        attempts += 1;
        return attempts === 1 ? '%Code 63869-GPONRM : Record already exists.' : '%Code 10: Invalid parameter!';
      }
      return '';
    }) };
    const result = await configureOnuWanWithSession(session, input);
    expect(result.status).toBe('UNKNOWN');
    expect(result.warning).toContain('re-enlazar');
    expect(session.executeCommand.mock.calls.map(c => c[0])).toContain('no wan-ip 3');
  });
});

describe('ZTE WAN service recipe supplied for Internet PPPoE', () => {
  const serviceInput: ConfigureOnuWanParams = {
    ...input,
    // hostId === wanIndex: el estilo WAN_SERVICE manda un comando directo
    // sin ninguna línea de binding que los relacione (ver
    // validateOmciWanProfile) -- a diferencia del perfil WAN_IP de más
    // arriba (wanIndex: 3, hostId: 1), que sí puede usar números distintos
    // porque "wan-ip N mode ... host H" los mapea explícitamente.
    profile: { ...input.profile, commandStyle: 'WAN_SERVICE', hostId: 3, vlanProfile: undefined, auth: undefined, ethUniPorts: '1-4', ssidPorts: '1-4' },
  };
  // Comando directo (sin "wan N ethuni/service" ni "vlan wan N") desde el
  // 2026-12-04: ese binding era redundante con lo que generateAuthorizationScript()
  // ya deja enlazado en Etapa 1 (mismo host/índice por defecto) y causó un
  // rechazo real en producción ("%Code 63869-GPONRM : Record already
  // exists.") al reintentar -- ver Informe_Comparacion_Comandos_OMCI_WAN_vs_RunningConfig_Real.md.
  const lines = ['pppoe 3 nat enable user cliente@example password private-123!'];
  // Formato legado de 4 líneas (binding + host + credenciales + vlan wan)
  // que el driver SIGUE pudiendo leer (parseZteWanConfiguration ya
  // reconocía ambos formatos como WAN_SERVICE) -- usado solo en los tests de
  // lectura/verificación de ONUs que ya quedaron en ese estado de antes de
  // este cambio, nunca generado por buildZteWanCommands.
  const legacyServiceLines = [
    'wan 3 ethuni 1-4 ssid 1-4 service internet',
    'wan 3 service internet host 1 pppoe',
    'pppoe 1 nat enable user cliente@example password private-123!',
    'vlan wan 3 mode tag vlan 400',
  ];
  const dump = (commands: string[]) => `pon-onu-mng ${input.onuInterface}\n ${commands.join('\n ')}\n!`;
  const createSession = (after = dump(lines)) => {
    let reads = 0;
    return { executeCommand: jest.fn(async command => {
      if (command.startsWith('show gpon onu detail-info')) return detail;
      if (command === 'show running-config' || command.startsWith('show onu running config')) return reads++ ? after : dump([]);
      return '';
    }) } as any;
  };

  it('generates the direct pppoe command with nat enable, without any wan/wan-ip binding (ZTE C320/C300)', () => {
    expect(buildZteWanCommands(serviceInput)).toEqual(lines);
    expect(buildZteWanCommands(serviceInput)[0]).toContain(' nat enable');
  });

  it('sends standard command options without a lab registration or declared firmware', async () => {
    const automatic = { ...serviceInput, profile: { ...serviceInput.profile, validation: 'STANDARD' as const, vendorTypeName: '', onuFirmware: '', oltFirmware: '' } };
    const result = await configureOnuWanWithSession(createSession(), automatic);
    expect(result.status).toBe('APPLIED');
  });

  it('uses the configured WAN index and PPP host instead of hardcoded example values', () => {
    expect(buildZteWanCommands({ ...serviceInput, profile: { ...serviceInput.profile, serviceVlan: 410, wanIndex: 4, hostId: 4, ethUniPorts: '1-2', ssidPorts: '2' } })).toEqual([
      'pppoe 4 nat enable user cliente@example password private-123!',
    ]);
  });

  it('applies the recipe, limpia primero cualquier binding "wan N" sobrante, y cierra con end/write', async () => {
    const session = createSession();
    const result = await configureOnuWanWithSession(session, serviceInput);
    expect(result.status).toBe('APPLIED');
    const commands = session.executeCommand.mock.calls.map(c => c[0]);
    const start = commands.indexOf('configure terminal');
    expect(commands.slice(start, start + 6)).toEqual(['configure terminal', `pon-onu-mng ${input.onuInterface}`, 'no wan 3', ...lines, 'end', 'write']);
    expect(commands.some(c => /^(wan-ip|wan \d+ |vlan wan|tr069-mgmt|reboot)/.test(c))).toBe(false);
    expect(commands).not.toContain('show gpon onu profile vlan');
    expect(JSON.stringify(result)).not.toContain(input.password);
  });

  it('la limpieza preparatoria "no wan N" nunca afecta el resultado, aunque la OLT la rechace', async () => {
    const session = createSession();
    const original = session.executeCommand.getMockImplementation();
    session.executeCommand.mockImplementation(async command => command === 'no wan 3' ? '%Code 10: Invalid parameter!' : original(command));
    const result = await configureOnuWanWithSession(session, serviceInput);
    expect(result.status).toBe('APPLIED');
  });

  it('parses a combined credentials/NAT readback (legacy wan-service format) and does not expose encrypted password data', () => {
    const observed = parseZteWanConfiguration(dump([legacyServiceLines[0], legacyServiceLines[1], 'pppoe 1 user cliente@example password encrypted PRIVATE_CIPHER nat enable', legacyServiceLines[3]]), input.onuInterface, 3);
    expect(matchesZteWanConfiguration(observed, serviceInput.profile, input.username)).toBe(true);
    expect(JSON.stringify(observed)).not.toContain('PRIVATE_CIPHER');
    expect(observed.evidence).toContain('password ***');
  });

  it('accepts expanded port lists in readback (legacy wan-service format) as equivalent to the requested ranges', () => {
    const observed = parseZteWanConfiguration(dump([legacyServiceLines[0].replace('ethuni 1-4 ssid 1-4', 'ethuni 1,2,3,4 ssid 1 2 3 4'), ...legacyServiceLines.slice(1)]), input.onuInterface, 3);
    expect(matchesZteWanConfiguration(observed, serviceInput.profile, input.username)).toBe(true);
  });

  it.each([
    ['NAT absent', legacyServiceLines.filter(l => !l.includes('nat enable'))],
    ['NAT disabled', legacyServiceLines.map(l => l.replace('nat enable', 'nat disable'))],
    ['different VLAN', legacyServiceLines.map(l => l.replace('vlan 400', 'vlan 401'))],
    ['different LAN binding', legacyServiceLines.map(l => l.replace('ethuni 1-4', 'ethuni 1-2'))],
    ['different SSID binding', legacyServiceLines.map(l => l.replace('ssid 1-4', 'ssid 1'))],
    ['different service', legacyServiceLines.map(l => l.replace('service internet host', 'service other host'))],
  ])('keeps the operation unconfirmed for %s (legacy wan-service readback)', async (_name, output) => {
    const result = await configureOnuWanWithSession(createSession(dump(output)), serviceInput);
    expect(result.status).toBe('VERIFYING');
  });

  it('generates the direct DHCP ip-host command for OMCI on ZTE C320/C300', () => {
    const dhcpInput: ConfigureOnuWanParams = {
      ...serviceInput,
      wanMode: 'DHCP',
      username: undefined,
      password: undefined,
    };
    expect(buildZteWanCommands(dhcpInput)).toEqual([
      'ip-host 3 dhcp-enable enable ping-response enable traceroute-response enable',
    ]);
  });

  it('generates the direct Static IP ip-host command for OMCI on ZTE C320/C300', () => {
    const staticInput: ConfigureOnuWanParams = {
      ...serviceInput,
      wanMode: 'STATIC',
      username: undefined,
      password: undefined,
      wanStaticIp: '192.168.100.50',
      wanStaticMask: '255.255.255.0',
      wanStaticGw: '192.168.100.1',
    };
    expect(buildZteWanCommands(staticInput)).toEqual([
      'ip-host 3 ip 192.168.100.50 mask 255.255.255.0 gateway 192.168.100.1 ping-response enable traceroute-response enable',
    ]);
  });

  it('parses direct commands in pon-onu-mng without full service bindings', () => {
    const rawDirectPppoe = dump(['pppoe 1 nat enable user tt3 password ttx']);
    const observedPppoe = parseZteWanConfiguration(rawDirectPppoe, input.onuInterface, 1);
    expect(observedPppoe.mode).toBe('pppoe');
    expect(observedPppoe.username).toBe('tt3');
    expect(observedPppoe.natEnabled).toBe(true);

    const rawDirectDhcp = dump(['ip-host 1 dhcp-enable enable ping-response enable traceroute-response enable']);
    const observedDhcp = parseZteWanConfiguration(rawDirectDhcp, input.onuInterface, 1);
    expect(observedDhcp.mode).toBe('dhcp');
    expect(observedDhcp.dhcpEnabled).toBe(true);
  });

  it.each(['4-1', '0', '1-5', '1\nwrite', '1;end'])('rejects invalid bindings before any CLI write: %s', ports => {
    expect(() => buildZteWanCommands({ ...serviceInput, profile: { ...serviceInput.profile, ethUniPorts: ports } })).toThrow();
  });

  it('stops without applying the rest when the direct WAN command is rejected with a real error', async () => {
    const session = createSession();
    const original = session.executeCommand.getMockImplementation();
    session.executeCommand.mockImplementation(async command => command === lines[0] ? '%Code 63993 : unknown ME' : original(command));
    const result = await configureOnuWanWithSession(session, serviceInput);
    expect(result.status).toBe('UNKNOWN');
    expect(result.warning).toContain('63993');
    expect(session.executeCommand.mock.calls.map(c => c[0])).not.toContain('write');
  });

  it('does not overwrite a PPP host already attached to another WAN', async () => {
    const session = createSession();
    session.executeCommand.mockImplementation(async command => command.startsWith('show gpon onu detail-info') ? detail : dump(['wan 4 service internet host 3 pppoe']));
    await expect(configureOnuWanWithSession(session, serviceInput)).rejects.toThrow('otra WAN');
    expect(session.executeCommand.mock.calls.map(c => c[0])).not.toContain('configure terminal');
  });

  it('does not mix WAN-IP and WAN service for an existing WAN', async () => {
    const session = createSession();
    session.executeCommand.mockImplementation(async command => command.startsWith('show gpon onu detail-info') ? detail : configured);
    await expect(configureOnuWanWithSession(session, serviceInput)).rejects.toThrow('otra receta');
  });
});
