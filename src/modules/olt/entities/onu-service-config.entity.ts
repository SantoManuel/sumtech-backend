import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  OneToOne,
  ManyToOne,
  JoinColumn,
  UpdateDateColumn,
} from 'typeorm';
import { OnuEntity } from './onu.entity';
import { VlanEntity } from './vlan.entity';
import { Tr069NetworkEntity } from './tr069-network.entity';
import { OltSpeedProfileEntity } from './olt-speed-profile.entity';
import { OnuOmciWanProfile, WanApplyStatus, WanProvisioningMethod } from '../ports/onu-wan.types';

@Entity({ schema: 'net', name: 'onu_service_config' })
export class OnuServiceConfigEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'onu_id', type: 'uuid', unique: true })
  onuId: string;

  @OneToOne(() => OnuEntity, (onu) => onu.serviceConfig, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'onu_id' })
  onu: OnuEntity;

  @Column({ name: 'management_method', type: 'varchar', length: 20, default: 'TR069' })
  managementMethod: 'OMCI' | 'TR069';

  @Column({ name: 'wan_provisioning_method', type: 'varchar', length: 20, nullable: true })
  wanProvisioningMethod: WanProvisioningMethod | null;

  @Column({ name: 'wan_applied_method', type: 'varchar', length: 20, nullable: true })
  wanAppliedMethod: WanProvisioningMethod | null;

  @Column({ name: 'wan_desired_version', type: 'int', default: 0 })
  wanDesiredVersion: number;

  @Column({ name: 'wan_applied_version', type: 'int', default: 0 })
  wanAppliedVersion: number;

  @Column({ name: 'wan_apply_status', type: 'varchar', length: 30, default: 'NOT_CONFIGURED' })
  wanApplyStatus: WanApplyStatus;

  // Usuario PPPoE realmente aplicado (OMCI o TR-069), guardado sin importar
  // si viene de un contrato o fue introducido manualmente -- a diferencia del
  // access del contrato, esto sobrevive a una ONU sin contrato vinculado y a
  // que TR-069 no permite leer de vuelta las credenciales ya enviadas al CPE.
  // Null cuando el modo WAN vigente no es PPPOE. Ver OnuInternetStatusService.
  @Column({ name: 'wan_pppoe_username', type: 'varchar', length: 100, nullable: true })
  wanPppoeUsername: string | null;

  @Column({ name: 'wan_last_error', type: 'text', nullable: true })
  wanLastError: string | null;

  @Column({ name: 'wan_verified_at', type: 'timestamptz', nullable: true })
  wanVerifiedAt: Date | null;

  @Column({ name: 'omci_wan_profile', type: 'jsonb', nullable: true })
  omciWanProfile: OnuOmciWanProfile | null;

  @Column({ name: 'operation_mode', type: 'varchar', length: 20, default: 'ROUTER' })
  operationMode: 'BRIDGE' | 'ROUTER';

  // Nullable desde la migración 098: equipos detectedBy='OLT_IMPORT' (producción
  // real, cableados en la OLT por fuera de este sistema) pueden necesitar una
  // fila de servicio mínima (ver updateTr069AcsUrl) sin que Sumtech conozca
  // todavía su VLAN real -- todo lo que lee este campo ya lo trata como opcional.
  @Column({ name: 'service_vlan_id', type: 'uuid', nullable: true })
  serviceVlanId?: string;

  @ManyToOne(() => VlanEntity, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'service_vlan_id' })
  serviceVlan?: VlanEntity;

  @Column({ name: 'mgmt_vlan_id', type: 'uuid', nullable: true })
  mgmtVlanId?: string;

  @ManyToOne(() => VlanEntity, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'mgmt_vlan_id' })
  mgmtVlan?: VlanEntity;

  @Column({ name: 'tr069_vlan_id', type: 'uuid', nullable: true })
  tr069VlanId?: string;

  @ManyToOne(() => VlanEntity, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'tr069_vlan_id' })
  tr069Vlan?: VlanEntity;

  @Column({ name: 'tr069_network_id', type: 'uuid', nullable: true })
  tr069NetworkId?: string;

  @ManyToOne(() => Tr069NetworkEntity, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'tr069_network_id' })
  tr069Network?: Tr069NetworkEntity;

  // IP de gestión asignada MANUALMENTE por el operador (ver
  // OnuWebProxyService.createWebSession / resolveOnuIp) para abrir la GUI
  // web de la ONU sin depender de que haya contactado a GenieACS. Tiene
  // prioridad sobre la IP resuelta vía GenieACS. NO la toca ningún flujo de
  // aprovisionamiento WAN -- eso vive en wan_static_ip/wan_mode.
  @Column({ name: 'tr069_ip', type: 'varchar', length: 45, nullable: true })
  tr069Ip?: string;

  @Column({ name: 'ip_protocol', type: 'varchar', length: 20, default: 'IPV4' })
  ipProtocol: 'IPV4' | 'IPV6' | 'DUAL';

  @Column({ name: 'wan_mode', type: 'varchar', length: 20, default: 'PPPOE' })
  wanMode: 'STATIC' | 'DHCP' | 'PPPOE';

  @Column({ name: 'wan_static_ip', type: 'varchar', length: 45, nullable: true })
  wanStaticIp?: string;

  @Column({ name: 'wan_static_mask', type: 'varchar', length: 45, nullable: true })
  wanStaticMask?: string;

  @Column({ name: 'wan_static_gw', type: 'varchar', length: 45, nullable: true })
  wanStaticGw?: string;

  @Column({ name: 'wan_dns1', type: 'varchar', length: 45, nullable: true })
  wanDns1?: string;

  @Column({ name: 'wan_dns2', type: 'varchar', length: 45, nullable: true })
  wanDns2?: string;

  @Column({ name: 'pppoe_ipv6_prefix', type: 'varchar', length: 100, nullable: true })
  pppoeIpv6Prefix?: string;

  @Column({ name: 'pppoe_ipv6_address', type: 'varchar', length: 100, nullable: true })
  pppoeIpv6Address?: string;

  @Column({ name: 'wan_static_ipv6', type: 'varchar', length: 100, nullable: true })
  wanStaticIpv6?: string;

  @Column({ name: 'wan_static_ipv6_prefix_len', type: 'int', nullable: true })
  wanStaticIpv6PrefixLen?: number;

  @Column({ name: 'wan_static_ipv6_gw', type: 'varchar', length: 100, nullable: true })
  wanStaticIpv6Gw?: string;

  @Column({ name: 'wan_static_ipv6_dns1', type: 'varchar', length: 100, nullable: true })
  wanStaticIpv6Dns1?: string;

  @Column({ name: 'wan_static_ipv6_dns2', type: 'varchar', length: 100, nullable: true })
  wanStaticIpv6Dns2?: string;

  @Column({ name: 'pppoe_from_access', type: 'boolean', default: true })
  pppoeFromAccess: boolean;

  @Column({ name: 'speed_profile_id', type: 'uuid', nullable: true })
  speedProfileId?: string;

  @ManyToOne(() => OltSpeedProfileEntity, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'speed_profile_id' })
  speedProfile?: OltSpeedProfileEntity;

  @Column({ name: 'desired_version', type: 'int', default: 1 })
  desiredVersion: number;

  @Column({ name: 'applied_version', type: 'int', default: 0 })
  appliedVersion: number;

  @Column({ name: 'apply_status', type: 'varchar', length: 30, default: 'PENDING' })
  applyStatus: 'APPLIED' | 'PENDING' | 'ERROR';

  @Column({ name: 'last_apply_error', type: 'text', nullable: true })
  lastApplyError?: string;

  /**
   * Estado del push a GenieACS (CpeConfiguratorService.configureCpe), NO del
   * lado OLT -- "apply_status" (arriba) se pone en APPLIED sin importar si
   * GenieACS confirmó algo. Ver OnuCpeSyncReconciliationService, que reintenta
   * automáticamente mientras esto no sea 'APPLIED'.
   */
  @Column({ name: 'cpe_config_status', type: 'varchar', length: 20, default: 'PENDING' })
  cpeConfigStatus: 'PENDING' | 'APPLIED' | 'ERROR';

  @Column({ name: 'last_cpe_config_error', type: 'text', nullable: true })
  lastCpeConfigError?: string | null;

  @Column({ name: 'cpe_config_synced_at', type: 'timestamp with time zone', nullable: true })
  cpeConfigSyncedAt?: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp with time zone' })
  updatedAt: Date;
}
