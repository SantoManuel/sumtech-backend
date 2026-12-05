import * as dotenv from 'dotenv';
dotenv.config();

import { NestFactory } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { AppModule } from '../../app.module';
import { TenantIteratorService } from '../../common/tenancy/tenant-iterator.service';
import { TenantContextService } from '../../common/tenancy/tenant-context.service';
import { VpnTunnelEntity } from '../../modules/platform/entities/vpn-tunnel.entity';

/**
 * Migra a `platform.vpn_tunnels` los nodos que tienen un WireGuard ya
 * funcionando por el camino viejo (ficha del nodo -> wireguardIp/
 * wireguardPublicKey/wireguardPrivateKeyEnc en net.network_nodes), nunca
 * registrado en el sistema moderno de Túneles VPN -- ver
 * Informe_Diagnostico_Tunel_Tabara_Abajo_Ausente_En_Tuneles_Y_NetTimeout.md.
 *
 * Paso 1 de la consolidación acordada con el usuario (2026-12-05): SOLO crea
 * la fila en la base de datos para que el túnel sea visible en
 * /dashboard/red/tuneles. Deliberadamente NO llama al agente VPN, NO
 * reaplica nada en el router, NO regenera llaves (reutiliza las que el nodo
 * ya tiene) -- el peer real en el servidor WireGuard ya tiene configuradas
 * rutas adicionales (red de gestión de OLT, portal de suspensión) que el
 * sistema moderno todavía no se confirmó que sepa conservar al reconciliar
 * (`apply()`/agente). La fila se crea DESHABILITADA (`enabled: false`) y con
 * `protectedReason` explícito para que ningún botón de la UI pueda disparar
 * una llamada al agente por accidente -- habilitar/aplicar es un paso humano
 * deliberado posterior, una vez confirmado el comportamiento del agente.
 *
 * Uso:
 *   npm run migrate:legacy-wireguard-tunnels -- [--dry-run]
 */

const KNOWN_SERVER_HOST = process.env.WIREGUARD_SERVER_ENDPOINT;
const KNOWN_SERVER_PORT = 51820;
const KNOWN_SERVER_PUBLIC_KEY = process.env.WIREGUARD_SERVER_PUBLIC_KEY;
// Ver wireguard-manager.service.ts (hubInternalIp) -- IP interna del hub que
// el netwatch de cada router ya usa para vigilar la salud del túnel.
const HUB_INTERNAL_IP = '10.254.0.1';
// Nombre literal que generateRouterOsScript() usa siempre para la interfaz
// WireGuard del lado del router -- no inventar uno nuevo, debe calzar con lo
// que el equipo ya tiene configurado de verdad.
const LEGACY_INTERFACE_NAME = 'wg-sumtech';

interface LegacyNodeRow {
  id: string;
  name: string;
  wireguard_ip: string;
  wireguard_public_key: string;
  wireguard_private_key_enc: string;
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');

  if (!KNOWN_SERVER_HOST || !KNOWN_SERVER_PUBLIC_KEY) {
    throw new Error(
      'Faltan WIREGUARD_SERVER_ENDPOINT / WIREGUARD_SERVER_PUBLIC_KEY en el entorno -- no se puede migrar sin esos datos.',
    );
  }

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });

  try {
    const iterator = app.get(TenantIteratorService);
    const tenantContext = app.get(TenantContextService);
    const vpnTunnelRepo = app.get<Repository<VpnTunnelEntity>>(getRepositoryToken(VpnTunnelEntity, 'platform'));

    let created = 0;
    let skipped = 0;

    await iterator.runForEachActiveTenant('migrate-legacy-wireguard-tunnels', async (tenant) => {
      const db = tenantContext.getDataSource();
      const candidates: LegacyNodeRow[] = await db.query(
        `SELECT id, name, wireguard_ip, wireguard_public_key, wireguard_private_key_enc
         FROM net.network_nodes
         WHERE connection_method = 'wireguard'
           AND wireguard_ip IS NOT NULL
           AND wireguard_public_key IS NOT NULL
           AND deleted_at IS NULL`,
      );

      for (const node of candidates) {
        const existingForNode = await vpnTunnelRepo.findOne({ where: { nodeId: node.id } });
        if (existingForNode) {
          console.log(`[omitido] ${tenant.slug}/${node.name}: ya tiene un túnel administrado (${existingForNode.id}).`);
          skipped++;
          continue;
        }
        const existingForIp = await vpnTunnelRepo.findOne({ where: { assignedIp: node.wireguard_ip } });
        if (existingForIp) {
          console.warn(`[omitido] ${tenant.slug}/${node.name}: la IP ${node.wireguard_ip} ya está asignada a otro túnel (${existingForIp.id}).`);
          skipped++;
          continue;
        }

        console.log(`[${dryRun ? 'dry-run' : 'migrando'}] ${tenant.slug}/${node.name} -> ${node.wireguard_ip}`);
        if (dryRun) {
          created++;
          continue;
        }

        await vpnTunnelRepo.save(
          vpnTunnelRepo.create({
            id: randomUUID(),
            tenantId: tenant.id,
            nodeId: node.id,
            name: `${node.name} · WIREGUARD`,
            type: 'WIREGUARD',
            assignedIp: node.wireguard_ip,
            localIp: HUB_INTERNAL_IP,
            serverHost: KNOWN_SERVER_HOST,
            serverPort: KNOWN_SERVER_PORT,
            serverPublicKey: KNOWN_SERVER_PUBLIC_KEY,
            publicKey: node.wireguard_public_key,
            privateKeyEnc: node.wireguard_private_key_enc,
            username: null,
            passwordEnc: null,
            interfaceName: LEGACY_INTERFACE_NAME,
            enabled: false,
            // El peer ya tiene handshake reciente confirmado en vivo contra
            // el servidor (ver informe) -- se refleja tal cual, no se
            // inventa un estado "PENDING" para algo que ya funciona.
            status: 'CONNECTED',
            checks: {},
            allowedPorts: [],
            protectedReason:
              'Migrado desde el flujo WireGuard antiguo de la ficha del nodo (2026-12-05). El peer en el servidor ya tiene ' +
              'redes adicionales permitidas (gestión de OLT, portal de suspensión) -- NO aplicar/habilitar sin antes ' +
              'confirmar que el agente VPN las conserva al reconciliar. Ver ' +
              'Informe_Diagnostico_Tunel_Tabara_Abajo_Ausente_En_Tuneles_Y_NetTimeout.md.',
            lastError: null,
          }),
        );
        created++;
      }
    });

    console.log(`\n${dryRun ? 'Simulación' : 'Migración'} completa: ${created} túnel(es) ${dryRun ? 'detectado(s)' : 'creado(s)'}, ${skipped} omitido(s).`);
  } finally {
    // NestFactory.createApplicationContext(AppModule) levanta TODA la app,
    // incluidos sus @Cron (escaneo de OLTs, reconciliacion GenieACS, etc.) --
    // confirmado en vivo (2026-12-05): el trabajo real de arriba terminaba al
    // instante, pero el proceso quedaba "vivo" 10+ minutos porque esos cron
    // jobs siguen disparando y app.close() nunca terminaba de limpiarlos (y
    // ademas revienta con "Nest could not find DataSource element" por las
    // DataSources por tenant que abre TenantConnectionManagerService, que no
    // quedan registradas como providers). El trabajo de este script YA
    // terminó arriba -- forzar la salida es lo correcto para un script de
    // un solo uso, no un servidor de larga duración.
    process.exit(0);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
