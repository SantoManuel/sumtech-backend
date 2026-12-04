import { ConflictException, Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { AsyncLocalStorage } from 'async_hooks';
import { DataSource, QueryRunner } from 'typeorm';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';
import { OltEntity } from '../entities/olt.entity';
import { installOltIoLock, OltTelnetLockOptions } from '../utils/olt-telnet-mutex';

/**
 * Tope por defecto que cualquier operación Telnet "puntual" (cron, API,
 * acciones manuales) puede retener este lock. Generoso frente al timeout
 * interno más largo conocido hoy (180s, ver getAuthorizedOnusWithSession)
 * -- si algo lo agota, ya es un bug nuevo que hay que investigar, no una OLT
 * lenta. Solo la Consola OLT interactiva (retención abierta, ligada a un
 * humano) pasa su propio tope explícito, mucho más alto (ver
 * OltConsoleGateway.CONSOLE_LOCK_CEILING_MS).
 */
const DEFAULT_MAX_HOLD_MS = 6 * 60 * 1000;

/** Platform session locks serialize the same physical endpoint across tenants/processes. */
@Injectable()
export class OltIoLockService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OltIoLockService.name);
  private readonly held = new AsyncLocalStorage<{ key: string; runner: QueryRunner }>();
  constructor(@InjectDataSource('platform') private readonly platform: DataSource, private readonly tenant: TenantContextService) {}
  onModuleInit(): void { installOltIoLock((id, action, options) => this.withLock(id, action, options), () => this.assertOwned()); }
  onModuleDestroy(): void { installOltIoLock(undefined, undefined); }
  async assertOwned(): Promise<void> {
    const context = this.held.getStore();
    if (context) await context.runner.query('SELECT 1'); // A lost session must abort before another mutation.
  }
  async withLock<T>(id: string, action: () => Promise<T>, options?: OltTelnetLockOptions): Promise<T> {
    const olt = await this.tenant.getDataSource().getRepository(OltEntity).findOneBy({ id });
    if (!olt) throw new ConflictException('No se pudo identificar la OLT física.');
    const key = `olt-io:${olt.viaNodeId || 'direct'}:${olt.host.toLowerCase()}:${olt.port}`;
    if (this.held.getStore()?.key === key) { await this.assertOwned(); return action(); }
    if (this.held.getStore()) throw new ConflictException('No se permite anidar sesiones sobre distintas OLT.');
    const runner = this.platform.createQueryRunner();
    let locked = false;
    try {
      await runner.connect();
      const until = Date.now() + 30000;
      do {
        const rows = await runner.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
        locked = rows[0]?.locked === true;
        if (!locked) await new Promise(resolve => setTimeout(resolve, 100));
      } while (!locked && Date.now() < until);
      if (!locked) throw new ConflictException('La OLT está ocupada; se agotó la espera de 30 segundos.');
      return await this.held.run({ key, runner }, () =>
        this.runWithCeiling(key, action, options?.maxHoldMs ?? DEFAULT_MAX_HOLD_MS),
      );
    } finally {
      try { if (locked && !runner.isReleased) await runner.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]); }
      catch { this.logger.warn('La sesión del lock OLT ya no está disponible al liberar.'); }
      finally { try { await runner.release(); } catch { this.logger.warn('No se pudo liberar la conexión del lock OLT.'); } }
    }
  }

  /**
   * Red de seguridad: nadie puede retener este lock más allá de `maxHoldMs`,
   * sin importar qué bug lo cause. Al agotarse, el `finally` de `withLock`
   * libera igual el advisory lock y la conexión que lo sostiene (no depende
   * de esta función) -- la operación original sigue corriendo huérfana en
   * segundo plano, pero deja de bloquear a cualquier otro intento contra
   * esta misma OLT, que es la garantía que realmente importa.
   *
   * Bug real en producción (2026-12-04, OLT_AZUA_CENTRO_C300): antes de
   * esto, nada imponía un tope -- una Consola OLT abandonada retuvo este
   * lock 10+ horas porque su propio idle-timeout se reseteaba con cualquier
   * dato entrante de la OLT en vez de con actividad real del operador (ver
   * OltConsoleGateway). Esta red de seguridad no depende de que ESE bug
   * puntual esté corregido -- cubre cualquier otro hang futuro, conocido o
   * no, en cualquier llamador de withOltTelnetLock.
   */
  private async runWithCeiling<T>(key: string, action: () => Promise<T>, maxHoldMs: number): Promise<T> {
    const acquiredAt = Date.now();
    let ceilingTimer!: NodeJS.Timeout;
    const ceiling = new Promise<never>((_, reject) => {
      ceilingTimer = setTimeout(() => {
        reject(new ConflictException(
          `[watchdog] La operación sobre la OLT (${key}) superó el máximo permitido de ${Math.round(maxHoldMs / 1000)}s; el lock fue liberado por seguridad.`,
        ));
      }, maxHoldMs);
    });

    try {
      return await Promise.race([action(), ceiling]);
    } catch (err) {
      if (Date.now() - acquiredAt >= maxHoldMs) {
        this.logger.error(
          `[watchdog] Lock de OLT (${key}) liberado a la fuerza tras ${Math.round((Date.now() - acquiredAt) / 1000)}s sin completar -- ` +
            'revisar qué operación lo originó, quedó corriendo huérfana en segundo plano.',
        );
      }
      throw err;
    } finally {
      clearTimeout(ceilingTimer);
    }
  }
}
