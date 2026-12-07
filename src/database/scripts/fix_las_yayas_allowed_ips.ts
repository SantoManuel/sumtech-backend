import * as dotenv from 'dotenv';
dotenv.config();

import { NestFactory } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AppModule } from '../../app.module';
import { TenantIteratorService } from '../../common/tenancy/tenant-iterator.service';
import { VpnTunnelEntity } from '../../modules/platform/entities/vpn-tunnel.entity';
import { VpnTunnelsService } from '../../modules/network/vpn/vpn-tunnels.service';

/**
 * El puente TR-069 de Las Yayas (ONU -> dst-nat -> masquerade -> wg-34ebb9f1)
 * nunca llegaba a GenieACS porque el peer del hub solo tenía su /32
 * (10.254.1.10/32); sin la subred 10.46.69.0/24 en allowedIps, el agente
 * descarta en silencio los paquetes enmascarados antes de que lleguen a
 * iptables. Mismo patrón que [[fix_tabara_abajo_allowed_ips]].
 *
 * Uso: npm run fix:las-yayas-allowed-ips
 */
const TUNNEL_ID = '34ebb9f1-ad85-4d38-8a6a-6f34c317cddc';
const REAL_ALLOWED_IPS = '10.254.1.10/32,10.46.69.0/24';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const iterator = app.get(TenantIteratorService);
    const vpnTunnels = app.get(VpnTunnelsService);
    const tunnelRepo = app.get<Repository<VpnTunnelEntity>>(getRepositoryToken(VpnTunnelEntity, 'platform'));

    await iterator.runForEachActiveTenant('fix-las-yayas-allowed-ips', async (tenant) => {
      if (tenant.slug !== 'sumtech') return;

      console.log(`Fijando allowedIps reales en el túnel de Las Yayas (${TUNNEL_ID})...`);
      await tunnelRepo.update({ id: TUNNEL_ID, tenantId: tenant.id }, { allowedIps: REAL_ALLOWED_IPS });

      console.log('Aplicando (push al sumtech-wg-agent)...');
      const result = await vpnTunnels.apply(TUNNEL_ID);
      console.log('Resultado:', JSON.stringify(result, null, 2));
    });
  } finally {
    process.exit(0);
  }
}

main().catch((err) => {
  console.error('ERROR:', err.message || err);
  process.exit(1);
});
