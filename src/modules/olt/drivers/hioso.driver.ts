import * as net from 'net';
import { Injectable, Logger } from '@nestjs/common';
import {
  IOltDriver,
  OltConnectionParams,
  OltSystemInfo,
  OltSystemHealth,
  DiscoveredCard,
  DiscoveredInterface,
  ConfigureVlanParams,
  DiscoveredUncfgOnu,
  DiscoveredOnuType,
  OnuOpticalPower,
  AuthorizeOnuParams,
  OnuRunningConfigResult,
  OltDriverCapabilities,
  NO_DRIVER_CAPABILITIES,
  DriverNotImplementedError,
  TcontProfile,
  TrafficProfile,
  OnuTypeProfile,
  VlanTranslationParams,
  OltAlarm,
  OltConsoleStream,
  OnuDetailInfo,
} from '../ports/olt-driver.port';

const VENDOR = 'HIOSO';

/**
 * Único string de ONU-TYPE confirmado contra hardware real para la gramática
 * "add onu <id> <mac> <type>" (ver cli_command_tree.txt nota 12). Vive como
 * constante -- no se toma de `config.modelTypeName` (catálogo) -- porque
 * este hardware no tiene un registro real de tipos por modelo: cualquier
 * nombre que el operador elija en el catálogo (`net.onu_types`) es cosmético,
 * nunca debe terminar siendo el literal que se manda a la OLT sin haber sido
 * probado en vivo.
 */
const CONFIRMED_ONU_TYPE_CLI_VALUE = 'onu-01g';

/**
 * Driver para HiOSO (probado contra HAT7304VXD-ADC, firmware V1.1.21).
 *
 * Solo las operaciones cubiertas por reconocimiento real de CLI (ver
 * test/fixtures/hioso/cli_command_tree.txt) están implementadas:
 * testConnection, getSystemInfo, getSystemHealth, discoverInterfaces,
 * configureVlanOnInterface (trunk uplink/PON con switchport allowed vlan add),
 * getVlanConfigForInterface (descubrimiento brownfield vía show running-config),
 * getOnuOpticalPower, getUnconfiguredOnus, authorizeOnu, setOnuAdminState,
 * deleteOnu, setInterfaceAdminState. Solo getCards() lanza DriverNotImplementedError
 * porque este hardware no tiene chasis modular (no hay comando equivalente
 * a "show card" de ZTE) — ver getCapabilities().
 */
@Injectable()
export class HiosoDriver implements IOltDriver {
  private readonly logger = new Logger(HiosoDriver.name);

  protected createSession(params: OltConnectionParams): {
    connectAndLogin(): Promise<void>;
    executeCommand(cmd: string, timeoutMs?: number): Promise<string>;
    close(): void;
  } {
    return new HiosoTelnetSession(params);
  }

  async testConnection(params: OltConnectionParams): Promise<{ ok: boolean; error?: string; latencyMs?: number }> {
    const start = Date.now();
    let session: any = null;
    try {
      session = this.createSession(params);
      await session.connectAndLogin();
      const latencyMs = Date.now() - start;
      return { ok: true, latencyMs };
    } catch (err: any) {
      return { ok: false, error: err.message || 'Error de conexión Telnet con OLT HiOSO' };
    } finally {
      if (session) {
        session.close();
      }
    }
  }

  /**
   * show version + show system. El equipo no reporta un "modelo" explícito
   * por CLI (no hay campo tipo "HAT7304VXD-ADC" en ninguna salida) — se usa
   * System Description tal cual lo reporta el propio equipo.
   */
  async getSystemInfo(params: OltConnectionParams): Promise<OltSystemInfo> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const rawVersion = await session.executeCommand('show version');
      const rawSystem = await session.executeCommand('show system');

      const versionMatch = rawVersion.match(/Version\s*:\s*(\S+)/i);
      const firmwareVersion = versionMatch ? versionMatch[1] : undefined;

      const uptimeMatch = rawSystem.match(/System Up Time\s*:\s*(.+)/i);
      const uptime = uptimeMatch ? uptimeMatch[1].trim() : '—';

      const descriptionMatch = rawSystem.match(/System Description\s*:\s*(.+)/i);
      const model = descriptionMatch ? descriptionMatch[1].trim() : 'EPON OLT';

