import type { Tr069Result } from './tr069-provisioning.types';

export interface OltConnectionParams {
  host: string;
  port: number;
  username: string;
  password: string;
  enablePassword?: string;
  timeoutMs?: number;
}

/**
 * Handle de una sesión Telnet interactiva abierta para la Consola OLT (ver
 * IOltDriver.openConsoleStream). `onData` puede llamarse más de una vez
 * (ej. para reconectar un listener) -- cada llamada agrega un listener
 * nuevo, no reemplaza el anterior.
 */
export interface OltConsoleStream {
  write(data: string): void;
  onData(cb: (chunk: Buffer) => void): void;
  close(): Promise<void>;
}

export interface OltSystemInfo {
  vendor: string;
  model: string;
  uptime: string;
  firmwareVersion?: string;
  rawSystemGroup?: string;
}

export interface DiscoveredCard {
  slot: number;
  cardType: string;
  realType?: string;
  portCount: number;
  hardVer?: string;
  softVer?: string;
  status: string;
}

/** VLAN real encontrada por `getVlanConfigForInterface` -- ver `vlanDiscovery` en OltDriverCapabilities. */
export interface DiscoveredInterfaceVlan {
  vlanId: number;
  mode: 'TAG' | 'UNTAG';
}

/**
 * Perfil TCONT real encontrado por `getTcontProfiles` -- ver `tcontDiscovery`
 * en OltDriverCapabilities. `speedKbps` es `max(fbwKbps, abwKbps, mbwKbps)`,
 * confirmado contra los ejemplos del manual oficial del C320 (Tabla 2-5):
 * la velocidad "nombrada" de un perfil siempre coincide con ese máximo, sin
 * importar el `type`.
 */
export interface DiscoveredTcontProfile {
  name: string;
  type: number;
  fbwKbps: number;
  abwKbps: number;
  mbwKbps: number;
  speedKbps: number;
}

/**
 * Perfil de tráfico de bajada (downstream) real encontrado por `getTrafficProfiles` --
 * ver `trafficDiscovery` en OltDriverCapabilities.
 */
export interface DiscoveredTrafficProfile {
  name: string;
  downKbps?: number;
}

/**
 * Tipo/modelo de ONU REALMENTE registrado en la OLT (`show onu-type`), por
 * `getOnuTypes` -- ver `onuTypeDiscovery` en OltDriverCapabilities. Distinto
 * del catálogo global de Sumtech (`net.onu_types`): este es el objeto que la
 * OLT física ya conoce (algunos preexistentes de fábrica como "ALL" o
 * cargados por otro sistema como SmartOLT), comparado contra el catálogo por
 * `vendorTypeName`. Los campos GPON (`maxTcont`/`maxVeip`) y EPON (`speed`)
 * son mutuamente excluyentes según `ponType` -- ver parseOnuTypesFromOutput.
 */
export interface DiscoveredOnuType {
  name: string;
  ponType: 'gpon' | 'epon';
  description?: string;
  maxTcont?: number;
  maxVeip?: number;
  speed?: string;
}

/**
 * Perfil "vlan-profile" real de la OLT (`show gpon onu profile vlan`) --
 * objeto distinto de `net.vlans` (el catálogo de Sumtech): este es el
 * nombre que el comando "wan-ip ... vlan-profile <nombre> host ..." exige
 * en la OLT. CONFIRMADO EN VIVO (2026-10-30, OLT_Tabara_Abajo) que varios
 * nombres pueden apuntar a la MISMA CVLAN (ej. "datadhcp", "SMARTOLT-vlan400"
 * y "SMARTOLT-VLAN400" los tres con CVLAN 400) -- nunca asumir el nombre por
 * convención sin verificar, ver `applyWanIpFix`.
 */
export interface DiscoveredVlanProfile {
  name: string;
  cvlan: number;
}


export interface DiscoveredInterface {
  name: string; // ej: 'gpon-olt_1/1/1', 'gei_1/3/1'
  type: 'PON' | 'UPLINK' | 'DOWNLINK' | 'MGMT';
  slot: number;
  port: number;
  adminState: 'UP' | 'DOWN';
  operState: 'UP' | 'DOWN';
  registeredOnus?: number;
  inputBps?: number;
  outputBps?: number;
}

export interface ConfigureVlanParams {
  interfaceName: string;
  vlanId: number;
  mode: 'TAG' | 'UNTAG';
}

export interface DiscoveredUncfgOnu {
  ponInterface: string; // ej. 'gpon-olt_1/1/1'
  onuIndex: string; // ej. 'gpon-onu_1/1/1:1' o '1'
  serialNumber: string;
  vendor?: string;
}

/**
 * ONU ya autorizada/aprovisionada EN LA OLT (por Sumtech o por otro sistema
 * de gestión) -- distinto de DiscoveredUncfgOnu (ONUs sin vincular). Pensado
 * para importar de forma pasiva el inventario de un sitio que ya tenía
 * clientes en producción antes de migrar a Sumtech, sin re-emitir el CLI de
 * autorización (ver getAuthorizedOnus en OltDriverCapabilities).
 */
export interface DiscoveredAuthorizedOnu {
  ponInterface: string; // ej. 'gpon-olt_1/2/1'
  onuIndex: string; // ej. 'gpon-onu_1/2/1:2'
  serialNumber: string;
  vendor?: string;
  onuType?: string; // modelo/tipo real reportado por la OLT, ej. 'EG8141A5'
  adminState: 'ENABLE' | 'DISABLE';
  phaseState?: string; // ej. 'working' | 'ready' | 'OffLine' | 'LOS' | 'DyingGasp'
  name?: string; // Nombre de abonado asignado en la OLT (name <cliente>)
  description?: string; // Descripción asignada en la OLT (description <zona_fecha>)
}

export interface OltSystemHealth {
  cpuUsagePercent?: number;
  memoryUsagePercent?: number;
  temperatureCelsius?: number;
  uptimeSeconds?: number;
  raw?: string;
}

