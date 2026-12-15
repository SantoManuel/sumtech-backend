import { HiosoDriver, HiosoTelnetSession } from './hioso.driver';
import { DriverNotImplementedError } from '../ports/olt-driver.port';
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, '../../../../test/fixtures/hioso', name), 'utf8');

describe('HiosoDriver', () => {
  let driver: HiosoDriver;

  beforeEach(() => {
    driver = new HiosoDriver();
  });

  it('debe estar definido', () => {
    expect(driver).toBeDefined();
  });

  it('solo declara capacidades reales: todo menos chassisCards (sin chasis modular) y tr069AutoProvisioning (EPON sin mecanismo para esto)', () => {
    expect(driver.getCapabilities()).toEqual({
      omciWanPppoe: false,
      testConnection: true,
      systemInfo: true,
      systemHealth: true,
      chassisCards: false,
      discoverInterfaces: true,
      configureVlan: true,
      onuDiscovery: true,
      onuOpticalPower: true,
      onuAuthorize: true,
      onuAdminState: true,
      onuDelete: true,
      interfaceAdminState: true,
      dbaProfile: false,
      vlanTranslation: false,
      alarms: true,
      tr069AutoProvisioning: false,
      onuPassiveImport: false,
      vlanDiscovery: true,
      tcontDiscovery: false,
      trafficDiscovery: false,
      downstreamTrafficProfile: false,
      onuTypeProfileProvisioning: false,
      onuReboot: true,
      onuFactoryReset: true,
      batchTr069AcsUpdate: false,
      onuInfoUpdate: true,
      onuTypeDiscovery: true,
    });
  });

  it('getCapabilityNotes() explica chassisCards como "no aplica" (hardware sin chasis modular), no como "falta implementar"', () => {
    const notes = driver.getCapabilityNotes();
    expect(notes.chassisCards).toMatch(/sin chasis modular/i);
    expect(Object.keys(notes).sort()).toEqual(['chassisCards', 'tr069AutoProvisioning']);
  });

  it('getCapabilityNotes() explica tr069AutoProvisioning como "no puede apuntar al ACS por OMCI, pero sí prepara la VLAN de gestión"', () => {
    const notes = driver.getCapabilityNotes();
    expect(notes.tr069AutoProvisioning).toMatch(/OMCI/i);
    expect(notes.tr069AutoProvisioning).toMatch(/VLAN de gestión/i);
  });

  it('devuelve ok:false con mensaje legible si el host OLT no es alcanzable', async () => {
    const result = await driver.testConnection({
      host: '192.0.2.1',
      port: 23,
      username: 'admin',
      password: 'wrong',
      timeoutMs: 300,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();
  });

  it('parsea show version + show system (firmware, modelo, uptime) con la evidencia real capturada', async () => {
    const versionOut = fixture('show_version.txt');
    const systemOut = fixture('show_system.txt');

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show version') return Promise.resolve(versionOut);
        if (cmd === 'show system') return Promise.resolve(systemOut);
        throw new Error(`comando inesperado en el test: ${cmd}`);
      }),
      close: jest.fn(),
    });

    const result = await driver.getSystemInfo({
      host: '172.16.100.5',
      port: 2324,
      username: 'admin',
      password: 'admin',
    });

    expect(result.vendor).toBe('HiOSO');
    expect(result.model).toBe('EPON');
    expect(result.firmwareVersion).toBe('V1.1.21');
    expect(result.uptime).toBe('1h 54m 38s');
  });

  it('parsea show interfaces status y distingue puertos Epon (PON) de uplinks', async () => {
    const statusOut = fixture('show_interfaces_status.txt');

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(statusOut),
      close: jest.fn(),
    });

    const result = await driver.discoverInterfaces({
      host: '172.16.100.5',
      port: 2324,
      username: 'admin',
      password: 'admin',
    });

    const epon1 = result.find((i) => i.name === 'epon 1/1');
    expect(epon1).toBeDefined();
    expect(epon1!.type).toBe('PON');
    expect(epon1!.slot).toBe(1);
    expect(epon1!.port).toBe(1);
    expect(epon1!.operState).toBe('DOWN');
    expect(epon1!.adminState).toBe('UP');

    const eponPorts = result.filter((i) => i.type === 'PON');
    expect(eponPorts).toHaveLength(4);

    const ge1 = result.find((i) => i.name === 'gigabitethernet 1/1');
    expect(ge1).toBeDefined();
    expect(ge1!.type).toBe('UPLINK');

    const tenGe1 = result.find((i) => i.name === 'ten-gigabitethernet 1/1');
    expect(tenGe1).toBeDefined();
    expect(tenGe1!.type).toBe('UPLINK');
    // Ten-Gigabit Ethernet 1/1 no tiene bloque de "Current Status" en la
    // salida real (SFP no presente) -> sin evidencia de "Up", se asume DOWN.
    expect(tenGe1!.operState).toBe('DOWN');
  });

  it('parsea show process cpu + show memory + show system (CPU%, memoria% y uptime en segundos) con evidencia real', async () => {
    const cpuOut = fixture('show_process_cpu.txt');
    const memOut = fixture('show_memory.txt');
    const systemOut = fixture('show_system.txt');

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show process cpu') return Promise.resolve(cpuOut);
        if (cmd === 'show memory') return Promise.resolve(memOut);
        if (cmd === 'show system') return Promise.resolve(systemOut);
        throw new Error(`comando inesperado en el test: ${cmd}`);
      }),
      close: jest.fn(),
    });

    const result = await driver.getSystemHealth({
      host: '172.16.100.5',
      port: 2324,
      username: 'admin',
      password: 'admin',
    });

    expect(result.cpuUsagePercent).toBe(6);
    // Used 37304 / Total 256544 ≈ 14.54% -> redondeado a 15
    expect(result.memoryUsagePercent).toBe(15);
    // 1h 54m 38s
    expect(result.uptimeSeconds).toBe(1 * 3600 + 54 * 60 + 38);
    // Sin evidencia real de temperatura de chasis en este equipo
    expect(result.temperatureCelsius).toBeUndefined();
  });

  it('getCards() sigue señalando DRIVER_NOT_IMPLEMENTED: este hardware no tiene chasis modular', async () => {
    await expect(
      driver.getCards({ host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' }),
    ).rejects.toThrow(DriverNotImplementedError);
  });

  it('parsea la potencia óptica real de un ONU online y calcula la atenuación con el SFP OLT', async () => {
    const onlineOut = fixture('show_onu_optical-ddm_online.txt');
    const sfpOut = fixture('show_epon_optical-ddm.txt');

    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd.includes('show onu optical-ddm')) return Promise.resolve(onlineOut);
      if (cmd.includes('show epon 1/1 optical-ddm')) return Promise.resolve(sfpOut);
      return Promise.resolve('');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.getOnuOpticalPower(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'epon 1/1:2',
    );

    expect(executeCommand).toHaveBeenCalledWith('show onu optical-ddm epon 1/1 2');
    expect(executeCommand).toHaveBeenCalledWith('show epon 1/1 optical-ddm');
    expect(result.rxDbm).toBe(-4.43);
    expect(result.txDbm).toBe(2.32);
    expect(result.downRxDbm).toBe(-4.43);
    expect(result.attenuationDb).toBe(15.45);
  });

  it('getOnuOpticalPower() no inventa valores cuando el ONU está offline/invalid', async () => {
    const offlineOut = fixture('show_onu_optical-ddm_offline.txt');

    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(offlineOut),
      close: jest.fn(),
    });

    const result = await driver.getOnuOpticalPower(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'epon 1/1:1',
    );

    expect(result.rxDbm).toBeUndefined();
    expect(result.txDbm).toBeUndefined();
    expect(result.raw).toContain('offline');
  });

  it('getUnconfiguredOnus() con ponInterface explícito: parsea show onu upgrade-state, descarta la fila Down (binding viejo) y usa la MAC como serialNumber', async () => {
    const upgradeStateOut = fixture('show_onu_upgrade-state.txt');

    const executeCommand = jest.fn().mockResolvedValue(upgradeStateOut);
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.getUnconfiguredOnus(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'epon 1/1',
    );

    expect(executeCommand).toHaveBeenCalledWith('show onu upgrade-state epon 1/1');
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      ponInterface: 'epon 1/1',
      onuIndex: '2',
      serialNumber: '04:b0:e7:d3:09:a6',
      vendor: 'HiOSO',
    });
  });

  it('getUnconfiguredOnus() tras un delete: reporta las ONUs "Down"/"MpcpDiscovery" (físicamente presentes, reintentando registro) en vez de descartarlas (bug real confirmado en producción 2026-12-14, ver fixture capturada en vivo)', async () => {
    const upgradeStateOut = fixture('show_onu_upgrade-state_post_delete.txt');

    const executeCommand = jest.fn().mockResolvedValue(upgradeStateOut);
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.getUnconfiguredOnus(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'epon 1/1',
    );

    expect(executeCommand).toHaveBeenCalledWith('show onu upgrade-state epon 1/1');
    expect(result).toEqual([
      {
        ponInterface: 'epon 1/1',
        onuIndex: '1',
        serialNumber: '04:b0:e7:d3:09:a6',
        vendor: 'HiOSO',
      },
      {
        ponInterface: 'epon 1/1',
        onuIndex: '3',
        serialNumber: 'd0:5f:af:46:ec:76',
        vendor: 'HiOSO',
      },
    ]);
  });

  it('getUnconfiguredOnus() sin ponInterface: descubre los puertos EPON reales y consulta cada uno', async () => {
    const statusOut = fixture('show_interfaces_status.txt');
    const upgradeStateOut = fixture('show_onu_upgrade-state.txt');

    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show interfaces status') return Promise.resolve(statusOut);
      if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(upgradeStateOut);
      if (/^show onu upgrade-state epon /.test(cmd)) {
        return Promise.resolve(
          'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
            '=======================================================================================================================',
        );
      }
      throw new Error(`comando inesperado en el test: ${cmd}`);
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.getUnconfiguredOnus({
      host: '172.16.100.5',
      port: 2324,
      username: 'admin',
      password: 'admin',
    });

    expect(executeCommand).toHaveBeenCalledWith('show interfaces status');
    expect(executeCommand).toHaveBeenCalledWith('show onu upgrade-state epon 1/1');
    expect(executeCommand).toHaveBeenCalledWith('show onu upgrade-state epon 1/2');
    expect(executeCommand).toHaveBeenCalledWith('show onu upgrade-state epon 1/3');
    expect(executeCommand).toHaveBeenCalledWith('show onu upgrade-state epon 1/4');
    expect(result).toEqual([
      {
        ponInterface: 'epon 1/1',
        onuIndex: '2',
        serialNumber: '04:b0:e7:d3:09:a6',
        vendor: 'HiOSO',
      },
    ]);
  });

  it('configureVlanOnInterface() aplica el trunk tageado con la sintaxis real confirmada (vlan database + switchport)', async () => {
    const executeCommand = jest.fn().mockResolvedValue('');
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.configureVlanOnInterface(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      { interfaceName: 'ten-gigabitethernet 1/2', vlanId: 400, mode: 'TAG' },
    );

    expect(result.ok).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith('configure terminal');
    expect(executeCommand).toHaveBeenCalledWith('vlan database');
    expect(executeCommand).toHaveBeenCalledWith('vlan 400 name VLAN400');
    expect(executeCommand).toHaveBeenCalledWith('interface ten-gigabitethernet 1/2');
    expect(executeCommand).toHaveBeenCalledWith('switchport mode trunk');
    expect(executeCommand).toHaveBeenCalledWith('switchport allowed vlan add 400 tagged');
    expect(executeCommand).toHaveBeenCalledWith('write');
  });

  it('configureVlanOnInterface() con mode UNTAG usa la palabra clave "untagged"', async () => {
    const executeCommand = jest.fn().mockResolvedValue('');
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    await driver.configureVlanOnInterface(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      { interfaceName: 'gigabitethernet 1/2', vlanId: 10, mode: 'UNTAG' },
    );

    expect(executeCommand).toHaveBeenCalledWith('switchport allowed vlan add 10 untagged');
  });

  it('configureVlanOnInterface() responde ok:false si el equipo rechaza algún comando', async () => {
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockRejectedValue(new Error('% Unknown command')),
      close: jest.fn(),
    });

    const result = await driver.configureVlanOnInterface(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      { interfaceName: 'ten-gigabitethernet 1/2', vlanId: 400, mode: 'TAG' },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe('% Unknown command');
  });

  it('getVlanConfigForInterface() lee el bloque real "interface epon 1/1" del dump de show running-config (VLAN 400 tagged)', async () => {
    const executeCommand = jest.fn().mockResolvedValue(fixture('show_running-config.txt'));
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.getVlanConfigForInterface(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'epon 1/1',
    );

    expect(executeCommand).toHaveBeenCalledWith('show running-config');
    expect(result).toEqual([{ vlanId: 400, mode: 'TAG' }]);
  });

  it('getVlanConfigForInterface() devuelve [] para una interfaz sin ninguna VLAN permitida (ten-gigabitethernet 1/2 en el dump real)', async () => {
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(fixture('show_running-config.txt')),
      close: jest.fn(),
    });

    const result = await driver.getVlanConfigForInterface(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'ten-gigabitethernet 1/2',
    );

    expect(result).toEqual([]);
  });

  it('getVlanConfigForInterface() devuelve [] si el nombre de interfaz no aparece en el running-config (no inventa datos)', async () => {
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(fixture('show_running-config.txt')),
      close: jest.fn(),
    });

    const result = await driver.getVlanConfigForInterface(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'epon 9/9',
    );

    expect(result).toEqual([]);
  });

  it('getVlanConfigForInterface() no se confunde con los bloques repetidos "interface epon 1/1" de las secciones ONU/White list/Black list más abajo en el dump', async () => {
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(fixture('show_running-config.txt')),
      close: jest.fn(),
    });

    // Si tomara el bloque equivocado (ej. "Epon interface onu configuration",
    // que también repite "interface epon 1/1" pero solo con líneas "onu X
    // vlan port Y ..."), el resultado sería [] en vez de la VLAN real 400.
    const result = await driver.getVlanConfigForInterface(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'epon 1/1',
    );

    expect(result).toEqual([{ vlanId: 400, mode: 'TAG' }]);
  });

  it('generateAuthorizationScript() produce la secuencia real confirmada: add onu <id> <mac> <type> + VLAN en los puertos LAN 1-3 de 4 (el 4to queda reservado para la VLAN de gestión TR-069)', () => {
    const commands = driver.generateAuthorizationScript({
      ponInterface: 'epon 1/1',
      onuId: 2,
      modelTypeName: 'onu-01g',
      serialNumber: '04:b0:e7:aa:bb:cc',
      serviceVlan: 400,
      managementMethod: 'OMCI',
      operationMode: 'ROUTER',
    });

    expect(commands).toEqual([
      'configure terminal',
      'interface epon 1/1',
      'add onu 2 04:b0:e7:aa:bb:cc onu-01g',
      'onu 2 vlan port 1 vlan-mode tag pvid 400',
      'onu 2 vlan port 2 vlan-mode tag pvid 400',
      'onu 2 vlan port 3 vlan-mode tag pvid 400',
      'exit',
      'exit',
      'write',
    ]);
  });

  it('generateAuthorizationScript() solo etiqueta los puertos LAN que la ONU realmente tiene (ethPorts del catálogo), no siempre 4', () => {
    const commands = driver.generateAuthorizationScript({
      ponInterface: 'epon 1/1',
      onuId: 2,
      modelTypeName: 'onu-01g',
      ethPorts: 1,
      serialNumber: '04:b0:e7:aa:bb:cc',
      serviceVlan: 400,
      managementMethod: 'OMCI',
      operationMode: 'ROUTER',
    });

    expect(commands).toEqual([
      'configure terminal',
      'interface epon 1/1',
      'add onu 2 04:b0:e7:aa:bb:cc onu-01g',
      'onu 2 vlan port 1 vlan-mode tag pvid 400',
      'exit',
      'exit',
      'write',
    ]);
  });

  it('generateAuthorizationScript() cae a 4 puertos detectados (mejor esfuerzo) si ethPorts no viene o es inválido, y reserva igual el último para gestión', () => {
    const commands = driver.generateAuthorizationScript({
      ponInterface: 'epon 1/1',
      onuId: 2,
      modelTypeName: 'onu-01g',
      ethPorts: 0,
      serialNumber: '04:b0:e7:aa:bb:cc',
      serviceVlan: 400,
      managementMethod: 'OMCI',
      operationMode: 'ROUTER',
    });

    expect(commands.filter((c) => c.includes('vlan port'))).toEqual([
      'onu 2 vlan port 1 vlan-mode tag pvid 400',
      'onu 2 vlan port 2 vlan-mode tag pvid 400',
      'onu 2 vlan port 3 vlan-mode tag pvid 400',
    ]);
  });

  it('generateAuthorizationScript() agrega "onu <id> bandwidth <7 args>" cuando hay perfil de velocidad (gramática real confirmada)', () => {
    const commands = driver.generateAuthorizationScript({
      ponInterface: 'epon 1/1',
      onuId: 2,
      modelTypeName: 'onu-01g',
      serialNumber: '04:b0:e7:aa:bb:cc',
      serviceVlan: 400,
      downKbps: 100000,
      upKbps: 100000,
      managementMethod: 'OMCI',
      operationMode: 'ROUTER',
    });

    expect(commands).toEqual([
      'configure terminal',
      'interface epon 1/1',
      'add onu 2 04:b0:e7:aa:bb:cc onu-01g',
      'onu 2 bandwidth 100000 100000 100000 8 8 100000 100000',
      'onu 2 vlan port 1 vlan-mode tag pvid 400',
      'onu 2 vlan port 2 vlan-mode tag pvid 400',
      'onu 2 vlan port 3 vlan-mode tag pvid 400',
      'exit',
      'exit',
      'write',
    ]);
  });

  it('generateAuthorizationScript() ajusta upKbps/downKbps a los rangos reales del equipo (FIR/CIR hasta 960000, PIR-up mínimo 512)', () => {
    const commands = driver.generateAuthorizationScript({
      ponInterface: 'epon 1/1',
      onuId: 2,
      modelTypeName: 'onu-01g',
      serialNumber: '04:b0:e7:aa:bb:cc',
      serviceVlan: 400,
      downKbps: 2000000,
      upKbps: 100,
      managementMethod: 'OMCI',
      operationMode: 'ROUTER',
    });

    expect(commands).toContain('onu 2 bandwidth 100 100 512 8 8 1000000 1000000');
  });

  // MAC ya presente en epon 1/1 bajo el onu_id 2 -- usada por los tests de
  // authorizeOnu() de abajo para pasar el chequeo en vivo de onu_id (Fase 2).
  const LIVE_UPGRADE_STATE_ONU_2 =
    'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
    '=======================================================================================================================\n' +
    '1/1:2  04:b0:e7:aa:bb:cc Up      6301   1  3  1    CtcNegDone     30     0H3M42S          V3R017C10S125    --';

  it('authorizeOnu() relee el onu_id en vivo, ejecuta la secuencia de generateAuthorizationScript() y responde ok:true', async () => {
    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(LIVE_UPGRADE_STATE_ONU_2);
      return Promise.resolve('');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.authorizeOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      {
        ponInterface: 'epon 1/1',
        onuId: 2,
        modelTypeName: 'onu-01g',
        serialNumber: '04:b0:e7:aa:bb:cc',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(true);
    expect(result.assignedOnuId).toBeUndefined();
    expect(executeCommand).toHaveBeenCalledWith('add onu 2 04:b0:e7:aa:bb:cc onu-01g');
    expect(executeCommand).toHaveBeenCalledWith('onu 2 vlan port 3 vlan-mode tag pvid 400');
    // Puerto 4 (Ge+Fe=4 detectados en vivo) queda reservado para la VLAN de gestión TR-069.
    expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('vlan port 4'));
  });

  it('authorizeOnu() responde ok:false con el mensaje del equipo si un comando falla a mitad de secuencia', async () => {
    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(LIVE_UPGRADE_STATE_ONU_2);
      if (cmd.startsWith('add onu')) {
        return Promise.reject(new Error('! De-register onu failed!'));
      }
      return Promise.resolve('');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.authorizeOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      {
        ponInterface: 'epon 1/1',
        onuId: 2,
        modelTypeName: 'onu-01g',
        serialNumber: '04:b0:e7:aa:bb:cc',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe('! De-register onu failed!');
  });

  it('authorizeOnu() usa el onu_id real reportado por la OLT cuando difiere del guardado en BD, y lo devuelve en assignedOnuId', async () => {
    // La BD cree que esta MAC está en onu_id 2, pero la OLT ahora mismo la
    // tiene en 1/1:5 (reasignación dinámica por MAC, ver nota 6 de
    // cli_command_tree.txt) -- debe autorizar sobre el 5 real, no el 2 viejo.
    const liveOutput =
      'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
      '=======================================================================================================================\n' +
      '1/1:5  04:b0:e7:aa:bb:cc Up      6301   1  3  1    CtcNegDone     30     0H3M42S          V3R017C10S125    --';
    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(liveOutput);
      return Promise.resolve('');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.authorizeOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      {
        ponInterface: 'epon 1/1',
        onuId: 2,
        modelTypeName: 'onu-01g',
        serialNumber: '04:b0:e7:aa:bb:cc',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(true);
    expect(result.assignedOnuId).toBe(5);
    expect(executeCommand).toHaveBeenCalledWith('add onu 5 04:b0:e7:aa:bb:cc onu-01g');
    expect(executeCommand).not.toHaveBeenCalledWith('add onu 2 04:b0:e7:aa:bb:cc onu-01g');
  });

  it('authorizeOnu() falla sin ejecutar ningún comando de escritura si la MAC no aparece en el puerto ahora mismo', async () => {
    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show onu upgrade-state epon 1/1') {
        return Promise.resolve(
          'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
            '=======================================================================================================================',
        );
      }
      return Promise.resolve('');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.authorizeOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      {
        ponInterface: 'epon 1/1',
        onuId: 2,
        modelTypeName: 'onu-01g',
        serialNumber: '04:b0:e7:aa:bb:cc',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('no aparece ahora mismo');
    expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('add onu'));
  });

  it('authorizeOnu() usa "whitelist add <mac>" (nunca "add onu") en un puerto con "auth mode mac" -- confirmado en producción (2026-12-14) que "add onu" rompe el enlace ahí', async () => {
    const runningConfigOut = fixture('show_running-config_auth_mode_mac.txt');
    const upAfterWhitelist =
      'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
      '=======================================================================================================================\n' +
      '1/1:1  04:b0:e7:aa:bb:cc Up      6301   1  3  1    MpcpSla        30     0H0M0S           V3R017C10S125    --';

    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(upAfterWhitelist);
      if (cmd === 'show running-config') return Promise.resolve(runningConfigOut);
      return Promise.resolve('');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.authorizeOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      {
        ponInterface: 'epon 1/1',
        onuId: 1,
        modelTypeName: 'onu-01g',
        serialNumber: '04:b0:e7:aa:bb:cc',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith('whitelist add 04:b0:e7:aa:bb:cc');
    expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('add onu'));
    expect(executeCommand).toHaveBeenCalledWith('onu 1 vlan port 1 vlan-mode tag pvid 400');
  });

  it('authorizeOnu() usa "add onu" (no whitelist) en un puerto SIN "auth mode mac" (ej. epon 1/2 en el mismo equipo)', async () => {
    const runningConfigOut = fixture('show_running-config_auth_mode_mac.txt');
    const upAfterAddOnu =
      'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
      '=======================================================================================================================\n' +
      '1/2:1  04:b0:e7:aa:bb:dd Up      6301   1  3  1    CtcNegDone     30     0H0M5S           V3R017C10S125    --';

    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show onu upgrade-state epon 1/2') return Promise.resolve(upAfterAddOnu);
      if (cmd === 'show running-config') return Promise.resolve(runningConfigOut);
      return Promise.resolve('');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.authorizeOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      {
        ponInterface: 'epon 1/2',
        onuId: 1,
        modelTypeName: 'onu-01g',
        serialNumber: '04:b0:e7:aa:bb:dd',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith('add onu 1 04:b0:e7:aa:bb:dd onu-01g');
    expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('whitelist add'));
  });

  it('authorizeOnu() usa SIEMPRE "onu-01g" como argumento ONU-TYPE en "add onu", nunca config.modelTypeName -- el catálogo es cosmético, no un literal de CLI probado', async () => {
    const liveOutput =
      'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
      '=======================================================================================================================\n' +
      '1/2:1  04:b0:e7:aa:bb:dd Up      6301   1  3  1    CtcNegDone     30     0H0M5S           V3R017C10S125    --';
    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show onu upgrade-state epon 1/2') return Promise.resolve(liveOutput);
      return Promise.resolve('');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.authorizeOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      {
        ponInterface: 'epon 1/2',
        onuId: 1,
        // Nombre de catálogo deliberadamente distinto al literal real de CLI
        // -- simula un onu-type mal cargado o renombrado por un operador.
        modelTypeName: 'HiOSO-EPON-generico-nunca-probado',
        serialNumber: '04:b0:e7:aa:bb:dd',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith('add onu 1 04:b0:e7:aa:bb:dd onu-01g');
    expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('HiOSO-EPON-generico-nunca-probado'));
  });

  it('authorizeOnu() lee Ge/Fe EN VIVO de "show onu upgrade-state" para decidir cuántos puertos LAN etiquetar -- ignora config.ethPorts (catálogo), reproduce el bug real "% Onu port shold be 1-1" (2026-12-14)', async () => {
    const liveOutputOnePort =
      'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
      '=======================================================================================================================\n' +
      '1/1:3  d0:5f:af:46:ec:76 Up      f501   1  0  0    CtcNegDone     30     0H0M5S           V3.2.8           --';
    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(liveOutputOnePort);
      return Promise.resolve('');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.authorizeOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      {
        ponInterface: 'epon 1/1',
        onuId: 3,
        modelTypeName: 'onu-01g',
        // El catálogo HiOSO siempre cae al default de la entidad (4) porque
        // su descripción nunca matchea el parser de puertos del servicio --
        // acá se simula ese mismo valor erróneo llegando desde buildAuthorizeParams().
        ethPorts: 4,
        serialNumber: 'd0:5f:af:46:ec:76',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith('onu 3 vlan port 1 vlan-mode tag pvid 400');
    expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('vlan port 2'));
    expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('vlan port 3'));
    expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('vlan port 4'));
  });

  it('authorizeOnu() reintenta "show onu upgrade-state" unas pocas veces y recién entonces responde ok:true si tarda en llegar a Up', async () => {
    const stillDown =
      'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
      '=======================================================================================================================\n' +
      '1/1:1  04:b0:e7:aa:bb:cc Down    6301   1  3  1    MpcpSla        30     0H0M0S           V3R017C10S125    --';
    const nowUp =
      'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
      '=======================================================================================================================\n' +
      '1/1:1  04:b0:e7:aa:bb:cc Up      6301   1  3  1    CtcNegDone     30     0H0M12S          V3R017C10S125    --';

    let upgradeStateCalls = 0;
    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show onu upgrade-state epon 1/1') {
        upgradeStateCalls += 1;
        // 1er llamado: chequeo en vivo antes de autorizar (liveRow). Los
        // siguientes son los reintentos de waitForOnuUp() -- recién al 3er
        // reintento (4to llamado en total) responde "Up".
        return Promise.resolve(upgradeStateCalls >= 4 ? nowUp : stillDown);
      }
      return Promise.resolve('');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });
    jest.spyOn<any, any>(driver, 'delay').mockResolvedValue(undefined);

    const result = await driver.authorizeOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      {
        ponInterface: 'epon 1/1',
        onuId: 1,
        modelTypeName: 'onu-01g',
        serialNumber: '04:b0:e7:aa:bb:cc',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(true);
    expect(upgradeStateCalls).toBe(4);
  });

  it('authorizeOnu() responde ok:false si la OLT acepta todos los comandos pero la ONU nunca llega a Up (no confía en "ningún comando tiró excepción" como prueba de éxito)', async () => {
    const neverUp =
      'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
      '=======================================================================================================================\n' +
      '1/1:3  d0:5f:af:46:ec:76 Down    f501   1  0  0    MpcpDiscovery  30     0H8M54S          V3.2.8           --';

    const executeCommand = jest.fn().mockImplementation((cmd: string) => {
      if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(neverUp);
      return Promise.resolve('');
    });
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });
    jest.spyOn<any, any>(driver, 'delay').mockResolvedValue(undefined);

    const result = await driver.authorizeOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      {
        ponInterface: 'epon 1/1',
        onuId: 3,
        modelTypeName: 'onu-01g',
        serialNumber: 'd0:5f:af:46:ec:76',
        serviceVlan: 400,
        managementMethod: 'OMCI',
        operationMode: 'ROUTER',
      },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('no llegó a "Up"');
    expect(result.error).toContain('MpcpDiscovery');
  });

  it.each([
    ['BLOCKED', 'onu 2 deactivate'],
    ['ACTIVE', 'onu 2 activate'],
  ])('setOnuAdminState(%s) usa el comando real confirmado "%s"', async (state, expectedCmd) => {
    const executeCommand = jest.fn().mockResolvedValue('');
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.setOnuAdminState(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'epon 1/1:2',
      state as 'ACTIVE' | 'BLOCKED',
    );

    expect(result.ok).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith(expectedCmd);
  });

  it.each([
    ['DOWN', 'shutdown'],
    ['UP', 'no shutdown'],
  ])('setInterfaceAdminState(%s) usa "%s" sobre la interfaz indicada (no sobre un ONU)', async (state, expectedCmd) => {
    const executeCommand = jest.fn().mockResolvedValue('');
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.setInterfaceAdminState(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'ten-gigabitethernet 1/2',
      state as 'UP' | 'DOWN',
    );

    expect(result.ok).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith('interface ten-gigabitethernet 1/2');
    expect(executeCommand).toHaveBeenCalledWith(expectedCmd);
  });

  it('setInterfaceAdminState() responde ok:false si el equipo rechaza el comando', async () => {
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockRejectedValue(new Error('% Unknown command')),
      close: jest.fn(),
    });

    const result = await driver.setInterfaceAdminState(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'ten-gigabitethernet 1/2',
      'DOWN',
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe('% Unknown command');
  });

  it('deleteOnu() usa "delete onu <id>" (confirmado) y no "dereg" (confirmado que falla en este equipo)', async () => {
    const executeCommand = jest.fn().mockResolvedValue('');
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.deleteOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'epon 1/1',
      5,
    );

    expect(result.ok).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith('delete onu 5');
    expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('dereg'));
  });

  it('rebootOnu() usa "onu <id> reboot" dentro de la interfaz PON correspondiente (cli_command_tree.txt)', async () => {
    const executeCommand = jest.fn().mockResolvedValue('');
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.rebootOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'epon 1/1',
      2,
    );

    expect(result.ok).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith('interface epon 1/1');
    expect(executeCommand).toHaveBeenCalledWith('onu 2 reboot');
  });

  it('factoryResetOnu() usa "onu <id> factory" dentro de la interfaz PON correspondiente (cli_command_tree.txt)', async () => {
    const executeCommand = jest.fn().mockResolvedValue('');
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const result = await driver.factoryResetOnu(
      { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
      'epon 1/1',
      2,
    );

    expect(result.ok).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith('interface epon 1/1');
    expect(executeCommand).toHaveBeenCalledWith('onu 2 factory');
  });

  it('getOnuTypes() retorna un único tipo genérico con name "HiOSO-<algo>" (para que el catálogo lo parsee como vendor "HiOSO", no el literal de CLI "onu-01g")', async () => {
    const types = await driver.getOnuTypes({ host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' });
    expect(types).toHaveLength(1);
    expect(types[0].ponType).toBe('epon');
    expect(types[0].name.toUpperCase()).toMatch(/^HIOS/);
    expect(types[0].name).not.toBe('onu-01g');
  });

  it('findTcontProfileByName/ensureTcontProfile/configureVlanTranslation siguen sin implementar: este hardware no tiene perfiles DBA guardados ni evidencia de VLAN translation', async () => {
    const params = { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' };

    await expect(driver.findTcontProfileByName(params, 'FIXED5M')).rejects.toThrow(DriverNotImplementedError);

    const ensureResult = await driver.ensureTcontProfile(params, { name: 'FIXED5M', fixedKbps: 5000 });
    expect(ensureResult.ok).toBe(false);

    const vlanTranslationResult = await driver.configureVlanTranslation(params, {
      interfaceName: 'epon 1/1',
      customerVlanId: 100,
      networkVlanId: 400,
    });
    expect(vlanTranslationResult.ok).toBe(false);
  });

  it('getAlarms() usa "show log flash" (ya pre-filtrado a errores por el equipo) y parsea severidad/fecha/hora/mensaje reales', async () => {
    const flashOut = fixture('show_log_flash.txt');
    const executeCommand = jest.fn().mockResolvedValue(flashOut);
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand,
      close: jest.fn(),
    });

    const alarms = await driver.getAlarms({ host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' });

    expect(executeCommand).toHaveBeenCalledWith('show log flash');
    expect(executeCommand).not.toHaveBeenCalledWith('show log ram');
    expect(alarms.length).toBeGreaterThan(0);
    expect(alarms.every((a) => a.level === 'ERROR')).toBe(true);
    expect(alarms[0]).toEqual({
      level: 'ERROR',
      code: 'SYSLOG-3',
      description: 'conf_file There is no such command.',
      timestamp: '2024-01-11 00:33:24',
    });
  });

  it('getAlarms() ignora líneas que no calzan con el formato `<N> HH:MM:SS YYYY-MM-DD OLT: msg` (eco del comando, prompt, líneas truncadas)', async () => {
    const ramOut = fixture('show_log_ram.txt');
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(ramOut),
      close: jest.fn(),
    });

    const alarms = await driver.getAlarms({ host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' });

    // No debe reventar con las líneas malformadas del log ram (sin timestamp:
    // "<5>random: ..." y "<6>echo (404): ..."); el resto sí debe parsear.
    expect(alarms.length).toBeGreaterThan(0);
    expect(alarms.some((a) => a.description.includes('random:'))).toBe(false);
    expect(alarms.some((a) => a.description.includes('echo ('))).toBe(false);
  });

  it('getAlarms() extrae el ONU o la interfaz mencionada en el mensaje como "target" cuando aplica', async () => {
    const ramOut = fixture('show_log_ram.txt');
    jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
      connectAndLogin: jest.fn().mockResolvedValue(undefined),
      executeCommand: jest.fn().mockResolvedValue(ramOut),
      close: jest.fn(),
    });

    const alarms = await driver.getAlarms({ host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' });

    const linkChange = alarms.find((a) => a.description.includes('link change'));
    expect(linkChange?.target).toBe('ten-gigabitethernet-1/1');

    const onuLinkup = alarms.find((a) => a.description.includes('linkup') && a.description.includes('04:B0:E7:D3:09:A6'));
    expect(onuLinkup?.target).toBe('ONU 1/1:1');
  });

  describe('getOnuRunningConfig', () => {
    it('parsea show onu config con la evidencia real de fixture paginado (puertos LAN y VLANs)', async () => {
      const configOut = fixture('show_onu_config_paginated.txt');
      const executeCommand = jest.fn().mockResolvedValue(configOut);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.getOnuRunningConfig(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1:1',
      );

      expect(executeCommand).toHaveBeenCalledWith('show onu config epon 1/1 1');
      expect(result.raw).toBe(configOut);
      expect(result.servicePorts).toEqual([
        { id: 1, vport: 1, userVlan: 400, vlan: 400 },
        { id: 2, vport: 2, userVlan: 400, vlan: 400 },
      ]);
      expect(result.name).toBeUndefined();
    });

    it('extrae el name de la ONU cuando viene configurado en la salida', async () => {
      const configWithName = `! Onu 1/1:1 configuration\n   onu 1 name zone_Azua-Centro_authd_20261115\n   onu 1 vlan port 1 vlan-mode tag pvid 100\n`;
      const executeCommand = jest.fn().mockResolvedValue(configWithName);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.getOnuRunningConfig(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1:1',
      );

      expect(result.name).toBe('zone_Azua-Centro_authd_20261115');
      expect(result.servicePorts).toEqual([
        { id: 1, vport: 1, userVlan: 100, vlan: 100 },
      ]);
    });

    it('maneja una ONU sin VLANs configuradas (fixture unprovisioned)', async () => {
      const configOut = fixture('show_onu_config_unprovisioned.txt');
      const executeCommand = jest.fn().mockResolvedValue(configOut);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.getOnuRunningConfig(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1:2',
      );

      expect(executeCommand).toHaveBeenCalledWith('show onu config epon 1/1 2');
      expect(result.servicePorts).toBeUndefined();
      expect(result.name).toBeUndefined();
    });
  });

  describe('updateOnuOltInfo', () => {
    it('ejecuta "onu <id> name <str>" dentro de la interfaz PON correspondiente y guarda con write', async () => {
      const commandsExecuted: string[] = [];
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn().mockImplementation((cmd: string) => {
          commandsExecuted.push(cmd);
          return Promise.resolve('');
        }),
        close: jest.fn(),
      });

      const result = await driver.updateOnuOltInfo(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1:1',
        { name: 'Cliente_Prueba' },
      );

      expect(result.ok).toBe(true);
      expect(commandsExecuted).toEqual([
        'configure terminal',
        'interface epon 1/1',
        'onu 1 name Cliente_Prueba',
        'exit',
        'exit',
        'write',
      ]);
    });

    it('si no se pasa name, responde ok:true sin enviar comandos al equipo', async () => {
      const commandsExecuted: string[] = [];
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn().mockImplementation((cmd: string) => {
          commandsExecuted.push(cmd);
          return Promise.resolve('');
        }),
        close: jest.fn(),
      });

      const result = await driver.updateOnuOltInfo(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1:1',
        { description: 'solo descripcion sin name' },
      );

      expect(result.ok).toBe(true);
      expect(commandsExecuted).toHaveLength(0);
    });
  });

  describe('getOnuDetailInfo', () => {
    it('parsea show onu upgrade-state para una ONU online con CtcNegDone', async () => {
      const upgradeStateOut = fixture('show_onu_upgrade-state.txt');
      const executeCommand = jest.fn().mockResolvedValue(upgradeStateOut);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.getOnuDetailInfo(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1',
        2,
      );

      expect(executeCommand).toHaveBeenCalledWith('show onu upgrade-state epon 1/1');
      expect(result.phaseState).toBe('working');
      expect(result.configState).toBe('success');
      expect(result.onlineDuration).toBe('0H3M42S');
      expect(result.adminState).toBe('UP');
      expect(result.type).toBe('onu-01g');
    });

    it('identifica phaseState=LOS para una ONU en estado Down', async () => {
      const upgradeStateOut = fixture('show_onu_upgrade-state.txt');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn().mockResolvedValue(upgradeStateOut),
        close: jest.fn(),
      });

      const result = await driver.getOnuDetailInfo(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1',
        1,
      );

      expect(result.phaseState).toBe('LOS');
      expect(result.configState).toBe('--');
      expect(result.adminState).toBe('DOWN');
    });

    it('configState: "success" cuando Status es "Up" aunque CtcStatus sea "MpcpSla" (ONU autenticada por whitelist, no por add onu) -- falso positivo real confirmado en producción 2026-12-14', async () => {
      const upgradeStateOut =
        'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
        '=======================================================================================================================\n' +
        '1/1:1  04:b0:e7:d3:09:a6 Up      6301   1  3  1    MpcpSla        30     1H6M48S          V3R017C10S125    --';
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn().mockResolvedValue(upgradeStateOut),
        close: jest.fn(),
      });

      const result = await driver.getOnuDetailInfo(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1',
        1,
      );

      expect(result.phaseState).toBe('working');
      expect(result.configState).toBe('success');
    });
  });

  describe('getOnuWhitelistStatus', () => {
    it('devuelve authMode "other" (sin "whitelisted") para un puerto sin "auth mode mac"', async () => {
      const runningConfigOut = fixture('show_running-config.txt');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn().mockResolvedValue(runningConfigOut),
        close: jest.fn(),
      });

      const result = await driver.getOnuWhitelistStatus(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1',
        '04:b0:e7:d3:09:a6',
      );

      expect(result.authMode).toBe('other');
      expect(result.whitelisted).toBeUndefined();
    });

    it('devuelve whitelisted:true cuando el puerto está en "auth mode mac" y la MAC figura en la whitelist', async () => {
      const runningConfigOut = fixture('show_running-config_auth_mode_mac.txt');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn().mockResolvedValue(runningConfigOut),
        close: jest.fn(),
      });

      const result = await driver.getOnuWhitelistStatus(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1',
        '04:b0:e7:d3:09:a6',
      );

      expect(result.authMode).toBe('mac');
      expect(result.whitelisted).toBe(true);
    });

    it('devuelve whitelisted:false cuando el puerto está en "auth mode mac" pero la MAC NO figura en la whitelist', async () => {
      const runningConfigOut = fixture('show_running-config_auth_mode_mac.txt');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn().mockResolvedValue(runningConfigOut),
        close: jest.fn(),
      });

      const result = await driver.getOnuWhitelistStatus(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1',
        'aa:bb:cc:dd:ee:ff',
      );

      expect(result.authMode).toBe('mac');
      expect(result.whitelisted).toBe(false);
    });
  });

  describe('getOnuMacTable', () => {
    it('extrae las MACs aprendidas para la ONU especificada desde show olt mac', async () => {
      const macOut = fixture('show_olt_mac_populated.txt');
      const executeCommand = jest.fn().mockResolvedValue(macOut);
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.getOnuMacTable(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1',
        2,
      );

      expect(executeCommand).toHaveBeenCalledWith('show olt mac epon 1/1');
      expect(result).toEqual([
        {
          mac: '04:b0:e7:d3:09:a8',
          vlan: 0,
        },
      ]);
    });

    it('devuelve array vacio si no hay MAC aprendida para esa ONU', async () => {
      const macOut = fixture('show_olt_mac_populated.txt');
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn().mockResolvedValue(macOut),
        close: jest.fn(),
      });

      const result = await driver.getOnuMacTable(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        'epon 1/1',
        99,
      );

      expect(result).toEqual([]);
    });
  });

  describe('applyTr069Management / previewTr069Plan -- VLAN de gestión en un puerto LAN dedicado', () => {
    const UPGRADE_STATE_4_PORTS =
      'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
      '=======================================================================================================================\n' +
      '1/1:1  04:b0:e7:d3:09:a6 Up      6301   1  3  1    CtcNegDone     30     0H3M42S          V3R017C10S125    --';
    const UPGRADE_STATE_1_PORT =
      'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
      '=======================================================================================================================\n' +
      '1/1:3  d0:5f:af:46:ec:76 Up      f501   1  0  0    CtcNegDone     30     0H3M42S          V3.2.8           --';
    const CONFIG_PORT_1_OCCUPIED =
      '! Onu 1/1:1 configuration\n' +
      '   onu 1 vlan port 1 vlan-mode tag pvid 100\n';

    const baseConfig = {
      ponInterface: 'epon 1/1',
      onuId: 1,
      modelTypeName: 'onu-01g',
      serialNumber: '04:b0:e7:d3:09:a6',
      serviceVlan: 400,
      managementMethod: 'TR069' as const,
      operationMode: 'ROUTER' as const,
      tr069Url: 'http://acs.sumtech.local:7547',
      tr069Vlan: 444,
      tr069AcsUsername: 'genieacs',
    };

    it('applyTr069Management() etiqueta el primer puerto LAN libre con la VLAN de gestión y responde ok:true con aviso de configuración manual', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(UPGRADE_STATE_4_PORTS);
        if (cmd === 'show onu config epon 1/1 1') return Promise.resolve(CONFIG_PORT_1_OCCUPIED);
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        baseConfig,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('puerto LAN 2');
      expect(result.warning).toContain('VLAN de gestión 444');
      expect(result.warning).toContain('http://acs.sumtech.local:7547');
      expect(executeCommand).toHaveBeenCalledWith('onu 1 vlan port 2 vlan-mode tag pvid 444');
      expect(executeCommand).toHaveBeenCalledWith('write');
      // Nunca toca el puerto 1 (ya ocupado por Internet).
      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('vlan port 1 vlan-mode'));
    });

    it('applyTr069Management() responde ok:false si la ONU tiene un solo puerto LAN y ya está ocupado por Internet', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(UPGRADE_STATE_1_PORT);
        if (cmd === 'show onu config epon 1/1 3') return Promise.resolve('   onu 3 vlan port 1 vlan-mode tag pvid 100\n');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        { ...baseConfig, onuId: 3, serialNumber: 'd0:5f:af:46:ec:76' },
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('1 puerto(s) LAN');
      expect(result.error).toContain('no hay un puerto libre');
      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('vlan-mode'));
    });

    it('applyTr069Management() responde ok:false si la MAC no aparece en el puerto ahora mismo', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu upgrade-state epon 1/1') {
          return Promise.resolve(
            'OnuId  MacAddress        Status  ChipId Ge Fe Pots CtcStatus      CtcVer Uptime           Firmware         UpgradeState\n' +
              '=======================================================================================================================',
          );
        }
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        baseConfig,
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('no aparece ahora mismo');
    });

    it('previewTr069Plan() arma el mismo comando sin ejecutarlo (ni siquiera "write")', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(UPGRADE_STATE_4_PORTS);
        if (cmd === 'show onu config epon 1/1 1') return Promise.resolve(CONFIG_PORT_1_OCCUPIED);
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const commands = await driver.previewTr069Plan(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        baseConfig,
      );

      expect(commands).toEqual([
        'configure terminal',
        'interface epon 1/1',
        'onu 1 vlan port 2 vlan-mode tag pvid 444',
        'exit',
        'exit',
        'write',
      ]);
      expect(executeCommand).not.toHaveBeenCalledWith('write');
      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('vlan port 2 vlan-mode'));
    });

    it('previewTr069Plan() devuelve [] (sin comandos) si no hay puerto libre', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(UPGRADE_STATE_1_PORT);
        if (cmd === 'show onu config epon 1/1 3') return Promise.resolve('   onu 3 vlan port 1 vlan-mode tag pvid 100\n');
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const commands = await driver.previewTr069Plan(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        { ...baseConfig, onuId: 3, serialNumber: 'd0:5f:af:46:ec:76' },
      );

      expect(commands).toEqual([]);
    });

    // Fixture de una ONU de 4 puertos con los 4 YA ocupados por Internet --
    // caso real de una ONU autorizada ANTES de que existiera la reserva
    // automática del último puerto (ver generateAuthorizationScript()).
    const CONFIG_ALL_4_PORTS_OCCUPIED =
      '! Onu 1/1:1 configuration\n' +
      '   onu 1 vlan port 1 vlan-mode tag pvid 100\n' +
      '   onu 1 vlan port 2 vlan-mode tag pvid 100\n' +
      '   onu 1 vlan port 3 vlan-mode tag pvid 100\n' +
      '   onu 1 vlan port 4 vlan-mode tag pvid 100\n';

    it('applyTr069Management() SIGUE fallando con los 4 puertos ocupados si el operador NO confirmó la reasignación (allowTr069PortReassignment ausente)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(UPGRADE_STATE_4_PORTS);
        if (cmd === 'show onu config epon 1/1 1') return Promise.resolve(CONFIG_ALL_4_PORTS_OCCUPIED);
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        baseConfig,
      );

      expect(result.ok).toBe(false);
      expect(result.error).toContain('no hay un puerto libre');
      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('vlan-mode'));
    });

    it('applyTr069Management() REASIGNA el último puerto (ya con Internet) cuando el operador confirmó allowTr069PortReassignment -- avisa qué puerto perdió Internet', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(UPGRADE_STATE_4_PORTS);
        if (cmd === 'show onu config epon 1/1 1') return Promise.resolve(CONFIG_ALL_4_PORTS_OCCUPIED);
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        { ...baseConfig, allowTr069PortReassignment: true },
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('REASIGNÓ');
      expect(result.warning).toContain('puerto LAN 4');
      expect(result.warning).toContain('perdió Internet');
      expect(executeCommand).toHaveBeenCalledWith('onu 1 vlan port 4 vlan-mode tag pvid 444');
      expect(executeCommand).toHaveBeenCalledWith('write');
    });

    it('previewTr069Plan() muestra el comando de reasignación cuando allowTr069PortReassignment viene en true, sin ejecutarlo', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(UPGRADE_STATE_4_PORTS);
        if (cmd === 'show onu config epon 1/1 1') return Promise.resolve(CONFIG_ALL_4_PORTS_OCCUPIED);
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const commands = await driver.previewTr069Plan(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        { ...baseConfig, allowTr069PortReassignment: true },
      );

      expect(commands).toEqual([
        'configure terminal',
        'interface epon 1/1',
        'onu 1 vlan port 4 vlan-mode tag pvid 444',
        'exit',
        'exit',
        'write',
      ]);
      expect(executeCommand).not.toHaveBeenCalledWith('write');
    });

    // Reproduce el bug real reportado (2026-12-15): tras una reasignación
    // exitosa (puerto 1 pasó de VLAN 100 a VLAN 444), CUALQUIER intento
    // posterior (previsualizar o reaplicar) volvía a fallar con "no hay
    // puerto libre" -- el puerto ya reasignado se contaba como "ocupado"
    // igual que los de Internet, sin reconocer que ya tenía la VLAN de
    // gestión correcta.
    const CONFIG_PORT_1_ALREADY_MANAGEMENT =
      '! Onu 1/1:1 configuration\n' +
      '   onu 1 vlan port 1 vlan-mode tag pvid 444\n' +
      '   onu 1 vlan port 2 vlan-mode tag pvid 100\n' +
      '   onu 1 vlan port 3 vlan-mode tag pvid 100\n' +
      '   onu 1 vlan port 4 vlan-mode tag pvid 100\n';

    it('applyTr069Management() responde ok:true SIN volver a tocar la OLT si la VLAN de gestión ya está aplicada en algún puerto (bug real confirmado 2026-12-15)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(UPGRADE_STATE_4_PORTS);
        if (cmd === 'show onu config epon 1/1 1') return Promise.resolve(CONFIG_PORT_1_ALREADY_MANAGEMENT);
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const result = await driver.applyTr069Management(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        baseConfig,
      );

      expect(result.ok).toBe(true);
      expect(result.warning).toContain('puerto LAN 1');
      expect(result.warning).toContain('ya tenía la VLAN de gestión');
      expect(executeCommand).not.toHaveBeenCalledWith(expect.stringContaining('vlan-mode'));
      expect(executeCommand).not.toHaveBeenCalledWith('configure terminal');
      expect(executeCommand).not.toHaveBeenCalledWith('write');
    });

    it('previewTr069Plan() devuelve [] si la VLAN de gestión ya está aplicada (nada que enviar)', async () => {
      const executeCommand = jest.fn().mockImplementation((cmd: string) => {
        if (cmd === 'show onu upgrade-state epon 1/1') return Promise.resolve(UPGRADE_STATE_4_PORTS);
        if (cmd === 'show onu config epon 1/1 1') return Promise.resolve(CONFIG_PORT_1_ALREADY_MANAGEMENT);
        return Promise.resolve('');
      });
      jest.spyOn<any, any>(driver, 'createSession').mockReturnValue({
        connectAndLogin: jest.fn().mockResolvedValue(undefined),
        executeCommand,
        close: jest.fn(),
      });

      const commands = await driver.previewTr069Plan(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' },
        baseConfig,
      );

      expect(commands).toEqual([]);
    });
  });
});

