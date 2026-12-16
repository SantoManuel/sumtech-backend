import * as dotenv from 'dotenv';
dotenv.config();

import { NestFactory } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AppModule } from '../../app.module';
import { TenantIteratorService } from '../../common/tenancy/tenant-iterator.service';
import { VpnTunnelEntity } from '../../modules/platform/entities/vpn-tunnel.entity';

/**
 * Audita y desbloquea la generación de script para el túnel legacy de
 * Nodo_Tabara_Abajo (ver fix_tabara_abajo_allowed_ips.ts y el script de
 * agente fix-tabara-abajo-agent-state.js en sumtech-wg-agent).
 *
 * `protectedReason` bloquea "Script"/"Rotar credenciales" en la UI a
 * propósito: la migración de diciembre no podía garantizar que el agente
 * conservara las allowed-ips extra (gestión de OLT, portal de suspensión)
 * al reconciliar. Esto ya se confirmó manualmente (2026-12-16):
 *   - `wg show wg0` en el host real tiene exactamente las mismas allowed-ips
 *     que esta fila en Postgres (10.254.2.2/32,10.15.152.0/22,10.46.0.0/16).
 *   - El agente ya tiene el id real en su `tunnels.json` (antes no lo tenía
 *     en absoluto, causa de los 503 "Túnel no encontrado").
 *   - `apply()`/`verify()` reconcilian correctamente, estado CONNECTED.
 * Con eso confirmado, ya no hace falta seguir bloqueando la generación de
 * script para ESTE túnel puntual -- los demás túneles protegidos (p. ej.
 * Azua-Centro WIREGUARD, Rancho Arriba_) NO se tocan acá: cada uno necesita
 * su propia auditoría antes de desbloquearse.
 *
 * Uso: npm run clear:tabara-abajo-protected-reason
 */
const TUNNEL_ID = '88895d85-809b-4ed8-ac3b-abf9338fe5f7';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const iterator = app.get(TenantIteratorService);
    const tunnelRepo = app.get<Repository<VpnTunnelEntity>>(getRepositoryToken(VpnTunnelEntity, 'platform'));

    await iterator.runForEachActiveTenant('clear-tabara-abajo-protected-reason', async (tenant) => {
      if (tenant.slug !== 'sumtech') return;

      const result = await tunnelRepo.update({ id: TUNNEL_ID, tenantId: tenant.id }, { protectedReason: null });
      console.log(JSON.stringify({ affected: result.affected ?? 0, id: TUNNEL_ID }));
    });
  } finally {
    process.exit(0);
  }
}

main().catch((err) => {
  console.error('ERROR:', err.message || err);
  process.exit(1);
});
