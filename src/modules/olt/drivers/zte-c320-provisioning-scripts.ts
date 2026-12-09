import { AuthorizeOnuParams } from '../ports/olt-driver.port';
import { isOltErrorResponse } from './zte-c320-parsers';


export function toOnuInterfaceName(ponInterface: string, onuId: number): string {
  const port = ponInterface.replace(/^gpon-(?:olt|onu)_/, '');
  return `gpon-onu_${port}:${onuId}`;
}


export function buildTr069FlowCommands(config: AuthorizeOnuParams): string[] {
  return [
    'flow 2 switch switch_0/1',
    'flow mode 2 tag-filter vlan-filter untag-filter discard',
    `no flow 2 pri 2 vlan ${config.tr069Vlan}`,
    `flow 2 pri 2 vlan ${config.tr069Vlan}`,
    'gemport 2 flow 2',
  ];
}


export function buildTr069SwitchportBindCommands(): string[] {
  return [
    'switchport-bind switch_0/1 iphost 2',
    'switchport-bind switch_0/1 veip 1',
  ];
}

export function buildTr069IpHostEnableCommand(): string[] {
  return ['ip-host 2 dhcp-enable enable ping-response enable traceroute-response enable'];
}

export function buildTr069IpHostVlanFilterCommands(config: AuthorizeOnuParams): string[] {
  return [
    'vlan-filter-mode iphost 2 tag-filter vlan-filter untag-filter discard',
    `no vlan-filter iphost 2 pri 2 vlan ${config.tr069Vlan}`,
    `vlan-filter iphost 2 pri 2 vlan ${config.tr069Vlan}`,
  ];
}


export function buildTr069IpHostCommands(config: AuthorizeOnuParams): string[] {
  return [...buildTr069IpHostEnableCommand(), ...buildTr069IpHostVlanFilterCommands(config)];
}


/**
 * Eliminado de la plantilla de autorización (2026-11-08):
 * ONTs de diversos fabricantes (ej. Huawei, Fiberhome o modelos de 1 solo puerto LAN)
 * rechazan "dhcp-ip ethuni" con "%Code 63993 : unknown ME", lo que deja el "Config state"
 * en "fail" en la OLT. Se retorna array vacío para no generar estas líneas.
 */
export function buildDhcpIpEthuniCommands(_config?: AuthorizeOnuParams): string[] {
  return [];
}


export function buildSecurityMgmtCommands(config: AuthorizeOnuParams): string[] {
  if (config.securityMgmtSupported === false) {
    return [];
  }
  return [
    'security-mgmt 998 state enable mode forward ingress-type lan protocol web https',
    'security-mgmt 999 state enable ingress-type lan protocol tr069',
  ];
}

export function buildTr069SecurityMgmtCommands(config: AuthorizeOnuParams): string[] {
  if (config.securityMgmtSupported === false) {
    return [];
  }
  return [
    'security-mgmt 998 state enable mode forward ingress-type lan protocol web https',
    'security-mgmt 999 state enable ingress-type lan protocol tr069',
  ];
}

export function buildTr069ApplicationCommands(config: AuthorizeOnuParams): string[] {
  return [
    'tr069-mgmt 1 state unlock',
    config.tr069AcsUsername && config.tr069AcsPassword
      ? `tr069-mgmt 1 acs ${config.tr069Url} validate basic username ${config.tr069AcsUsername} password ${config.tr069AcsPassword}`
      : `tr069-mgmt 1 acs ${config.tr069Url}`,
    `no tr069-mgmt 1 tag pri 2 vlan ${config.tr069Vlan}`,
    `tr069-mgmt 1 tag pri 2 vlan ${config.tr069Vlan}`,
  ];
}