/** Mismo shape que `OltMetricEntity.alarmsInfo` -- se persiste tal cual. */
export interface OltAlarm {
  level: string;
  code: string;
  description: string;
  timestamp?: string;
  target?: string;
}

export interface OnuOpticalPower {
  rxDbm?: number;
  txDbm?: number;
  downRxDbm?: number;
  upRxDbm?: number;
  attenuationDb?: number;
  raw?: string;
}

export interface TcontProfile {
  name: string;
  /** Ancho de banda FIJO (upstream) en kbps — tipo DBA 1 (fixed), el único que modela hoy `net.olt_speed_profiles`. */
  fixedKbps: number;
}

export interface TrafficProfile {
  name: string;
  /** Ancho de banda de BAJADA (downstream) en kbps, aplicado como CIR=PIR del traffic-profile (ver `downstreamTrafficProfile` en OltDriverCapabilities). */
  downKbps: number;
}

/**
 * Perfil de capacidades OMCI ("onu-type") que la OLT exige tener registrado
 * ANTES de poder autorizar un modelo de ONU -- ver `onuTypeProfileProvisioning`
 * en OltDriverCapabilities. `ethPorts`/`potsPorts` vienen de
 * `net.onu_types.eth_ports`/`.pots_ports`; los límites OMCI (maxTcont/
 * maxGemport/etc.) usan los mismos valores genéricos 8/32/8/8 que ya traían
 * los perfiles Huawei preexistentes en OLT_Tabara_Abajo (no hay forma de
 * descubrirlos por modelo real sin acceso al datasheet OMCI de cada ONU).
 */
export interface OnuTypeProfile {
  name: string;
  ethPorts?: number;
  potsPorts?: number;
}

export interface VlanTranslationParams {
  interfaceName: string;
  /** VLAN que llega del lado del cliente/ONU (interior). */
  customerVlanId: number;
  /** VLAN hacia la que se traduce del lado de la red/uplink (exterior). */
  networkVlanId: number;
}

export interface AuthorizeOnuParams {
  /** Execution-only callback, never serialized in a queued request. */
  onTr069Stage?: (stage: string) => Promise<void>;
  tr069RemainingMs?: () => number;
  tr069Uplinks?: string[];
  ponInterface: string; // ej. 'gpon-olt_1/1/1'
  onuId: number; // 1-128
  modelTypeName: string; // ej. 'ZTE-F660'
  /** Puertos ETH del Tipo de ONU (net.onu_types.eth_ports) -- usado para auto-crear el "onu-type" en la OLT si no existe (ver `onuTypeProfileProvisioning` en OltDriverCapabilities). */
  ethPorts?: number;
  /** Puertos POTS del Tipo de ONU (net.onu_types.pots_ports) -- mismo propósito que ethPorts. */
  potsPorts?: number;
  serialNumber: string;
  clientName?: string;
  /** Identificación legible en la propia OLT (zona/GPS/fecha de autorización) -- ver docs/onu-tr069-provisioning-zte-c320.md. Autogenerada por el frontend, editable antes de autorizar. */
  description?: string;
  serviceVlan: number;
  tcontProfile?: string;
  /** Nombre del traffic-profile de bajada (`net.olt_speed_profiles.vendor_traffic_profile`) -- ver `downstreamTrafficProfile` en OltDriverCapabilities. */
  trafficProfile?: string;
  downKbps?: number;
  upKbps?: number;
  managementMethod: 'OMCI' | 'TR069';
  operationMode: 'ROUTER' | 'BRIDGE';
  tr069Url?: string;
  tr069Vlan?: number;
  /** Credenciales HTTP Basic que el propio ONT debe usar para validar al ACS
   * (comando OMCI "tr069-mgmt ... validate basic username/password") --
   * confirmado en vivo (2026-10-22) en el running-config real de un cliente
   * funcionando (X2251/HWTCBC05BF9C, provisionado por SmartOLT). Opcional:
   * si la red TR-069 no tiene credenciales configuradas, se omite la
   * cláusula "validate" por completo (mismo comportamiento de antes). */
  tr069AcsUsername?: string;
  tr069AcsPassword?: string;
  /**
   * Confirmación explícita del operador (ver ApplyTr069ProfileModal /
   * Tr069OperationDto): permite reasignar un puerto LAN YA ocupado por
   * Internet a la VLAN de gestión cuando no queda ninguno libre. Solo lo
   * usa HiosoDriver (planManagementVlanPort) -- el resto de los
   * fabricantes no necesita dedicar un puerto físico para esto (su canal
   * de gestión TR-069 es OMCI, no un puerto LAN tageado), así que lo
   * ignoran sin más.
   */
  allowTr069PortReassignment?: boolean;
  /** Habilita la verificación post-aprovisionamiento de IP-Host y aprendizaje de MACs en la OLT */
  verifyPostProvisioning?: boolean;
  /** Si true o por defecto en UNCONFIGURED, permite auto-asignar el menor ID libre si el ID indicado está ocupado */
  autoAllocateOnuId?: boolean;
  /** Si true, el usuario especificó este ID manualmente y no debe auto-reasignarse en silencio */
  explicitOnuId?: boolean;
  /**
   * Si el firmware OMCI del modelo acepta "dhcp-ip ethuni eth_0/N from-onu"
   * (net.onu_types.supports_ethuni_dhcp_delegation). Default true (no
   * especificado) para no alterar el comportamiento de modelos ya
   * confirmados en vivo que SÍ requieren ese comando (ZTE-F660, X2251).
   * false para modelos que lo rechazan con "%Code 63993 : unknown ME"
   * (ej. HUAWEY-BT546XG) -- ver generateAuthorizationScript/
   * generateTr069ManagementScript en zte-c320.driver.ts.
   */
  ethuniDhcpDelegationSupported?: boolean;
  /**
   * Si el firmware OMCI del modelo acepta las reglas "security-mgmt ..."
   * (net.onu_types.supports_security_mgmt). Habilitan acceso remoto
   * HTTPS/SSH/Telnet/FTP/SNMP al router desde la OLT -- NO son necesarias
   * para el registro TR-069 (eso depende solo de iphost 2/VEIP). Default
   * true (no especificado) para no alterar modelos ya confirmados en vivo
   * que SÍ las aceptan (ej. HUAWEI HG8546M). false para modelos que las
   * rechazan con "%Code 63993 : unknown ME" (ej. HUAWEY-BT546XG).
   */
  securityMgmtSupported?: boolean;
}

