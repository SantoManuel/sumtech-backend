import { DgiiContingencyRecoveryService } from './dgii-contingency-recovery.service';
import { TenantIteratorService } from '../../../common/tenancy/tenant-iterator.service';
import { InvoicingService } from '../invoicing.service';

describe('DgiiContingencyRecoveryService', () => {
  it('itera los tenants activos y ejecuta recoverContingencyInvoicesForCurrentTenant', async () => {
    const tenantIterator = {
      runForEachActiveTenant: jest.fn(async (_jobName: string, fn: (t: any) => Promise<void>) => {
        await fn({ slug: 'sumtech' });
        await fn({ slug: 'tcr' });
      }),
    } as unknown as TenantIteratorService;

    const invoicingService = {
      recoverContingencyInvoicesForCurrentTenant: jest.fn().mockResolvedValue({
        attempted: 1,
        recovered: 1,
        failed: 0,
      }),
    } as unknown as InvoicingService;

    const service = new DgiiContingencyRecoveryService(tenantIterator, invoicingService);
    await service.handleContingencyRecovery();

    expect(tenantIterator.runForEachActiveTenant).toHaveBeenCalledWith(
      'dgii-contingency-recovery',
      expect.any(Function),
    );
    expect(invoicingService.recoverContingencyInvoicesForCurrentTenant).toHaveBeenCalledTimes(2);
  });
});
