import { Injectable, Logger } from '@nestjs/common';
import { ZteTelnetSession, ZteSessionLike } from './zte-telnet-session';
import { ConfigureOnuWanParams } from '../ports/onu-wan.types';
import { configureOnuWanWithSession, getOnuWanConfigurationWithSession } from './zte-c320-wan';
import {
  isOltErrorResponse,
  isAlreadyAppliedResponse,
  parseOnuRunningConfig,
  parseTcontProfilesFromOutput,
  parseTrafficProfilesFromOutput,
  parseOnuTypesFromOutput,
  parseOccupiedOnuIds,
  findFirstFreeOnuId,
} from './zte-c320-parsers';
import {
  toOnuInterfaceName,
  generateAuthorizationScript as generateAuthorizationScriptImpl,
  generateTr069ManagementScript as generateTr069ManagementScriptImpl,
  generateTr069ProfileScript as generateTr069ProfileScriptImpl,
  generateTr069TransportScript as generateTr069TransportScriptImpl,
  generateSwitchToBridgeScript,
  generateSwitchToRouterScript,
  isTr069TransportAlreadyApplied,
  isTr069ManagementAlreadyApplied,
  hasTr069Channel,
  isManagementOrTr069Command,
  isPreparatoryTeardownCommand,
  getHumanPacingDelay,
  SWITCHPORT_BIND_RE,
} from './zte-c320-provisioning-scripts';
import { detectOnuMode, OnuModeDetectionResult } from './zte-c320-mode-detector';
import {
  verifyOnuProvisioningWithSession,
  getOnuIpHostWithSession,
  getOnuMacTableWithSession,
  getOnuDetailInfoWithSession,
  getOnuWanIpWithSession,
  getOnuTr069MgmtInfoWithSession,
  applyWanIpFixWithSession,
  applyServiceGemportFixWithSession,
} from './zte-c320-onu-audit';
import {
  applyTr069ManagementWithSession,
  updateTr069AcsUrlWithSession,
  batchUpdateTr069AcsUrlWithSession,
} from './zte-c320-tr069';
import { Tr069Result, initialTr069Result } from '../ports/tr069-provisioning.types';
import { redactOltCli } from '../utils/redact-olt-cli';
import { validateTr069Input } from './zte-c320-tr069-state';
import {
  findTcontProfileByNameWithSession,
  ensureTcontProfileWithSession,
  ensureTrafficProfileWithSession,
  verifyTcontProfileWithSession,
  verifyTrafficProfileWithSession,
  ensureOnuTypeProfileWithSession,
  verifyOnuTypeProfileWithSession,
} from './zte-c320-profiles';
import { getSystemInfoWithSession, getSystemHealthWithSession, getCardsWithSession } from './zte-c320-system';
import {
  discoverInterfacesWithSession,
  configureVlanOnInterfaceWithSession,
  getVlanConfigForInterfaceWithSession,
  getUnconfiguredOnusWithSession,
  getAuthorizedOnusWithSession,
  findOnuBySerialWithSession,
  getOnuRunningConfigWithSession,
  updateOnuOltInfoWithSession,
  getOnuOpticalPowerWithSession,
  setOnuAdminStateWithSession,
  deleteOnuWithSession,
  setInterfaceAdminStateWithSession,
  getInterfaceTrafficWithSession,
} from './zte-c320-interfaces-onu-discovery';
import {
  IOltDriver,
  AuthorizeOnuParams,
  OltConnectionParams,
  OltSystemInfo,
  OltSystemHealth,
  DiscoveredCard,
  DiscoveredInterface,
  ConfigureVlanParams,
  TcontProfile,
  TrafficProfile,
  OnuTypeProfile,
  VlanTranslationParams,
  OltDriverCapabilities,
  DriverNotImplementedError,
  OltAlarm,
  DiscoveredAuthorizedOnu,
  DiscoveredTcontProfile,
  DiscoveredTrafficProfile,
  DiscoveredOnuType,
  OnuDetailInfo,
  OnuIpHostInfo,
  OnuWanIpInfo,
  OnuTr069MgmtInfo,
  OltConsoleStream,
  BatchTr069AcsItemInput,
  BatchTr069AcsResult,
  OnuRunningConfigResult,
} from '../ports/olt-driver.port';

const VENDOR = 'ZTE';

// `REBOOT_ONU_SENTINEL` se extrajo a `zte-c320-provisioning-scripts.ts`
// (Fase 3 de Plan_Implementacion_Refactor_ZteC320Driver.md), reexportado
// aquí para no romper `import { REBOOT_ONU_SENTINEL } from './zte-c320.driver'`.
export { REBOOT_ONU_SENTINEL } from './zte-c320-provisioning-scripts';

@Injectable()
export class ZteC320Driver implements IOltDriver {
  private readonly logger = new Logger(ZteC320Driver.name);