export interface OnuProvisioningVerification {
  ok: boolean;
  mgmtIp?: string;
  ipHostFound: boolean;
  learnedMacs: Array<{ mac: string; vlan: number }>;
  warnings: string[];
  rawIpHost?: string;
  rawMac?: string;
}

/**
 * Resultado de "show gpon onu detail-info <interfaz>" -- usado por la
 * pestaña de Auditoría de Aprovisionamiento para comparar el tipo/estado
 * REAL que reporta la OLT contra lo que Sumtech cree tener configurado.
 * Campos opcionales: si una línea no aparece en la salida (formato
 * distinto al confirmado en vivo), queda `undefined` en vez de inventar un
 * valor -- `raw` siempre se devuelve completo para que el operador pueda
 * revisar manualmente lo que el parser no haya cubierto.
 */
export interface OnuDetailInfo {
  /** Nombre del onu-type que la OLT tiene REALMENTE asociado a esta ONU -- puede no coincidir con lo que Sumtech espera si una reautorización no se aplicó de verdad. */
  type?: string;
  /** "success" | "fail" | etc. -- veredicto global de la última transacción OMCI aplicada. */
  configState?: string;
  /**
   * Estado de la capa física/ranging GPON -- ej. "working" (sano) | "ready"
   * | "OffLine" | "LOS" (Loss Of Signal: la OLT no recibe óptica de esta
   * ONU) | "DyingGasp". CONFIRMADO EN VIVO (2026-10-29, ONU ECOM0F91DF9B):
   * con "Phase state: LOS" ningún host (ni el de servicio ni el de gestión)
   * obtiene IP, porque OMCI/VEIP ni siquiera puede aplicarse sin señal
   * óptica -- es un problema de capa física, no de cableado OMCI/TR-069.
   */
  phaseState?: string;
  onlineDuration?: string;
  adminState?: string;
  raw: string;
}

/**
 * Resultado de "show gpon remote-onu ip-host <interfaz>" -- señal REAL de
 * IP de gestión para el camino de aprovisionamiento usado hoy (ip-host +
 * dhcp-ip ethuni). Distinto de `OnuWanIpInfo` (comando "wan-ip"), que solo
 * aplica al mecanismo alternativo todavía no implementado -- ver
 * Plan_Implementacion_WanIp_VlanProfile_HGU.md.
 */
export interface OnuIpHostInfo {
  managementMac?: string;
  hosts?: Array<{ hostId: number; mac?: string; currentIp?: string; dhcpEnabled?: boolean }>;
  /** IP del Host ID: 2 (canal de gestión/TR-069, vía VEIP). */
  mgmtIp?: string;
  /**
   * IP del Host ID: 1 (canal de servicio/internet del cliente) -- el audit
   * original solo rastreaba Host 2; sin esto, una ONU que falla en AMBOS
   * canales (ver `phaseState`) se reportaba igual que una que solo falla en
   * gestión, llevando a sugerir "Reaplicar TR-069" cuando el problema real
   * era más profundo (óptico) o requería reautorizar Etapa 1 completa.
   */
  serviceIp?: string;
  ipHostFound: boolean;
  raw: string;
}

/**
 * Resultado de "show gpon remote-onu wan-ip <interfaz>". A diferencia de
 * OnuDetailInfo, el formato exacto de esta salida NO está confirmado en
 * vivo para todos los casos -- el parseo es mejor esfuerzo (busca
 * direcciones IPv4 genéricas por host), `raw` siempre se incluye completo.
 * Ver Plan_Implementacion_WanIp_VlanProfile_HGU.md.
 */
export interface OnuWanIpInfo {
  host1?: { mac?: string; ip?: string };
  host2?: { mac?: string; ip?: string };
  raw: string;
}

/**
 * Resultado de "show gpon remote-onu tr069-mgmt <interfaz>" -- lectura del
 * puntero ACS realmente aplicado en la OLT. Mismo criterio de mejor
 * esfuerzo que OnuWanIpInfo: formato no confirmado en vivo, `raw` siempre
 * presente.
 */
export interface OnuTr069MgmtInfo {
  adminStatus?: string;
  acsUrl?: string;
  vlanTag?: string;
  raw: string;
}

export interface BatchTr069AcsItemInput {
  onuId: string;
  ponInterface: string;
  onuIndex: number;
  serialNumber?: string;
  tr069Url: string;
  tr069AcsUsername?: string;
  tr069AcsPassword?: string;
}

export interface BatchTr069AcsItemOutput {
  onuId: string;
  serialNumber?: string;
  onuInterface: string;
  ok: boolean;
  error?: string;
}

export interface BatchTr069AcsResult {
  ok: boolean;
  total: number;
  successful: number;
  failed: number;
  results: BatchTr069AcsItemOutput[];
  error?: string;
}

/**
 * Refleja qué operaciones de IOltDriver tienen comunicación real implementada
 * contra el hardware para este fabricante. `false` en cualquier campo significa
 * que la operación existe en la interfaz pero el driver aún no la implementó de
 * verdad (ver DriverNotImplementedError) — nunca implica que la operación "no
 * aplica", sino que todavía no hay evidencia real del equipo para construirla.
 */
