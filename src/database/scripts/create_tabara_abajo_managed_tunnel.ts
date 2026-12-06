import * as dotenv from 'dotenv';
dotenv.config();

import { NestFactory } from '@nestjs/core';
import { VpnTunnelsService } from '../../modules/network/vpn/vpn-tunnels.service';
import { TenantIteratorService } from '../../common/tenancy/tenant-iterator.service';
import { AppModule } from '../../app.module';

/**
 * Crea un túnel WireGuard NUEVO Y LIMPIO para Nodo_Tabara_Abajo a través del
 * mismo servicio que usa la API real (POST /network/vpn-tunnels), replicando
 * exactamente "Crear túnel" desde /dashboard/red/tuneles -- NO toca la
 * interfaz "wg-sumtech" ni el peer viejo del nodo (otra llave, otra IP del
 * pool, otra interfaz en el router). Es el paso 1 de la consolidación: en
 * vez de preservar las rutas anchas del túnel viejo, se crea un túnel
 * administrado aparte -- el acceso a la OLT (OLT_Tabara_Abajo,
 * VIA_MIKROTIK, nat_port 2323) se resuelve solo, vía el mismo mecanismo de
 * reenvío de puertos que ya usa Azua-Centro.
 *
 * Uso: npm run create:tabara-abajo-tunnel
 */
const NODE_ID = 'f522aafc-4afb-4cab-8458-ccaf36572077';
const NODE_NAME = 'Nodo_Tabara_Abajo';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const iterator = app.get(TenantIteratorService);
    const vpnTunnels = app.get(VpnTunnelsService);

    await iterator.runForEachActiveTenant('create-tabara-abajo-managed-tunnel', async (tenant) => {
      if (tenant.slug !== 'sumtech') return;

      console.log(`Creando túnel WireGuard administrado para ${NODE_NAME} (tenant ${tenant.slug})...`);
      const created = await vpnTunnels.create({ name: `${NODE_NAME} · WIREGUARD`, type: 'WIREGUARD', nodeId: NODE_ID });
      console.log('Túnel creado y preparado en el agente:', JSON.stringify(created, null, 2));

      const script = await vpnTunnels.script(created.id);
      console.log(`\n--- Script RouterOS (${script.filename}) ---\n`);
      console.log(script.script);
      console.log('--- fin del script ---\n');
    });
  } finally {
    process.exit(0);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