export function isManagementOrTr069Command(cmd: string): boolean {
  return (
    cmd.startsWith('tcont 2') ||
    cmd.startsWith('gemport 2') ||
    cmd.startsWith('service-port 2') ||
    cmd.startsWith('flow 2') ||
    cmd.startsWith('flow mode 2') ||
    cmd.startsWith('switchport-bind switch_0/1 iphost 2') ||
    cmd.startsWith('switchport-bind switch_0/1 veip') ||
    cmd.startsWith('no switchport-bind switch_0/1 veip') ||
    cmd.startsWith('ip-host 2') ||
    cmd.startsWith('vlan-filter-mode iphost 2') ||
    cmd.startsWith('vlan-filter iphost 2') ||
    cmd.startsWith('voip') ||
    cmd.startsWith('veip') ||
    cmd.startsWith('tr069-mgmt') ||
    cmd.startsWith('security-mgmt') ||
    cmd.startsWith('dhcp-ip ethuni')
  );
}


export function isPreparatoryTeardownCommand(cmd: string): boolean {
  return (
    cmd.startsWith('no service-port ') ||
    cmd === 'no switchport-bind switch_0/1 veip 1' ||
    /^no switchport-bind switch_0\/1 iphost \d+$/.test(cmd) ||
    /^no vlan port eth_0\/\d+$/.test(cmd) ||
    /^no flow \d+ pri \d+ vlan \d+$/.test(cmd) ||
    /^no vlan-filter iphost \d+ pri \d+ vlan \d+$/.test(cmd) ||
    /^no tr069-mgmt \d+ tag pri \d+ vlan \d+$/.test(cmd)
  );
}

/**
 * Pausa de simulación humana (Human Pacing) adaptada al tiempo de convergencia
 * del hardware óptico, buffers del procesador de control y demonios OMCI de ZTE.
 */
export function getHumanPacingDelay(cmd: string): number {
  if (cmd.startsWith('onu ') && cmd.includes('type ') && cmd.includes('sn ')) {
    return 1500; // Registro de transceptor óptico y espera de .[Successful]
  }
  if (cmd.startsWith('pon-onu-mng ')) {
    return 1500; // Negociación y apertura de sesión de switch virtual OMCI
  }
  if (/^service-port \d+ vport \d+ /.test(cmd)) {
    // Asentamiento del vport recién creado antes de referenciarlo -- bug real
    // confirmado (2026-12-04, ONU CMDCDD4D131E): "traffic-profile <nombre>
    // vport 1 direction egress" era rechazado por la OLT con "%Code 78701:
    // MsTrafficPrf - The profile does not exist" pese a que el nombre SÍ
    // existe (confirmado por `show gpon profile traffic` justo antes de
    // aplicarlo) -- el orden ya estaba corregido desde el 2026-10-29
    // (traffic-profile va DESPUÉS de "service-port ... vport ..."), pero solo
    // con la pausa humana estándar (120ms) de por medio. Mismo criterio que
    // "onu ... type ... sn ..." / "pon-onu-mng ..." arriba: la OLT acepta el
    // comando de inmediato, pero el vport tarda en asentarse internamente
    // antes de poder referenciarlo desde otro comando.
    return 1500;
  }
  if (cmd === 'configure terminal') {
    return 350; // Asentamiento tras banner informativo %Info 20272
  }
  if (cmd === 'write') {
    return 1200; // Escritura en memoria no volátil
  }
  if (cmd === 'exit' || cmd === 'end') {
    return 250; // Cambio de contexto de sub-modo
  }
  return 120; // Pausa humana estándar entre comandos CLI
}


export function hasTr069Channel(config: AuthorizeOnuParams): boolean {
  return config.managementMethod === 'TR069' && Boolean(config.tr069Url);
}


export const SWITCHPORT_BIND_RE = /^switchport-bind switch_0\/1 \S+(?: \d+)?$/;