export interface OltDriverCapabilities {
  /** Driver code exists; per-ONU pilot/validation must still be checked. */
  omciWanPppoe: boolean;
  testConnection: boolean;
  systemInfo: boolean;
  systemHealth: boolean;
  chassisCards: boolean;
  discoverInterfaces: boolean;
  configureVlan: boolean;
  onuDiscovery: boolean;
  onuOpticalPower: boolean;
  onuAuthorize: boolean;
  onuAdminState: boolean;
  onuDelete: boolean;
  interfaceAdminState: boolean;
  /**
   * Crear/consultar perfiles DBA-TCONT como objetos reales en la OLT (no
   * solo referenciarlos por nombre). Para ZTE, CONFIRMADO EN VIVO contra
   * OLT_Tabara_Abajo (2026-10-19): se creó y eliminó limpiamente un perfil
   * de prueba con la sintaxis real (type 5 fixed/assured/maximum). Ver
   * ZteC320Driver.ensureTcontProfile().
   */
  dbaProfile: boolean;
  /**
   * Traducción de VLAN cliente↔red en una interfaz (VLAN translation /
   * Smart QinQ). Solo se confirmó el NOMBRE del comando en documentación
   * pública (`vlan-translate ingress-port`), sin el ejemplo completo de
   * sintaxis — insuficiente para implementar sin inventar argumentos, así
   * que el método sigue lanzando DriverNotImplementedError en todos los
   * drivers hasta tener evidencia completa (reconocimiento en vivo o un
   * ejemplo documentado íntegro).
   */
  vlanTranslation: boolean;
  /**
   * Consultar el log de eventos/errores real del equipo y exponerlo como
   * alarmas (`OltMetricEntity.alarmsInfo`). `false` significa que no hay
   * evidencia real todavía de un comando que devuelva esto -- nunca se debe
   * fabricar una alarma a partir de otro dato (ver olt-monitoring.service.ts).
   */
  alarms: boolean;
  /**
   * El driver manda un comando real (OMCI/CLI) que apunta la ONU al ACS
   * (GenieACS) desde la propia OLT al autorizarla, para que el equipo pueda
   * hacer su primer Inform sin configuración manual. Distinto de todas las
   * capacidades de arriba: estas son operaciones de OLT/VLAN/ancho de banda,
   * esta es específicamente sobre TR-069/WAN. `false` puede significar dos
   * cosas muy distintas según el driver (ver su `getCapabilityNotes()`):
   * "sin evidencia todavía" (ej. ZTE, que ya tiene código real sin confirmar
   * contra hardware) o "esta familia de hardware no tiene este mecanismo en
   * absoluto" (EPON — ver HiosoDriver).
   */
  tr069AutoProvisioning: boolean;
  /**
   * Descubrir e importar ONUs YA autorizadas/aprovisionadas en la OLT (por
   * Sumtech o por otro sistema) como registros ACTIVE en net.onus, sin
   * re-emitir el comando de autorización. Pensado para incorporar un sitio
   * que ya tenía clientes en producción antes de migrar a Sumtech. `false`
   * significa que no hay evidencia real todavía de los comandos necesarios
   * para este fabricante (ver getAuthorizedOnus, método opcional de
   * IOltDriver -- no todos los drivers lo implementan).
   */
  onuPassiveImport: boolean;
  /**
   * Consultar qué VLANs están REALMENTE tageadas/untagged en una interfaz
   * física de la OLT (ver `getVlanConfigForInterface`, método opcional de
   * IOltDriver) -- a diferencia de `configureVlan`, que solo escribe a
   * ciegas. Sin esto, "Catálogo de VLANs" y "Permitir VLAN Trunk" solo
   * reflejan lo que el propio Sumtech aplicó, nunca lo que ya traía un
   * equipo en producción antes de darse de alta en el ERP (mismo punto
   * ciego que ya se resolvió para MikroTik -- ver
   * Plan_Implementacion_Descubrimiento_OLT_VLANs.md).
   */
  vlanDiscovery: boolean;
  /**
   * Consultar qué perfiles TCONT (bandwidth) REALMENTE existen en la OLT,
   * vía `getTcontProfiles` (método opcional de IOltDriver) -- a diferencia
   * de `dbaProfile`/`ensureTcontProfile`, que ESCRIBE perfiles nuevos, esto
   * es puramente de lectura. Permite importar al catálogo de Sumtech
   * (`net.olt_speed_profiles`) lo que la OLT ya tiene configurado, sin
   * escribir nada en el equipo.
   */
  tcontDiscovery: boolean;
  /**
   * Consultar qué perfiles de tráfico (downstream) REALMENTE existen en la OLT,
   * vía `getTrafficProfiles` (método opcional de IOltDriver). Permite descubrir e
   * importar al catálogo de Sumtech lo que la OLT ya tiene configurado.
   */
  trafficDiscovery: boolean;
  /**
   * Consultar qué Tipos/Modelos de ONU REALMENTE están registrados en la OLT,
   * vía `getOnuTypes` (método opcional de IOltDriver) -- a diferencia de
   * `onuTypeProfileProvisioning`/`ensureOnuTypeProfile`, que ESCRIBE un
   * onu-type nuevo, esto es puramente de lectura. Permite al modal de
   * autorización distinguir un tipo "✓ confirmado en esta OLT" de uno que
   * solo existe en el catálogo global y se autocrearía al autorizar.
   */
  onuTypeDiscovery: boolean;
  /**
   * Crear/asegurar el "traffic-profile" (CIR/PIR) que limita el ancho de
   * banda de BAJADA (downstream) en el vport de la ONU -- distinto de
   * `dbaProfile`/TCONT, que en GPON solo gobierna la SUBIDA (ITU-T G.984).
   * Para ZTE, CONFIRMADO EN VIVO contra OLT_Tabara_Abajo (2026-10-19): se
   * creó y eliminó limpiamente un perfil de prueba. Nota: el comando "show
   * traffic-profile <nombre>" documentado en el manual oficial (§7.3.11)
   * NO EXISTE en este firmware real (confirmado: %Error 20201) -- por eso
   * `ensureTrafficProfile` no hace un chequeo de existencia previo, sino
   * que confía en que redeclarar el mismo nombre es en sí mismo idempotente
   * (también confirmado en vivo). Ver ZteC320Driver.ensureTrafficProfile().
   */
  downstreamTrafficProfile: boolean;
  /**
   * Auto-crear en la OLT el "onu-type" (perfil de capacidades OMCI: max-tcont,
   * max-gemport, max-switch-perslot, max-flow-perswitch, puertos eth/pots) que
   * exige `authorizeOnu()` cuando el modelo todavía no fue registrado a mano
   * por Telnet -- hasta ahora, SIEMPRE había que crearlo manualmente antes de
   * poder autorizar un modelo nuevo (confirmado en vivo contra
   * OLT_Tabara_Abajo, 2026-10-16: `onu <id> type <X> sn <Y>` responde
   * "%Code 63904-GPONRM : Not support this ONU." si el onu-type no existe).
   * Empieza en `false` hasta verificarse en vivo, según la convención de este
   * archivo. Ver ZteC320Driver.ensureOnuTypeProfile().
   */
  onuTypeProfileProvisioning: boolean;
  onuReboot: boolean;
  onuFactoryReset: boolean;
  batchTr069AcsUpdate?: boolean;
  onuInfoUpdate?: boolean;
}

