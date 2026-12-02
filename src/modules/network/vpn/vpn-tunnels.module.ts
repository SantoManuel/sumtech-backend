import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { TenantTypeOrmModule } from '../../../common/tenancy/tenant-typeorm.module';
import { VpnTunnelEntity } from '../../platform/entities/vpn-tunnel.entity';
import { NetworkNodeEntity } from '../entities/network-node.entity';
import { OltEntity } from '../../olt/entities/olt.entity';
import { NetworkConnectivityModule } from '../../network-connectivity/network-connectivity.module';
import { VpnTunnelsController } from './vpn-tunnels.controller';
import { VpnTunnelsService } from './vpn-tunnels.service';
import { VpnAgentClient } from './vpn-agent.client';
import { VpnTunnelsMonitor } from './vpn-tunnels.monitor';

@Module({
  imports: [TypeOrmModule.forFeature([VpnTunnelEntity], 'platform'), TenantTypeOrmModule.forFeature([NetworkNodeEntity, OltEntity]), NetworkConnectivityModule, JwtModule.register({})],
  controllers: [VpnTunnelsController], providers: [VpnTunnelsService, VpnAgentClient, VpnTunnelsMonitor],
})
export class VpnTunnelsModule {}
