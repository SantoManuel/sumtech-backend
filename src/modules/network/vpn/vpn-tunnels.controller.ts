import { Body, Controller, Delete, Get, Header, Param, ParseUUIDPipe, Post, Put, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '../../../common/guards/auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { SaasFeatureGuard } from '../../../common/guards/saas-feature.guard';
import { RequireFeature } from '../../../common/decorators/require-feature.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { Role } from '../../../common/enums/role.enum';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { VpnTunnelsService } from './vpn-tunnels.service';
import { Tr069BridgeService } from './tr069-bridge.service';
import { CreateVpnTunnelDto, VpnEnabledDto, Tr069BridgeDto } from './vpn-tunnel.dto';

@Controller('network/vpn-tunnels')
@UseGuards(AuthGuard, RolesGuard, SaasFeatureGuard)
@RequireFeature('MIKROTIK')
@Roles(Role.ADMIN, Role.GERENTE)
export class VpnTunnelsController {
  constructor(private readonly service: VpnTunnelsService, private readonly tr069Bridge: Tr069BridgeService) {}
  @Get() list() { return this.service.list(); }
  @Get('capabilities') capabilities() { return this.service.capabilities(); }
  @Post('import-existing') importExisting() { return this.service.importExisting(); }
  @Post() create(@Body() dto: CreateVpnTunnelDto, @CurrentUser('sub') actorId?: string) { return this.service.create(dto, actorId); }
  @Get(':id') detail(@Param('id', ParseUUIDPipe) id: string) { return this.service.detail(id); }
  @Post(':id/apply') apply(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') actorId?: string) { return this.service.apply(id, actorId); }
  @Post(':id/script') @Header('Cache-Control', 'no-store') script(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') actorId?: string) { return this.service.script(id, actorId); }
  @Post(':id/verify') verify(@Param('id', ParseUUIDPipe) id: string) { return this.service.verify(id); }
  @Post(':id/activate') activate(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') actorId?: string) { return this.service.activate(id, actorId); }
  @Post(':id/rotate') rotate(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') actorId?: string) { return this.service.rotate(id, actorId); }
  @Post(':id/apply-router') @Roles(Role.ADMIN) applyRouter(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') actorId?: string) { return this.service.applyToRouter(id, actorId); }
  @Put(':id/enabled') enabled(@Param('id', ParseUUIDPipe) id: string, @Body() dto: VpnEnabledDto, @CurrentUser('sub') actorId?: string) { return this.service.setEnabled(id, dto.enabled, actorId); }
  @Get(':id/tr069-bridge') tr069BridgeStatus(@Param('id', ParseUUIDPipe) id: string, @Query('nodeVlanId') nodeVlanId?: string) { return this.tr069Bridge.status(id, nodeVlanId); }
  @Post(':id/tr069-bridge') tr069BridgeEnsure(@Param('id', ParseUUIDPipe) id: string, @Body() dto: Tr069BridgeDto, @CurrentUser('sub') actorId?: string) { return this.tr069Bridge.ensure(id, actorId, dto.nodeVlanId); }
  @Delete(':id/tr069-bridge') tr069BridgeRemove(@Param('id', ParseUUIDPipe) id: string, @Query('nodeVlanId') nodeVlanId?: string, @CurrentUser('sub') actorId?: string) { return this.tr069Bridge.remove(id, actorId, nodeVlanId); }
}