export interface OnuRunningConfigResult {
  name?: string;
  description?: string;
  raw?: string;
  /** Texto crudo de "show onu running config <iface>" -- bloque OMCI (flow/switchport-bind/ip-host/pppoe/tr069-mgmt), distinto de `raw` (capa de transporte: tcont/gemport/service-port). Solo ZTE lo captura hoy. */
  omciConfigRaw?: string;
  metadata?: {
    zone?: string;
    latitude?: string;
    longitude?: string;
    authorizedAt?: string;
  };
  tconts?: Array<{ id: number; profile: string }>;
  gemports?: Array<{ id: number; tcont: number; trafficLimit?: string }>;
  servicePorts?: Array<{ id: number; vport: number; userVlan: number; vlan: number }>;
}

export const NO_DRIVER_CAPABILITIES: OltDriverCapabilities = {
  omciWanPppoe: false,
  testConnection: false,
  systemInfo: false,
  systemHealth: false,
  chassisCards: false,
  discoverInterfaces: false,
  configureVlan: false,
  onuDiscovery: false,
  onuOpticalPower: false,
  onuAuthorize: false,
  onuAdminState: false,
  onuDelete: false,
  interfaceAdminState: false,
  dbaProfile: false,
  vlanTranslation: false,
  alarms: false,
  tr069AutoProvisioning: false,
  onuPassiveImport: false,
  vlanDiscovery: false,
  tcontDiscovery: false,
  trafficDiscovery: false,
  onuTypeDiscovery: false,
  downstreamTrafficProfile: false,
  onuTypeProfileProvisioning: false,
  onuReboot: false,
  onuFactoryReset: false,
  batchTr069AcsUpdate: false,
  onuInfoUpdate: false,
};

/**
 * Lanzado por un driver registrado cuya operación todavía no tiene comunicación
 * real implementada (ver `getCapabilities()`). Los servicios que llaman al
 * driver deben traducir este error a una respuesta HTTP 501 explícita — nunca
 * debe confundirse con un fallo genérico de conexión.
 */
export class DriverNotImplementedError extends Error {
  readonly code = 'DRIVER_NOT_IMPLEMENTED';

  constructor(vendor: string, operation: string) {
    super(`[${vendor}] la operación "${operation}" todavía no está implementada para este fabricante.`);
    this.name = 'DriverNotImplementedError';
  }
}

/**
 * Lanzado por OltDriverRegistry.resolve() cuando el vendor no coincide con
 * ningún driver registrado (incluye vendor vacío/indefinido). Nunca debe
 * resolverse silenciosamente a ZteC320Driver ni a ningún otro driver por defecto.
 */
export class UnknownOltVendorError extends Error {
  readonly code = 'DRIVER_NOT_FOUND';

  constructor(vendorOrModel?: string) {
    super(`No existe un driver registrado para el fabricante de OLT "${vendorOrModel || '(vacío)'}".`);
    this.name = 'UnknownOltVendorError';
  }
}

