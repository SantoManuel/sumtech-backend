import { registerAs } from '@nestjs/config';
import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import { DataSource, DataSourceOptions } from 'typeorm';

// Entidades del Dominio
import { UserEntity } from '../modules/users/entities/user.entity';
import { RoleEntity } from '../modules/users/entities/role.entity';
import { AuditLogEntity } from '../modules/users/entities/audit-log.entity';
import { StaffNotificationEntity } from '../modules/notifications/entities/staff-notification.entity';
import { RefreshTokenEntity } from '../modules/auth/entities/refresh-token.entity';
import { EmployeeEntity } from '../modules/employees/entities/employee.entity';
import { BranchEntity } from '../modules/branches/entities/branch.entity';
import { CashStationEntity } from '../modules/pos/entities/cash-station.entity';
import { PlanEntity } from '../modules/plans/entities/plan.entity';
import { ServiceFeeEntity } from '../modules/plans/entities/service-fee.entity';
import { ClientEntity } from '../modules/clients/entities/client.entity';
import { AddressEntity } from '../modules/clients/entities/address.entity';
import { AddressGpsRequestEntity } from '../modules/clients/entities/address-gps-request.entity';
import { ContractEntity } from '../modules/clients/entities/contract.entity';
import { ProductEntity } from '../modules/inventory/entities/product.entity';
import { SerialNumberEntity } from '../modules/inventory/entities/serial-number.entity';
import { StockMovementEntity } from '../modules/inventory/entities/stock-movement.entity';
import { WarehouseEntity } from '../modules/inventory/entities/warehouse.entity';
import { WarehouseStockEntity } from '../modules/inventory/entities/warehouse-stock.entity';
import { EquipmentMovementEntity } from '../modules/inventory/entities/equipment-movement.entity';
import { StockItemEntity } from '../modules/inventory/entities/stock-item.entity';
import { CategoryEntity } from '../modules/inventory/entities/category.entity';
import { SupplierEntity } from '../modules/inventory/entities/supplier.entity';
import { DispatchEntity } from '../modules/inventory/entities/dispatch.entity';
import { DispatchLineEntity } from '../modules/inventory/entities/dispatch-line.entity';
import { CashRegisterEntity } from '../modules/pos/entities/cash-register.entity';
import { SaleEntity } from '../modules/pos/entities/sale.entity';
import { SaleDetailEntity } from '../modules/pos/entities/sale-detail.entity';
import { InvoiceEntity } from '../modules/invoicing/entities/invoice.entity';
import { EcfSequenceEntity } from '../modules/invoicing/entities/ecf-sequence.entity';
import { DgiiReceivedInvoice } from '../modules/invoicing/entities/dgii-received-invoice.entity';
import { DgiiCertificationRun } from '../modules/invoicing/dgii/entities/dgii-certification-run.entity';
import { BillingSettingsEntity } from '../modules/billing/entities/billing-settings.entity';
import { SuspensionHistoryEntity } from '../modules/billing/entities/suspension-history.entity';
import { SlaPolicyEntity } from '../modules/tickets/entities/sla-policy.entity';
import { TicketEntity } from '../modules/tickets/entities/ticket.entity';
import { TicketHistoryEntity } from '../modules/tickets/entities/ticket-history.entity';
import { TicketRepairEntity } from '../modules/tickets/entities/ticket-repair.entity';
import { DailyClosureEntity } from '../modules/daily-closures/entities/daily-closure.entity';
import { DailyClosureExpenseEntity } from '../modules/daily-closures/entities/daily-closure-expense.entity';
import { ScheduleEventEntity } from '../modules/tickets/entities/schedule-event.entity';
import { OpportunityEntity } from '../modules/crm/entities/opportunity.entity';
import { InteractionEntity } from '../modules/crm/entities/interaction.entity';
import { SubscriptionStatusEntity } from '../modules/crm/entities/subscription-status.entity';
import { NextActionEntity } from '../modules/crm/entities/next-action.entity';
import { LossReasonEntity } from '../modules/crm/entities/loss-reason.entity';
import { RoundRobinCursorEntity } from '../modules/crm/entities/round-robin-cursor.entity';
import { OpportunityStateHistoryEntity } from '../modules/crm/entities/opportunity-state-history.entity';
import { SlaPolicyEntity as CrmSlaPolicyEntity } from '../modules/crm/entities/sla-policy.entity';
import { SatisfactionSurveyEntity } from '../modules/crm/entities/satisfaction-survey.entity';
import { DepositProofEntity } from '../modules/portal/entities/deposit-proof.entity';
import { PlanChangeRequestEntity } from '../modules/portal/entities/plan-change-request.entity';
import { ClientNotificationEntity } from '../modules/portal/entities/client-notification.entity';
import { NotificationTemplateEntity } from '../modules/portal/entities/notification-template.entity';
import { CountryEntity } from '../modules/geography/entities/country.entity';
import { ProvinceEntity } from '../modules/geography/entities/province.entity';
import { MunicipalityEntity } from '../modules/geography/entities/municipality.entity';
import { SectorEntity } from '../modules/geography/entities/sector.entity';
import { ZoneEntity } from '../modules/network/entities/zone.entity';
import { NetworkNodeEntity } from '../modules/network/entities/network-node.entity';
import { NetworkNodeVlanEntity } from '../modules/network/entities/network-node-vlan.entity';
import { NetworkAccessEntity } from '../modules/network/entities/network-access.entity';
import { ProvisioningAuditLogEntity } from '../modules/network/entities/provisioning-audit-log.entity';
import { DeviceLogEntity } from '../modules/network/entities/device-log.entity';
import { WireguardPeerEntity } from '../modules/network/entities/wireguard-peer.entity';
import { GenieAcsDeviceEntity } from '../modules/genieacs/entities/genieacs-device.entity';
import { GenieAcsAuditLogEntity } from '../modules/genieacs/entities/genieacs-audit-log.entity';
import { CpeVendorParameterEntity } from '../modules/genieacs/entities/cpe-vendor-parameter.entity';
import { CpeFirmwareEntity } from '../modules/genieacs/entities/cpe-firmware.entity';
import { ContractSignatureEntity } from '../modules/contract-signatures/entities/contract-signature.entity';
import { CompanyProfileEntity } from '../modules/company/entities/company-profile.entity';
import { MailSettingsEntity } from '../modules/mail/entities/mail-settings.entity';
import { ClientImportBatchEntity } from '../modules/clients/entities/client-import-batch.entity';
import { ClientImportRowErrorEntity } from '../modules/clients/entities/client-import-row-error.entity';
import { ClientLegacyBillingSnapshotEntity } from '../modules/clients/entities/client-legacy-billing-snapshot.entity';

