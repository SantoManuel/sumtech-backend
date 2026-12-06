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
 * Corrige el incidente de Nodo_Tabara_Abajo: fija las allowed-ips reales del
 * túnel legacy (migrado en migrate_legacy_wireguard_tunnels.ts) y lo vuelve a
 * activar como túnel de administración, ahora que VpnTunnelsService.apply()
 * sí manda `allowedIps` al agente -- así cualquier "Verificar" futuro (de
 * este u otro túnel) preserva sus rutas en vez de borrarlas. Desactiva el
 * túnel nuevo (aeea6972, 10.254.1.6) primero: todavía no se aplicó al router
 * físico, así que desactivarlo no interrumpe nada real.
 *
 * Uso: npm run fix:tabara-abajo-allowed-ips
 */
const LEGACY_TUNNEL_ID = '88895d85-809b-4ed8-ac3b-abf9338fe5f7';
const NEW_TUNNEL_ID = 'aeea6972-5e43-423f-8d65-cd32ad6c4329';
const REAL_ALLOWED_IPS = '10.254.2.2/32,10.15.152.0/22,10.46.0.0/16';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const iterator = app.get(TenantIteratorService);
    const vpnTunnels = app.get(VpnTunnelsService);
    const tunnelRepo = app.get<Repository<VpnTunnelEntity>>(getRepositoryToken(VpnTunnelEntity, 'platform'));

    await iterator.runForEachActiveTenant('fix-tabara-abajo-allowed-ips', async (tenant) => {
      if (tenant.slug !== 'sumtech') return;

      console.log(`Fijando allowedIps reales en el túnel legacy (${LEGACY_TUNNEL_ID})...`);
      await tunnelRepo.update({ id: LEGACY_TUNNEL_ID, tenantId: tenant.id }, { allowedIps: REAL_ALLOWED_IPS });

      console.log(`Desactivando el túnel nuevo sin aplicar (${NEW_TUNNEL_ID})...`);
      await vpnTunnels.setEnabled(NEW_TUNNEL_ID, false);

      console.log(`Activando el túnel legacy corregido (${LEGACY_TUNNEL_ID})...`);
      const result = await vpnTunnels.setEnabled(LEGACY_TUNNEL_ID, true);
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