export function generateAuthorizationScript(config: AuthorizeOnuParams): string[] {
  const hasTr069 = hasTr069Channel(config);
  const onuInterface = toOnuInterfaceName(config.ponInterface, config.onuId);

  const commands: string[] = [
    // === FASE 1: Registro Físico en Puerto PON ===
    'configure terminal',
    `interface ${config.ponInterface}`,
    `no onu ${config.onuId}`,
    `onu ${config.onuId} type ${config.modelTypeName} sn ${config.serialNumber}`,
    'exit',

    // === FASE 2: Capa de Transporte GPON (T-CONT -> GEM -> Service-Port) ===
    `interface ${onuInterface}`,
    `name ${config.clientName ? config.clientName.replace(/\s+/g, '_') : `ONU-${config.onuId}`}`,
    ...(config.description ? [`description ${config.description.replace(/\s+/g, '_')}`] : []),
    `tcont 1 profile ${config.tcontProfile}`,
  ];

  if (hasTr069) {
    commands.push('tcont 2 profile SMARTOLT-VOIPMNG-10M');
  }

  commands.push(
    'gemport 1 tcont 1',
    'gemport 1 traffic-limit downstream SMARTOLT-1G-DOWN',
  );

  if (hasTr069) {
    commands.push(
      'gemport 2 tcont 2',
      'gemport 2 traffic-limit downstream SMARTOLT-VOIPMNG-10M',
    );
  }


  commands.push(
    `no service-port 1`,
    `service-port 1 vport 1 user-vlan ${config.serviceVlan} vlan ${config.serviceVlan}`,
  );
  if (hasTr069) {
    commands.push(
      `no service-port 2`,
      `service-port 2 vport 2 user-vlan ${config.tr069Vlan} vlan ${config.tr069Vlan}`,
    );
  }


  // DESHABILITADO TEMPORALMENTE PARA PRUEBA (2026-12-09, no borrar -- es a propósito):
  // hipótesis en investigación: este comando nunca tiene efecto real en esta OLT/
  // firmware. Evidencia: en el running-config completo de OLT_Tabara_Abajo (cientos
  // de ONUs ya autorizadas y funcionando desde hace meses) NINGUNA interfaz tiene
  // "traffic-profile ... vport ... direction egress" aplicado -- todas terminan su
  // bloque justo después de "service-port ... vport ...". El límite real de bajada
  // que SÍ está presente en el 100% de ellas es "gemport 1 traffic-limit downstream
  // <perfil>" (ver más arriba, línea ~195), que ya se aplica antes de llegar aquí.
  // Esta misma ONU de prueba (gpon-onu_1/2/15:1, serial CMDCDD4D131E) confirmó el
  // rechazo "%Code 78701: MsTrafficPrf - The profile does not exist" incluso
  // ejecutado a mano con tiempo de sobra y el vport ya confirmado existente --
  // descartando que sea un problema de timing (ver Informe_Diagnostico_
  // Perfiles_Velocidad_Autorizacion_ONU_Seguimiento.md). Se comenta para repetir la
  // prueba de autorización SIN este comando y confirmar que el canal de internet
  // igual queda con el límite de bajada correcto -- si se confirma, el bloque de
  // abajo se elimina en un cambio aparte; si no, se revierte este comentario.
  //
  // if (config.trafficProfile) {
  //   commands.push(`traffic-profile ${config.trafficProfile} vport 1 direction egress`);
  // }

  commands.push(
    'exit',
    `pon-onu-mng ${onuInterface}`,
    'flow 1 switch switch_0/1',
    'flow mode 1 tag-filter vlan-filter untag-filter discard',
    `flow 1 pri 0 vlan ${config.serviceVlan}`,
    'gemport 1 flow 1',
  );

  if (hasTr069) {
    // flow 2 switch switch_0/1 — debe ir justo después de flow 1 switch
    commands.push('flow 2 switch switch_0/1');
    // flow mode 2 — después de que ambos flows tienen su switch asignado
    commands.push('flow mode 2 tag-filter vlan-filter untag-filter discard');
    // no flow 2 pri + flow 2 pri (destroy-and-recreate para limpiar VLAN embebida)
    commands.push(`no flow 2 pri 2 vlan ${config.tr069Vlan}`);
    commands.push(`flow 2 pri 2 vlan ${config.tr069Vlan}`);
    // gemport 2 flow 2 — después de ambos flow pri asignados
    commands.push('gemport 2 flow 2');
  }

  const isBridge = config.operationMode === 'BRIDGE';
  const ethPortCount = config.ethPorts && config.ethPorts > 0 ? config.ethPorts : 4;
  const ethPorts = Array.from({ length: ethPortCount }, (_, i) => i + 1);

  if (isBridge) {
    // === MODO BRIDGE: puertos LAN mapeados directo a la VLAN de Internet ===
    // iphost 1 NO se usa — el tráfico WAN pasa directo al switch interno.
    for (const p of ethPorts) {
      commands.push(`vlan port eth_0/${p} mode tag vlan ${config.serviceVlan}`);
    }
    if (config.ethuniDhcpDelegationSupported === true) {
      for (const p of ethPorts) {
        commands.push(`dhcp-ip ethuni eth_0/${p} from-internet`);
      }
    }
  } else {
    // === MODO ROUTER (default): iphost 1 recibe la VLAN Internet con NAT ===
    commands.push('switchport-bind switch_0/1 iphost 1');
  }

  if (hasTr069) {
    // switchport-bind iphost 2 + veip 1 (ambos necesarios antes de ip-host 2)
    commands.push(...buildTr069SwitchportBindCommands());
  }

  if (hasTr069) {
    // ip-host 2 dhcp-enable (después de los tres switchport-bind)
    commands.push(...buildTr069IpHostEnableCommand());
  }

  if (!isBridge) {
    commands.push(
      'vlan-filter-mode iphost 1 tag-filter vlan-filter untag-filter discard',
      `vlan-filter iphost 1 pri 0 vlan ${config.serviceVlan}`,
    );
    if (config.ethuniDhcpDelegationSupported === true) {
      for (const p of ethPorts) {
        commands.push(`dhcp-ip ethuni eth_0/${p} from-onu`);
      }
    }
  }

  if (hasTr069) {
    commands.push(...buildTr069IpHostVlanFilterCommands(config));
  }

  // === FASE 6: Capa de Aplicación (Puertos ETH, VoIP, VEIP, TR-069 y Seguridad) ===
  commands.push(...buildDhcpIpEthuniCommands(config));

  if (hasTr069) {
    // veip 1 port udp 1232 host 2 — enruta el DISCOVER de gestión hacia iphost 2;
    // va DESPUÉS de dhcp-ip ethuni pero ANTES de tr069-mgmt (orden confirmado en running-config real).
    commands.push('veip 1 port udp 1232 host 2');
  }

  commands.push(...buildSecurityMgmtCommands(config));

  if (hasTr069) {
    commands.push(...buildTr069ApplicationCommands(config));
  }

  // Cierre ordenado de sub-vistas (pon-onu-mng -> configure terminal -> EXEC) y persistencia
  commands.push('exit', 'exit', 'write');
  return commands;
}

