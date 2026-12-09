import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { OnuTr069OperationEntity } from './entities/onu-tr069-operation.entity';
import { OnuTr069OperationsService, TR069_QUEUE } from './services/onu-tr069-operations.service';
import { OnuTr069Processor } from './services/onu-tr069.processor';
import { OltIoLockService } from './services/olt-io-lock.service';
import { TenantTypeOrmModule } from '../../common/tenancy/tenant-typeorm.module';
import { JwtModule } from '@nestjs/jwt';
import { UsersModule } from '../users/users.module';
import { NetworkConnectivityModule } from '../network-connectivity/network-connectivity.module';
import { GenieAcsModule } from '../genieacs/genieacs.module';
import { routerOsClientFactoryProvider, routerOsBinaryClientFactoryProvider } from '../network/routeros/routeros-client-factory';
import { RouterOsClientResolverService } from '../network/services/routeros-client-resolver.service';

import { OltEntity } from './entities/olt.entity';
import { OltRolePermissionEntity } from './entities/olt-role-permission.entity';
import { OltInterfaceEntity } from './entities/olt-interface.entity';
import { VlanEntity } from './entities/vlan.entity';
import { OltInterfaceVlanEntity } from './entities/olt-interface-vlan.entity';
import { OltSpeedProfileEntity } from './entities/olt-speed-profile.entity';
import { OnuTypeEntity } from './entities/onu-type.entity';
import { Tr069NetworkEntity } from './entities/tr069-network.entity';
import { OnuEntity } from './entities/onu.entity';
import { OnuServiceConfigEntity } from './entities/onu-service-config.entity';
import { OltPartialOperationEntity } from './entities/olt-partial-operation.entity';
import { OltMetricEntity } from './entities/olt-metric.entity';
import { OnuOpticalHistoryEntity } from './entities/onu-optical-history.entity';
import { NetworkNodeEntity } from '../network/entities/network-node.entity';
import { NetworkAccessEntity } from '../network/entities/network-access.entity';
import { NapPortEntity } from '../network/entities/nap-port.entity';
import { ContractEntity } from '../clients/entities/contract.entity';
import { CompanyProfileEntity } from '../company/entities/company-profile.entity';
import { PlanEntity } from '../plans/entities/plan.entity';

import { ZteC320Driver } from './drivers/zte-c320.driver';
import { HuaweiMa5800Driver } from './drivers/huawei-ma5800.driver';
import { HiosoDriver } from './drivers/hioso.driver';
import { HsgqDriver } from './drivers/hsgq.driver';
import { OltDriverRegistry } from './drivers/olt-driver.registry';

import { OltManagementService } from './services/olt-management.service';
import { OltCatalogsService } from './services/olt-catalogs.service';
import { OltConnectionResolverService } from './services/olt-connection-resolver.service';
import { OltNatManagerService } from './services/olt-nat-manager.service';
import { OnuWanOperationEntity } from './entities/onu-wan-operation.entity';
import { OnuWanProvisioningService } from './services/onu-wan-provisioning.service';
import { OnuInternetStatusService } from './services/onu-internet-status.service';
import { OnuManagementService } from './services/onu-management.service';
import { OnuAcsBatchEntity } from './entities/onu-acs-batch.entity';
import { OnuAcsBatchService, ONU_ACS_BATCH_QUEUE } from './services/onu-acs-batch.service';
import { OnuAcsBatchProcessor } from './services/onu-acs-batch.processor';
import { OnuAcsBatchRecoveryService } from './services/onu-acs-batch-recovery.service';
import { OnuCpeSyncReconciliationService } from './services/onu-cpe-sync-reconciliation.service';
import { OltPartialOperationService } from './services/olt-partial-operation.service';
import { OltMonitoringService } from './services/olt-monitoring.service';
import { OltExportService } from './services/olt-export.service';
import { OnuWebProxyService } from './services/onu-web-proxy.service';
import { CpeSessionStoreService } from './services/cpe-session-store.service';
import { OltPermissionGuard } from './guards/olt-permission.guard';
import { OltConsoleGateway } from './gateways/olt-console.gateway';
import { OltController } from './olt.controller';
import { OnuController } from './onu.controller';
import { OnuWebProxyController } from './controllers/onu-web-proxy.controller';
import { CpeProxyMiddleware } from './middlewares/cpe-proxy.middleware';
import { MiddlewareConsumer, NestModule } from '@nestjs/common';

@Module({
  imports: [
    BullModule.registerQueue({ name: TR069_QUEUE }, { name: ONU_ACS_BATCH_QUEUE }),
    TenantTypeOrmModule.forFeature([
      OltEntity,
      OnuAcsBatchEntity,
      OltRolePermissionEntity,
      OltInterfaceEntity,
      VlanEntity,
      OltInterfaceVlanEntity,
      OltSpeedProfileEntity,
      OnuTypeEntity,
      Tr069NetworkEntity,
      OnuEntity,
      OnuServiceConfigEntity,
      OnuWanOperationEntity,
      OnuTr069OperationEntity,
      OltPartialOperationEntity,
      OnuOpticalHistoryEntity,
      OltMetricEntity,
      NetworkNodeEntity,
      NetworkAccessEntity,
      NapPortEntity,
      ContractEntity,
      CompanyProfileEntity,
      PlanEntity,
    ]),
    NetworkConnectivityModule,
    GenieAcsModule,
    UsersModule,
    JwtModule.register({}),
  ],
  controllers: [OltController, OnuController, OnuWebProxyController],
  providers: [
    OnuTr069OperationsService,
    OnuTr069Processor,
    OltIoLockService,
    ZteC320Driver,
    HuaweiMa5800Driver,
    HiosoDriver,
    HsgqDriver,
    OltDriverRegistry,
    OltManagementService,
    OltCatalogsService,
    OltConnectionResolverService,
    OltNatManagerService,
    OnuManagementService,
    OnuAcsBatchService,
    OnuAcsBatchProcessor,
    OnuAcsBatchRecoveryService,
    OnuWanProvisioningService,
    OnuInternetStatusService,
    OnuCpeSyncReconciliationService,
    OltPartialOperationService,
    OltMonitoringService,
    OltExportService,
    OnuWebProxyService,
    CpeSessionStoreService,
    CpeProxyMiddleware,
    OltPermissionGuard,
    OltConsoleGateway,
    routerOsClientFactoryProvider,
    routerOsBinaryClientFactoryProvider,
    RouterOsClientResolverService,
  ],
  exports: [
    OltManagementService,
    OltCatalogsService,
    OltNatManagerService,
    OnuManagementService,
    OnuWanProvisioningService,
    OltPartialOperationService,
    OnuWebProxyService,
    CpeSessionStoreService,
    CpeProxyMiddleware,
    OltMonitoringService,
    OltDriverRegistry,
    ZteC320Driver,
  ],
})
export class OltModule {}