      return {
        vendor: 'HiOSO',
        model,
        uptime,
        firmwareVersion,
        rawSystemGroup: `${rawVersion}\n${rawSystem}`.slice(0, 500),
      };
    } finally {
      session.close();
    }
  }

  /**
   * show process cpu + show memory + show system. CPU y memoria vienen de
   * comandos reales verificados (ver test/fixtures/hioso/show_process_cpu.txt
   * y show_memory.txt). La temperatura del chasis NO se incluye: la única
   * temperatura verificada en este equipo es la del transceptor SFP
   * ("show epon <IF> optical-ddm"), una métrica distinta (óptica, no de
   * chasis) — no se debe confundir ni inventar un valor de chasis que nunca
   * se ha observado.
   */
  async getSystemHealth(params: OltConnectionParams): Promise<OltSystemHealth> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const rawCpu = await session.executeCommand('show process cpu');
      const rawMemory = await session.executeCommand('show memory');
      const rawSystem = await session.executeCommand('show system');

      const cpuMatch = rawCpu.match(/CPU Utilization in the past 5 seconds\s*:\s*(\d+)%/i);
      const cpuUsagePercent = cpuMatch ? parseInt(cpuMatch[1], 10) : undefined;

      const freeMatch = rawMemory.match(/Free\s+(\d+)/i);
      const usedMatch = rawMemory.match(/Used\s+(\d+)/i);
      const totalMatch = rawMemory.match(/Total\s+(\d+)/i);
      const memoryUsagePercent =
        usedMatch && totalMatch && parseInt(totalMatch[1], 10) > 0
          ? Math.round((parseInt(usedMatch[1], 10) / parseInt(totalMatch[1], 10)) * 100)
          : undefined;

      const uptimeMatch = rawSystem.match(/System Up Time\s*:\s*(.+)/i);
      const uptimeSeconds = uptimeMatch ? this.parseUptimeToSeconds(uptimeMatch[1].trim()) : undefined;

      return {
        cpuUsagePercent,
        memoryUsagePercent,
        uptimeSeconds,
        raw: `${rawCpu}\n${rawMemory}`.slice(0, 500),
      };
    } finally {
      session.close();
    }
  }

  /**
   * Parsea el formato de "System Up Time" observado realmente en este equipo
   * ("1h 54m 38s"). No se ha visto un formato con días en la evidencia real
   * (el equipo lleva menos de un día encendido) — el parser acepta un token
   * "Nd" opcional por si aparece, pero esto no está verificado.
   */
  private parseUptimeToSeconds(raw: string): number | undefined {
    const dayMatch = raw.match(/(\d+)d/i);
    const hourMatch = raw.match(/(\d+)h/i);
    const minuteMatch = raw.match(/(\d+)m/i);
    const secondMatch = raw.match(/(\d+)s/i);

    if (!dayMatch && !hourMatch && !minuteMatch && !secondMatch) {
      return undefined;
    }

    const days = dayMatch ? parseInt(dayMatch[1], 10) : 0;
    const hours = hourMatch ? parseInt(hourMatch[1], 10) : 0;
    const minutes = minuteMatch ? parseInt(minuteMatch[1], 10) : 0;
    const seconds = secondMatch ? parseInt(secondMatch[1], 10) : 0;

    return days * 86400 + hours * 3600 + minutes * 60 + seconds;
  }

  /**
   * Este equipo (HAT7304VXD-ADC) no tiene chasis modular con tarjetas/slots
   * intercambiables — es una unidad compacta de 4 puertos EPON. No hay
   * comando real equivalente a "show card" de ZTE para esta familia de
   * hardware, así que esta capacidad queda sin implementar (no "no aplica"
   * silenciosamente — getCapabilities().chassisCards queda en false).
   */
  async getCards(params: OltConnectionParams): Promise<DiscoveredCard[]> {
    throw new DriverNotImplementedError(VENDOR, 'getCards');
  }

  private static readonly SYSLOG_LEVELS: Record<string, string> = {
    '0': 'EMERGENCY',
    '1': 'ALERT',
    '2': 'CRITICAL',
    '3': 'ERROR',
    '4': 'WARNING',
    '5': 'NOTICE',
    '6': 'INFO',
    '7': 'DEBUG',
  };

  /**
   * `show log flash` -- confirmado contra hardware real (reconocimiento en
   * vivo 2026-10-15): el equipo ya pre-filtra este buffer a severidad
   * "errors" y peor por su propia configuración (`show logging` reporta
   * "History logging in FLASH: errors"), así que es la fuente correcta para
   * "alarmas" sin tener que replicar ese filtrado nosotros. `show log ram`
   * trae TODO hasta nivel debug (incluye eventos rutinarios de link up/down
   * de cada ONU) y saturaría la notificación de Telegram si se usara aquí --
   * se deja sin usar a propósito, ver test/fixtures/hioso/show_log_ram.txt.
   *
   * Formato real de cada línea: `<N> HH:MM:SS YYYY-MM-DD OLT[ ]?: mensaje`,
   * donde N es severidad estilo syslog estándar (0=emergency .. 7=debug). El
   * reloj interno del equipo puede no estar sincronizado (se observaron
   * fechas de 2024 en un equipo operando en 2026) -- el timestamp se expone
   * tal cual lo reporta el hardware, sin corregirlo.
   */
  async getAlarms(params: OltConnectionParams): Promise<OltAlarm[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const raw = await session.executeCommand('show log flash');
      return this.parseLogLines(raw);
    } finally {
      session.close();
    }
  }

  private parseLogLines(raw: string): OltAlarm[] {
    const lineRegex = /^<(\d)>\s*(\d{2}:\d{2}:\d{2})\s+(\d{4}-\d{2}-\d{2})\s+OLT\s*:?\s*(.*)$/;
    const alarms: OltAlarm[] = [];

    for (const line of raw.split('\n')) {
      const match = line.trim().match(lineRegex);
      if (!match) continue;

      const [, severity, time, date, message] = match;
      const target = this.extractLogTarget(message);

      alarms.push({
        level: HiosoDriver.SYSLOG_LEVELS[severity] || `LEVEL_${severity}`,
        code: `SYSLOG-${severity}`,
        description: message.trim(),
        timestamp: `${date} ${time}`,
        ...(target ? { target } : {}),
      });
    }

    return alarms;
  }

  /** Extracción best-effort de a qué interfaz/ONU se refiere el mensaje -- no todas las líneas lo mencionan explícitamente. */
  private extractLogTarget(message: string): string | undefined {
    const onuMatch = message.match(/ONU\s+(\S+)/i);
    if (onuMatch) return `ONU ${onuMatch[1]}`;

    const ifaceMatch = message.match(/Interface\s+(\S+)/i);
    if (ifaceMatch) return ifaceMatch[1];

    return undefined;
  }

  /**
   * show interfaces status. Parsea los bloques "Information of <Interfaz>".
   *
   * ASUNCIÓN DOCUMENTADA (no viene de un comando separado): esta salida no
   * trae un campo distinto para estado administrativo vs. operacional — solo
   * "Link Status". Se asume adminState='UP' salvo evidencia explícita de
   * "shutdown" en el bloque, porque no se ha verificado cómo luce un puerto
   * administrativamente apagado en este equipo (no se forzó un shutdown real
   * durante el reconocimiento). registeredOnus/inputBps/outputBps no están
   * disponibles en este comando y se dejan sin definir.
   */
  async discoverInterfaces(params: OltConnectionParams): Promise<DiscoveredInterface[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const output = await session.executeCommand('show interfaces status');
      return this.parseInterfacesStatus(output);
    } finally {
      session.close();
    }
  }

  private parseInterfacesStatus(output: string): DiscoveredInterface[] {
    const interfaces: DiscoveredInterface[] = [];
    const blocks = output.split(/Information of /i).slice(1);

    for (const block of blocks) {
      const headerLine = block.split('\n')[0].trim();
      const slotPortMatch = headerLine.match(/(\d+)\/(\d+)\s*$/);
      if (!slotPortMatch) {
        continue;
      }
      const slot = parseInt(slotPortMatch[1], 10);
      const port = parseInt(slotPortMatch[2], 10);

      let type: DiscoveredInterface['type'];
      let name: string;
      if (/^Epon\b/i.test(headerLine)) {
        type = 'PON';
        name = `epon ${slot}/${port}`;
      } else if (/^Ten-Gigabit Ethernet\b/i.test(headerLine)) {
        type = 'UPLINK';
        name = `ten-gigabitethernet ${slot}/${port}`;
      } else if (/^Gigabit Ethernet\b/i.test(headerLine)) {
        type = 'UPLINK';
        name = `gigabitethernet ${slot}/${port}`;
      } else {
        continue;
      }

      const shutdownMentioned = /shutdown/i.test(block);
      const adminState: 'UP' | 'DOWN' = shutdownMentioned ? 'DOWN' : 'UP';

      const linkStatusMatch = block.match(/Link Status\s*:\s*(\w+)/i);
      const operState: 'UP' | 'DOWN' = linkStatusMatch && /up/i.test(linkStatusMatch[1]) ? 'UP' : 'DOWN';

      interfaces.push({ name, type, slot, port, adminState, operState });
    }

    return interfaces;
  }

  /**
   * Trunk hacia el router/uplink — sintaxis confirmada con el dump real de
   * `show running-config` (ver test/fixtures/hioso/show_running-config.txt
   * y cli_command_tree.txt, "switchport"/"vlan" confirmados como
   * subcomandos reales en el árbol "?"): primero se asegura que la VLAN
   * exista en la base global (`vlan database` → `vlan <id> name <nombre>`),
   * luego se aplica como trunk tageado en la interfaz indicada
   * (`switchport mode trunk` + `switchport allowed vlan add <id> tagged`).
   * Mismo patrón de dos pasos (VLAN global + trunk por interfaz) que
   * ZteC320Driver.configureVlanOnInterface().
   *
   * `ConfigureVlanParams` no trae un nombre descriptivo para la VLAN (solo
   * `vlanId`/`mode`), así que se usa un nombre genérico derivado del ID
   * (`VLAN<id>`) — el dump real mostró "Internet" como nombre, pero eso es
   * un dato que no llega hasta este driver.
   *
   * `mode: 'UNTAG'` usa "untagged" por simetría directa con el keyword
   * "tagged" ya confirmado en el equipo real — no hay evidencia capturada
   * del caso untagged en sí, pero es el par estándar de esta gramática
   * switchport (mismo patrón que cualquier CLI tipo IOS).
   */
  async configureVlanOnInterface(params: OltConnectionParams, config: ConfigureVlanParams): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();

      await session.executeCommand('configure terminal');
      await session.executeCommand('vlan database');
      await session.executeCommand(`vlan ${config.vlanId} name VLAN${config.vlanId}`);
      await session.executeCommand('exit');

      await session.executeCommand(`interface ${config.interfaceName}`);
      await session.executeCommand('switchport mode trunk');
      const taggedKeyword = config.mode === 'UNTAG' ? 'untagged' : 'tagged';
      await session.executeCommand(`switchport allowed vlan add ${config.vlanId} ${taggedKeyword}`);
      await session.executeCommand('exit');

      await session.executeCommand('exit');
      await session.executeCommand('write');

      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      session.close();
    }
  }

  /**
   * Descubrimiento brownfield (RF-OLT, ver `vlanDiscovery` en OltDriverCapabilities):
   * VLANs ya aplicadas de verdad en una interfaz, sin que Sumtech las haya
   * puesto ahí. Usa `show running-config` (ver test/fixtures/hioso/show_running-config.txt)
   * en vez de `show vlan` a propósito: `show vlan` lista membresía de
   * puertos con un formato de nombre distinto por tipo de interfaz
   * ("Pon1/1", "Ten-GE1/1", "GE1/1" -- sin espacio, mayúsculas propias,
   * "Pon" en vez de "Epon"), inconsistente con el formato que ya usa este
   * driver en todos lados ("epon 1/1", "ten-gigabitethernet 1/1",
   * "gigabitethernet 1/1") -- ver nota 3 de cli_command_tree.txt. El bloque
   * "interface <nombre>" de `show running-config` en cambio repite el mismo
   * nombre que ya emite `discoverInterfaces()`/`configureVlanOnInterface()`,
   * así que no hace falta ningún traductor de nombres entre comandos.
   *
   * El nombre de interfaz aparece repetido varias veces en el dump completo
   * (el bloque real de `switchport`, y más abajo los bloques de "Epon
   * interface onu configuration"/"White list"/"Black list"/"Pon auth" que
   * solo repiten la cabecera `interface <nombre>` sin ninguna línea
   * `switchport`) -- por eso se usa el PRIMER bloque que matchee el nombre,
   * que es siempre el real de configuración de puerto.
   */
  async getVlanConfigForInterface(
    params: OltConnectionParams,
    interfaceName: string,
  ): Promise<import('../ports/olt-driver.port').DiscoveredInterfaceVlan[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const output = await session.executeCommand('show running-config');

      const target = interfaceName.trim().toLowerCase();
      const blocks = output.split(/^interface /im).slice(1);
      const block = blocks.find((b) => b.split('\n')[0].trim().toLowerCase() === target);
      if (!block) {
        return [];
      }

      const result: import('../ports/olt-driver.port').DiscoveredInterfaceVlan[] = [];
      const vlanLineRegex = /switchport allowed vlan add (\d+)\s+(tagged|untagged)/gi;
      let match: RegExpExecArray | null;
      while ((match = vlanLineRegex.exec(block)) !== null) {
        result.push({
          vlanId: parseInt(match[1], 10),
          mode: match[2].toLowerCase() === 'tagged' ? 'TAG' : 'UNTAG',
        });
      }
      return result;
    } finally {
      session.close();
    }
  }

  /**
   * show onu upgrade-state epon <IF> (ver test/fixtures/hioso/show_onu_upgrade-state.txt
   * y la nota 7 de cli_command_tree.txt). A diferencia de ZTE (GPON), este
   * hardware EPON no reporta un "serial number" con prefijo de fabricante —
   * el único identificador estable por ONU verificado en el equipo real es
   * su MAC address, que aquí se usa como `serialNumber` (ver DiscoveredUncfgOnu).
   *
   * No existe un comando verificado que distinga "ONU vista pero sin VLAN
   * aplicada" de "ONU ya aprovisionada" sin una consulta extra por ONU (show
   * onu config epon <IF> <id>) — se reportan todas las ONUs con Status "Up"
   * registradas a nivel PON/MAC, MÁS las que están "Down" pero con
   * CtcStatus distinto de "--" (ver notas 11 y 12 de cli_command_tree.txt:
   * tanto una ONU recién desactivada/eliminada que sigue reintentando
   * registro, como un binding "add onu" recién creado esperando que el
   * equipo físico enlace, aparecen como "Down"/"MpcpDiscovery" -- siguen
   * físicamente presentes, no son basura). Solo se excluye "Down" con
   * CtcStatus "--" (ver nota 6: una ONU con Status Down y sin actividad de
   * negociación observada en hardware real resultó ser un registro viejo
   * de otra prueba, no un equipo físicamente presente). Confirmado en
   * producción (2026-12-14): tras un "delete onu <id>", el equipo físico
   * queda en bucle de MPCP discovery para siempre bajo ese mismo
   * slot/MAC -- sin este criterio adicional nunca vuelve a aparecer en la
   * Bandeja Sin Configurar, quedando invisible para todo el sistema.
   * Re-escanear una ONU ya autorizada es inofensivo: OnuManagementService.
   * scanUnconfiguredOnus() solo crea status UNCONFIGURED para
   * serialNumbers nuevos, nunca lo resetea en un registro ya existente.
   *
   * Si se pasa `ponInterface` (formato "epon 1/1", igual al `name` de
   * discoverInterfaces()), se consulta solo ese puerto. Si no se pasa
   * ninguno, se listan primero las interfaces EPON reales vía
   * discoverInterfaces() y se consulta cada una por separado (no existe un
   * comando verificado que liste ONUs de todos los puertos PON a la vez).
   */
  async getUnconfiguredOnus(params: OltConnectionParams, ponInterface?: string): Promise<DiscoveredUncfgOnu[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();

      let slotPorts: string[];
      if (ponInterface) {
        slotPorts = [this.toBareSlotPort(ponInterface)];
      } else {
        const ifaceOutput = await session.executeCommand('show interfaces status');
        slotPorts = this.parseInterfacesStatus(ifaceOutput)
          .filter((iface) => iface.type === 'PON')
          .map((iface) => `${iface.slot}/${iface.port}`);
      }

      const results: DiscoveredUncfgOnu[] = [];
      for (const slotPort of slotPorts) {
        const output = await session.executeCommand(`show onu upgrade-state epon ${slotPort}`);
        results.push(...this.parseOnuUpgradeState(output, slotPort));
      }
      return results;
    } finally {
      session.close();
    }
  }

  /** "epon 1/1" -> "1/1" (formato que acepta "show onu upgrade-state epon <slot>/<port>"). */
  private toBareSlotPort(ponInterface: string): string {
    const match = ponInterface.match(/(\d+)\/(\d+)\s*$/);
    if (!match) {
      throw new Error(
        `Interfaz PON con formato inesperado para HiOSO: "${ponInterface}" (se esperaba terminar en "<slot>/<port>")`,
      );
    }
    return `${match[1]}/${match[2]}`;
  }

  /**
   * Parsea TODAS las filas de "show onu upgrade-state epon <IF>" sin
   * filtrar por estado -- usado tanto por parseOnuUpgradeState() (que sí
   * filtra, para el descubrimiento de "sin configurar") como por
   * authorizeOnu() (que necesita ver una MAC puntual sin importar su
   * estado actual, para releer el onu_id real antes de autorizar y los
   * puertos Ethernet reales -- ver `ge`/`fe` más abajo).
   */
  private parseOnuUpgradeStateRows(
    output: string,
  ): Array<{ onuId: string; mac: string; status: string; ge: number; fe: number; ctcStatus: string }> {
    const rows: Array<{ onuId: string; mac: string; status: string; ge: number; fe: number; ctcStatus: string }> = [];

    // Columnas: OnuId MacAddress Status ChipId Ge Fe Pots CtcStatus CtcVer
    // Uptime Firmware UpgradeState. Se capturan Status (grupo 3), Ge/Fe
    // (grupos 5/6 -- cantidad REAL de puertos Ethernet de ESTE equipo
    // físico puntual, no un valor de catálogo por "tipo"; ver authorizeOnu()
    // y el caso real confirmado en producción 2026-12-14: "% Onu port shold
    // be 1-1" en un equipo con Ge:1 Fe:0) y CtcStatus (grupo 7) para poder
    // distinguir un "Down" realmente obsoleto (CtcStatus "--") de uno con
    // actividad de negociación real (ej. "MpcpDiscovery").
    const rowRegex =
      /^\d+\/\d+:(\d+)\s+([0-9a-f]{2}(?::[0-9a-f]{2}){5})\s+(\w+)\s+(\S+)\s+(\S+)\s+(\S+)\s+\S+\s+(\S+)/i;

    for (const line of output.split('\n')) {
      const match = line.trim().match(rowRegex);
      if (!match) {
        continue;
      }
      const [, onuId, mac, status, , ge, fe, ctcStatus] = match;
      rows.push({ onuId, mac: mac.toLowerCase(), status, ge: parseInt(ge, 10), fe: parseInt(fe, 10), ctcStatus });
    }

    return rows;
  }

  private parseOnuUpgradeState(output: string, slotPort: string): DiscoveredUncfgOnu[] {
    return this.parseOnuUpgradeStateRows(output)
      .filter((row) => {
        const isUp = /^up$/i.test(row.status);
        const isPresentButUnlinked = !isUp && row.ctcStatus !== '--';
        return isUp || isPresentButUnlinked;
      })
      .map((row) => ({
        ponInterface: `epon ${slotPort}`,
        onuIndex: row.onuId,
        serialNumber: row.mac,
        vendor: 'HiOSO',
      }));
  }

  /**
   * show onu optical-ddm epon <IF> <onu-id>. onuTarget llega como
   * "<nombre de interfaz>:<onu-id>" (ej. "epon 1/1:2"), mismo patrón que
   * usa OnuManagementService para los demás fabricantes.
   *
   * Verificado contra un ONU real conectado (ver
   * test/fixtures/hioso/show_onu_optical-ddm_online.txt): cuando el ONU
   * está online el equipo SÍ reporta RxPower (potencia que el ONU recibe
   * del OLT) además de TxPower (potencia que el ONU transmite). No hay
   * forma de obtener la potencia que el OLT recibe DEL ONU (upRxDbm) ni
   * una atenuación calculada con este comando — esos campos quedan
   * `undefined`, no se inventan. Cuando el ONU no está online, el equipo
   * responde "! Onu X is offline!" o "! Onu X invalid" (dos mensajes
   * distintos, ver cli_command_tree.txt) y simplemente no hay campos que
   * parsear — se devuelve todo `undefined` con el mensaje crudo en `raw`.
   */
  async getOnuOpticalPower(params: OltConnectionParams, onuTarget: string): Promise<OnuOpticalPower> {
    const { iface, onuId } = this.parseOnuTarget(onuTarget);
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const output = await session.executeCommand(`show onu optical-ddm epon ${iface} ${onuId}`);

      const rxMatch = output.match(/RxPower\s*:\s*([-\d.]+)\s*dBm/i);
      const txMatch = output.match(/TxPower\s*:\s*([-\d.]+)\s*dBm/i);

      const rxDbm = rxMatch ? parseFloat(rxMatch[1]) : undefined;
      const txDbm = txMatch ? parseFloat(txMatch[1]) : undefined;

      let attenuationDb: number | undefined;
      if (rxDbm !== undefined) {
        try {
          const sfpOutput = await session.executeCommand(`show epon ${iface} optical-ddm`);
          const sfpTxMatch = sfpOutput.match(/TxPower\s*:\s*([-\d.]+)\s*dBm/i);
          if (sfpTxMatch) {
            const sfpTx = parseFloat(sfpTxMatch[1]);
            // Atenuación = OLT TxPower - ONU RxPower
            attenuationDb = +(sfpTx - rxDbm).toFixed(2);
          }
        } catch {
          // Mejor esfuerzo para la lectura del SFP de la OLT
        }
      }

      return {
        rxDbm,
        txDbm,
        downRxDbm: rxDbm,
        attenuationDb,
        raw: output.slice(0, 300),
      };
    } finally {
      session.close();
    }
  }

  /**
   * "<interfaz>:<onu-id>" -> { iface: "1/1", onuId: "2" }. El nombre de
   * interfaz que persiste discoverInterfaces() es "epon 1/1"; aquí se le
   * quita el prefijo "epon " porque el comando real ya lo incluye
   * ("show onu optical-ddm epon 1/1 2").
   */
  private parseOnuTarget(onuTarget: string): { iface: string; onuId: string } {
    const sep = onuTarget.lastIndexOf(':');
    if (sep === -1) {
      throw new Error(`onuTarget con formato inesperado para HiOSO: "${onuTarget}" (se esperaba "<interfaz>:<onu-id>")`);
    }
    const rawIface = onuTarget.slice(0, sep).trim();
    const onuId = onuTarget.slice(sep + 1).trim();
    const iface = rawIface.replace(/^epon\s+/i, '');
    return { iface, onuId };
  }

  /**
   * Antes de generar/ejecutar el script de autorización, relee
   * "show onu upgrade-state epon <IF>" y busca la fila de esta MAC en vivo
   * -- el onu_id guardado en Postgres es un snapshot del último escaneo, y
   * este hardware asigna onu_id por MAC de forma dinámica (ver
   * cli_command_tree.txt nota 6: "nunca asumir el onu-id, siempre releerlo
   * del equipo"). Si el id real difiere del guardado, se usa el real (y se
   * devuelve en `assignedOnuId` para que OnuManagementService persista el
   * valor correcto en onu.onuIndex). Si la MAC no aparece en absoluto en el
   * puerto en este momento, se aborta en vez de mandar "add onu" a ciegas
   * contra un id que podría pertenecer a otro equipo ahora mismo.
   *
   * CONFIRMADO EN PRODUCCIÓN (2026-12-14, MAC 04:b0:e7:d3:09:a6 en epon 1/1):
   * cuando el puerto tiene "auth mode mac" (ver parsePortAuthMode()), "add
   * onu <id> <mac> <type>" es DESTRUCTIVO sobre un onu_id que el puerto ya
   * está manejando vía whitelist -- una ONU recién enlazada por "whitelist
   * add" (Status pasó de Down/MpcpDiscovery a Up/MpcpSla en ~10-15s) volvió
   * a Down/MpcpDiscovery al correr "add onu" sobre ese mismo id. En esos
   * puertos el flujo correcto es "whitelist add <mac>" solamente -- "add
   * onu" nunca se manda. Los puertos sin "auth mode mac" (abiertos) siguen
   * usando "add onu" como antes (único modo confirmado contra ese caso).
   *
   * Tras ejecutar el script, reconsulta "show onu upgrade-state" unas pocas
   * veces (waitForOnuUp) antes de devolver ok:true -- la OLT puede aceptar
   * todos los comandos sin error y la ONU igual quedar en Down (ver el caso
   * de d0:5f:af:46:ec:76, que nunca completó el enlace pese a estar en
   * whitelist). No alcanza con "ningún comando tiró excepción" como prueba
   * de que la autorización realmente prendió.
   */
  async authorizeOnu(
    params: OltConnectionParams,
    config: AuthorizeOnuParams,
  ): Promise<{ ok: boolean; error?: string; assignedOnuId?: number }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();

      const slotPort = this.toBareSlotPort(config.ponInterface);
      const mac = config.serialNumber.toLowerCase();

      const liveOutput = await session.executeCommand(`show onu upgrade-state epon ${slotPort}`);
      const liveRow = this.parseOnuUpgradeStateRows(liveOutput).find((row) => row.mac === mac);
      if (!liveRow) {
        return {
          ok: false,
          error: `La MAC ${config.serialNumber} no aparece ahora mismo en epon ${slotPort}; volvé a escanear antes de autorizar (puede estar desconectada o en otro puerto).`,
        };
      }

      let effectiveConfig = config;
      let assignedOnuId: number | undefined;
      if (String(liveRow.onuId) !== String(config.onuId)) {
        assignedOnuId = Number(liveRow.onuId);
        this.logger.warn(
          `[HIOSO] onu_id desactualizado para MAC ${config.serialNumber} en epon ${slotPort}: la base tenía ${config.onuId}, la OLT reporta ${liveRow.onuId} ahora mismo. Se usa el de la OLT.`,
        );
        effectiveConfig = { ...effectiveConfig, onuId: assignedOnuId };
      }

      // Los puertos LAN reales de ESTE equipo salen de Ge/Fe de
      // "show onu upgrade-state" -- NUNCA del catálogo `net.onu_types`
      // (config.ethPorts): este hardware no tiene un registro real de
      // "tipos" por modelo (getOnuTypes() siempre devuelve el mismo valor
      // genérico), así que `ethPorts` del catálogo no distingue un equipo
      // de 1 puerto de uno de 4. Confirmado en producción (2026-12-14):
      // "% Onu port shold be 1-1" en un equipo con Ge:1/Fe:0 que la
      // autorización trató como si tuviera 4 puertos.
      if (Number.isInteger(liveRow.ge) && Number.isInteger(liveRow.fe)) {
        effectiveConfig = { ...effectiveConfig, ethPorts: liveRow.ge + liveRow.fe };
      }

      const runningConfigOutput = await session.executeCommand('show running-config');
      const useWhitelist = this.parsePortAuthMode(runningConfigOutput, config.ponInterface) === 'mac';

      const commands = this.generateAuthorizationScript(effectiveConfig, { useWhitelist });

      for (const cmd of commands) {
        await session.executeCommand(cmd);
      }

      const verification = await this.waitForOnuUp(session, slotPort, mac);
      if (!verification.ok) {
        return {
          ok: false,
          error:
            `La OLT aceptó los comandos de autorización pero la ONU no llegó a "Up" ` +
            `(quedó en Status "${verification.lastStatus ?? 'desconocido'}" / CtcStatus "${verification.lastCtcStatus ?? '--'}"). ` +
            'Revisá manualmente en la OLT antes de darla por autorizada.',
          ...(assignedOnuId !== undefined ? { assignedOnuId } : {}),
        };
      }

      return { ok: true, ...(assignedOnuId !== undefined ? { assignedOnuId } : {}) };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      session.close();
    }
  }

  protected delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Reconsulta "show onu upgrade-state" hasta `attempts` veces (con
   * `delayMs` entre intentos) buscando que la MAC autorizada llegue a
   * Status "Up". Calibrado contra el único caso real observado en
   * producción donde "whitelist add" sí completó el enlace: Up en ~10-15s
   * (ver authorizeOnu()). Si tras todos los intentos sigue sin estar "Up",
   * devuelve el último Status/CtcStatus visto para el mensaje de error --
   * puede incluso haber desaparecido de la tabla (ver el caso real de una
   * MAC recién borrada que tardó varios minutos en reaparecer), en cuyo
   * caso ambos quedan `undefined`.
   */
  private async waitForOnuUp(
    session: { executeCommand(cmd: string, timeoutMs?: number): Promise<string> },
    slotPort: string,
    mac: string,
    attempts = 4,
    delayMs = 5000,
  ): Promise<{ ok: boolean; lastStatus?: string; lastCtcStatus?: string }> {
    let lastStatus: string | undefined;
    let lastCtcStatus: string | undefined;

    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        await this.delay(delayMs);
      }
      const output = await session.executeCommand(`show onu upgrade-state epon ${slotPort}`);
      const row = this.parseOnuUpgradeStateRows(output).find((r) => r.mac === mac);
      lastStatus = row?.status;
      lastCtcStatus = row?.ctcStatus;
      if (row && /^up$/i.test(row.status)) {
        return { ok: true };
      }
    }

    return { ok: false, lastStatus, lastCtcStatus };
  }

  /**
   * Extrae, de "show running-config", el bloque "interface epon <slot>/<port>"
   * correspondiente a `ponInterface` DENTRO de una sección concreta (ej.
   * "! Pon auth configuration", "! White list configuration") -- el mismo
   * encabezado "interface epon <slot>/<port>" se repite en varias secciones
   * (Pon auth / White list / Black list / Epon interface onu configuration),
   * así que hay que acotar primero a la sección correcta antes de buscar el
   * puerto, o se mezclarían bloques de secciones distintas.
   */
  private extractPortBlockFromSection(output: string, sectionHeader: string, ponInterface: string): string | null {
    const target = ponInterface.trim().toLowerCase();
    const sectionRegex = new RegExp(`!\\s*${sectionHeader}[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n!\\s`, 'i');
    const sectionMatch = output.match(sectionRegex);
    if (!sectionMatch) {
      return null;
    }
    const blocks = sectionMatch[1].split(/^\s*interface /im).slice(1);
    const block = blocks.find((b) => b.split('\n')[0].trim().toLowerCase() === target);
    return block ?? null;
  }

  /**
   * Determina si el puerto PON indicado tiene "auth mode mac" activo
   * (confirmado en producción con epon 1/1; epon 1/2-1/4 en el mismo
   * equipo no tenían esa línea -- el modo se configura por puerto, nunca
   * asumir uno solo para toda la OLT).
   */
  private parsePortAuthMode(output: string, ponInterface: string): 'mac' | 'other' {
    const block = this.extractPortBlockFromSection(output, 'Pon auth configuration', ponInterface);
    if (!block) {
      return 'other';
    }
    return /^\s*auth mode mac\s*$/im.test(block) ? 'mac' : 'other';
  }

  /** Confirma si `mac` figura en la whitelist ("whitelist add <mac>") del puerto indicado. */
  private isMacWhitelistedOnPort(output: string, ponInterface: string, mac: string): boolean {
    const block = this.extractPortBlockFromSection(output, 'White list configuration', ponInterface);
    if (!block) {
      return false;
    }
    const normalizedMac = mac.trim().toLowerCase();
    return block.split('\n').some((line) => {
      const match = line.trim().match(/^whitelist add\s+([0-9a-f:]+)/i);
      return !!match && match[1].toLowerCase() === normalizedMac;
    });
  }

  /**
   * Diagnóstico para la Auditoría de Aprovisionamiento: si el puerto de esta
   * ONU exige "auth mode mac" (whitelist), confirma si la MAC realmente está
   * en esa whitelist -- distingue "nunca se autorizó" (MAC ausente, hay que
   * reautorizar) de otras causas de que la ONU siga Down. Si el puerto NO
   * está en "auth mode mac", `whitelisted` queda `undefined` (la pregunta no
   * aplica, ver `IOltDriver.getOnuWhitelistStatus`).
   */
  async getOnuWhitelistStatus(
    params: OltConnectionParams,
    ponInterface: string,
    mac: string,
  ): Promise<{ authMode: 'mac' | 'other'; whitelisted?: boolean; raw: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const raw = await session.executeCommand('show running-config');
      const authMode = this.parsePortAuthMode(raw, ponInterface);
      if (authMode !== 'mac') {
        return { authMode, raw };
      }
      return { authMode, whitelisted: this.isMacWhitelistedOnPort(raw, ponInterface, mac), raw };
    } finally {
      session.close();
    }
  }

  /**
   * Este hardware EPON no tiene ningún comando para apuntar la ONU al ACS
   * desde la propia OLT -- eso no cambia, sigue sin existir (ver
   * `tr069AutoProvisioning: false` en `getCapabilityNotes`). Pero el ONU
   * conectado puede tener SU PROPIO cliente TR-069 nativo (independiente del
   * fabricante/firmware de esta OLT), y lo único que le falta para llegar al
   * ACS es que el tráfico de gestión tenga por dónde salir -- exactamente lo
   * mismo que ya resuelve `authorizeOnu()` para Internet, con el mismo
   * comando confirmado ("onu <id> vlan port <n> vlan-mode tag pvid <vlan>"),
   * aplicado a un puerto LAN DISTINTO del que ya usa Internet (ver
   * `planManagementVlanPort`: CONFIRMADO EN VIVO 2026-12-15 que un puerto
   * solo admite un pvid a la vez -- reetiquetarlo PISA la VLAN anterior,
   * no la apila).
   *
   * Devuelve `{ok: true, warning: ...}` (nunca `{ok:false}`) cuando sí
   * etiqueta un puerto -- la configuración OMCI del ACS en sí sigue
   * pendiente de un paso manual en la GUI del propio ONU, pero la VLAN de
   * gestión ya quedó lista en la OLT. `{ok:false}` solo si la MAC no
   * aparece en el puerto ahora mismo, o si no queda ningún puerto LAN libre
   * para dedicar a gestión Y el operador no confirmó explícitamente
   * reasignar uno ya ocupado (`config.allowTr069PortReassignment`, ver
   * `planManagementVlanPort`).
   */
  async applyTr069Management(
    params: OltConnectionParams,
    config: AuthorizeOnuParams,
  ): Promise<{ ok: boolean; error?: string; warning?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const plan = await this.planManagementVlanPort(session, config);
      if (!plan.ok) {
        return { ok: false, error: plan.error };
      }

      if (!plan.alreadyApplied) {
        await session.executeCommand('configure terminal');
        await session.executeCommand(`interface epon ${plan.slotPort}`);
        await session.executeCommand(`onu ${config.onuId} vlan port ${plan.freePort} vlan-mode tag pvid ${config.tr069Vlan}`);
        await session.executeCommand('exit');
        await session.executeCommand('exit');
        await session.executeCommand('write');
      }

      const portWarning = plan.alreadyApplied
        ? `El puerto LAN ${plan.freePort} de esta ONU ya tenía la VLAN de gestión ${config.tr069Vlan} aplicada -- no se volvió a tocar la OLT.`
        : plan.reassigned
        ? `La OLT REASIGNÓ el puerto LAN ${plan.freePort} de esta ONU (antes con VLAN de Internet) a la VLAN de gestión ${config.tr069Vlan} -- ` +
          `cualquier dispositivo conectado a ese puerto físico perdió Internet.`
        : `La OLT etiquetó el puerto LAN ${plan.freePort} de esta ONU con la VLAN de gestión ${config.tr069Vlan}.`;

      return {
        ok: true,
        warning:
          `${portWarning} Este hardware no tiene forma de apuntar la ONU al ACS por OMCI -- conectá el equipo de ` +
          `gestión a ese puerto y configurá manualmente en la GUI del propio ONU: Servidor ACS ${config.tr069Url}` +
          `${config.tr069AcsUsername ? `, usuario ACS "${config.tr069AcsUsername}"` : ''}` +
          `, en la VLAN ${config.tr069Vlan}.`,
      };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      session.close();
    }
  }

  /**
   * Previsualización (dry-run) de `applyTr069Management()`: misma detección
   * en vivo de MAC/puertos, pero nunca ejecuta el comando de VLAN -- solo lo
   * arma como string para que el operador lo vea antes de aplicar.
   */
  async previewTr069Plan(params: OltConnectionParams, config: AuthorizeOnuParams): Promise<string[]> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const plan = await this.planManagementVlanPort(session, config);
      if (!plan.ok || plan.alreadyApplied) {
        return [];
      }
      return [
        'configure terminal',
        `interface epon ${plan.slotPort}`,
        `onu ${config.onuId} vlan port ${plan.freePort} vlan-mode tag pvid ${config.tr069Vlan}`,
        'exit',
        'exit',
        'write',
      ];
    } finally {
      session.close();
    }
  }

  /**
   * Determina, EN VIVO, qué puerto LAN usar para la VLAN de gestión:
   * 1. Confirma que la MAC sigue presente en el puerto (misma verificación
   *    que authorizeOnu(), vía parseOnuUpgradeStateRows) y lee Ge/Fe reales.
   * 2. Lee "show onu config epon <IF> <id>" para ver qué puertos YA tienen
   *    un "vlan port <n> vlan-mode ..." aplicado (ocupados por Internet).
   * 3. Elige el primer puerto 1..(Ge+Fe) que no esté en esa lista -- en el
   *    caso normal es justo el último, que generateAuthorizationScript()
   *    ya deja reservado sin usar a propósito (ver su comentario: este
   *    hardware solo admite un pvid por puerto, no se puede apilar).
   *
   * Sin puerto libre (ej. una ONU autorizada ANTES de que existiera la
   * reserva automática, con los 4 puertos ya ocupados): si
   * `config.allowTr069PortReassignment` viene en `true` -- confirmación
   * explícita del operador, ver ApplyTr069ProfileModal -- se REASIGNA el
   * último puerto (el de mayor número) aunque ya tenga la VLAN de
   * Internet. CONFIRMADO EN VIVO (2026-12-15): reetiquetar un puerto ya
   * ocupado PISA la VLAN anterior, no la apila -- el puerto reasignado
   * deja de dar Internet a lo que esté conectado ahí, por eso esto nunca
   * ocurre sin el flag explícito. Sin el flag, sigue fallando con el
   * mismo mensaje explícito de siempre -- nunca pisa nada en silencio.
   */
  private async planManagementVlanPort(
    session: { executeCommand(cmd: string, timeoutMs?: number): Promise<string> },
    config: AuthorizeOnuParams,
  ): Promise<
    | { ok: true; slotPort: string; freePort: number; reassigned: boolean; alreadyApplied: boolean }
    | { ok: false; error: string }
  > {
    const slotPort = this.toBareSlotPort(config.ponInterface);
    const mac = config.serialNumber.toLowerCase();

    const liveOutput = await session.executeCommand(`show onu upgrade-state epon ${slotPort}`);
    const liveRow = this.parseOnuUpgradeStateRows(liveOutput).find((row) => row.mac === mac);
    if (!liveRow) {
      return {
        ok: false,
        error: `La MAC ${config.serialNumber} no aparece ahora mismo en epon ${slotPort}; volvé a escanear antes de aplicar TR-069.`,
      };
    }
    const totalPorts = liveRow.ge + liveRow.fe;

    const configOutput = await session.executeCommand(`show onu config epon ${slotPort} ${config.onuId}`);
    // Se parsean pares puerto/VLAN (no solo el número de puerto): si una
    // llamada anterior YA reasignó/etiquetó un puerto con esta misma VLAN de
    // gestión, ese puerto queda indistinguible de "ocupado por Internet" si
    // solo miráramos el número de puerto -- esto causaba que CUALQUIER
    // intento posterior (previsualizar o reaplicar) volviera a fallar con
    // "no hay puerto libre" aunque la VLAN de gestión ya estuviera aplicada
    // (bug real confirmado 2026-12-15, tras una reasignación exitosa).
    const portVlanPairs = Array.from(
      configOutput.matchAll(/onu\s+\d+\s+vlan\s+port\s+(\d+)\s+vlan-mode\s+\w+\s+pvid\s+(\d+)/gi),
    ).map((m) => ({ port: parseInt(m[1], 10), vlan: parseInt(m[2], 10) }));

    const alreadyAppliedPort = portVlanPairs.find((p) => p.vlan === config.tr069Vlan);
    if (alreadyAppliedPort) {
      return { ok: true, slotPort, freePort: alreadyAppliedPort.port, reassigned: false, alreadyApplied: true };
    }

    const occupiedPorts = new Set(portVlanPairs.map((p) => p.port));
    const freePort = Array.from({ length: totalPorts }, (_, i) => i + 1).find((p) => !occupiedPorts.has(p));
    if (freePort) {
      return { ok: true, slotPort, freePort, reassigned: false, alreadyApplied: false };
    }

    if (config.allowTr069PortReassignment && totalPorts >= 1) {
      return { ok: true, slotPort, freePort: totalPorts, reassigned: true, alreadyApplied: false };
    }

    return {
      ok: false,
      error:
        `Esta ONU tiene ${totalPorts} puerto(s) LAN, todos ya asignados a Internet -- no hay un puerto libre ` +
        `para dedicar a la VLAN de gestión.`,
    };
  }

  /**
   * "onu <id> activate" / "onu <id> deactivate" dentro de la interfaz PON
   * (ver cli_command_tree.txt nota 11): confirmados con efecto real sobre
   * hardware físico (el Status en "show onu upgrade-state" cambió Up<->Down
   * de verdad). IMPORTANTE para quien toque este código: nunca enviar estos
   * comandos con un "?" al final sobre un socket crudo — en este firmware
   * eso no es ayuda inofensiva, también ejecuta el comando (así se descubrió
   * esto, desactivando por accidente el ONU real de pruebas).
   */
  async setOnuAdminState(params: OltConnectionParams, onuTarget: string, state: 'ACTIVE' | 'BLOCKED'): Promise<{ ok: boolean; error?: string }> {
    const { iface, onuId } = this.parseOnuTarget(onuTarget);
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await session.executeCommand('configure terminal');
      await session.executeCommand(`interface epon ${iface}`);
      await session.executeCommand(`onu ${onuId} ${state === 'BLOCKED' ? 'deactivate' : 'activate'}`);
      await session.executeCommand('exit');
      await session.executeCommand('exit');
      await session.executeCommand('write');

      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      session.close();
    }
  }

  /**
   * "shutdown"/"no shutdown" dentro de la interfaz indicada — mismo
   * mecanismo IOS-style ya confirmado para `onu <id> activate/deactivate`
   * (ver cli_command_tree.txt: "shutdown" y "no" aparecen como subcomandos
   * reales en `Epon(config-epon1/1)#?`), aplicado aquí a la interfaz física
   * completa (puerto PON o uplink) en vez de a un ONU individual.
   *
   * ADVERTENCIA DE IMPACTO: apagar un puerto PON corta a TODOS los ONUs de
   * ese puerto, no a uno solo — nunca llamar esto sobre una interfaz con
   * clientes reales sin confirmación explícita.
   *
   * `interfaceName` recibe el mismo formato ya usado por
   * `discoverInterfaces()`/`configureVlanOnInterface()` (ej. "epon 1/1",
   * "ten-gigabitethernet 1/2"), así que se usa tal cual sin reprocesar.
   */
  async setInterfaceAdminState(params: OltConnectionParams, interfaceName: string, state: 'UP' | 'DOWN'): Promise<{ ok: boolean; error?: string }> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await session.executeCommand('configure terminal');
      await session.executeCommand(`interface ${interfaceName}`);
      await session.executeCommand(state === 'DOWN' ? 'shutdown' : 'no shutdown');
      await session.executeCommand('exit');
      await session.executeCommand('exit');
      await session.executeCommand('write');

      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      session.close();
    }
  }

  /**
   * Este hardware no tiene un concepto de "perfil DBA" guardado — confirmado
   * en esta misma sesión: `authorizeOnu()` manda 7 valores crudos de
   * bandwidth por cada ONU (ver `buildBandwidthCommand`), no referencia
   * ningún objeto con nombre en la OLT. No hay nada que "asegurar" aquí.
   */
  async findTcontProfileByName(params: OltConnectionParams, name: string): Promise<TcontProfile | null> {
    throw new DriverNotImplementedError(VENDOR, 'findTcontProfileByName');
  }

  async ensureTcontProfile(params: OltConnectionParams, profile: TcontProfile): Promise<{ ok: boolean; error?: string }> {
    return { ok: false, error: new DriverNotImplementedError(VENDOR, 'ensureTcontProfile').message };
  }

  /**
   * Mismo caso que ensureTcontProfile: este hardware ya aplica el ancho de
   * banda de bajada directo por ONU (ver `buildBandwidthCommand`), no como
   * un objeto "traffic-profile" con nombre -- no hay nada que asegurar aquí.
   */
  async ensureTrafficProfile(params: OltConnectionParams, profile: TrafficProfile): Promise<{ ok: boolean; error?: string }> {
    return { ok: false, error: new DriverNotImplementedError(VENDOR, 'ensureTrafficProfile').message };
  }

  /**
   * Este hardware EPON autoriza ONUs por MAC sin requerir un "onu-type"
   * registrado aparte (confirmado por `authorizeOnu`/`generateAuthorizationScript`
   * de este driver, que nunca referencian un catálogo de tipos en la OLT) --
   * no hay nada que asegurar aquí.
   */
  async ensureOnuTypeProfile(params: OltConnectionParams, profile: OnuTypeProfile): Promise<{ ok: boolean; error?: string }> {
    return { ok: false, error: new DriverNotImplementedError(VENDOR, 'ensureOnuTypeProfile').message };
  }

  /** Sin evidencia de que este hardware EPON soporte traducción de VLAN/QinQ. */
  async configureVlanTranslation(params: OltConnectionParams, config: VlanTranslationParams): Promise<{ ok: boolean; error?: string }> {
    return { ok: false, error: new DriverNotImplementedError(VENDOR, 'configureVlanTranslation').message };
  }

  /**
   * "delete onu <id>" dentro de la interfaz PON — confirmado con efecto real
   * (removió limpio un binding de prueba creado con "add onu", sin error).
   * "dereg onu <id>" / "dereg <MAC>" aparecen en el árbol "?" pero AMBOS
   * fallaron al ejecutarlos de verdad ("De-register onu failed!" / "Failed")
   * — no usar "dereg" en este driver pese a que la gramática lo sugiere.
   */
  async deleteOnu(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<{ ok: boolean; error?: string }> {
    const slotPort = this.toBareSlotPort(ponInterface);
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await session.executeCommand('configure terminal');
      await session.executeCommand(`interface epon ${slotPort}`);
      await session.executeCommand(`delete onu ${onuId}`);
      await session.executeCommand('exit');
      await session.executeCommand('exit');
      await session.executeCommand('write');

      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      session.close();
    }
  }

  /**
   * "onu <id> reboot" dentro de la interfaz PON correspondiente (ver cli_command_tree.txt).
   */
  async rebootOnu(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<{ ok: boolean; error?: string }> {
    const slotPort = this.toBareSlotPort(ponInterface);
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await session.executeCommand('configure terminal');
      await session.executeCommand(`interface epon ${slotPort}`);
      await session.executeCommand(`onu ${onuId} reboot`);
      await session.executeCommand('exit');
      await session.executeCommand('exit');

      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      session.close();
    }
  }

  /**
   * "onu <id> factory" dentro de la interfaz PON correspondiente (ver cli_command_tree.txt).
   */
  async factoryResetOnu(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<{ ok: boolean; error?: string }> {
    const slotPort = this.toBareSlotPort(ponInterface);
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await session.executeCommand('configure terminal');
      await session.executeCommand(`interface epon ${slotPort}`);
      await session.executeCommand(`onu ${onuId} factory`);
      await session.executeCommand('exit');
      await session.executeCommand('exit');

      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      session.close();
    }
  }

  /**
   * Catálogo de tipos de ONU para esta OLT EPON -- en los hechos no hay
   * nada que descubrir: este hardware no tiene un comando real de "tipos"
   * por modelo (confirmado, ver nota 12 de cli_command_tree.txt), así que
   * siempre se devuelve el mismo único valor genérico. Esto existe solo
   * para que OltCatalogsService.getOltOnuTypesCatalog() no bloquee la
   * autorización por falta de tipos (ver ese método); nunca se interpreta
   * como "modelo real descubierto en la OLT".
   *
   * `name: 'HiOSO-EPON'` es deliberado -- OltCatalogsService.
   * splitDiscoveredOnuTypeName() parte este string por el primer guion en
   * vendor="HiOSO"/modelo="EPON", coincidiendo con el `vendor` real que
   * getUnconfiguredOnus() le pone a toda ONU descubierta en este driver
   * ("HiOSO"). Antes acá se devolvía literalmente "onu-01g" (el string que
   * la OLT exige como argumento ONU-TYPE) y quedaba partido en
   * vendor="onu"/modelo="01g" -- nunca coincidía con "HiOSO", así que el
   * modal de autorización mostraba la advertencia "ningún tipo coincide
   * con el fabricante real" en TODAS las autorizaciones de este vendor
   * (confirmado 2026-12-14). Por eso el literal real de CLI vive aparte,
   * en `CONFIRMED_ONU_TYPE_CLI_VALUE` (ver generateAuthorizationScript) --
   * lo que se devuelve acá es puramente para que el catálogo se vea
   * coherente en la UI, nunca se manda tal cual a la OLT.
   */
  async getOnuTypes(params: OltConnectionParams): Promise<DiscoveredOnuType[]> {
    return [
      {
        name: 'HiOSO-EPON',
        ponType: 'epon',
        description: 'ONU EPON genérica HiOSO -- la cantidad real de puertos LAN se lee en vivo por equipo (Ge/Fe de "show onu upgrade-state"), no depende de este catálogo.',
      },
    ];
  }

  /**
   * Consulta la configuración activa de la ONU en la OLT ("show onu config epon <iface> <onuId>").
   * Sintaxis real confirmada en test/fixtures/hioso/cli_command_tree.txt y show_onu_config_paginated.txt.
   */
  async getOnuRunningConfig(params: OltConnectionParams, onuInterface: string): Promise<OnuRunningConfigResult> {
    const { iface, onuId } = this.parseOnuTarget(onuInterface);
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const raw = await session.executeCommand(`show onu config epon ${iface} ${onuId}`);

      const servicePorts: Array<{ id: number; vport: number; userVlan: number; vlan: number }> = [];
      const vlanMatches = raw.matchAll(/onu\s+\d+\s+vlan\s+port\s+(\d+)\s+vlan-mode\s+\w+\s+pvid\s+(\d+)/gi);
      for (const m of vlanMatches) {
        const port = parseInt(m[1], 10);
        const vlan = parseInt(m[2], 10);
        servicePorts.push({ id: port, vport: port, userVlan: vlan, vlan });
      }

      const nameMatch = raw.match(/onu\s+\d+\s+name\s+(\S+)/i);
      const name = nameMatch ? nameMatch[1].trim() : undefined;

      return {
        name,
        raw,
        servicePorts: servicePorts.length > 0 ? servicePorts : undefined,
      };
    } finally {
      session.close();
    }
  }

  /**
   * Actualiza el nombre de la ONU en la interfaz EPON ("onu <id> name <str>").
   * HiOSO no soporta "description" por ONU en CLI (solo name), pero acepta
   * guardar el name si se envía.
   */
  async updateOnuOltInfo(
    params: OltConnectionParams,
    onuInterface: string,
    info: { name?: string; description?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    if (!info.name) return { ok: true };
    const { iface, onuId } = this.parseOnuTarget(onuInterface);
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      await session.executeCommand('configure terminal');
      await session.executeCommand(`interface epon ${iface}`);
      await session.executeCommand(`onu ${onuId} name ${info.name.trim()}`);
      await session.executeCommand('exit');
      await session.executeCommand('exit');
      await session.executeCommand('write');
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    } finally {
      session.close();
    }
  }

  /**
   * Consulta "show onu upgrade-state epon <slotPort>" para extraer el estado físico y
   * de negociación OAM de la ONU en la OLT HiOSO (paridad con getOnuDetailInfo de ZTE GPON).
   */
  async getOnuDetailInfo(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
  ): Promise<OnuDetailInfo> {
    const slotPort = this.toBareSlotPort(ponInterface);
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const raw = await session.executeCommand(`show onu upgrade-state epon ${slotPort}`);
      return this.parseHiosoOnuDetailInfo(raw, slotPort, onuId);
    } finally {
      session.close();
    }
  }

  parseHiosoOnuDetailInfo(raw: string, slotPort: string, onuId: number): OnuDetailInfo {
    const targetPrefix = `${slotPort}:${onuId}`.toLowerCase();
    const lines = raw.split('\n');

    for (const line of lines) {
      const trimmed = line.trim();
      const tokens = trimmed.split(/\s+/);
      if (tokens.length >= 8 && tokens[0].toLowerCase() === targetPrefix) {
        const status = tokens[2] || 'Down';
        const isUp = /^up$/i.test(status);
        const ctcStatus = tokens[7] || '--';
        const uptime = tokens[9] && tokens[9] !== '--' ? tokens[9] : undefined;

        return {
          type: 'onu-01g',
          phaseState: isUp ? 'working' : 'LOS',
          // CONFIRMADO EN PRODUCCIÓN (semana del 2026-12-14): "CtcNegDone" es
          // específico del flujo "add onu" (puerto en modo abierto) -- una
          // ONU autenticada por whitelist (puerto en "auth mode mac") puede
          // quedar sana y pasando tráfico real (Status "Up", horas de
          // uptime) en otro CtcStatus (ej. "MpcpSla") y NUNCA llegar a
          // "CtcNegDone". Exigir ese valor exacto marcaba como CRÍTICO en la
          // Auditoría a toda ONU sana autenticada por whitelist -- un falso
          // positivo generalizado desde que se implementó ese modo de
          // autenticación. "Status: Up" ya es la señal real de "está en
          // línea" (mismo criterio que usa authorizeOnu()/waitForOnuUp());
          // el CtcStatus puntual solo aporta contexto cuando Status NO es
          // Up, caso que de todas formas ya cubre el finding de phaseState.
          configState: isUp ? 'success' : ctcStatus,
          onlineDuration: uptime,
          adminState: isUp ? 'UP' : 'DOWN',
          raw,
        };
      }
    }

    return {
      type: 'onu-01g',
      phaseState: 'LOS',
      configState: 'offline',
      raw,
    };
  }

  /**
   * Consulta "show olt mac epon <slotPort>" (o "show olt mac") y extrae las direcciones MAC
   * aprendidas que pertenezcan a esta sub-interfaz (onu_<slot>/<port>:<onuId>).
   */
  async getOnuMacTable(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
  ): Promise<Array<{ mac: string; vlan: number }>> {
    const slotPort = this.toBareSlotPort(ponInterface);
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      const raw = await session.executeCommand(`show olt mac epon ${slotPort}`);
      return this.parseHiosoMacTable(raw, slotPort, onuId);
    } finally {
      session.close();
    }
  }

  parseHiosoMacTable(raw: string, slotPort: string, onuId: number): Array<{ mac: string; vlan: number }> {
    const targetPortId = `onu_${slotPort}:${onuId}`.toLowerCase();
    const macs: Array<{ mac: string; vlan: number }> = [];
    const lines = raw.split('\n');

    for (const line of lines) {
      const tokens = line.trim().split(/\s+/);
      if (tokens.length >= 6) {
        const mac = tokens[1];
        const portId = tokens[5];
        if (portId.toLowerCase() === targetPortId && /^([0-9a-f]{2}(?::[0-9a-f]{2}){5})$/i.test(mac)) {
          macs.push({
            mac: mac.toLowerCase(),
            vlan: 0,
          });
        }
      }
    }

    return macs;
  }

  /**
   * "add onu <1-128> <MAC> <ONU-TYPE>" + "onu <id> vlan port <1-4> vlan-mode
   * tag pvid <vlan>" — ambos con sintaxis confirmada contra hardware real
   * (ver cli_command_tree.txt notas 12 y la sintaxis de VLAN ya verificada
   * desde "show running-config" en sesiones anteriores).
   *
   * `config.serialNumber` ya es la MAC del ONU (así quedó definido en
   * getUnconfiguredOnus() — no hay un serial con prefijo de fabricante en
   * este hardware EPON). El argumento ONU-TYPE que se manda a la OLT es
   * SIEMPRE `CONFIRMED_ONU_TYPE_CLI_VALUE` ("onu-01g"), nunca
   * `config.modelTypeName` -- CONFIRMADO (2026-12-14) que este hardware no
   * tiene un registro real de "tipos" por modelo (getOnuTypes() devuelve un
   * único valor genérico, no algo descubierto en la OLT); lo que el
   * operador elija en el catálogo `net.onu_types` es puramente cosmético
   * para la UI (vendor/modelo a mostrar), y usarlo como literal de CLI
   * arriesgaba mandar un string nunca probado contra el equipo real. Si
   * `managementMethod === 'TR069'`, igual que en ZteC320Driver, esto NO
   * conecta con GenieACS/CpeConfiguratorService — esa integración se
   * orquesta aparte desde OnuManagementService.
   *
   * Los puertos LAN a etiquetar se toman de `config.ethPorts` -- pero para
   * este driver ese valor NUNCA sale del catálogo (`net.onu_types.eth_ports`,
   * poco confiable por lo mismo de arriba: un solo "tipo" genérico no puede
   * representar equipos de 1 a 4 puertos reales). authorizeOnu() lo
   * sobrescribe con Ge+Fe leídos en vivo de "show onu upgrade-state" para
   * ESTE equipo puntual antes de llamar a este método (ver authorizeOnu()
   * y el caso real confirmado en producción: "% Onu port shold be 1-1" en
   * un equipo de 1 solo puerto tratado como si tuviera 4). Sin un
   * `ethPorts` numérico (ej. una llamada directa a este método sin pasar
   * por authorizeOnu(), como el preview de OnuManagementService), se
   * conserva el comportamiento previo de 4 puertos como mejor esfuerzo.
   *
   * De los puertos detectados, se etiqueta con la VLAN de Internet SOLO
   * hasta `detectedPorts - 1` -- el último queda reservado, sin ninguna
   * VLAN asignada todavía, para que `applyTr069Management()` pueda
   * dedicarlo a la VLAN de gestión TR-069 más adelante. CONFIRMADO EN
   * PRODUCCIÓN (2026-12-15): este hardware solo admite UN pvid por puerto
   * -- reetiquetar un puerto ya ocupado PISA la VLAN anterior (no la
   * apila), así que si authorizeOnu() usara los 4 puertos para Internet,
   * jamás quedaría ninguno libre para gestión. Un equipo de 1 solo puerto
   * no tiene nada que reservar (usa su único puerto para Internet,
   * `applyTr069Management()` ya falla ahí con un mensaje explícito).
   *
   * Si `config.upKbps`/`config.downKbps` vienen definidos (el usuario eligió
   * un perfil de velocidad), se agrega "onu <id> bandwidth <7 argumentos>",
   * gramática completa confirmada contra hardware real (ver
   * cli_command_tree.txt nota 14): FIR/CIR/PIR de subida + peso de subida +
   * peso de bajada + PIR/PBS de bajada. Sin perfil, no se toca el límite de
   * banda del ONU (queda en lo que el equipo traiga por defecto).
   *
   * `opts.useWhitelist` (decidido por authorizeOnu() leyendo en vivo
   * parsePortAuthMode()): en un puerto con "auth mode mac" el primer
   * comando es "whitelist add <mac>" en vez de "add onu <id> <mac> <type>"
   * -- CONFIRMADO en producción (2026-12-14) que "add onu" rompe el enlace
   * de una ONU que el puerto ya maneja por whitelist (vuelve a
   * Down/MpcpDiscovery). El resto del script (bandwidth, VLAN por puerto
   * LAN, exit/exit/write) es idéntico en ambos modos.
   */
  generateAuthorizationScript(config: AuthorizeOnuParams, opts?: { useWhitelist?: boolean }): string[] {
    const slotPort = this.toBareSlotPort(config.ponInterface);
    const commands: string[] = [
      'configure terminal',
      `interface epon ${slotPort}`,
      opts?.useWhitelist
        ? `whitelist add ${config.serialNumber}`
        : `add onu ${config.onuId} ${config.serialNumber} ${CONFIRMED_ONU_TYPE_CLI_VALUE}`,
    ];

    const bandwidthCmd = this.buildBandwidthCommand(config.onuId, config.upKbps, config.downKbps);
    if (bandwidthCmd) {
      commands.push(bandwidthCmd);
    }

    const detectedPorts =
      Number.isInteger(config.ethPorts) && config.ethPorts! >= 1 ? Math.min(config.ethPorts!, 4) : 4;
    const lanPortCount = detectedPorts > 1 ? detectedPorts - 1 : detectedPorts;
    for (let lanPort = 1; lanPort <= lanPortCount; lanPort++) {
      commands.push(`onu ${config.onuId} vlan port ${lanPort} vlan-mode tag pvid ${config.serviceVlan}`);
    }

    commands.push('exit', 'exit', 'write');
    return commands;
  }

  /** Este hardware EPON no tiene ningún comando para apuntar la ONU al ACS -- ver `applyTr069Management`. */
  generateTr069ManagementScript(config: AuthorizeOnuParams): string[] {
    throw new DriverNotImplementedError(VENDOR, 'generateTr069ManagementScript');
  }

  /**
   * EPON no tiene control absoluto de bajada por-ONU independiente del
   * puerto PON compartido — el "peso" (1-16) es prioridad de reparto de DBA
   * entre ONUs del mismo puerto, no una tasa. Sin un control granular por
   * cliente en la UI hoy para peso/PBS, se usa un peso medio fijo (8 de
   * 1-16) y PBS de bajada igual al PIR de bajada (mismo valor probado contra
   * hardware real sin error). FIR=CIR=PIR de subida con el mismo valor:
   * garantizado y máximo iguales, sin margen de ráfaga configurable todavía.
   * Rangos (y el clamp correspondiente) tal cual los reportó el equipo real.
   */
  private buildBandwidthCommand(onuId: number, upKbps?: number, downKbps?: number): string | null {
    if (upKbps === undefined && downKbps === undefined) {
      return null;
    }

    const DEFAULT_WEIGHT = 8;
    const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

    const up = clamp(upKbps ?? 960000, 0, 960000);
    const upPir = clamp(upKbps ?? 1000000, 512, 1000000);
    const down = clamp(downKbps ?? 1000000, 0, 1000000);

    return `onu ${onuId} bandwidth ${up} ${up} ${upPir} ${DEFAULT_WEIGHT} ${DEFAULT_WEIGHT} ${down} ${down}`;
  }

  async getRunningConfig(params: OltConnectionParams): Promise<string> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await session.executeCommand('show running-config', 20000);
    } finally {
      session.close();
    }
  }

  async runRawCommand(params: OltConnectionParams, command: string): Promise<string> {
    const session = this.createSession(params);
    try {
      await session.connectAndLogin();
      return await session.executeCommand(command, 20000);
    } finally {
      session.close();
    }
  }

  async openConsoleStream(params: OltConnectionParams): Promise<OltConsoleStream> {
    const session = new HiosoTelnetSession(params);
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
      const ifaceOutput = await session.executeCommand('show interfaces status');
      // Buscar la interfaz en el status
      const rxMatch = ifaceOutput.match(/rx\s*[:=]\s*(\d+)/i);
      const txMatch = ifaceOutput.match(/tx\s*[:=]\s*(\d+)/i);
      const rx = rxMatch ? parseInt(rxMatch[1], 10) : 0;
      const tx = txMatch ? parseInt(txMatch[1], 10) : 0;
      return {
        rxKbps: rx,
        txKbps: tx,
      };
    } finally {
      session.close();
    }
  }

  getCapabilities(): OltDriverCapabilities {
    return {
      ...NO_DRIVER_CAPABILITIES,
      testConnection: true,
      systemInfo: true,
      systemHealth: true,
      discoverInterfaces: true,
      configureVlan: true,
      vlanDiscovery: true,
      onuOpticalPower: true,
      onuDiscovery: true,
      onuAuthorize: true,
      onuAdminState: true,
      onuDelete: true,
      onuTypeDiscovery: true,
      onuReboot: true,
      onuFactoryReset: true,
      interfaceAdminState: true,
      alarms: true,
      onuInfoUpdate: true,
    };
  }

  getCapabilityNotes(): Partial<Record<keyof OltDriverCapabilities, string>> {
    return {
      chassisCards: 'Este equipo (HAT7304VXD-ADC) es una unidad EPON compacta de 4 puertos, sin chasis modular ni tarjetas intercambiables -- esta sección no aplica a este modelo.',
      tr069AutoProvisioning: 'Esta OLT no tiene ningún comando para apuntar la ONU al ACS por OMCI -- eso siempre se configura a mano en la GUI del propio equipo. Al aplicar el perfil, la OLT sí deja lista la VLAN de gestión en un puerto LAN dedicado (si el equipo tiene uno libre), para que el cliente TR-069 nativo de la ONU (si lo tiene) pueda llegar al ACS.',
    };
  }
}