/**
 * Script CLI del bloque OMCI que apunta la ONU al ACS (TR-069) -- Etapa 2 (Reintento aislado).
 * Mantiene el mismo orden jerárquico Bottom-Up para no corromper las entidades ME.
 */
export function generateTr069ManagementScript(config: AuthorizeOnuParams): string[] {
  if (!config.tr069Url) {
    throw new Error(
      'No se puede generar el bloque TR-069/ACS: falta la URL del ACS (tr069Url). Revisa que la Red TR-069 seleccionada tenga "acsUrl" configurado.',
    );
  }

  const onuInterface = toOnuInterfaceName(config.ponInterface, config.onuId);
  return [
    'configure terminal',
    `pon-onu-mng ${onuInterface}`,
    // 1. Inicializar Flow 2 en orden jerárquico ZTE GPONRM (flow 2 switch switch_0/1 primero)
    //    buildTr069FlowCommands ya incluye: flow 2 switch, flow mode 2, no flow 2 pri, flow 2 pri, gemport 2 flow 2
    ...buildTr069FlowCommands(config),
    // 2. Vincular switch interno a iphost 2 Y veip 1 (ambos necesarios para enrutar DHCP de gestión)
    ...buildTr069SwitchportBindCommands(),
    // 3. Configurar IP-Host 2 (DHCP activo) y su filtro de VLAN en orden
    ...buildTr069IpHostCommands(config),
    // 4. veip 1 port udp 1232 host 2 — enruta el DISCOVER de gestión hacia iphost 2
    'veip 1 port udp 1232 host 2',
    // 5. TR-069/ACS + reglas seguridad 998+999 (solo tr069)
    ...buildTr069ApplicationCommands(config),
    ...buildTr069SecurityMgmtCommands(config),
    'end',
    'write',
  ];
}