// OLT & ONU
import { OltEntity } from '../modules/olt/entities/olt.entity';
import { OltInterfaceEntity } from '../modules/olt/entities/olt-interface.entity';
import { OltInterfaceVlanEntity } from '../modules/olt/entities/olt-interface-vlan.entity';
import { OltSpeedProfileEntity } from '../modules/olt/entities/olt-speed-profile.entity';
import { OltRolePermissionEntity } from '../modules/olt/entities/olt-role-permission.entity';
import { OnuEntity } from '../modules/olt/entities/onu.entity';
import { OnuTypeEntity } from '../modules/olt/entities/onu-type.entity';
import { OnuWanOperationEntity } from '../modules/olt/entities/onu-wan-operation.entity';
import { OnuTr069OperationEntity } from '../modules/olt/entities/onu-tr069-operation.entity';
import { OnuServiceConfigEntity } from '../modules/olt/entities/onu-service-config.entity';
import { OltPartialOperationEntity } from '../modules/olt/entities/olt-partial-operation.entity';
import { Tr069NetworkEntity } from '../modules/olt/entities/tr069-network.entity';
import { VlanEntity } from '../modules/olt/entities/vlan.entity';
import { OltMetricEntity } from '../modules/olt/entities/olt-metric.entity';
import { OnuOpticalHistoryEntity } from '../modules/olt/entities/onu-optical-history.entity';
import { NapBoxEntity } from '../modules/network/entities/nap-box.entity';
import { NapPortEntity } from '../modules/network/entities/nap-port.entity';
import { OnuAcsBatchEntity } from '../modules/olt/entities/onu-acs-batch.entity';