describe('HiosoTelnetSession.executeCommand() -- rechazo de comandos por la propia OLT', () => {
  // Fake socket mínimo: EventEmitter + write(), igual al patrón ya usado en
  // zte-c320.driver.spec.ts para ZteTelnetSession.
  function createFakeSocket() {
    const emitter = new EventEmitter() as EventEmitter & { write: jest.Mock; destroy: jest.Mock };
    emitter.write = jest.fn();
    emitter.destroy = jest.fn();
    return emitter;
  }

  it('rechaza la promesa si la OLT responde con una línea "% ..." (antes se resolvía igual, ocultando el error al llamador)', async () => {
    const session = new HiosoTelnetSession({ host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' });
    const fakeSocket = createFakeSocket();
    (session as any).socket = fakeSocket;

    const promise = session.executeCommand('onu 2 vlan port 9 vlan-mode tag pvid 400', 5000);

    fakeSocket.emit('data', Buffer.from('onu 2 vlan port 9 vlan-mode tag pvid 400\r\n% Invalid input\r\nEpon(config-epon1/1)#'));

    await expect(promise).rejects.toThrow(/rechazó el comando.*% Invalid input/);
  });

  it('resuelve normalmente cuando la OLT acepta el comando (sin línea "%")', async () => {
    const session = new HiosoTelnetSession({ host: '172.16.100.5', port: 2324, username: 'admin', password: 'admin' });
    const fakeSocket = createFakeSocket();
    (session as any).socket = fakeSocket;

    const promise = session.executeCommand('show version', 5000);

    fakeSocket.emit('data', Buffer.from('show version\r\nHiOSO HAT7304VXD-ADC V1.1.21\r\nEpon#'));

    const result = await promise;
    expect(result).toContain('V1.1.21');
  });
});