/**
 * Sesión Telnet de bajo nivel para HiOSO. A diferencia de ZTE, el login
 * aterriza en modo no privilegiado ("Epon> ") y requiere "enable" explícito
 * para llegar a "Epon# ". El marcador de paginación también es distinto
 * ("Enter Key To Continue" en vez de "--More--") y se continúa con un
 * salto de línea en blanco (verificado en reconocimiento real, no un --More--
 * tipo Cisco que se continúa con espacio).
 */
export class HiosoTelnetSession {
  private socket: net.Socket | null = null;
  private buffer = '';

  constructor(private readonly params: OltConnectionParams) {}

  async connectAndLogin(): Promise<void> {
    const timeoutMs = this.params.timeoutMs || 15000;

    await new Promise<void>((resolve, reject) => {
      const socket = new net.Socket();
      this.socket = socket;

      let resolved = false;
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          socket.destroy();
          reject(new Error(`Timeout de conexión Telnet (${timeoutMs}ms) contra ${this.params.host}:${this.params.port}`));
        }
      }, timeoutMs);

      socket.connect(this.params.port, this.params.host, () => {
        // Conexión TCP establecida
      });

      let loginStep: 'WAIT_USER' | 'WAIT_PASS' | 'WAIT_UNPRIV_PROMPT' | 'WAIT_ENABLE_RESULT' = 'WAIT_USER';