export const entities = [
  // geo
  CountryEntity,
  ProvinceEntity,
  MunicipalityEntity,
  SectorEntity,
  // net
  ZoneEntity,
  NetworkNodeEntity,
  NetworkNodeVlanEntity,
  NetworkAccessEntity,
  ProvisioningAuditLogEntity,
  // sec
  UserEntity,
  RoleEntity,
  AuditLogEntity,
  StaffNotificationEntity,
  RefreshTokenEntity,
  EmployeeEntity,
  CompanyProfileEntity,
  MailSettingsEntity,
  BranchEntity,
  // com
  PlanEntity,
  ServiceFeeEntity,
  ClientEntity,
  AddressEntity,
  AddressGpsRequestEntity,
  ContractEntity,
  ContractSignatureEntity,
  PlanChangeRequestEntity,
  ClientNotificationEntity,
  NotificationTemplateEntity,
  BillingSettingsEntity,
  SuspensionHistoryEntity,
  ClientImportBatchEntity,
  ClientImportRowErrorEntity,
  ClientLegacyBillingSnapshotEntity,
  // inv
  ProductEntity,
  SerialNumberEntity,
  StockMovementEntity,
  WarehouseEntity,
  WarehouseStockEntity,
  EquipmentMovementEntity,
  StockItemEntity,
  CategoryEntity,
  SupplierEntity,
  DispatchEntity,
  DispatchLineEntity,
  // pos
  CashStationEntity,
  CashRegisterEntity,
  SaleEntity,
  SaleDetailEntity,
  InvoiceEntity,
  EcfSequenceEntity,
  DgiiReceivedInvoice,
  DgiiCertificationRun,
  DepositProofEntity,
  // tickets
  SlaPolicyEntity,
  TicketEntity,
  TicketHistoryEntity,
  TicketRepairEntity,
  ScheduleEventEntity,
  DailyClosureEntity,
  DailyClosureExpenseEntity,
  // crm
  OpportunityEntity,
  InteractionEntity,
  SubscriptionStatusEntity,
  NextActionEntity,
  LossReasonEntity,
  RoundRobinCursorEntity,
  OpportunityStateHistoryEntity,
  CrmSlaPolicyEntity,
  SatisfactionSurveyEntity,
  // net
  GenieAcsDeviceEntity,
  GenieAcsAuditLogEntity,
  CpeVendorParameterEntity,
  CpeFirmwareEntity,
  DeviceLogEntity,
  WireguardPeerEntity,
  // olt & onu
  OltEntity,
  OltInterfaceEntity,
  OltInterfaceVlanEntity,
  OltSpeedProfileEntity,
  OltRolePermissionEntity,
  OnuEntity,
  OnuTypeEntity,
  OnuServiceConfigEntity,
  OnuWanOperationEntity,
  OnuTr069OperationEntity,
  OltPartialOperationEntity,
  Tr069NetworkEntity,
  VlanEntity,
  OltMetricEntity,
  OnuOpticalHistoryEntity,
  OnuAcsBatchEntity,
  // ODN (planta externa)
  NapBoxEntity,
  NapPortEntity,
];

export const databaseConfig = registerAs(
  'database',
  (): TypeOrmModuleOptions => ({
    type: 'postgres',
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    username: process.env.DB_USERNAME || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    database: process.env.DB_DATABASE || 'sumtech_erp',
    entities,
    synchronize: process.env.DB_SYNCHRONIZE === 'true',
    logging: process.env.DB_LOGGING === 'true',
  }),
);

const dataSourceOptions: DataSourceOptions = {
  type: 'postgres',
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  username: process.env.DB_USERNAME || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
  database: process.env.DB_DATABASE || 'sumtech_erp',
  entities,
  synchronize: false,
  migrations: [__dirname + '/../database/migrations/*{.ts,.js}'],
};

export const AppDataSource = new DataSource(dataSourceOptions);
