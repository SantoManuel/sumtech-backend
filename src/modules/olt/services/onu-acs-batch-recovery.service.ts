import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import { Cron } from '@nestjs/schedule';
import { LessThan, In, Repository } from 'typeorm';
import { Queue } from 'bullmq';
import { OnuAcsBatchEntity } from '../entities/onu-acs-batch.entity';
import { ONU_ACS_BATCH_QUEUE } from './onu-acs-batch.service';
import { TenantIteratorService } from '../../../common/tenancy/tenant-iterator.service';

const STALE_AFTER_MS = 3 * 60 * 1000;

/**
 * Red de seguridad tipo "outbox" (mismo patrón que
 * OnuTr069OperationsService.recover()): si Redis se cae o el worker de
 * BullMQ se reinicia a mitad de un batch, la fila en Postgres sigue siendo la
 * fuente de verdad -- este cron re-encola cualquier batch que lleve más de
 * STALE_AFTER_MS sin actualizarse en status QUEUED/PROCESSING. El propio
 * processor es idempotente frente a esto (salta las ONUs que ya tienen un
 * resultado registrado, ver OnuAcsBatchProcessor).
 */
@Injectable()
export class OnuAcsBatchRecoveryService {
  private readonly logger = new Logger(OnuAcsBatchRecoveryService.name);

  constructor(
    @InjectRepository(OnuAcsBatchEntity)
    private readonly batchRepository: Repository<OnuAcsBatchEntity>,
    @InjectQueue(ONU_ACS_BATCH_QUEUE)
    private readonly queue: Queue,
    private readonly tenants: TenantIteratorService,
  ) {}

  @Cron('0 */2 * * * *')
  async recover(): Promise<void> {
    await this.tenants.runForEachActiveTenant('onu-acs-batch-recovery', async (tenant) => {
      const stale = await this.batchRepository.find({
        where: {
          status: In(['QUEUED', 'PROCESSING']),
          updatedAt: LessThan(new Date(Date.now() - STALE_AFTER_MS)),
        },
        take: 20,
      });

      for (const batch of stale) {
        this.logger.warn(
          `Batch de migración ACS ${batch.id} (tenant '${tenant.slug}') lleva más de ${STALE_AFTER_MS / 60000} min sin avanzar (status ${batch.status}) — se reencola.`,
        );
        await this.queue
          .add('process-batch', { batchId: batch.id, tenantSlug: tenant.slug }, { removeOnComplete: true, removeOnFail: false })
          .catch((err) => this.logger.error(`No se pudo reencolar el batch ${batch.id}: ${err.message}`));
      }
    });
  }
}