export function generateTr069TransportScript(config: AuthorizeOnuParams): string[] {
  const onuInterface = toOnuInterfaceName(config.ponInterface, config.onuId);
  return [
    'configure terminal',
    `interface ${onuInterface}`,
    'tcont 2 profile SMARTOLT-VOIPMNG-10M',
    'gemport 2 tcont 2',
    'gemport 2 traffic-limit downstream SMARTOLT-VOIPMNG-10M',
    'no service-port 2',
    `service-port 2 vport 2 user-vlan ${config.tr069Vlan} vlan ${config.tr069Vlan}`,
    'exit',
    'exit',
    'write',
  ];
}


export function generateTr069ProfileScript(config: AuthorizeOnuParams): string[] {
  return [...generateTr069TransportScript(config), ...generateTr069ManagementScript(config)];
}

/**
 * Normaliza la salida cruda de un "show" acotado (una línea por comando ya
 * aplicado, con indentación variable) a un set de líneas comparables.
 */
function observedLineSet(raw: string | undefined): Set<string> | undefined {
  if (!raw || !raw.trim() || isOltErrorResponse(raw)) return undefined;
  return new Set(raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean));
}

/**
 * Compara la salida de "show running-config interface <iface>" (capa de
 * transporte: tcont 2/gemport 2/service-port 2) contra lo que
 * `generateTr069TransportScript()` mandaría, IGNORANDO los comandos de
 * contexto/cierre ("configure terminal", "interface X", "exit", "write") y
 * el teardown previo ("no service-port 2", que siempre se manda sin
 * importar el estado). Si CADA línea objetivo ya está presente tal cual,
 * reaplicar el bloque no cambiaría nada -- confirmado en vivo contra
 * OLT_Tabara_Abajo, ONU gpon-onu_1/3/1:3 (2026-11-06): "show this" en modo
 * "interface" mostró tcont 2/gemport 2/service-port 2 ya idénticos al
 * target, y aun así "Aplicar Perfil TR-069" los habría vuelto a reenviar
 * completos. Si la lectura falla/no es soportada, se asume que SÍ hace
 * falta aplicar (comportamiento idéntico al actual, nunca peor).
 */
export function isTr069TransportAlreadyApplied(observedRaw: string | undefined, config: AuthorizeOnuParams): boolean {
  const observed = observedLineSet(observedRaw);
  if (!observed) return false;
  let desired: string[];
  try {
    desired = generateTr069TransportScript(config).filter(
      cmd => cmd !== 'configure terminal' && cmd !== 'exit' && cmd !== 'write' && !cmd.startsWith('interface ') && !cmd.startsWith('no '),
    );
  } catch {
    return false;
  }
  return desired.length > 0 && desired.every(cmd => observed.has(cmd));
}

/**
 * Mismo criterio que `isTr069TransportAlreadyApplied`, pero para la salida
 * de "show onu running config <iface>" (bloque OMCI "pon-onu-mng": flow 2/
 * switchport-bind/ip-host 2/tr069-mgmt/security-mgmt) contra
 * `generateTr069ManagementScript()`. Esta es la comparación que de verdad
 * importa: es el bloque donde el reenlace ciego de "switchport-bind" y el
 * teardown+recreate de "flow 2 pri 2 vlan"/"vlan-filter iphost 2 pri 2
 * vlan"/"tr069-mgmt 1 tag pri 2 vlan" tumban momentáneamente un canal de
 * gestión que ya estaba vivo -- confirmado en vivo (2026-11-06): la ONU de
 * prueba ya tenía las 13 líneas objetivo idénticas.
 */
