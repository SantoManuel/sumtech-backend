import * as dotenv from 'dotenv';
dotenv.config();

import { NestFactory } from '@nestjs/core';
import { VpnTunnelsService } from '../../modules/network/vpn/vpn-tunnels.service';
import { TenantIteratorService } from '../../common/tenancy/tenant-iterator.service';
import { AppModule } from '../../app.module';

/**
 * Aplica (por SSH, vía el acceso wireguard viejo que todavía funciona --
 * ver canApplyToRouter) el túnel WireGuard nuevo ya creado para
 * Nodo_Tabara_Abajo, y lo verifica. Ver
 * create_tabara_abajo_managed_tunnel.ts (paso anterior).
 *
 * Uso: npm run apply:tabara-abajo-tunnel
 */
const TUNNEL_ID = 'aeea6972-5e43-423f-8d65-cd32ad6c4329';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const iterator = app.get(TenantIteratorService);
    const vpnTunnels = app.get(VpnTunnelsService);

    await iterator.runForEachActiveTenant('apply-tabara-abajo-managed-tunnel', async (tenant) => {
      if (tenant.slug !== 'sumtech') return;

      console.log('Aplicando el túnel al router por SSH...');
      const applied = await vpnTunnels.applyToRouter(TUNNEL_ID);
      console.log('Resultado:', JSON.stringify(applied, null, 2));
    });
  } finally {
    process.exit(0);
  }
}

main().catch((err) => {
  console.error('ERROR:', err.message || err);
  process.exit(1);
});
