import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { TenantTypeOrmModule } from '../../../common/tenancy/tenant-typeorm.module';
import { VpnTunnelEntity } from '../../platform/entities/vpn-tunnel.entity';
import { NetworkNodeEntity } from '../entities/network-node.entity';
import { NetworkNodeVlanEntity } from '../entities/network-node-vlan.entity';
import { OltEntity } from '../../olt/entities/olt.entity';
import { Tr069NetworkEntity } from '../../olt/entities/tr069-network.entity';
import { OnuServiceConfigEntity } from '../../olt/entities/onu-service-config.entity';
import { NetworkConnectivityModule } from '../../network-connectivity/network-connectivity.module';
import { NetworkModule } from '../network.module';
import { VpnTunnelsController } from './vpn-tunnels.controller';
import { VpnTunnelsService } from './vpn-tunnels.service';
import { VpnAgentClient } from './vpn-agent.client';
import { VpnTunnelsMonitor } from './vpn-tunnels.monitor';
import { Tr069BridgeService } from './tr069-bridge.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([VpnTunnelEntity], 'platform'),
    TenantTypeOrmModule.forFeature([NetworkNodeEntity, OltEntity, NetworkNodeVlanEntity, Tr069NetworkEntity, OnuServiceConfigEntity]),
    NetworkConnectivityModule,
    NetworkModule,
    JwtModule.register({}),
  ],
  controllers: [VpnTunnelsController],
  providers: [VpnTunnelsService, VpnAgentClient, VpnTunnelsMonitor, Tr069BridgeService],
})
export class VpnTunnelsModule {}
