import * as dotenv from 'dotenv';
dotenv.config();

import { NestFactory } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AppModule } from '../../app.module';
import { TenantIteratorService } from '../../common/tenancy/tenant-iterator.service';
import { VpnTunnelEntity } from '../../modules/platform/entities/vpn-tunnel.entity';

/**
 * Audita y desbloquea la generación de script/reconciliación de firewall
 * para el túnel legacy de Azua-Centro WIREGUARD (ver clear_tabara_abajo_protected_reason.ts,
 * el caso gemelo ya resuelto -- ese comentario ya mencionaba a este túnel
 * como pendiente).
 *
 * `protectedReason` bloquea "Script"/"Rotar credenciales" en la UI, Y ADEMÁS
 * excluye a este túnel de la excepción de firewall que permite llegar al
 * puerto 7547 (GenieACS) desde el hub -- ver sumtech-wg-agent/src/vpn.ts,
 * firewallRules(): el loop que agrega `-A SUMTECH-VPN -i wg0 -s <ip>/32 -p tcp
 * --dport 7547 -j ACCEPT` filtra explícitamente `!t.protectedReason`. Por eso
 * "Asegurar puente TR-069" aplicaba las reglas NAT del router y reportaba
 * éxito, pero el hub nunca abría el puerto 7547 para este túnel -- confirmado
 * en vivo (2026-12-22/23): conexión TCP del nodo hacia el ACS quedaba en
 * `syn-sent` para siempre, sin respuesta, porque la cadena SUMTECH-VPN del
 * hub no tenía ninguna regla ACCEPT para 172.16.100.5 en el puerto 7547
 * (confirmado con `iptables -L SUMTECH-VPN -n -v --line-numbers`).
 *
 * Auditoría completada (2026-12-23), mismos 3 criterios que Tabara_Abajo:
 *   1. `wg show wg0 dump` en el host real: el peer de este túnel tiene
 *      exactamente `172.16.100.5/32,192.168.44.0/24` en sus allowed-ips --
 *      coincide con lo que la ERP ya reportaba como "Permitido"/"Confirmado"
 *      (allowedIpsIncludesBridge + getPeerStatus contra el agente).
 *   2. El agente ya tiene el id real de este túnel en su `tunnels.json`
 *      (confirmado indirectamente: `firewallRules()` ya generaba las reglas
 *      de puertos de gestión 80/22/2324/2323 para 172.16.100.5 -- eso solo
 *      pasa si el agente tiene el registro completo de este túnel).
 *   3. El túnel está verificado/conectado (ficha del MikroTik en etapa 4,
 *      "Activado -- administra el MikroTik"; Túnel VPN/API RouterOS/Consola
 *      SSH todos "Verificado").
 * Con eso confirmado, ya no hace falta seguir bloqueando este túnel --
 * Rancho Arriba_ NO se toca acá, tiene un bug de conectividad real
 * independiente (ver memoria de proyecto) y necesita su propia decisión
 * antes de auditarse.
 *
 * Uso: npm run clear:azua-centro-protected-reason
 */
const TUNNEL_ID = 'b3fc07da-30ee-599d-9829-557c853e6838';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const iterator = app.get(TenantIteratorService);
    const tunnelRepo = app.get<Repository<VpnTunnelEntity>>(getRepositoryToken(VpnTunnelEntity, 'platform'));

    await iterator.runForEachActiveTenant('clear-azua-centro-protected-reason', async (tenant) => {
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