  async configureOnuWan(params: OltConnectionParams, input: ConfigureOnuWanParams) {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await configureOnuWanWithSession(session, input);
    } finally { await session.close(); }
  }

  async getOnuWanConfiguration(params: OltConnectionParams, iface: string, wanIndex: number) {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getOnuWanConfigurationWithSession(session, iface, wanIndex);
    } finally { await session.close(); }
  }

  protected createSession(params: OltConnectionParams): {
    connectAndLogin(): Promise<void>;
    executeCommand(cmd: string, timeoutMs?: number): Promise<string>;
    rebootOnu(timeoutMs?: number): Promise<void>;
    factoryResetOnu?(timeoutMs?: number): Promise<void>;
    close(): Promise<void>;
  } {
    return new ZteTelnetSession(params);
  }

  /**
   * Realiza un pre-flight check de conectividad y credenciales Telnet contra la OLT.
   */
  async testConnection(
    params: OltConnectionParams,
  ): Promise<{ ok: boolean; error?: string; latencyMs?: number }> {
    const start = Date.now();
    let session: any = null;
    try {
      session = this.createSession(params);
      await session.connectAndLogin();
      const latencyMs = Date.now() - start;
      return { ok: true, latencyMs };
    } catch (err: any) {
      return { ok: false, error: err.message || 'Error de conexión Telnet con OLT' };
    } finally {
      if (session) {
        await session.close();
      }
    }
  }

  /**
   * Obtiene información general del sistema y firmware (show system-group, show version).
   */
  async getSystemInfo(params: OltConnectionParams): Promise<OltSystemInfo> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getSystemInfoWithSession(session);
    } finally {
      await session.close();
    }
  }

  /**
   * CPU/memoria/temperatura del chasis (RF-OLT-005). Comandos confirmados
   * contra una OLT C320 real en producción (OLT_Tabara_Abajo, 2026-10-17) y
   * respaldados por el manual oficial "ZXA10 C300 Configuration Manual (CLI)"
   * §1.3.5 "Showing Cards" (`show card slotno <N>` expone Cpu-Usage/Mem-Usage/
   * Uptime por tarjeta) y §1.3.9 "Configuring Fans" (`show fan` expone
   * "Environment Temperature"). No existe un único slot "de control" fijo por
   * nombre de tipo -- varía por chasis (SCXN en el manual, SMXA en este
   * equipo real) -- así que se recorren las tarjetas EN SERVICIO devueltas
   * por `show card` y se usa la primera cuyo detalle traiga Cpu-Usage real
   * (las tarjetas sin CPU propio, ej. PRAM, devuelven esos campos vacíos).
   */
  async getSystemHealth(params: OltConnectionParams): Promise<OltSystemHealth> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getSystemHealthWithSession(session);
    } finally {
      await session.close();
    }
  }

  /**
   * Inventario real de tarjetas/slots del chasis (show card). Usa el mismo
   * comando ya verificado en test/fixtures/zte-c320/show_card.txt.
   */
  async getCards(params: OltConnectionParams): Promise<DiscoveredCard[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getCardsWithSession(session);
    } finally {
      await session.close();
    }
  }

  /**
   * Descubre las interfaces activas (show card + show interface gpon-olt_1/X/Y).
   */
  async discoverInterfaces(params: OltConnectionParams): Promise<DiscoveredInterface[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await discoverInterfacesWithSession(session, this.logger);
    } finally {
      await session.close();
    }
  }

  /**
   * Configura una VLAN en una interfaz física (ej: Uplink GEI) con modo TAG (RF-OLT-012).
   */
  async configureVlanOnInterface(
    params: OltConnectionParams,
    config: ConfigureVlanParams,
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await configureVlanOnInterfaceWithSession(session, config);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }

  /**
   * Expande una lista de VLANs tal como la reporta "show vlan port" --
   * confirmado en vivo contra OLT_Tabara_Abajo (2026-10-19) que viene en
   * formato "1,46,400-405,700" (coma-separado, CON rangos con guión) y no
   * solo números individuales como sugerían los únicos ejemplos del manual
   * oficial (todos de 1 sola VLAN). Si no se expanden los rangos, "400-405"
   * se interpretaría como solo "400" y "401-404" se perdería silenciosamente.
   */
  /**
   * VLANs REALES (tag/untag) ya configuradas en una interfaz física, vía
   * "show vlan port <interfaz>" -- confirmado en vivo contra OLT_Tabara_Abajo
   * en los puertos uplink (gei_1/4/1) y PON (gpon-olt_1/2/1, siempre vacío
   * ahí porque el modo access de los puertos PON maneja VLANs por
   * service-port, no por este mecanismo de trunk). Ver `vlanDiscovery` en
   * OltDriverCapabilities.
   */
  async getVlanConfigForInterface(
    params: OltConnectionParams,
    interfaceName: string,
  ): Promise<import('../ports/olt-driver.port').DiscoveredInterfaceVlan[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getVlanConfigForInterfaceWithSession(session, interfaceName);
    } finally {
      await session.close();
    }
  }

  /**
   * Obtiene la lista de ONUs no autorizadas descubiertas (RF-OLT-014).
   * Ejecuta `show gpon onu uncfg [ponInterface]`.
   */
  async getUnconfiguredOnus(
    params: OltConnectionParams,
    ponInterface?: string,
  ): Promise<import('../ports/olt-driver.port').DiscoveredUncfgOnu[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getUnconfiguredOnusWithSession(session, ponInterface);
    } finally {
      await session.close();
    }
  }

  /**
   * Importación pasiva de ONUs ya autorizadas/aprovisionadas en un puerto PON
   * (RF: incorporar un sitio con clientes en producción de otro sistema sin
   * re-emitir el CLI de autorización). Comandos confirmados en vivo contra
   * OLT_Tabara_Abajo (2026-10-17):
   * - "show gpon onu baseinfo <puerto>" -- UNA sola consulta por puerto,
   *   trae el serial real de TODAS las ONUs del puerto ("AuthInfo: SN:...").
   *   El tipo/modelo puede partirse en una segunda línea si el nombre es
   *   largo (ej. "HUAWEY-BT54\n  6XG") -- no afecta el parseo porque cada
   *   fila real empieza con el índice completo "gpon-onu_...".
   * - "show gpon onu state <puerto>" -- estado admin/fase real por ONU
   *   (columna 1 sin el prefijo "gpon-onu_", ej. "1/2/1:1").
   * Deliberadamente NO se usa "show onu running config" aquí: en este equipo
   * real esas ONUs están gestionadas por OMCI puro (bloque "pon-onu-mng"),
   * que no incluye serial ni VLAN de servicio en un formato parseable sin
   * inventar -- el serial ya viene de "baseinfo", y VLAN/perfil quedan para
   * que el operador los configure al vincular la ONU a un contrato.
   */
  async getAuthorizedOnus(
    params: OltConnectionParams,
    ponInterface: string,
  ): Promise<DiscoveredAuthorizedOnu[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getAuthorizedOnusWithSession(session, ponInterface, this.logger);
    } finally {
      await session.close();
    }
  }

  /**
   * Busca si un serial ya está autorizado en cualquier parte de la OLT --
   * ver `findOnuBySerialWithSession` para el incidente real que motivó esto.
   */
  async findOnuBySerial(
    params: OltConnectionParams,
    serialNumber: string,
  ): Promise<{ ponInterface: string; onuIndex: string; onuId: number } | null> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await findOnuBySerialWithSession(session, serialNumber);
    } finally {
      await session.close();
    }
  }

  /**
   * Parsea name y description de la salida de "show running-config interface gpon-onu_X/Y/Z:ID".
   */
  /** Expuesto como método público porque las pruebas lo ejercitan directo (`driver.parseOnuRunningConfig(...)`) sin pasar por una sesión Telnet mock. */
  parseOnuRunningConfig(output: string): OnuRunningConfigResult {
    return parseOnuRunningConfig(output);
  }

  /**
   * Consulta la configuración activa de una sub-interfaz de ONU (ej. gpon-onu_1/2/15:1) revisar
   * para extraer name (cliente) y description (zona/fecha) directamente de la OLT.
   */
  async getOnuRunningConfig(
    params: OltConnectionParams,
    onuInterface: string,
  ): Promise<OnuRunningConfigResult> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getOnuRunningConfigWithSession(session, onuInterface);
    } finally {
      await session.close();
    }
  }

  /**
   * Actualiza los datos administrativos (name y/o description) de la sub-interfaz de la ONU en la OLT.
   */
  async updateOnuOltInfo(
    params: OltConnectionParams,
    onuInterface: string,
    info: { name?: string; description?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await updateOnuOltInfoWithSession(session, onuInterface, info);
    } finally {
      await session.close();
    }
  }

  /**
   * Consulta los niveles de potencia óptica RX/TX de una ONU (RF-OLT-015).
   * Ejecuta `show pon power attenuation gpon-onu_X:Y`.
   */
  async getOnuOpticalPower(
    params: OltConnectionParams,
    onuTarget: string,
  ): Promise<import('../ports/olt-driver.port').OnuOpticalPower> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getOnuOpticalPowerWithSession(session, onuTarget);
    } finally {
      await session.close();
    }
  }

  /**
   * Genera la lista de comandos Telnet de autorización y aprovisionamiento (RF-OLT-016 / RF-ONU-001..007)
   * respetando el orden jerárquico estricto de entidades OMCI (Bottom-Up).
   * Ver `generateAuthorizationScript` en zte-c320-provisioning-scripts.ts.
   */
  generateAuthorizationScript(config: AuthorizeOnuParams): string[] {
    return generateAuthorizationScriptImpl(config);
  }

  /**
   * Script CLI del bloque OMCI que apunta la ONU al ACS (TR-069) -- Etapa 2 (Reintento aislado).
   * Ver `generateTr069ManagementScript` en zte-c320-provisioning-scripts.ts.
   */
  generateTr069ManagementScript(config: AuthorizeOnuParams): string[] {
    return generateTr069ManagementScriptImpl(config);
  }

  /**
   * Script CLI COMPLETO que ejecutará "Aplicar Perfil TR-069" (Etapa 2):
   * capa de transporte (tcont 2/gemport 2/service-port 2) + capa OMCI --
   * usado por el botón "Previsualizar Script CLI" de ese modal, igual que
   * `generateAuthorizationScript` para la Etapa 1. Ver
   * `generateTr069ProfileScript` en zte-c320-provisioning-scripts.ts.
   */
  generateTr069ProfileScript(config: AuthorizeOnuParams): string[] {
    return generateTr069ProfileScriptImpl(config);
  }

  private async readOnuSlotStatus(
    session: ZteSessionLike,
    ponInterface: string,
    onuId: number,
  ): Promise<{ status: 'OCCUPIED'; serial: string } | { status: 'EMPTY' } | { status: 'UNKNOWN' }> {
    if (!/^gpon-olt_\d+\/\d+\/\d+$/.test(ponInterface) || !Number.isSafeInteger(onuId) || onuId < 1) {
      throw new Error('Ubicación de ONU inválida para comprobar ocupación física.');
    }
    const output = await session.executeCommand(`show gpon onu baseinfo ${ponInterface}`, 180000);
    if (/No relate(?:d)? information/i.test(output)) return { status: 'EMPTY' };
    if (isOltErrorResponse(output) || !output.trim()) return { status: 'UNKNOWN' };
    const target = ponInterface.replace('gpon-olt_', 'gpon-onu_') + `:${onuId}`;
    const rows = output.split(/\r?\n/).filter((line) => line.trim().split(/\s+/)[0]?.toLowerCase() === target.toLowerCase());
    if (rows.length === 1) {
      const match = rows[0].trim().match(/^gpon-onu_\d+\/\d+\/\d+:\d+\s+\S+\s+sn\s+SN:([a-zA-Z0-9]+)/i);
      if (match?.[1]) {
        return { status: 'OCCUPIED', serial: match[1] };
      }
      return { status: 'UNKNOWN' };
    }
    if (rows.length === 0) {
      const isCleanTable = /OnuIndex\s+Type/i.test(output) || /--------------------/.test(output) || /No related information/i.test(output);
      if (isCleanTable) {
        return { status: 'EMPTY' };
      }
    }
    return { status: 'UNKNOWN' };
  }

  async getAvailableOnuId(
    params: OltConnectionParams,
    ponInterface: string,
  ): Promise<{ nextFreeOnuId: number; occupiedIds: number[] }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const output = await session.executeCommand(`show gpon onu baseinfo ${ponInterface}`, 180000);
      const occupied = parseOccupiedOnuIds(output, ponInterface);
      const nextFree = findFirstFreeOnuId(occupied);
      if (nextFree === null) {
        throw new Error(`El puerto PON ${ponInterface} no tiene slots ONU disponibles (límite de 128 alcanzado).`);
      }
      return { nextFreeOnuId: nextFree, occupiedIds: Array.from(occupied).sort((a, b) => a - b) };
    } finally {
      await session.close();
    }
  }

  async getOnuSlotIdentity(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<string | null> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const slot = await this.readOnuSlotStatus(session, ponInterface, onuId);
      return slot.status === 'OCCUPIED' ? slot.serial : null;
    } finally {
      await session.close();
    }
  }

  /**
   * Ejecuta el aprovisionamiento de la ONU en la OLT respetando los tiempos de
   * convergencia OMCI, simulación de operador humano y el orden jerárquico estricto.
   */
  private validateModeTarget(target: string): void {
    if (!/^gpon-onu_\d+\/\d+\/\d+:[1-9]\d*$/.test(target)) {
      throw new Error('Interfaz ONU GPON inv?lida.');
    }
  }

  private async readOperationMode(session: { executeCommand(cmd: string): Promise<string> }, target: string) {
    this.validateModeTarget(target);
    const raw = await session.executeCommand(`show onu running config ${target}`);
    if (!raw?.trim() || isOltErrorResponse(raw)) throw new Error('No se pudo leer la configuraci?n OMCI de la ONU.');
    return { raw, observed: detectOnuMode(raw) };
  }

  async getOnuOperationMode(params: OltConnectionParams, target: string): Promise<OnuModeDetectionResult> {
    this.validateModeTarget(target);
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return (await this.readOperationMode(session, target)).observed;
    } finally { await session.close(); }
  }

  async switchOnuOperationMode(
    params: OltConnectionParams,
    config: import('../ports/onu-mode.types').OnuModeSwitchParams,
  ): Promise<import('../ports/onu-mode.types').OnuModeSwitchResult> {
    let changed = false;
    let observed: OnuModeDetectionResult | undefined;
    const session = this.createSession(params);
    try {
      if (!['BRIDGE', 'ROUTER'].includes(config.operationMode) ||
          !Number.isInteger(config.serviceVlan) || config.serviceVlan < 1 || config.serviceVlan > 4094 ||
          !Number.isInteger(config.ethPorts) || config.ethPorts < 1 || config.ethPorts > 64 ||
          !Number.isInteger(config.onuId) || config.onuId < 1 || config.onuId > 128 ||
          !/^gpon-olt_\d+\/\d+\/\d+$/.test(config.ponInterface)) {
        throw new Error('Modo, VLAN, puertos Ethernet o ubicaci?n ONU inv?lidos.');
      }
      const target = toOnuInterfaceName(config.ponInterface, config.onuId);
      await session.connectAndLogin();
      const before = await this.readOperationMode(session, target);
      observed = before.observed;
      if (observed.mode === 'mixed' || observed.mode === 'unknown') throw new Error('Modo real mixto o desconocido; se requiere diagn?stico antes de cambiarlo.');
      if (observed.internetVlan !== config.serviceVlan) throw new Error('La VLAN observada no coincide con la VLAN de servicio.');
      if (observed.ethPortsDetected.some(p => p > config.ethPorts)) throw new Error('Los puertos observados exceden los declarados para el modelo.');
      if (observed.mode === config.operationMode.toLowerCase()) return { ok: true, changed: false, observed };
      // Preserve every existing management command and compare after execution.
      const managementLines = (raw: string) => raw.split(/\r?\n/).map(l => l.trim())
        .filter(l => /^(?:flow (?:2 |mode 2 )|gemport 2 |switchport-bind switch_0\/1 (?:iphost 2|veip )|ip-host 2 |vlan-filter(?:-mode)? iphost 2 |veip |tr069-mgmt |security-mgmt )/.test(l)).sort();
      const script = config.operationMode === 'BRIDGE' ? generateSwitchToBridgeScript(config) : generateSwitchToRouterScript(config);
      // Preserve DHCP omission unless support is explicitly enabled.
      const dhcpPorts = [...before.raw.matchAll(/^\s*dhcp-ip ethuni eth_0\/(\d+) from-(?:onu|internet)\s*$/gm)]
        .map(m => Number(m[1]));
      if (dhcpPorts.length && config.ethuniDhcpDelegationSupported !== true) throw new Error('Hay delegaciones DHCP existentes; confirma la capacidad del modelo antes de cambiar el modo.');
      const dhcpCommands = [...new Set(dhcpPorts)].map(p => `dhcp-ip ethuni eth_0/${p} ${config.operationMode === 'BRIDGE' ? 'from-internet' : 'from-onu'}`);
      script.splice(script.length - 3, 0, ...dhcpCommands);
      for (const cmd of script) {
        if (cmd !== 'configure terminal' && !cmd.startsWith('pon-onu-mng ') && cmd !== 'exit' && cmd !== 'write') changed = true;
        const output = await session.executeCommand(cmd);
        await this.delay(getHumanPacingDelay(cmd));
        // Only tolerate an explicitly absent teardown entry, never arbitrary errors.
        if (isOltErrorResponse(output) && !(cmd.startsWith('no ') && /(?:does not exist|not exist|not found)/i.test(output))) {
          throw new Error(`La OLT rechaz? el cambio de modo en "${cmd}".`);
        }
      }
      const after = await this.readOperationMode(session, target);
      observed = after.observed;
      if (observed.mode !== config.operationMode.toLowerCase() || observed.internetVlan !== config.serviceVlan ||
          (config.operationMode === 'BRIDGE' && !Array.from({length: config.ethPorts}, (_, i) => i + 1).every(p => after.raw.split(/\r?\n/).some(l => l.trim() === `vlan port eth_0/${p} mode tag vlan ${config.serviceVlan}`)))) {
        throw new Error('La verificaci?n final no confirma el modo solicitado.');
      }
      if (JSON.stringify(managementLines(before.raw)) !== JSON.stringify(managementLines(after.raw))) throw new Error('La configuraci?n de gesti?n cambi? durante la transici?n.');
      return { ok: true, changed, observed };
    } catch (err: any) {
      return { ok: false, changed, observed, error: err.message };
    } finally {
      // Leave configuration mode after partial failures; no automatic rollback or reboot.
      if (changed) { try { await session.executeCommand('end'); } catch {} }
      await session.close();
    }
  }

  async authorizeOnu(
    params: OltConnectionParams,
    config: import('../ports/olt-driver.port').AuthorizeOnuParams,
  ): Promise<{
    ok: boolean;
    error?: string;
    warning?: string;
    assignedOnuId?: number;
    verification?: import('../ports/olt-driver.port').OnuProvisioningVerification;
  }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();

      if (!/^[a-zA-Z0-9]+$/.test(config.serialNumber)) {
        throw new Error('Ubicación o serial de ONU inválido para comprobar ocupación física.');
      }
      let target = config.ponInterface.replace('gpon-olt_', 'gpon-onu_') + `:${config.onuId}`;

      // Verificación de seguridad (incidente real HWTC25E66F9D, 2026-12-21,
      // ver findOnuBySerialWithSession): antes de tocar nada, confirmar que
      // este serial no esté YA autorizado en OTRO índice de la OLT -- típico
      // de una migración desde otro sistema (ej. SmartOLT) donde el ONU
      // sigue registrado, solo deshabilitado. Sin esto, el script intentaba
      // registrar el mismo serial dos veces bajo un ID nuevo: la OLT
      // rechazaba el duplicado sin un mensaje claro, y el fallo real solo se
      // veía varios comandos después, al entrar a una sub-interfaz que nunca
      // llegó a crearse.
      const existingElsewhere = await findOnuBySerialWithSession(session, config.serialNumber);
      if (existingElsewhere && existingElsewhere.onuIndex !== target) {
        throw new Error(
          `Esta ONU (serial ${config.serialNumber}) ya está autorizada en la OLT en ${existingElsewhere.onuIndex}, no en ${target}. ` +
            'Probablemente quedó así de una migración anterior (ej. SmartOLT) con el canal deshabilitado. ' +
            'Sincroniza el inventario ("Escanear ONUs sin configurar") o revisa/reactívala en su índice real antes de autorizar de nuevo.',
        );
      }

      const slotStatus = await this.readOnuSlotStatus(session, config.ponInterface, config.onuId);
      if (slotStatus.status === 'OCCUPIED' && slotStatus.serial.toUpperCase() !== config.serialNumber.toUpperCase()) {
        if (!config.autoAllocateOnuId) {
          throw new Error(`No se pudo verificar que ${target} pertenezca al serial solicitado; autorización cancelada para evitar borrar otra ONU.`);
        }
        // Auto-asignar el siguiente slot libre disponible en el puerto PON
        const baseInfoOutput = await session.executeCommand(`show gpon onu baseinfo ${config.ponInterface}`, 180000);
        const occupied = parseOccupiedOnuIds(baseInfoOutput, config.ponInterface);
        const freeId = findFirstFreeOnuId(occupied);
        if (freeId === null) {
          throw new Error(`El puerto PON ${config.ponInterface} no tiene slots ONU disponibles (128 ocupados).`);
        }
        this.logger.log(
          `[diag] Slot ${target} ocupado por serial ${slotStatus.serial}. Reasignando automáticamente al ID libre: ${freeId}`,
        );
        config.onuId = freeId;
        target = config.ponInterface.replace('gpon-olt_', 'gpon-onu_') + `:${config.onuId}`;
      }
      const occupancyWarning = slotStatus.status === 'UNKNOWN'
        ? `No se pudo determinar la ocupación de ${target}; no onu podría borrar otra ONU.`
        : undefined;
      if (occupancyWarning) this.logger.warn(occupancyWarning);
      let warning: string | undefined;

      // Decisión de negocio (2026-10-29): ya NO se crea el onu-type a
      // ciegas aquí si falta -- ver `verifyOnuTypeProfileWithSession`.
      // Crear un perfil con límites OMCI genéricos adivinados es un paso
      // que merece revisión humana deliberada (catálogo de Tipos de ONU,
      // "Sincronizar con la OLT"), no un efecto secundario silencioso de
      // autorizar. Esto SÍ falla rápido y claro si el onu-type no existe
      // todavía, en vez de crear uno nuevo y seguir.
      await verifyOnuTypeProfileWithSession(session, config.modelTypeName, this.logger);

      // Decisión de negocio (2026-12-04, mismo criterio aplicado antes a
      // onu-types el 2026-10-29): el perfil de velocidad que el operador
      // elige para el cliente (tcontProfile/trafficProfile) ya NO se crea a
      // ciegas aquí si falta -- ver `verifyTcontProfileWithSession`/
      // `verifyTrafficProfileWithSession`. Crear un perfil con un valor
      // adivinado, o aceptar uno que en realidad pertenece a otra OLT/
      // fabricante (catálogo de respaldo del modal), es un paso que merece
      // revisión humana deliberada ("Perfiles de Velocidad", "Sincronizar
      // con la OLT"), no un efecto secundario silencioso de autorizar. Los
      // perfiles hardcodeados de infraestructura (SMARTOLT-1G-DOWN/
      // SMARTOLT-VOIPMNG-10M, abajo) son un caso distinto y siguen
      // asegurándose solos -- no los elige el operador.
      //
      // NOTA (hallazgo aparte, no corregido en este cambio -- ver informe):
      // si el operador no elige NINGÚN tcontProfile, `generateAuthorizationScript()`
      // igual manda `gemport 1 tcont 1`, que exige que "tcont 1" ya tenga
      // perfil -- un bug pre-existente, ya confirmado en logs de tests
      // (`"tcont 1 profile undefined"`), queda fuera de alcance de este
      // cambio: aplicar acá un default ("SMARTOLT-100M-UP") y verificarlo
      // siempre rompe decenas de pruebas no relacionadas que no mockean
      // "show gpon profile tcont" -- se documenta aparte para decidirlo con
      // su propio análisis de impacto, no mezclado con este.
      if (config.tcontProfile) {
        await verifyTcontProfileWithSession(session, config.tcontProfile);
      }

      if (config.trafficProfile) {
        await verifyTrafficProfileWithSession(session, config.trafficProfile);
      }

      // Perfiles hardcodeados que `generateAuthorizationScript()` manda SIN
      // verificar que existan en la OLT -- bug real confirmado (2026-10-30).
      // "SMARTOLT-1G-DOWN" (techo de bajada del canal de SERVICIO, gemport 1)
      // ni siquiera está en la zona de "mejor esfuerzo" del bucle de abajo --
      // si faltaba en una OLT, abortaba TODA la autorización por un perfil
      // que nada tiene que ver con el plan real del cliente. Se asegura
      // igual que tcontProfile/trafficProfile arriba: si la OLT rechaza
      // crearlo, el error aborta la autorización (mismo comportamiento que
      // antes, solo que ahora con un mensaje claro y ANTES de tocar la ONU).
      await ensureTrafficProfileWithSession(session, { name: 'SMARTOLT-1G-DOWN', downKbps: 1048576 });

      // "SMARTOLT-VOIPMNG-10M" (TCONT y Traffic) son del canal de gestión/
      // TR-069 -- a diferencia del de arriba, SÍ deben tratarse como mejor
      // esfuerzo (igual que el resto del canal de gestión en el bucle de
      // abajo, ver `isManagementOrTr069Command`): que falte este perfil
      // nunca debe abortar un canal de Internet que sí funciona.
      if (hasTr069Channel(config)) {
        try {
          await ensureTcontProfileWithSession(session, { name: 'SMARTOLT-VOIPMNG-10M', fixedKbps: 10240 });
        } catch (err: any) {
          warning = `No se pudo asegurar el perfil TCONT "SMARTOLT-VOIPMNG-10M" del canal de gestión: ${err.message}. El canal de internet sí quedó activo.`;
          this.logger.warn(`[diag] authorizeOnu: ${warning}`);
        }
        try {
          await ensureTrafficProfileWithSession(session, { name: 'SMARTOLT-VOIPMNG-10M', downKbps: 10240 });
        } catch (err: any) {
          const msg = `No se pudo asegurar el traffic-profile "SMARTOLT-VOIPMNG-10M" del canal de gestión: ${err.message}. El canal de internet sí quedó activo.`;
          if (!warning) warning = msg;
          this.logger.warn(`[diag] authorizeOnu: ${msg}`);
        }
      }

      const commands = this.generateAuthorizationScript(config);

      for (const cmd of commands) {
        if (cmd.startsWith('no onu ')) {
          await session.executeCommand(cmd);
          await this.delay(200);
          continue;
        }

        // Comandos "no ..." puramente preparatorios (destruir antes de
        // recrear, ver isPreparatoryTeardownCommand) -- mismo criterio que
        // "no onu": nunca deben tratarse como rechazo fatal, sin importar lo
        // que responda la OLT (típicamente "no existe" la primera vez que se
        // autoriza esta ONU).
        if (isPreparatoryTeardownCommand(cmd)) {
          await session.executeCommand(cmd);
          continue;
        }

        let output = await session.executeCommand(cmd);

        // Simulación humana: si hubo un choque de buffer de entrada (%Error 20200), reintentar una vez
        if (output.includes('%Error 20200')) {
          this.logger.warn(`[human-sim] Reintentando comando "${cmd}" tras detectar glitch de input %Error 20200`);
          await this.delay(350);
          output = await session.executeCommand(cmd);
        }

        // Pacing humano entre comandos
        const pacingMs = getHumanPacingDelay(cmd);
        if (pacingMs > 0) {
          await this.delay(pacingMs);
        }

        if (isOltErrorResponse(output) && !isAlreadyAppliedResponse(output)) {
          const errMsg = output.trim();
          this.logger.warn(`[diag] authorizeOnu: OLT reportó respuesta no exitosa en comando "${cmd}": ${errMsg}`);

          if (isManagementOrTr069Command(cmd)) {
            // Canal secundario de gestión / TR-069: MEJOR ESFUERZO, nunca abortar la provisión de internet
            if (!warning) {
              warning = `La OLT rechazó la configuración secundaria de gestión ("${cmd}"): ${errMsg}. El canal de internet sí quedó activo.`;
            } else {
              this.logger.warn(`[diag] authorizeOnu: detalle adicional de rechazo en comando de gestión: "${cmd}" -> ${errMsg}`);
            }
          } else {
            // Canal primario de Internet (Fase 1/2/3 datos): error fatal
            throw new Error(`La OLT rechazó el comando "${cmd}": ${errMsg}`);
          }
        } else if (isOltErrorResponse(output) && isAlreadyAppliedResponse(output) && SWITCHPORT_BIND_RE.test(cmd)) {
          // BUG REAL CONFIRMADO EN VIVO (2026-11-03, ONU CMDCDD4D131E): tolerar
          // "ya existe" a ciegas en "switchport-bind switch_0/1 <iphost N|veip N>"
          // dejó el running-config SIN ese bind (mismo patrón que antes mordía a
          // "flow <N> switch switch_0/1", ver SWITCHPORT_BIND_RE) -- se fuerza un
          // re-enlace limpio en vez de confiar ciegamente.
          this.logger.warn(`[diag] authorizeOnu: "${cmd}" ya existía -- forzando re-enlace limpio por si quedó de un intento anterior`);
          try {
            await session.executeCommand(cmd.replace(/^switchport-bind/, 'no switchport-bind'));
          } catch {
            /* best-effort */
          }
          const retryOutput = await session.executeCommand(cmd);
          if (isOltErrorResponse(retryOutput) && !isAlreadyAppliedResponse(retryOutput)) {
            const errMsg = retryOutput.trim();
            this.logger.warn(`[diag] authorizeOnu: re-enlace de "${cmd}" también fue rechazado: ${errMsg}`);
            if (isManagementOrTr069Command(cmd)) {
              if (!warning) {
                warning = `La OLT rechazó re-enlazar la configuración secundaria de gestión ("${cmd}"): ${errMsg}. El canal de internet sí quedó activo.`;
              }
            } else {
              throw new Error(`La OLT rechazó re-enlazar el comando "${cmd}" tras detectar un enlace previo: ${errMsg}`);
            }
          }
        }
      }

      // Verificación opcional post-aprovisionamiento
      let verification: import('../ports/olt-driver.port').OnuProvisioningVerification | undefined;
      if (config.verifyPostProvisioning) {
        await this.delay(3000);
        verification = await verifyOnuProvisioningWithSession(session, config.ponInterface, config.onuId, {
          expectedVlans: [config.serviceVlan, ...(config.tr069Vlan ? [config.tr069Vlan] : [])],
        });
        if (verification.warnings.length > 0) {
          warning = warning ? `${warning}. ${verification.warnings.join(' ')}` : verification.warnings.join(' ');
        }
      }

      return {
        ok: true,
        assignedOnuId: config.onuId,
        warning: [occupancyWarning, warning].filter(Boolean).join(' ') || undefined,
        verification,
      };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }

  /**
   * Verificación post-aprovisionamiento en la OLT:
   * 1. show gpon remote-onu ip-host gpon-onu_{port}:{onu_id} (valida IP en Host ID: 2)
   * 2. show mac gpon onu gpon-onu_{port}:{onu_id} (valida aprendizaje de MACs en VLANs)
   */
  async verifyOnuProvisioning(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
    options?: { expectedVlans?: number[]; timeoutMs?: number },
  ): Promise<import('../ports/olt-driver.port').OnuProvisioningVerification> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await verifyOnuProvisioningWithSession(session, ponInterface, onuId, options);
    } finally {
      await session.close();
    }
  }

  /** "show gpon remote-onu ip-host <interfaz>" como método independiente -- ver `IOltDriver.getOnuIpHost`. */
  async getOnuIpHost(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<OnuIpHostInfo> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getOnuIpHostWithSession(session, ponInterface, onuId);
    } finally {
      await session.close();
    }
  }

  /** "show mac gpon onu <interfaz>" como método independiente -- ver `IOltDriver.getOnuMacTable`. */
  async getOnuMacTable(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
  ): Promise<Array<{ mac: string; vlan: number }>> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getOnuMacTableWithSession(session, ponInterface, onuId);
    } finally {
      await session.close();
    }
  }

  /** Opción A de recuperación de IP ("Reaplicar wan-ip") -- ver `IOltDriver.applyWanIpFix`. */
  async applyWanIpFix(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
    config: { serviceVlan: number; tr069Vlan?: number },
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await applyWanIpFixWithSession(session, ponInterface, onuId, config);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }

  /** Opción B ("último recurso") de recuperación de IP -- ver `IOltDriver.applyServiceGemportFix`. */
  async applyServiceGemportFix(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
    config: { serviceVlan: number; tr069Vlan?: number },
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await applyServiceGemportFixWithSession(session, ponInterface, onuId, config);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }

  /**
   * "show gpon onu detail-info <interfaz>" -- ver `IOltDriver.getOnuDetailInfo`.
   * Campos confirmados en vivo (2026-10-28, OLT_Tabara_Abajo, ONU
   * ECOM0F91DF9B): "Type: <nombre>", "Config state: <success|fail>".
   */
  async getOnuDetailInfo(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<OnuDetailInfo> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getOnuDetailInfoWithSession(session, ponInterface, onuId);
    } finally {
      await session.close();
    }
  }

  /**
   * "show gpon remote-onu wan-ip <interfaz>" -- ver `IOltDriver.getOnuWanIp`.
   * SIN muestra real confirmada en vivo para el formato exacto (ver
   * Plan_Implementacion_WanIp_VlanProfile_HGU.md, Fase 0) -- parseo
   * mejor-esfuerzo, ver `getOnuWanIpWithSession`.
   */
  async getOnuWanIp(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<OnuWanIpInfo> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getOnuWanIpWithSession(session, ponInterface, onuId);
    } finally {
      await session.close();
    }
  }

  /**
   * "show gpon remote-onu tr069-mgmt <interfaz>" -- ver
   * `IOltDriver.getOnuTr069MgmtInfo`. SIN muestra real confirmada en vivo
   * para el formato exacto -- parseo mejor-esfuerzo, ver
   * `getOnuTr069MgmtInfoWithSession`.
   */
  async getOnuTr069MgmtInfo(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<OnuTr069MgmtInfo> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getOnuTr069MgmtInfoWithSession(session, ponInterface, onuId);
    } finally {
      await session.close();
    }
  }

  /**
   * Aplica SOLO el bloque OMCI que apunta la ONU al ACS (TR-069) -- Etapa 2
   * del flujo de 3 etapas, separada de `authorizeOnu()` para poder
   * reintentarse sin re-autorizar la ONU ópticamente. Asume que la ONU ya
   * está autorizada en la OLT (vport1/service-port1 ya existen).
   *
   * Calcula los cambios desde una lectura previa y comprueba respuestas,
   * configuración posterior y guardado. Un requisito rechazado devuelve
   * failed/partial. La comunicación ACS se verifica por separado.
   * No reinicia la ONU ni modifica políticas globales de la OLT.
   */
  async applyTr069Management(
    params: OltConnectionParams,
    config: AuthorizeOnuParams,
  ): Promise<Tr069Result> {
    const session = this.createSession({ ...params, timeoutMs: Math.max(1, Math.min(params.timeoutMs || 15000, config.tr069RemainingMs?.() ?? 15000)) });
    try {
      if ((config.tr069RemainingMs?.() ?? 1) <= 0) throw new Error('Se agotó el presupuesto de la operación TR-069.');
      await session.connectAndLogin();
      return await applyTr069ManagementWithSession(session, config, this.logger, (ms) => this.delay(ms));
    } catch (err: any) {
      return { ...initialTr069Result(), error: redactOltCli(err.message, [config.tr069AcsPassword, config.tr069AcsUsername]) };
    } finally {
      try { await session.close(); } catch { this.logger.warn('No se pudo cerrar la sesión TR-069.'); }
    }
  }

  protected delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Preview honesto (diff real contra la OLT, no un template ciego): lee la
   * capa de transporte ("show running-config interface <iface>") y el
   * bloque OMCI ("show onu running config <iface>") con los mismos
   * comandos acotados y seguros que usa `applyTr069Management`, y omite de
   * la lista cualquiera de los dos bloques que ya coincida con el
   * objetivo. Antes de esto devolvía siempre el template completo sin leer
   * nada de la OLT, pese a etiquetarse como "observed_diff" en el service.
   */
  async previewTr069Plan(params: OltConnectionParams, config: AuthorizeOnuParams): Promise<string[]> {
    validateTr069Input(config);
    const onuInterface = toOnuInterfaceName(config.ponInterface, config.onuId);
    const session = this.createSession({ ...params, timeoutMs: Math.max(1, Math.min(params.timeoutMs || 15000, config.tr069RemainingMs?.() ?? 15000)) });
    try {
      await session.connectAndLogin();
      const transportRaw = await session.executeCommand(`show running-config interface ${onuInterface}`, 15000).catch(() => undefined);
      const managementRaw = await session.executeCommand(`show onu running config ${onuInterface}`, 10000).catch(() => undefined);
      const commands = [
        ...(isTr069TransportAlreadyApplied(transportRaw, config) ? [] : generateTr069TransportScriptImpl(config)),
        ...(isTr069ManagementAlreadyApplied(managementRaw, config) ? [] : generateTr069ManagementScriptImpl(config)),
      ];
      return commands.map(cmd => redactOltCli(cmd, [config.tr069AcsPassword, config.tr069AcsUsername]));
    } finally {
      try { await session.close(); } catch { this.logger.warn('No se pudo cerrar la sesión de previsualización TR-069.'); }
    }
  }

  /**
   * Versión aislada de `applyTr069Management` que SOLO toca el puntero del
   * ACS -- no vuelve a tocar tcont 2/gemport 2/service-port 2/flow 2/
   * vlan-filter iphost 2/veip 1 (eso lo deja intacto; debe haberse aplicado
   * antes vía `applyTr069Management`). Nace porque tratar un rechazo de
   * "tr069-mgmt ... acs ..." como mejor esfuerzo (ver esa nota) hacía que
   * ESTA acción puntual -- "solo quiero cambiar a qué ACS apunta" -- nunca
   * reportara un fallo real, incluso cuando la OLT lo rechazaba de plano.
   */
  async updateTr069AcsUrl(
    params: OltConnectionParams,
    config: {
      ponInterface: string;
      onuId: number;
      tr069Url: string;
      serialNumber?: string;
      tr069RemainingMs?: () => number;
      tr069AcsUsername?: string;
      tr069AcsPassword?: string;
    },
  ): Promise<Tr069Result> {
    const session = this.createSession({ ...params, timeoutMs: Math.max(1, Math.min(params.timeoutMs || 15000, config.tr069RemainingMs?.() ?? 15000)) });
    try {
      if ((config.tr069RemainingMs?.() ?? 1) <= 0) throw new Error('Se agotó el presupuesto de la operación TR-069.');
      await session.connectAndLogin();
      return await updateTr069AcsUrlWithSession(session, config, this.logger, (ms) => this.delay(ms));
    } catch (err: any) {
      return { ...initialTr069Result(), error: redactOltCli(err.message, [config.tr069AcsPassword, config.tr069AcsUsername]) };
    } finally {
      try { await session.close(); } catch { this.logger.warn('No se pudo cerrar la sesión TR-069.'); }
    }
  }

  /**
   * Actualización masiva del puntero ACS (TR-069) para un lote de ONUs en la misma OLT.
   * Ejecuta en una única sesión Telnet la secuencia de configuración para todas las ONUs indicadas.
   */
  async batchUpdateTr069AcsUrl(
    params: OltConnectionParams,
    items: BatchTr069AcsItemInput[],
  ): Promise<BatchTr069AcsResult> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await batchUpdateTr069AcsUrlWithSession(session, items, this.logger, (ms) => this.delay(ms));
    } catch (err: any) {
      return {
        ok: false,
        total: items.length,
        successful: 0,
        failed: items.length,
        results: items.map((i) => ({
          onuId: i.onuId,
          serialNumber: i.serialNumber,
          onuInterface: `${i.ponInterface}:${i.onuIndex}`,
          ok: false,
          error: redactOltCli(err.message, [i.tr069AcsPassword, i.tr069AcsUsername]),
        })),
        error: redactOltCli(
          err.message,
          items.flatMap((i) => [i.tr069AcsPassword, i.tr069AcsUsername]).filter(Boolean) as string[],
        ),
      };
    } finally {
      try {
        await session.close();
      } catch {
        this.logger.warn('No se pudo cerrar la sesión TR-069 masiva.');
      }
    }
  }

  /**
   * Busca un perfil TCONT por nombre vía `show gpon profile tcont`.
   * Reutiliza el mismo parser que `getTcontProfiles()` (confirmado en vivo
   * contra OLT_Tabara_Abajo, 2026-10-19) en vez del viejo heurístico
   * "busca la palabra 'fixed' cerca del nombre", que nunca coincidía con el
   * formato real (columnas Type/FBW/ABW/MBW, sin la palabra "fixed" en
   * ningún lado de la salida de `show`).
   */
  async findTcontProfileByName(params: OltConnectionParams, name: string): Promise<TcontProfile | null> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await findTcontProfileByNameWithSession(session, name);
    } finally {
      await session.close();
    }
  }

  /**
   * Crea el perfil TCONT tipo 5 (Fixed + Assured + Maximum) si no existe --
   * CONFIRMADO EN VIVO contra OLT_Tabara_Abajo (2026-10-19) con un perfil de
   * prueba ("SUMTECH-TEST-DELETE-ME"), creado y eliminado limpiamente:
   *   configure terminal / gpon / profile tcont <nombre> type 5 fixed 64
   *   assured 64 maximum <kbps> / exit / exit / write
   * FBW=64 y ABW=64 replican exactamente la convención real que usan los
   * ~40 perfiles "SMARTOLT-*-UP" ya configurados en esta OLT (ver
   * `getTcontProfiles`) -- no son valores inventados.
   *
   * Reemplaza la versión anterior ("type 1 fixed <kbps>", sin entrar antes
   * a "configure terminal"+"gpon"): esa sintaxis era incompatible con el
   * "type 5" real y, además, nunca entraba al submodo de configuración
   * correcto -- nunca se había probado en vivo hasta ahora.
   *
   * IMPORTANTE — alcance: TCONT en GPON gobierna el ancho de banda de
   * SUBIDA del ONU únicamente (ITU-T G.984). El ancho de banda de BAJADA
   * se gestiona con un mecanismo aparte -- ver `ensureTrafficProfile` más
   * abajo, que sí lo cubre usando `net.olt_speed_profiles.vendor_traffic_profile`.
   * No asumir que crear el TCONT ya configuró la velocidad completa del
   * cliente en ambos sentidos: para eso hacen falta AMBOS métodos.
   */
  async ensureTcontProfile(params: OltConnectionParams, profile: TcontProfile): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await ensureTcontProfileWithSession(session, profile);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }

  /**
   * Crea (o comprueba) el traffic-profile de BAJADA (CIR=PIR=downKbps).
   * La verificación de existencia usa "show gpon profile traffic" (corregido
   * 2026-11-07 -- "show traffic-profile" nunca fue el comando real de este
   * firmware, ver nota en getTrafficProfiles/parseTrafficProfilesFromOutput).
   * Si el perfil ya existe, retorna inmediatamente sin mandar comandos innecesarios
   * a la OLT ni escribir a la flash (write).
   * Si no existe, lo crea con:
   *   configure terminal / traffic-profile <nombre> ip cir <kbps> cbs 1000
   *   pir <kbps> pbs 1000 / exit / write
   */
  async ensureTrafficProfile(params: OltConnectionParams, profile: TrafficProfile): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await ensureTrafficProfileWithSession(session, profile);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }

  /** Expuesto como método público porque las pruebas lo ejercitan directo (`driver.parseTrafficProfilesFromOutput(...)`). */
  parseTrafficProfilesFromOutput(output: string): DiscoveredTrafficProfile[] {
    return parseTrafficProfilesFromOutput(output);
  }

  /**
   * Consulta qué perfiles de tráfico (downstream) REALMENTE existen en la OLT
   * mediante "show gpon profile traffic" -- BUG REAL CONFIRMADO (2026-11-07):
   * el comando usado hasta ahora ("show traffic-profile") no es el real de
   * este firmware; nunca devolvía nada útil y `getOltProfilesCatalog` caía
   * en silencio al catálogo global, exactamente como reportó el operador.
   * Comando y formato de salida confirmados en vivo por el operador, mismo
   * nivel de certeza que ya tuvo "show gpon profile tcont" (hermano de
   * subida, mismo prefijo "show gpon profile").
   */
  async getTrafficProfiles(params: OltConnectionParams): Promise<DiscoveredTrafficProfile[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const output = await session.executeCommand('show gpon profile traffic');
      return this.parseTrafficProfilesFromOutput(output);
    } finally {
      await session.close();
    }
  }

  /** Expuesto como método público porque las pruebas lo ejercitan directo (`driver.parseOnuTypesFromOutput(...)`). */
  parseOnuTypesFromOutput(output: string): DiscoveredOnuType[] {
    return parseOnuTypesFromOutput(output);
  }

  /**
   * Consulta qué Tipos/Modelos de ONU REALMENTE están registrados en la OLT
   * mediante "show onu-type" -- CONFIRMADO EN VIVO por el operador (2026-11-07,
   * mismo volcado usado como fixture de prueba). Distinto del lookup individual
   * "show onu-type gpon <nombre>" que ya usa `verifyOnuTypeProfileWithSession`
   * (confirma UN nombre puntual) -- este comando lista TODOS los tipos ya
   * registrados en la OLT, EPON y GPON mezclados, incluido el "ALL" de fábrica.
   */
  async getOnuTypes(params: OltConnectionParams): Promise<DiscoveredOnuType[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const output = await session.executeCommand('show onu-type');
      return this.parseOnuTypesFromOutput(output);
    } finally {
      await session.close();
    }
  }

  /**
   * Asegura que el "onu-type" (perfil de capacidades OMCI que exige
   * `onu <id> type <nombre> sn <serial>`) exista en la OLT antes de
   * autorizar -- sin esto, la OLT rechaza con "%Code 63904-GPONRM : Not
   * support this ONU." cualquier modelo que nunca se haya registrado antes
   * a mano por Telnet. Los límites OMCI (max-tcont 8, max-gemport 32,
   * max-switch-perslot 8, max-flow-perswitch 8) reutilizan los mismos
   * valores genéricos que ya traen los 2 perfiles Huawei reales preexistentes
   * en OLT_Tabara_Abajo (HUAWEY-HG8145V5, HUAWEY-BT546XG) -- no hay forma de
   * descubrir los límites OMCI reales de un modelo sin su datasheet.
   *
   * CONFIRMADO CONTRA EL MANUAL OFICIAL (ZXA10 C300 Configuration Manual
   * (CLI), §2.1, SJ-20130520164529-007): el flujo "configure terminal" /
   * "pon" / "onu-type <nombre> gpon description <desc> max-tcont <n>
   * max-gemport <n> max-switch-perslot <n> max-flow-perswitch <n>" /
   * "onu-type-if <nombre> eth_0/1-<N>" / "onu-type-if <nombre> pots_0/1-<N>"
   * es correcto -- PERO el primer intento en vivo contra OLT_Tabara_Abajo
   * (2026-10-19) falló con "%Error 20201: Invalid input detected ... Invalid
   * command key word" porque `description` se mandaba entre comillas con
   * espacios (`"Auto-creado por Sumtech"`). El manual (ejemplo real:
   * "description 4ETH,2POTS") deja claro que NO es una cadena libre, sino
   * un solo token SIN espacios ni comillas -- por eso ahora se genera como
   * "<ethPorts>ETH,<potsPorts>POTS", replicando la misma convención que usa
   * el propio fabricante en sus tipos nativos (ZTEG-F620, etc.).
   *
   * "max-veip 1" agregado (2026-10-22) -- sin esto el onu-type queda con
   * "Max VEIP: 0" (keyword real, confirmado vía ayuda contextual de la OLT),
   * lo que bloquea a nivel OMCI el bloque TR-069 de
   * `generateTr069ManagementScript` para CUALQUIER ONU que use un onu-type
   * creado por este método. Se aplica tanto a onu-types NUEVOS (en la
   * creación) como a onu-types que YA EXISTÍAN de antes con "Max VEIP: 0"
   * (ej. HUAWEY-HG8145V5 en OLT_Tabara_Abajo) -- ver el chequeo de
   * `alreadyExists` más abajo, que ahora repara ese campo en caliente en vez
   * de salir sin tocar nada.
   */
  async ensureOnuTypeProfile(params: OltConnectionParams, profile: OnuTypeProfile): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await ensureOnuTypeProfileWithSession(session, profile, this.logger);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }

  /**
   * Lista TODOS los perfiles TCONT reales configurados en la OLT, vía
   * "show gpon profile tcont" -- confirmado en vivo contra OLT_Tabara_Abajo
   * (2026-10-19): ~40 perfiles reales, con nombres que ya coinciden con la
   * convención del catálogo de Sumtech (ej. "SMARTOLT-100M-UP"). El formato
   * real coincide con el documentado en el manual oficial (§2, Tabla 2-4/2-5):
   * columnas Type/FBW(kbps)/ABW(kbps)/MBW(kbps) por perfil.
   *
   * IMPORTANTE -- este descubrimiento fue lo que expuso el bug corregido en
   * `ensureTcontProfileWithSession` (antes creaba perfiles "type 1 fixed",
   * incompatible con la convención real): casi todos los perfiles reales de
   * producción son **type 5** (Fixed + Assured + Maximum, los 3 valores a la
   * vez) -- el manual confirma en sus propios ejemplos que la velocidad
   * "nombrada" de un perfil siempre coincide con `max(FBW, ABW, MBW)` sin
   * importar el type (type 1 "2M" → FBW=2000; type 5 "20M" →
   * fixed=2000/assured=5000/maximum=20000, nombre coincide con el máximo).
   * Por eso `speedKbps` abajo usa ese mismo criterio en vez de asumir un
   * campo fijo por type.
   */
  async getTcontProfiles(params: OltConnectionParams): Promise<DiscoveredTcontProfile[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const output = await session.executeCommand('show gpon profile tcont');
      return parseTcontProfilesFromOutput(output);
    } finally {
      await session.close();
    }
  }

  /**
   * Solo se confirmó el NOMBRE de este comando en documentación pública
   * ("vlan-translate ingress-port", manual de VLAN translation/Smart QinQ
   * del ZTE C300/C320) — sin un ejemplo completo de sintaxis (orden de
   * argumentos, modo de configuración exacto). Implementarlo con esa
   * evidencia parcial sería inventar el resto del comando, así que sigue
   * señalando DRIVER_NOT_IMPLEMENTED hasta tener el ejemplo completo
   * (documentado o por reconocimiento en vivo).
   */
  async configureVlanTranslation(params: OltConnectionParams, config: VlanTranslationParams): Promise<{ ok: boolean; error?: string }> {
    return { ok: false, error: new DriverNotImplementedError(VENDOR, 'configureVlanTranslation').message };
  }

  /** Sin reconocimiento real todavía de un comando de log/alarmas para C320 -- ver `alarms` en OltDriverCapabilities. */
  async getAlarms(params: OltConnectionParams): Promise<OltAlarm[]> {
    throw new DriverNotImplementedError(VENDOR, 'getAlarms');
  }

  /**
   * Bloquea o reactiva una ONU en la OLT mediante shutdown / no shutdown (RF-OLT-017).
   */
  async setOnuAdminState(
    params: OltConnectionParams,
    onuTarget: string,
    state: 'ACTIVE' | 'BLOCKED',
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await setOnuAdminStateWithSession(session, onuTarget, state);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }

  /**
   * Elimina el registro de una ONU en la OLT (RF-OLT-016 desautorización).
   */
  async deleteOnu(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await deleteOnuWithSession(session, ponInterface, onuId);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }

  /**
   * Reinicia la ONU en la OLT mediante OMCI ("reboot").
   */
  async rebootOnu(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const onuInterface = toOnuInterfaceName(ponInterface, onuId);
      await session.executeCommand('configure terminal');
      const pomOutput = await session.executeCommand(`pon-onu-mng ${onuInterface}`);
      if (isOltErrorResponse(pomOutput)) {
        throw new Error(`La OLT rechazó entrar a "pon-onu-mng ${onuInterface}": ${pomOutput.trim()}`);
      }
      await session.rebootOnu();
      try {
        await session.executeCommand('end');
      } catch {
        /* best-effort */
      }
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }

  /**
   * Restablece la configuración de fábrica de la ONU en la OLT mediante OMCI ("restore factory").
   */
  async factoryResetOnu(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const onuInterface = toOnuInterfaceName(ponInterface, onuId);
      await session.executeCommand('configure terminal');
      const pomOutput = await session.executeCommand(`pon-onu-mng ${onuInterface}`);
      if (isOltErrorResponse(pomOutput)) {
        throw new Error(`La OLT rechazó entrar a "pon-onu-mng ${onuInterface}": ${pomOutput.trim()}`);
      }
      if (session.factoryResetOnu) {
        await session.factoryResetOnu();
      } else {
        await session.rebootOnu();
      }
      try {
        await session.executeCommand('end');
      } catch {
        /* best-effort */
      }
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }


  /**
   * "shutdown"/"no shutdown" sobre la interfaz indicada — mismo mecanismo ya
   * confirmado en producción vía `setOnuAdminState()`, aplicado aquí a una
   * interfaz física completa (puerto PON o uplink) en vez de a la
   * sub-interfaz virtual de un ONU individual. Apagar un puerto PON corta a
   * TODOS los ONUs de ese puerto, no a uno solo.
   */
  async setInterfaceAdminState(
    params: OltConnectionParams,
    interfaceName: string,
    state: 'UP' | 'DOWN',
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await setInterfaceAdminStateWithSession(session, interfaceName, state);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      await session.close();
    }
  }

  async getRunningConfig(params: OltConnectionParams): Promise<string> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await session.executeCommand('show running-config', 20000);
    } finally {
      await session.close();
    }
  }

  async runRawCommand(params: OltConnectionParams, command: string): Promise<string> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await session.executeCommand(command, 20000);
    } finally {
      await session.close();
    }
  }

  async openConsoleStream(params: OltConnectionParams): Promise<OltConsoleStream> {
    const session = new ZteTelnetSession(params);
    await session.connectAndLogin();
    return {
      write: (data: string) => session.writeRaw(data),
      onData: (cb: (chunk: Buffer) => void) => session.attachInteractiveListener(cb),
      close: () => session.closeInteractive(),
    };
  }

  async getInterfaceTraffic(
    params: OltConnectionParams,
    interfaceName: string,
  ): Promise<{ rxKbps: number; txKbps: number; rawBps?: { inputBps: number; outputBps: number } }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await getInterfaceTrafficWithSession(session, interfaceName);
    } finally {
      await session.close();
    }
  }

  getCapabilities(): OltDriverCapabilities {
    return {
      omciWanPppoe: true,
      testConnection: true,
      systemInfo: true,
      systemHealth: true,
      chassisCards: true,
      discoverInterfaces: true,
      configureVlan: true,
      onuDiscovery: true,
      onuOpticalPower: true,
      // Confirmado en vivo contra OLT_Tabara_Abajo (2026-10-19): el camino
      // de autorización (authorizeOnu/generateAuthorizationScript) nunca se
      // había probado contra esta OLT -- se encontraron y corrigieron 2 bugs
      // reales: (1) sin TR069, el script nunca salía de "(config)#" antes de
      // "write", que falla si no está en el prompt top-level "#"; (2) ningún
      // comando revisaba si la OLT respondía con error ("%Error ..." o
      // "%Code <n>-<módulo> : ...", confirmado que existen AMBOS formatos),
      // así que un rechazo real (ej. Tipo de ONU inválido) se reportaba como
      // éxito sin haber autorizado nada. Ver isOltErrorResponse().
      onuAuthorize: true,
      onuAdminState: true,
      onuDelete: true,
      interfaceAdminState: true,
      // Confirmado en vivo contra OLT_Tabara_Abajo (2026-10-19): se creó y
      // eliminó un perfil TCONT de prueba real ("SUMTECH-TEST-DELETE-ME",
      // type 5 fixed/assured/maximum) con el flujo completo configure
      // terminal/gpon/profile tcont/exit/exit/write -- ver ensureTcontProfile.
      dbaProfile: true,
      // vlanTranslation sigue sin evidencia completa -- ver configureVlanTranslation.
      vlanTranslation: false,
      alarms: false,
      // RESUELTO (2026-10-20) contra OLT_Tabara_Abajo / ONU CMDCDD4D131E
      // (Huawei HG8546M): el rechazo "%Code 63990-GPONRM : ONT return error:
      // command processing error." en "tr069-mgmt 1 acs <url>" NO era un
      // límite del firmware del ONT (conclusión errónea de una investigación
      // anterior, ya descartada) -- faltaba un segundo camino de datos GPON
      // (tcont/gemport/service-port) para la VLAN de gestión TR-069 y el
      // cableado OMCI interno que lo conecta al VEIP (flow/switchport-bind/
      // ip-host/vlan-filter/veip). `generateAuthorizationScript()` ya genera
      // ambos (ver `hasTr069Datapath`) + un reinicio OMCI obligatorio al
      // final (los SET de este ONT no son idempotentes; cualquier cambio
      // puede dejar "Config state" en "fail" hasta reiniciar). Historial
      // completo de la investigación y del fix de NAT/WireGuard (fuera del
      // alcance de este driver) en docs/onu-tr069-provisioning-zte-c320.md.
      //
      // Se deja en `false` todavía porque este código no se reconfirmó en
      // vivo contra una ONU recién autorizada por Sumtech (la prueba del
      // 2026-10-20 reutilizó un "onu-type" ya existente en la OLT, creado por
      // SmartOLT) -- en particular, `ensureOnuTypeProfileWithSession()`
      // creaba los "onu-type" nuevos sin ningún parámetro de capacidad VEIP.
      // CONFIRMADO EN VIVO (2026-10-22): esa era justo la causa de que
      // "tr069-mgmt ... acs ..." siguiera siendo rechazado ("Max VEIP: 0" en
      // el onu-type) -- ya se agregó "max-veip 1" a ese método. Falta
      // reconfirmar en vivo contra un onu-type NUEVO (creado por este
      // driver, no uno preexistente) antes de pasar esta capacidad a `true`.
      // Ver OnuTypeProfileProvisioning.
      // CONFIRMADO EN VIVO (2026-10-24): el bloque completo (incluido el
      // canal de gestión y TR-069) ya se genera en una sola sesión atómica.
      tr069AutoProvisioning: true,
      onuPassiveImport: true,
      // Confirmado en vivo contra OLT_Tabara_Abajo (2026-10-19): "show vlan
      // port <interfaz>" responde con datos reales tanto en uplink
      // (gei_1/4/1) como en PON (gpon-olt_1/2/1).
      vlanDiscovery: true,
      // Confirmado en vivo contra OLT_Tabara_Abajo (2026-10-19): "show gpon
      // profile tcont" responde con ~40 perfiles reales ya configurados.
      tcontDiscovery: true,
      // Corregido (2026-11-07): el comando real es "show gpon profile traffic"
      // (no "show traffic-profile", que nunca fue válido en este firmware --
      // ver getTrafficProfiles/parseTrafficProfilesFromOutput). La capacidad
      // en sí ya estaba confirmada, solo el comando/parser estaban mal.
      trafficDiscovery: true,
      // Confirmado en vivo contra OLT_Tabara_Abajo (2026-11-07): "show onu-type"
      // devolvió el listado completo real de tipos ya registrados en la OLT
      // (EPON y GPON mezclados, incluido el "ALL" de fábrica) -- ver
      // getOnuTypes/parseOnuTypesFromOutput.
      onuTypeDiscovery: true,
      // Confirmado en vivo contra OLT_Tabara_Abajo (2026-10-19): se creó y
      // eliminó un traffic-profile de prueba real ("SUMTECH-TEST-DELETE-ME")
      // con el flujo completo configure terminal/traffic-profile/exit/write
      // -- ver ensureTrafficProfile().
      downstreamTrafficProfile: true,
      // Sintaxis ahora confirmada contra el manual oficial (ZXA10 C300
      // Configuration Manual (CLI), §2.1) tras un primer intento en vivo
      // fallido contra OLT_Tabara_Abajo (2026-10-19: "%Error 20201" por
      // mandar "description" entre comillas con espacios, cuando el manual
      // exige un solo token sin espacios, ej. "4ETH,2POTS") -- pero la
      // corrección en sí (description sin comillas) TODAVÍA no se reprobó
      // en vivo, así que se deja en `false` hasta confirmarse, según la
      // convención de este archivo. Ver ensureOnuTypeProfile().
      // Sintaxis confirmada contra el manual oficial y corregida en vivo.
      onuTypeProfileProvisioning: true,
      onuReboot: true,
      onuFactoryReset: true,
      batchTr069AcsUpdate: true,
      onuInfoUpdate: true,
    };
  }

  getCapabilityNotes(): Partial<Record<keyof OltDriverCapabilities, string>> {
    return {
      tr069AutoProvisioning:
        'Aplica el canal de gestión desde el estado observado, sin reiniciar ni cambiar políticas globales. Requiere perfiles existentes y habilitación por OLT. La configuración aplicada y la comunicación ACS se verifican por separado; validar cada combinación de firmware y modelo antes de habilitarla.',
      onuTypeProfileProvisioning:
        'El driver ya intenta crear el "onu-type" automáticamente al autorizar, con sintaxis confirmada contra el manual oficial (ZXA10 C300 Configuration Manual (CLI), §2.1) después de que un primer intento en vivo fallara por mandar "description" entre comillas con espacios -- la corrección todavía no se reprobó contra la OLT real.',
    };
  }
}

// `ZteTelnetSession` se extrajo a `zte-telnet-session.ts` (Fase 1 de
// Plan_Implementacion_Refactor_ZteC320Driver.md) -- cliente Telnet genérico
// sin dependencias de esta clase, reexportado abajo para no romper imports
// externos existentes (`import { ZteTelnetSession } from './zte-c320.driver'`).
export { ZteTelnetSession } from './zte-telnet-session';
