import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { TenantIteratorService } from '../../../common/tenancy/tenant-iterator.service';
import { VpnTunnelsService } from './vpn-tunnels.service';

@Injectable()
export class VpnTunnelsMonitor {
  private running = false;
  constructor(private readonly iterator: TenantIteratorService, private readonly service: VpnTunnelsService) {}
  @Cron(CronExpression.EVERY_MINUTE)
  async reconcile() {
    if (this.running || !(process.env.VPN_AGENT_URL || process.env.WIREGUARD_AGENT_URL)) return;
    this.running = true;
    try { await this.iterator.runForEachActiveTenant('vpn-tunnels', () => this.service.reconcileTenant(), true); }
    finally { this.running = false; }
  }
}
