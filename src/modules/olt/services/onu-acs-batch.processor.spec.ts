import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { OnuAcsBatchProcessor } from './onu-acs-batch.processor';
import { OnuAcsBatchEntity, OnuAcsBatchResultItem } from '../entities/onu-acs-batch.entity';
import { OnuManagementService } from './onu-management.service';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';
import { TenantConnectionManagerService } from '../../../common/tenancy/tenant-connection-manager.service';
import { encryptCredential } from '../../network-connectivity/utils/crypto.util';

describe('OnuAcsBatchProcessor', () => {
  let processor: OnuAcsBatchProcessor;
  let batchRepo: any;
  let onuManagementService: any;
  let batch: OnuAcsBatchEntity;

  function makeJob() {
    return { data: { batchId: batch.id, tenantSlug: 'tenant-test' }, updateProgress: jest.fn() } as any;
  }

  function resultItem(onuId: string, ok = true): OnuAcsBatchResultItem {
    return { onuId, onuInterface: 'gpon-onu_1/1/1:1', ok, error: ok ? undefined : 'fallo simulado' };
  }

  beforeEach(async () => {
    batch = {
      id: 'batch-1',
      status: 'QUEUED',
      onuIds: ['onu-1', 'onu-2', 'onu-3'],
      totalItems: 3,
      processedItems: 0,
      successCount: 0,
      failedCount: 0,
      results: [],
      tr069NetworkId: 'tr069-1',
      createdBy: 'user-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as OnuAcsBatchEntity;

    batchRepo = {
      findOneBy: jest.fn(() => Promise.resolve(batch)),
      save: jest.fn((entity: any) => {
        batch = { ...batch, ...entity };
        return Promise.resolve(batch);
      }),
    };

    onuManagementService = {
      batchUpdateTr069AcsUrl: jest.fn(),
    };

    const tenantContextMock = {
      run: jest.fn((_ctx: any, fn: () => any) => fn()),
    };
    const connectionManagerMock = {
      resolveTenantBySlug: jest.fn().mockResolvedValue({ id: 'tenant-test-id', slug: 'tenant-test' }),
      getDataSourceForTenant: jest.fn().mockResolvedValue({}),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OnuAcsBatchProcessor,
        { provide: getRepositoryToken(OnuAcsBatchEntity), useValue: batchRepo },
        { provide: OnuManagementService, useValue: onuManagementService },
        { provide: TenantContextService, useValue: tenantContextMock },
        { provide: TenantConnectionManagerService, useValue: connectionManagerMock },
      ],
    }).compile();

    processor = module.get<OnuAcsBatchProcessor>(OnuAcsBatchProcessor);
  });

  it('debe estar definido', () => {
    expect(processor).toBeDefined();
  });

  it('sin tenantSlug en el job -> lanza error explícito (no se puede resolver la DB del tenant)', async () => {
    const job = { data: { batchId: 'batch-1', tenantSlug: '' }, updateProgress: jest.fn() } as any;
    await expect(processor.process(job)).rejects.toThrow('tenantSlug');
  });

  it('tenant inexistente -> lanza error explícito', async () => {
    const connectionManager = (processor as any).connectionManager;
    connectionManager.resolveTenantBySlug.mockResolvedValueOnce(null);
    await expect(processor.process(makeJob())).rejects.toThrow("Tenant 'tenant-test' no existe");
  });

  it('batch inexistente: no revienta, simplemente descarta el job', async () => {
    batchRepo.findOneBy.mockResolvedValue(null);
    await expect(processor.process(makeJob())).resolves.toBeUndefined();
  });

  it('procesa las ONUs pendientes, acumula resultados y marca el batch como DONE', async () => {
    onuManagementService.batchUpdateTr069AcsUrl.mockImplementation(
      async (_dto: any, _actorUserId: any, onGroupComplete: any) => {
        await onGroupComplete(2, 3, [resultItem('onu-1'), resultItem('onu-2')]);
        await onGroupComplete(3, 3, [resultItem('onu-3', false)]);
      },
    );

    const job = makeJob();
    await processor.process(job);

    expect(onuManagementService.batchUpdateTr069AcsUrl).toHaveBeenCalledWith(
      expect.objectContaining({ onuIds: ['onu-1', 'onu-2', 'onu-3'], tr069NetworkId: 'tr069-1' }),
      'user-1',
      expect.any(Function),
    );

    expect(batch.status).toBe('DONE');
    expect(batch.processedItems).toBe(3);
    expect(batch.successCount).toBe(2);
    expect(batch.failedCount).toBe(1);
    expect(batch.results).toHaveLength(3);
    expect(batch.completedAt).toBeInstanceOf(Date);
    expect(job.updateProgress).toHaveBeenLastCalledWith(100);
  });

  it('reanudación idempotente: las ONUs que ya tienen resultado de un intento anterior no se reprocesan', async () => {
    batch.results = [resultItem('onu-1'), resultItem('onu-2')];
    batch.processedItems = 2;
    batch.successCount = 2;

    onuManagementService.batchUpdateTr069AcsUrl.mockImplementation(
      async (_dto: any, _actorUserId: any, onGroupComplete: any) => {
        await onGroupComplete(1, 1, [resultItem('onu-3')]);
      },
    );

    await processor.process(makeJob());

    expect(onuManagementService.batchUpdateTr069AcsUrl).toHaveBeenCalledWith(
      expect.objectContaining({ onuIds: ['onu-3'] }),
      expect.anything(),
      expect.any(Function),
    );
    expect(batch.status).toBe('DONE');
    expect(batch.successCount).toBe(3);
    expect(batch.results).toHaveLength(3);
  });

  it('si todas las ONUs ya tienen resultado (reanudación tardía), marca DONE sin volver a llamar al servicio', async () => {
    batch.results = [resultItem('onu-1'), resultItem('onu-2'), resultItem('onu-3')];
    batch.processedItems = 3;

    await processor.process(makeJob());

    expect(onuManagementService.batchUpdateTr069AcsUrl).not.toHaveBeenCalled();
    expect(batch.status).toBe('DONE');
    expect(batch.completedAt).toBeInstanceOf(Date);
  });

  it('si batchUpdateTr069AcsUrl falla, marca el batch FAILED con failureReason y relanza el error (para que BullMQ reintente)', async () => {
    onuManagementService.batchUpdateTr069AcsUrl.mockRejectedValue(new Error('OLT inalcanzable'));

    await expect(processor.process(makeJob())).rejects.toThrow('OLT inalcanzable');
    expect(batch.status).toBe('FAILED');
    expect(batch.failureReason).toBe('OLT inalcanzable');
    expect(batch.completedAt).toBeInstanceOf(Date);
  });

  it('customAcs con password cifrada: se descifra antes de pasarla a batchUpdateTr069AcsUrl', async () => {
    batch.tr069NetworkId = undefined;
    batch.customAcsUrl = 'http://acs.example.com';
    batch.customAcsUsername = 'admin';
    batch.customAcsPasswordEnc = encryptCredential('secreto123');

    onuManagementService.batchUpdateTr069AcsUrl.mockImplementation(
      async (_dto: any, _actorUserId: any, onGroupComplete: any) => {
        await onGroupComplete(3, 3, batch.onuIds.map((id) => resultItem(id)));
      },
    );

    await processor.process(makeJob());

    expect(onuManagementService.batchUpdateTr069AcsUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        customAcs: { acsUrl: 'http://acs.example.com', tr069AcsUsername: 'admin', tr069AcsPassword: 'secreto123' },
      }),
      expect.anything(),
      expect.any(Function),
    );
  });
});