      socket.on('data', (raw: Buffer) => {
        const cleaned = this.handleIac(raw);
        this.buffer += cleaned.toString('ascii');
        const trimmed = this.buffer.trim();

        if (loginStep === 'WAIT_USER' && /username:\s*$/i.test(trimmed)) {
          this.buffer = '';
          loginStep = 'WAIT_PASS';
          socket.write(`${this.params.username}\r\n`);
          return;
        }

        if (loginStep === 'WAIT_PASS' && /password:\s*$/i.test(trimmed)) {
          this.buffer = '';
          loginStep = 'WAIT_UNPRIV_PROMPT';
          socket.write(`${this.params.password}\r\n`);
          return;
        }

        if (loginStep === 'WAIT_UNPRIV_PROMPT' && />\s*$/.test(trimmed)) {
          this.buffer = '';
          loginStep = 'WAIT_ENABLE_RESULT';
          socket.write('enable\r\n');
          return;
        }

        if (loginStep === 'WAIT_ENABLE_RESULT') {
          if (/password:\s*$/i.test(trimmed)) {
            this.buffer = '';
            socket.write(`${this.params.enablePassword || ''}\r\n`);
            return;
          }
          if (/#\s*$/.test(trimmed)) {
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              this.buffer = '';
              resolve();
            }
            return;
          }
        }
      });

      socket.on('error', (err) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      socket.on('close', () => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          reject(new Error('Conexión cerrada por el host remoto durante el handshake Telnet.'));
        }
      });
    });
  }

  async executeCommand(command: string, timeoutMs = 20000): Promise<string> {
    const socket = this.socket;
    if (!socket) {
      throw new Error('Socket Telnet no inicializado.');
    }

    return new Promise<string>((resolve, reject) => {
      let output = '';
      this.buffer = '';

      let finished = false;
      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          socket.removeListener('data', onData);
          reject(new Error(`Timeout ejecutando comando OLT HiOSO: "${command}"`));
        }
      }, timeoutMs);

      const onData = (raw: Buffer) => {
        const cleaned = this.handleIac(raw);
        const chunk = cleaned.toString('ascii');
        output += chunk;

        if (/Enter Key To Continue/i.test(output)) {
          output = output.replace(/-*\s*Enter Key To Continue\s*-*/gi, '');
          socket.write('\r\n');
          return;
        }

        const lines = output.split('\n');
        const lastLine = lines[lines.length - 1]?.trim() || '';

        if (/#\s*$/.test(lastLine)) {
          finished = true;
          clearTimeout(timer);
          socket.removeListener('data', onData);

          const cleanLines = lines
            .map((l) => l.trim())
            .filter((l) => l.length > 0 && !l.includes(command) && !/#\s*$/.test(l));

          // Esta CLI marca el rechazo de un comando con una línea que arranca
          // en "%" ("% Unknown command", "% Invalid input", "% Incomplete
          // command.", ver cli_command_tree.txt notas 11/13 y la línea 108).
          // Antes de este chequeo, executeCommand() resolvía igual aunque la
          // OLT hubiera rechazado el comando -- el llamador (ej. authorizeOnu)
          // nunca se enteraba y el ERP podía marcar la operación como exitosa
          // sin serlo. Ningún fixture real capturado usa "%" para otra cosa
          // (los mensajes "! Onu X offline/invalid" de show_onu_optical-ddm ya
          // se parsean aparte, no se tocan acá).
          const cliErrorLine = cleanLines.find((l) => /^%/.test(l));
          if (cliErrorLine) {
            reject(new Error(`La OLT HiOSO rechazó el comando "${command}": ${cliErrorLine}`));
            return;
          }

          resolve(cleanLines.join('\n'));
        }
      };

      socket.on('data', onData);
      socket.write(`${command}\r\n`);
    });
  }

  close(): void {
    if (this.socket) {
      try {
        this.socket.write('exit\r\n');
        this.socket.destroy();
      } catch {
        // ignore
      }
      this.socket = null;
    }
  }

  /**
   * Streaming interactivo real (Consola OLT por WebSocket): entrega los
   * bytes crudos de la sesión tal cual llegan, sin interceptar "Enter Key
   * To Continue" ni ningún otro prompt -- el operador los ve y responde él
   * mismo, como en cualquier terminal Telnet real.
   */
  attachInteractiveListener(onData: (chunk: Buffer) => void): void {
    const socket = this.socket;
    if (!socket) {
      throw new Error('Socket Telnet no inicializado.');
    }
    socket.on('data', (raw: Buffer) => {
      const cleaned = this.handleIac(raw);
      if (cleaned.length > 0) onData(cleaned);
    });
  }

  /** Escribe bytes crudos tal cual (sin agregar \r\n) -- el llamador decide el framing. */
  writeRaw(data: string): void {
    this.socket?.write(data);
  }

  /** Igual que close(), con una breve espera para dejar viajar un "exit" pendiente antes de destruir el socket. */
  async closeInteractive(): Promise<void> {
    const socket = this.socket;
    if (!socket) return;
    try {
      socket.write('exit\r\n');
    } catch {
      // ignore
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    this.close();
  }

  /**
   * Negociación Telnet IAC (RFC 854)
   * 0xFF 0xFD (DO) -> 0xFF 0xFC (WON'T)
   * 0xFF 0xFB (WILL) -> 0xFF 0xFE (DON'T)
   */
  private handleIac(data: Buffer): Buffer {
    const out: number[] = [];
    let i = 0;
    while (i < data.length) {
      if (data[i] === 0xff && i + 2 < data.length) {
        const cmd = data[i + 1];
        const opt = data[i + 2];
        if (cmd === 0xfd && this.socket) {
          this.socket.write(Buffer.from([0xff, 0xfc, opt]));
        } else if (cmd === 0xfb && this.socket) {
          this.socket.write(Buffer.from([0xff, 0xfe, opt]));
        }
        i += 3;
      } else {
        out.push(data[i]);
        i += 1;
      }
    }
    return Buffer.from(out);
  }
}
