import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { TenantIteratorService } from '../../../common/tenancy/tenant-iterator.service';
import { InvoicingService } from '../invoicing.service';

/**
 * Job programado multi-tenant para retransmitir automáticamente a la DGII
 * las facturas que quedaron en estado `CONTINGENCY` por indisponibilidad
 * temporal de enlace.
 */
@Injectable()
export class DgiiContingencyRecoveryService {
  private readonly logger = new Logger(DgiiContingencyRecoveryService.name);
  private isRunning = false;

  constructor(
    private readonly tenantIterator: TenantIteratorService,
    private readonly invoicingService: InvoicingService,
  ) {}

  @Cron('0 */15 * * * *')
  async handleContingencyRecovery(): Promise<void> {
    if (this.isRunning) {
      this.logger.debug('Recuperación de contingencia DGII ya en ejecución; omitiendo ciclo solapado.');
      return;
    }

    this.isRunning = true;
    try {
      await this.tenantIterator.runForEachActiveTenant('dgii-contingency-recovery', async (tenant) => {
        const result = await this.invoicingService.recoverContingencyInvoicesForCurrentTenant(20);
        if (result.attempted > 0) {
          this.logger.log(
            `Contingencia DGII [${tenant.slug}]: intentadas=${result.attempted}, recuperadas=${result.recovered}, fallidas=${result.failed}`,
          );
        }
      });
    } finally {
      this.isRunning = false;
    }
  }
}