export function isTr069ManagementAlreadyApplied(observedRaw: string | undefined, config: AuthorizeOnuParams): boolean {
  const observed = observedLineSet(observedRaw);
  if (!observed) return false;
  let desired: string[];
  try {
    desired = generateTr069ManagementScript(config).filter(
      cmd => cmd !== 'configure terminal' && cmd !== 'end' && cmd !== 'write' && !cmd.startsWith('pon-onu-mng ') && !cmd.startsWith('no '),
    );
  } catch {
    return false;
  }
  return desired.length > 0 && desired.every(cmd => observed.has(cmd));
}

/**
 * Sentinel reconocido por `authorizeOnu()` dentro del array de comandos que
 * devuelve `generateAuthorizationScript()` -- un reinicio OMCI del ONT exige
 * confirmar un prompt interactivo ("Confirm to reboot? [yes/no]:") que no es
 * un comando CLI plano, así que no puede representarse como una cadena normal
 * en ese array. Ver `ZteTelnetSession.rebootOnu()`.
 */
export const REBOOT_ONU_SENTINEL = '__SUMTECH_REBOOT_ONU__';

export interface ModeTransitionParams {
  ponInterface: string;
  onuId: number;
  serviceVlan: number;
  ethPorts?: number;
}

/**
 * Genera el script de transición en caliente de Router a Bridge.
 * Solo modifica el sub-modo pon-onu-mng sin destruir el registro físico ni tocar transporte.
 */
export function generateSwitchToBridgeScript(params: ModeTransitionParams): string[] {
  const onuInterface = toOnuInterfaceName(params.ponInterface, params.onuId);
  const ethPortCount = params.ethPorts && params.ethPorts > 0 ? params.ethPorts : 4;
  const ethPorts = Array.from({ length: ethPortCount }, (_, i) => i + 1);

  const commands: string[] = [
    'configure terminal',
    `pon-onu-mng ${onuInterface}`,
    // 1. Retirar filtro VLAN de la CPU interna (iphost 1)
    `no vlan-filter iphost 1 pri 0 vlan ${params.serviceVlan}`,
    // 2. Desvincular iphost 1 del switch virtual
    'no switchport-bind switch_0/1 iphost 1',
  ];

  // 3. Mapear puertos físicos Ethernet directamente a la VLAN de Internet
  for (const p of ethPorts) {
    commands.push(`vlan port eth_0/${p} mode tag vlan ${params.serviceVlan}`);
  }

  commands.push('exit', 'exit', 'write');
  return commands;
}

/**
 * Genera el script de transición en caliente de Bridge a Router.
 * Solo modifica el sub-modo pon-onu-mng sin destruir el registro físico ni tocar transporte.
 */
export function generateSwitchToRouterScript(params: ModeTransitionParams): string[] {
  const onuInterface = toOnuInterfaceName(params.ponInterface, params.onuId);
  const ethPortCount = params.ethPorts && params.ethPorts > 0 ? params.ethPorts : 4;
  const ethPorts = Array.from({ length: ethPortCount }, (_, i) => i + 1);

  const commands: string[] = [
    'configure terminal',
    `pon-onu-mng ${onuInterface}`,
  ];

  // 1. Retirar el mapeo VLAN directo de los puertos físicos
  for (const p of ethPorts) {
    commands.push(`no vlan port eth_0/${p}`);
  }

  // 2. Asociar iphost 1 al switch virtual y configurar filtro VLAN
  commands.push(
    'switchport-bind switch_0/1 iphost 1',
    'vlan-filter-mode iphost 1 tag-filter vlan-filter untag-filter discard',
    `vlan-filter iphost 1 pri 0 vlan ${params.serviceVlan}`,
  );

  commands.push('exit', 'exit', 'write');
  return commands;
}
