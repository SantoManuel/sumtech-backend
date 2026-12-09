export type WanProvisioningMethod = 'OMCI' | 'TR069';
export type WanApplyStatus = 'NOT_CONFIGURED' | 'PENDING' | 'APPLYING' | 'QUEUED' | 'VERIFYING' | 'APPLIED' | 'ERROR' | 'UNKNOWN';

/** Effective command options. STANDARD is resolved automatically from the ONU and its service. */
export interface OnuOmciWanProfile {
  /** Absent on existing recipes: preserve WAN_IP without switching a live ONU implicitly. */
  commandStyle?: 'WAN_IP' | 'WAN_SERVICE';
  oltId: string;
  enabled: boolean;
  validation: 'STANDARD' | 'PILOT' | 'VALIDATED';
  serialNumber: string;
  oltFirmware: string;
  onuFirmware: string;
  vendorTypeName: string;
  vlanProfile?: string;
  ethUniPorts?: string;
  ssidPorts?: string;
  serviceVlan: number;
  wanIndex: number;
  hostId: number;
  auth?: 'pap' | 'chap' | 'auto';
  evidence: string;
}

export interface ConfigureOnuWanParams {
  onuInterface: string;
  serialNumber: string;
  profile: OnuOmciWanProfile;
  wanMode?: 'PPPOE' | 'DHCP' | 'STATIC';
  username?: string;
  password?: string;
  wanStaticIp?: string;
  wanStaticMask?: string;
  wanStaticGw?: string;
}

export interface OnuWanConfiguration {
  wanIndex: number;
  serialNumber?: string;
  vendorTypeName?: string;
  configState?: string;
  mode?: string;
  commandStyle?: 'WAN_IP' | 'WAN_SERVICE';
  service?: string;
  bindingService?: string;
  ethUniPorts?: string;
  ssidPorts?: string;
  natEnabled?: boolean;
  dhcpEnabled?: boolean;
  staticIp?: string;
  staticMask?: string;
  staticGw?: string;
  vlanMode?: string;
  serviceVlan?: number;
  hostBindings?: Array<{ wanIndex: number; hostId: number }>;
  username?: string;
  vlanProfile?: string;
  hostId?: number;
  /** Redacted evidence only; never return a password, even from running-config. */
  evidence: string;
}

export interface OnuWanApplyResult {
  status: 'APPLIED' | 'VERIFYING' | 'UNKNOWN';
  configuration?: OnuWanConfiguration;
  warning?: string;
}

/**
 * Estado real de la sesión PPPoE de la ONU en el MikroTik -- la única fuente
 * de verdad de si el cliente obtuvo IP de Internet, ya que la OLT (OMCI/TR-069)
 * no tiene visibilidad de la autenticación PPP. Ver GET /olt/onus/:id/internet-status.
 */
export interface OnuInternetStatus {
  isConnected: boolean;
  username?: string;
  ipAddress?: string;
  callerId?: string;
  uptime?: string;
  service?: string;
  nodeName?: string;
  /** true/false si encontramos el secret en el router; undefined si no se pudo determinar. */
  secretFound?: boolean;
  secretDisabled?: boolean;
  /** Por qué no hay nada que consultar (sin username conocido o sin nodo MikroTik asociado a la OLT). */
  reason?: string;
}
