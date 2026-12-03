import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Repository } from 'typeorm';
import { Job } from 'bullmq';
import { OnuAcsBatchEntity, OnuAcsBatchResultItem } from '../entities/onu-acs-batch.entity';
import { OnuManagementService } from './onu-management.service';
import { ONU_ACS_BATCH_QUEUE } from './onu-acs-batch.service';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';
import { TenantConnectionManagerService } from '../../../common/tenancy/tenant-connection-manager.service';
import { decryptCredential } from '../../network-connectivity/utils/crypto.util';

/**
 * Worker de BullMQ (concurrency 1: procesa un batch a la vez) que ejecuta la
 * migración masiva de ACS TR-069 fuera del ciclo de vida de la petición HTTP
 * que la encoló -- ver OnuAcsBatchService.create(). Persiste progreso
 * incremental en Postgres después de cada OLT procesada (vía el callback
 * onGroupComplete de OnuManagementService.batchUpdateTr069AcsUrl), mismo
 * patrón que ClientsImportProcessor para la importación masiva de clientes.
 */
@Processor(ONU_ACS_BATCH_QUEUE, { concurrency: 1 })
export class OnuAcsBatchProcessor extends WorkerHost {
  private readonly logger = new Logger(OnuAcsBatchProcessor.name);

  constructor(
    @InjectRepository(OnuAcsBatchEntity)
    private readonly batchRepository: Repository<OnuAcsBatchEntity>,
    private readonly onuManagementService: OnuManagementService,
    private readonly tenantContext: TenantContextService,
    private readonly connectionManager: TenantConnectionManagerService,
  ) {
    super();
  }

  /**
   * BullMQ ejecuta este worker en su propio ciclo async, sin el
   * AsyncLocalStorage del request que encoló el job -- cualquier repositorio
   * inyectado aquí necesita un tenant activo para resolver la DataSource real
   * (ver TenantContextService). Por eso el trabajo real vive en
   * processInTenantContext() y este método solo resuelve el tenant desde
   * job.data.tenantSlug y abre el contexto.
   */
  async process(job: Job<{ batchId: string; tenantSlug: string }>): Promise<void> {
    if (!job.data.tenantSlug) {
      throw new Error(`Job de migración ACS ${job.id} no trae tenantSlug — no se puede resolver la DB del tenant.`);
    }

    const tenant = await this.connectionManager.resolveTenantBySlug(job.data.tenantSlug);
    if (!tenant) {
      throw new Error(`Tenant '${job.data.tenantSlug}' no existe (job ${job.id}).`);
    }

    const dataSource = await this.connectionManager.getDataSourceForTenant(tenant);

    await this.tenantContext.run({ tenantId: tenant.id, slug: tenant.slug, dataSource }, () =>
      this.processInTenantContext(job),
    );
  }

  private async processInTenantContext(job: Job<{ batchId: string; tenantSlug: string }>): Promise<void> {
    const batch = await this.batchRepository.findOneBy({ id: job.data.batchId });
    if (!batch) {
      this.logger.error(`Batch de migración ACS ${job.data.batchId} no encontrado; se descarta el job.`);
      return;
    }

    // Reanudación tras un reinicio a mitad de camino: las ONUs que ya
    // tuvieron un resultado (éxito o fallo) en un intento anterior no se
    // vuelven a tocar -- fijar el mismo puntero ACS dos veces es inofensivo
    // (operación declarativa, no un toggle), pero reprocesar solo lo
    // pendiente evita trabajo repetido contra equipos reales.
    const alreadyAttempted = new Set(batch.results.map((r) => r.onuId));
    const pendingIds = batch.onuIds.filter((id) => !alreadyAttempted.has(id));

    if (pendingIds.length === 0) {
      batch.status = 'DONE';
      batch.completedAt = new Date();
      await this.batchRepository.save(batch);
      return;
    }

    try {
      batch.status = 'PROCESSING';
      await this.batchRepository.save(batch);

      let processedItems = batch.processedItems;
      let successCount = batch.successCount;
      let failedCount = batch.failedCount;
      const results: OnuAcsBatchResultItem[] = [...batch.results];

      await this.onuManagementService.batchUpdateTr069AcsUrl(
        {
          onuIds: pendingIds,
          tr069NetworkId: batch.tr069NetworkId,
          customAcs: batch.customAcsUrl
            ? {
                acsUrl: batch.customAcsUrl,
                tr069AcsUsername: batch.customAcsUsername,
                tr069AcsPassword: batch.customAcsPasswordEnc ? decryptCredential(batch.customAcsPasswordEnc) : undefined,
              }
            : undefined,
        },
        batch.createdBy,
        async (_processedSoFar, _total, groupResults) => {
          for (const item of groupResults) {
            results.push(item);
            if (item.ok) successCount++;
            else failedCount++;
          }
          processedItems += groupResults.length;

          batch.processedItems = processedItems;
          batch.successCount = successCount;
          batch.failedCount = failedCount;
          batch.results = results;
          await this.batchRepository.save(batch);
          await job.updateProgress(batch.totalItems > 0 ? Math.round((processedItems / batch.totalItems) * 100) : 100);
        },
      );

      batch.status = 'DONE';
      batch.completedAt = new Date();
      await this.batchRepository.save(batch);
    } catch (error: any) {
      batch.status = 'FAILED';
      batch.failureReason = error?.message || 'Error desconocido procesando la migración masiva de ACS.';
      batch.completedAt = new Date();
      await this.batchRepository.save(batch);
      throw error;
    }
  }
}
