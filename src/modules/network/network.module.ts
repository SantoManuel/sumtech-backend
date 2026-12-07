import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TenantTypeOrmModule } from '../../common/tenancy/tenant-typeorm.module';
import { JwtModule } from '@nestjs/jwt';
import { NodePortalRegistryEntity } from '../platform/entities/node-portal-registry.entity';
import { VpnTunnelEntity } from '../platform/entities/vpn-tunnel.entity';
import { ZonesService } from './zones.service';
import { ZonesController } from './zones.controller';
import { NetworkNodesService } from './network-nodes.service';
import { NetworkNodesExportService } from './services/network-nodes-export.service';
import { NetworkNodesController } from './network-nodes.controller';
import { NetworkProvisioningService } from './network-provisioning.service';
import { NetworkProvisioningPortRegistry } from './network-provisioning-port.registry';
import { ManualProvisioningAdapter } from './manual-provisioning.adapter';
import { RouterOsProvisioningAdapter } from './routeros-provisioning.adapter';
import { NetworkAccessController } from './network-access.controller';
import { NetworkAuditLogController } from './network-audit-log.controller';
import { NetworkContractCreatedListener } from './listeners/contract-created.listener';
import { NetworkContractStatusListener } from './listeners/contract-status.listener';
import { NetworkContractPlanChangedListener } from './listeners/contract-plan-changed.listener';
import { NetworkPlanSpeedChangedListener } from './listeners/plan-speed-changed.listener';
import { RouterOsShadowSyncService } from './routeros-shadow-sync.service';
import { routerOsClientFactoryProvider, routerOsBinaryClientFactoryProvider } from './routeros/routeros-client-factory';
import { RouterOsClientResolverService } from './services/routeros-client-resolver.service';
import { ZoneEntity } from './entities/zone.entity';
import { NetworkNodeEntity } from './entities/network-node.entity';
import { NetworkNodeVlanEntity } from './entities/network-node-vlan.entity';
import { NetworkAccessEntity } from './entities/network-access.entity';
import { VlanEntity } from '../olt/entities/vlan.entity';
import { ProvisioningAuditLogEntity } from './entities/provisioning-audit-log.entity';
import { DeviceLogEntity } from './entities/device-log.entity';
import { WireguardPeerEntity } from './entities/wireguard-peer.entity';
import { ContractEntity } from '../clients/entities/contract.entity';
import { PlanEntity } from '../plans/entities/plan.entity';
import { PppManagementService } from './services/ppp-management.service';
import { NetworkNodeInfrastructureService } from './services/network-node-infrastructure.service';
import { NetworkAccessManagementController } from './network-access-management.controller';
import { UsersModule } from '../users/users.module';
import { NetworkConnectivityModule } from '../network-connectivity/network-connectivity.module';
import { OltModule } from '../olt/olt.module';
import { GenieAcsModule } from '../genieacs/genieacs.module';
import { OltNativeProvisioningAdapter } from './olt-native-provisioning.adapter';
import { DhcpProvisioningAdapter } from './dhcp-provisioning.adapter';
import { SuspensionPortalManagerService } from './services/suspension-portal-manager.service';
import { NapBoxEntity } from './entities/nap-box.entity';
import { NapPortEntity } from './entities/nap-port.entity';
import { OnuEntity } from '../olt/entities/onu.entity';
import { NapManagementService } from './services/nap-management.service';
import { NapController } from './nap.controller';
import { GisController } from './gis.controller';
import { InterfaceTrafficController } from './interface-traffic.controller';
import { InterfaceTrafficService } from './services/interface-traffic.service';
import { GisTopologyService } from './services/gis-topology.service';
import { OltEntity } from '../olt/entities/olt.entity';
import { AddressEntity } from '../clients/entities/address.entity';

import { BullModule } from '@nestjs/bullmq';
import { NETWORK_OPS_QUEUE } from './network-ops.constants';
import { ServiceControlService } from './service-control.service';
import { NetworkOpsProcessor } from './network-ops.processor';
import { PendingOperationsController } from './pending-operations.controller';

@Module({
  imports: [
    TenantTypeOrmModule.forFeature([
      ZoneEntity,
      NetworkNodeEntity,
      NetworkNodeVlanEntity,
      NetworkAccessEntity,
      ProvisioningAuditLogEntity,
      DeviceLogEntity,
      WireguardPeerEntity,
      ContractEntity,
      PlanEntity,
      VlanEntity,
      NapBoxEntity,
      NapPortEntity,
      OnuEntity,
      OltEntity,
      AddressEntity,
    ]),
    TypeOrmModule.forFeature([NodePortalRegistryEntity, VpnTunnelEntity], 'platform'),
    BullModule.registerQueue({ name: NETWORK_OPS_QUEUE }),
    NetworkConnectivityModule,
    UsersModule,
    JwtModule.register({}),
    OltModule,
    GenieAcsModule,
  ],
  controllers: [
    ZonesController,
    NetworkNodesController,
    NetworkAccessController,
    NetworkAccessManagementController,
    NetworkAuditLogController,
    PendingOperationsController,
    NapController,
    GisController,
    InterfaceTrafficController,
  ],
  providers: [
    ZonesService,
    NetworkNodesService,
    NetworkNodesExportService,
    NetworkProvisioningService,
    ServiceControlService,
    NetworkOpsProcessor,
    ManualProvisioningAdapter,
    RouterOsProvisioningAdapter,
    OltNativeProvisioningAdapter,
    DhcpProvisioningAdapter,
    NetworkProvisioningPortRegistry,
    routerOsClientFactoryProvider,
    routerOsBinaryClientFactoryProvider,
    RouterOsClientResolverService,
    NetworkContractCreatedListener,
    NetworkContractStatusListener,
    NetworkContractPlanChangedListener,
    NetworkPlanSpeedChangedListener,
    RouterOsShadowSyncService,
    PppManagementService,
    NetworkNodeInfrastructureService,
    SuspensionPortalManagerService,
    NapManagementService,
    GisTopologyService,
    InterfaceTrafficService,
  ],
  exports: [
    ZonesService,
    NetworkNodesService,
    NetworkProvisioningService,
    ServiceControlService,
    NetworkProvisioningPortRegistry,
    RouterOsShadowSyncService,
    PppManagementService,
    NetworkNodeInfrastructureService,
    SuspensionPortalManagerService,
    NapManagementService,
    GisTopologyService,
    InterfaceTrafficService,
    RouterOsClientResolverService,
  ],
})
export class NetworkModule {}