export interface IOltDriver {
  getOnuOperationMode?(params: OltConnectionParams, target: string): Promise<import('./onu-mode.types').OnuModeDetectionResult>;
  switchOnuOperationMode?(params: OltConnectionParams, config: import('./onu-mode.types').OnuModeSwitchParams): Promise<import('./onu-mode.types').OnuModeSwitchResult>;
  configureOnuWan?(params: OltConnectionParams, input: import('./onu-wan.types').ConfigureOnuWanParams): Promise<import('./onu-wan.types').OnuWanApplyResult>;
  getOnuWanConfiguration?(params: OltConnectionParams, iface: string, wanIndex: number): Promise<import('./onu-wan.types').OnuWanConfiguration>;
  testConnection(params: OltConnectionParams): Promise<{ ok: boolean; error?: string; latencyMs?: number }>;
  getSystemInfo(params: OltConnectionParams): Promise<OltSystemInfo>;
  getSystemHealth(params: OltConnectionParams): Promise<OltSystemHealth>;
  getCards(params: OltConnectionParams): Promise<DiscoveredCard[]>;
  discoverInterfaces(params: OltConnectionParams): Promise<DiscoveredInterface[]>;
  configureVlanOnInterface(params: OltConnectionParams, config: ConfigureVlanParams): Promise<{ ok: boolean; error?: string }>;
  getUnconfiguredOnus(params: OltConnectionParams, ponInterface?: string): Promise<DiscoveredUncfgOnu[]>;
  /**
   * Lista ONUs ya autorizadas/aprovisionadas en un puerto PON (ver
   * `onuPassiveImport` en OltDriverCapabilities) -- opcional porque no todos
   * los fabricantes tienen comandos de solo lectura equivalentes todavía.
   */
  getAuthorizedOnus?(params: OltConnectionParams, ponInterface: string): Promise<DiscoveredAuthorizedOnu[]>;
  /**
   * Busca si un serial ya está autorizado en CUALQUIER parte de la OLT, sin
   * escopar a un puerto -- opcional, igual que `getAuthorizedOnus`. Usado
   * como verificación de seguridad antes de autorizar una ONU "sin
   * configurar" que en realidad ya podría estar autorizada en otro índice
   * (ver incidente HWTC25E66F9D, `ZteC320Driver.findOnuBySerial`).
   */
  findOnuBySerial?(params: OltConnectionParams, serialNumber: string): Promise<{ ponInterface: string; onuIndex: string; onuId: number } | null>;
  getOnuSlotIdentity?(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<string | null>;
  /**
   * VLANs REALES (tag/untag) ya configuradas en una interfaz física (ver
   * `vlanDiscovery` en OltDriverCapabilities) -- opcional porque no todos los
   * fabricantes tienen un comando de solo lectura equivalente confirmado.
   */
  getVlanConfigForInterface?(params: OltConnectionParams, interfaceName: string): Promise<DiscoveredInterfaceVlan[]>;
  /**
   * Perfiles TCONT REALES configurados en la OLT (ver `tcontDiscovery` en
   * OltDriverCapabilities) -- opcional porque no todos los fabricantes
   * tienen un comando de solo lectura equivalente confirmado.
   */
  getTcontProfiles?(params: OltConnectionParams): Promise<DiscoveredTcontProfile[]>;
  /**
   * Perfiles de Tráfico (bajada / downstream) REALES configurados en la OLT
   * (ver `trafficDiscovery` en OltDriverCapabilities) -- opcional porque no todos
   * los fabricantes tienen un comando de solo lectura equivalente confirmado.
   */
  getTrafficProfiles?(params: OltConnectionParams): Promise<DiscoveredTrafficProfile[]>;
  /**
   * Tipos/Modelos de ONU REALMENTE registrados en la OLT (ver
   * `onuTypeDiscovery` en OltDriverCapabilities) -- opcional porque no todos
   * los fabricantes tienen un comando de solo lectura equivalente confirmado.
   */
  getOnuTypes?(params: OltConnectionParams): Promise<DiscoveredOnuType[]>;
  /**
   * Lee la configuración activa de una sub-interfaz de ONU (ej. gpon-onu_1/2/15:1)
   * para obtener su name, description, perfiles y puertos configurados en la OLT.
   */
  getOnuRunningConfig?(
    params: OltConnectionParams,
    onuInterface: string,
  ): Promise<OnuRunningConfigResult>;
  /**
   * Actualiza los metadatos administrativos (name y description) de la sub-interfaz de la ONU en la OLT.
   */
  updateOnuOltInfo?(
    params: OltConnectionParams,
    onuInterface: string,
    info: { name?: string; description?: string },
  ): Promise<{ ok: boolean; error?: string }>;
  getOnuOpticalPower(params: OltConnectionParams, onuTarget: string): Promise<OnuOpticalPower>;
  /**
   * `warning` (opcional, solo con `ok: true`): la autorización en sí tuvo
   * éxito (ONU creada, tcont/vlan/service-port aplicados, "write" ejecutado)
   * pero un paso de MEJOR ESFUERZO no crítico falló -- hoy, en ZTE, el push
   * OMCI de "tr069-mgmt" (ver ZteC320Driver.authorizeOnu) -- mismo criterio
   * que `cpeConfigWarning` en onu-management.service.ts: nunca debe hacer
   * fallar la autorización completa, que ya dejó al ONU pasando tráfico.
   */
  authorizeOnu(
    params: OltConnectionParams,
    config: AuthorizeOnuParams,
  ): Promise<{
    ok: boolean;
    error?: string;
    warning?: string;
    assignedOnuId?: number;
    verification?: OnuProvisioningVerification;
  }>;
  getAvailableOnuId?(
    params: OltConnectionParams,
    ponInterface: string,
  ): Promise<{ nextFreeOnuId: number; occupiedIds: number[] }>;
  /**
   * Aplica SOLO el bloque OMCI que apunta la ONU al ACS (TR-069) -- Etapa 2
   * del flujo de 3 etapas (Autorizar en OLT / Aplicar Perfil TR-069 /
   * Configurar WAN-PPPoE), separado de `authorizeOnu()` para poder
   * reintentarse de forma independiente sin volver a autorizar la ONU
   * ópticamente. Asume que la ONU ya está autorizada en la OLT
   * (`authorizeOnu()` ya corrió exitosamente antes). ZTE devuelve evidencia
   * estructurada: un requisito rechazado produce failed/partial y ok:false;
   * la configuración aplicada sin comunicación ACS probada queda
   * applied_unverified. Los campos opcionales mantienen compatibilidad con
   * fabricantes cuyo aprovisionamiento TR-069 aún no está implementado.
   */
  applyTr069Management(params: OltConnectionParams, config: AuthorizeOnuParams): Promise<Partial<Tr069Result> & { ok: boolean }>;
  previewTr069Plan?(params: OltConnectionParams, config: AuthorizeOnuParams): Promise<string[]>;
  /**
   * Actualiza SOLO el puntero del ACS (`tr069-mgmt ... acs <url>`) de una ONU
   * cuyo canal de gestión TR-069 YA fue cableado antes por
   * `applyTr069Management` (tcont/gemport/service-port/flow/vlan-filter/veip
   * de la VLAN de gestión siguen intactos, no se tocan aquí). A diferencia de
   * una advertencia de monitoreo, un rechazo de la OLT en ESTE comando
   * específico es un error DURO (`ok: false`), no un `warning`: como es la
   * única pieza que este método toca, no existe "el resto del cableado igual
   * se aplicó" que justifique ocultar el fallo. Esta operación guarda el
   * cambio sin reiniciar el ONT. El reinicio se solicita por separado.
   * Método opcional:
   * solo tiene sentido para drivers con `tr069AutoProvisioning: true`.
   */
  updateTr069AcsUrl?(
    params: OltConnectionParams,
    config: {
      ponInterface: string;
      onuId: number;
      tr069Url: string;
      serialNumber?: string;
      tr069AcsUsername?: string;
      tr069AcsPassword?: string;
    },
  ): Promise<Partial<Tr069Result> & { ok: boolean }>;
  /**
   * Actualización en lote del puntero ACS TR-069 para múltiples ONUs en la misma OLT.
   * Ejecuta en una sola sesión Telnet la secuencia pon-onu-mng de cada equipo,
   * optimizando tiempos y evitando bloqueos repetitivos de conexión.
   */
  batchUpdateTr069AcsUrl?(
    params: OltConnectionParams,
    items: BatchTr069AcsItemInput[],
  ): Promise<BatchTr069AcsResult>;
  setOnuAdminState(params: OltConnectionParams, onuTarget: string, state: 'ACTIVE' | 'BLOCKED'): Promise<{ ok: boolean; error?: string }>;
  deleteOnu(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<{ ok: boolean; error?: string }>;
  rebootOnu?(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<{ ok: boolean; error?: string }>;
  factoryResetOnu?(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<{ ok: boolean; error?: string }>;

  /**
   * Habilita/deshabilita administrativamente una interfaz física completa
   * (puerto PON o uplink) — distinto de `setOnuAdminState`, que opera sobre
   * un ONU individual. Apagar un puerto PON corta a TODOS los ONUs
   * conectados a ese puerto, no a uno solo — los servicios que llamen esto
   * deben tratarlo con el mismo cuidado que una operación destructiva.
   */
  setInterfaceAdminState(params: OltConnectionParams, interfaceName: string, state: 'UP' | 'DOWN'): Promise<{ ok: boolean; error?: string }>;
  /** Busca un perfil DBA-TCONT existente por nombre. Null si no existe todavía en la OLT. */
  findTcontProfileByName(params: OltConnectionParams, name: string): Promise<TcontProfile | null>;
  /** Asegura que el perfil exista con el ancho de banda indicado (idempotente: crea si falta, no duplica si ya existe). */
  ensureTcontProfile(params: OltConnectionParams, profile: TcontProfile): Promise<{ ok: boolean; error?: string }>;
  /** Asegura que el traffic-profile de BAJADA exista (idempotente) -- ver `downstreamTrafficProfile` en OltDriverCapabilities. */
  ensureTrafficProfile(params: OltConnectionParams, profile: TrafficProfile): Promise<{ ok: boolean; error?: string }>;
  /** Asegura que el "onu-type" (perfil de capacidades OMCI) exista en la OLT antes de autorizar (idempotente) -- ver `onuTypeProfileProvisioning` en OltDriverCapabilities. */
  ensureOnuTypeProfile(params: OltConnectionParams, profile: OnuTypeProfile): Promise<{ ok: boolean; error?: string }>;
  /** Traducción de VLAN cliente↔red en una interfaz (VLAN translation/QinQ) — ver `vlanTranslation` en OltDriverCapabilities sobre por qué sigue sin evidencia suficiente para implementarse. */
  configureVlanTranslation(params: OltConnectionParams, config: VlanTranslationParams): Promise<{ ok: boolean; error?: string }>;
  /** Alarmas/eventos reales del equipo (ver `alarms` en OltDriverCapabilities). */
  getAlarms(params: OltConnectionParams): Promise<OltAlarm[]>;
  /** Script CLI SOLO óptico (ONU/tcont/gemport/vport/service-port de servicio) -- ya no incluye el bloque TR-069/OMCI, ver `generateTr069ManagementScript`. */
  generateAuthorizationScript(config: AuthorizeOnuParams): string[];
  /** Script CLI del bloque OMCI que apunta la ONU al ACS (TR-069) -- ver `applyTr069Management`. Asume `config.managementMethod==='TR069' && config.tr069Url && config.tr069Vlan`. */
  generateTr069ManagementScript(config: AuthorizeOnuParams): string[];
  /** Vista previa (dry-run) COMPLETA de "Aplicar Perfil TR-069" (Etapa 2): capa de transporte + capa OMCI. Opcional -- solo implementado donde el driver sabe generarlo sin tocar la OLT. */
  generateTr069ProfileScript?(config: AuthorizeOnuParams): string[];
  /** Verificación post-aprovisionamiento de IP de gestión (Host ID: 2) y MACs aprendidas en VLANs */
  verifyOnuProvisioning?(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
    options?: { expectedVlans?: number[]; timeoutMs?: number },
  ): Promise<OnuProvisioningVerification>;
  /**
   * "show gpon onu detail-info <interfaz>" -- tipo/estado OMCI REAL que la
   * OLT tiene asociado a esta ONU. Usado por la pestaña de Auditoría de
   * Aprovisionamiento para detectar cuando una reautorización no se aplicó
   * de verdad (ej. la OLT sigue reportando un onu-type viejo pese a que
   * Sumtech cree haber cambiado el tipo).
   */
  getOnuDetailInfo?(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<OnuDetailInfo>;
  /**
   * "show gpon remote-onu ip-host <interfaz>" -- ver `OnuIpHostInfo`. Esta
   * es la fuente correcta para saber si la ONU obtuvo IP de gestión en el
   * camino de aprovisionamiento usado hoy (NO usar `getOnuWanIp` para eso).
   */
  getOnuIpHost?(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<OnuIpHostInfo>;
  /**
   * "show gpon remote-onu wan-ip <interfaz>" -- IP/MAC real de cada host WAN
   * (1: Internet, 2: gestión TR-069). Parseo mejor-esfuerzo, ver
   * `OnuWanIpInfo`.
   */
  getOnuWanIp?(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<OnuWanIpInfo>;
  /**
   * "show gpon remote-onu tr069-mgmt <interfaz>" -- puntero ACS realmente
   * aplicado en la OLT (lectura, distinto de `updateTr069AcsUrl` que
   * escribe). Parseo mejor-esfuerzo, ver `OnuTr069MgmtInfo`.
   */
  getOnuTr069MgmtInfo?(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<OnuTr069MgmtInfo>;
  /**
   * "show mac gpon onu <interfaz>" como método independiente -- la misma
   * lógica ya vivía privada dentro de `verifyOnuProvisioningWithSession`;
   * se expone aparte para que la Auditoría de Aprovisionamiento pueda
   * pedirla sin forzar el resto de `verifyOnuProvisioning`.
   */
  getOnuMacTable?(params: OltConnectionParams, ponInterface: string, onuId: number): Promise<Array<{ mac: string; vlan: number }>>;
  /**
   * Específico de HiOSO (EPON, "auth mode mac"/whitelist por puerto -- ver
   * HiosoDriver.parsePortAuthMode): diagnostica por qué una ONU sigue Down
   * cuando su puerto exige whitelist. Si el puerto NO está en "auth mode
   * mac", `whitelisted` queda `undefined` (la pregunta no aplica). Si lo
   * está, confirma si la MAC indicada realmente figura en la whitelist de
   * ESE puerto -- ausente en todos los demás drivers, no hay equivalente
   * GPON (su autenticación no depende de una whitelist por MAC).
   */
  getOnuWhitelistStatus?(
    params: OltConnectionParams,
    ponInterface: string,
    mac: string,
  ): Promise<{ authMode: 'mac' | 'other'; whitelisted?: boolean; raw: string }>;
  /**
   * Opción A de recuperación cuando ninguna IP se obtiene pese a que el
   * cableado OMCI (flow/switchport-bind/veip) ya existe -- re-aplica
   * "wan-ip" directamente sobre la ONU, SIN tocar el resto del cableado.
   * CONFIRMADO EN VIVO (2026-10-30, OLT_Tabara_Abajo, ONU ECOM0F91DF9B).
   * Disparado a propósito desde la Auditoría de Aprovisionamiento, nunca
   * automáticamente.
   */
  applyWanIpFix?(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
    config: { serviceVlan: number; tr069Vlan?: number },
  ): Promise<{ ok: boolean; error?: string }>;
  /**
   * Opción B ("último recurso") cuando la Opción A (`applyWanIpFix`) tampoco
   * resuelve el problema de IP -- DESTRUCTIVA: borra el cableado flow/
   * switchport-bind/veip existente de AMBOS canales y lo reemplaza por el
   * mecanismo "service <id> gemport <id> vlan <vlan>". CONFIRMADO EN VIVO
   * (2026-10-30, OLT_Tabara_Abajo, ONU ECOM0F91DF9B) que esto no deja a la
   * ONU sin servicio. Solo debe dispararse después de intentar la Opción A.
   */
  applyServiceGemportFix?(
    params: OltConnectionParams,
    ponInterface: string,
    onuId: number,
    config: { serviceVlan: number; tr069Vlan?: number },
  ): Promise<{ ok: boolean; error?: string }>;
  getRunningConfig?(params: OltConnectionParams): Promise<string>;
  /**
   * Ejecuta un comando CLI arbitrario tal cual el operador lo escriba, por
   * Telnet -- Consola OLT (solo ADMIN), mismo concepto que la Consola
   * RouterOS de network-connectivity pero sobre el canal Telnet del OLT en
   * vez de SSH. Sin validación ni allowlist por diseño: un comando
   * destructivo (ej. borrar un ONU, apagar un puerto PON) se ejecuta igual.
   * Opcional porque no todos los fabricantes tienen sesión Telnet genérica
   * todavía -- el llamador debe responder 501 si el driver no lo implementa.
   */
  runRawCommand?(params: OltConnectionParams, command: string): Promise<string>;
  /**
   * Streaming interactivo real para la Consola OLT por WebSocket -- a
   * diferencia de runRawCommand() (una conexión Telnet nueva por comando,
   * sin estado entre uno y otro), abre UNA sesión que permanece viva
   * mientras el modal esté abierto y entrega los bytes tal cual salen del
   * equipo, sin interceptar paginación ("--More--") ni confirmaciones
   * interactivas ("[yes/no]:") -- el operador los ve y responde él mismo,
   * como en cualquier terminal Telnet real. Necesario para que comandos que
   * dependen de un modo/contexto (ej. "configure terminal" seguido de
   * "interface ...") funcionen en la misma sesión en vez de reconectar
   * desde cero en cada línea. Mismo criterio opcional que runRawCommand().
   */
  openConsoleStream?(params: OltConnectionParams): Promise<OltConsoleStream>;
  getInterfaceTraffic?(params: OltConnectionParams, interfaceName: string): Promise<{ rxKbps: number; txKbps: number; rawBps?: { inputBps: number; outputBps: number } }>;
  getCapabilities(): OltDriverCapabilities;
  /**
   * Motivo específico por el que una capability está en `false`, cuando se
   * conoce (ej. "este modelo no tiene chasis modular"). Una capability sin
   * entrada aquí simplemente no tiene evidencia real todavía (el caso común:
   * "no implementado", no "no aplica") -- el llamador debe caer al mensaje
   * genérico en ese caso. Nunca se usa para capabilities en `true`.
   */
  getCapabilityNotes(): Partial<Record<keyof OltDriverCapabilities, string>>;
}

