import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { In, LessThan } from 'typeorm';
import { OnuAcsBatchRecoveryService } from './onu-acs-batch-recovery.service';
import { OnuAcsBatchEntity } from '../entities/onu-acs-batch.entity';
import { ONU_ACS_BATCH_QUEUE } from './onu-acs-batch.service';
import { TenantIteratorService } from '../../../common/tenancy/tenant-iterator.service';

describe('OnuAcsBatchRecoveryService', () => {
  let service: OnuAcsBatchRecoveryService;
  let batchRepo: any;
  let queue: any;
  let tenantIteratorMock: any;

  beforeEach(async () => {
    batchRepo = { find: jest.fn().mockResolvedValue([]) };
    queue = { add: jest.fn().mockResolvedValue(undefined) };
    tenantIteratorMock = {
      runForEachActiveTenant: jest.fn((_label: string, fn: (t: any) => Promise<void>) =>
        fn({ slug: 'tenant-test' }),
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OnuAcsBatchRecoveryService,
        { provide: getRepositoryToken(OnuAcsBatchEntity), useValue: batchRepo },
        { provide: getQueueToken(ONU_ACS_BATCH_QUEUE), useValue: queue },
        { provide: TenantIteratorService, useValue: tenantIteratorMock },
      ],
    }).compile();

    service = module.get<OnuAcsBatchRecoveryService>(OnuAcsBatchRecoveryService);
  });

  it('debe estar definido', () => {
    expect(service).toBeDefined();
  });

  it('itera sobre todos los tenants activos', async () => {
    await service.recover();
    expect(tenantIteratorMock.runForEachActiveTenant).toHaveBeenCalledWith('onu-acs-batch-recovery', expect.any(Function));
  });

  it('busca batches QUEUED/PROCESSING sin avanzar hace más de 3 minutos', async () => {
    const before = Date.now();
    await service.recover();

    expect(batchRepo.find).toHaveBeenCalledTimes(1);
    const [{ where, take }] = batchRepo.find.mock.calls[0];

    expect(take).toBe(20);
    expect(where.status).toEqual(In(['QUEUED', 'PROCESSING']));

    // El corte de "obsoleto" debe ser ~3 minutos atrás, no cualquier fecha arbitraria.
    const cutoff = (where.updatedAt as ReturnType<typeof LessThan>).value as Date;
    const ageMs = before - cutoff.getTime();
    expect(ageMs).toBeGreaterThanOrEqual(3 * 60 * 1000 - 1000);
    expect(ageMs).toBeLessThanOrEqual(3 * 60 * 1000 + 5000);
  });

  it('sin batches obsoletos, no reencola nada', async () => {
    batchRepo.find.mockResolvedValue([]);
    await service.recover();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('reencola cada batch obsoleto encontrado, con el slug del tenant que se está iterando', async () => {
    batchRepo.find.mockResolvedValue([
      { id: 'batch-1', status: 'PROCESSING' },
      { id: 'batch-2', status: 'QUEUED' },
    ]);

    await service.recover();

    expect(queue.add).toHaveBeenCalledTimes(2);
    expect(queue.add).toHaveBeenCalledWith(
      'process-batch',
      { batchId: 'batch-1', tenantSlug: 'tenant-test' },
      expect.objectContaining({ removeOnComplete: true, removeOnFail: false }),
    );
    expect(queue.add).toHaveBeenCalledWith(
      'process-batch',
      { batchId: 'batch-2', tenantSlug: 'tenant-test' },
      expect.objectContaining({ removeOnComplete: true, removeOnFail: false }),
    );
  });

  it('un fallo al reencolar un batch no interrumpe el reencolado del resto', async () => {
    batchRepo.find.mockResolvedValue([
      { id: 'batch-1', status: 'PROCESSING' },
      { id: 'batch-2', status: 'QUEUED' },
    ]);
    queue.add.mockRejectedValueOnce(new Error('Redis no disponible'));

    await expect(service.recover()).resolves.toBeUndefined();
    expect(queue.add).toHaveBeenCalledTimes(2);
  });

  it('múltiples tenants: consulta y reencola de forma independiente para cada uno', async () => {
    tenantIteratorMock.runForEachActiveTenant.mockImplementation(
      async (_label: string, fn: (t: any) => Promise<void>) => {
        await fn({ slug: 'tenant-a' });
        await fn({ slug: 'tenant-b' });
      },
    );
    batchRepo.find.mockResolvedValue([{ id: 'batch-1', status: 'PROCESSING' }]);

    await service.recover();

    expect(batchRepo.find).toHaveBeenCalledTimes(2);
    expect(queue.add).toHaveBeenCalledWith(
      'process-batch',
      { batchId: 'batch-1', tenantSlug: 'tenant-a' },
      expect.anything(),
    );
    expect(queue.add).toHaveBeenCalledWith(
      'process-batch',
      { batchId: 'batch-1', tenantSlug: 'tenant-b' },
      expect.anything(),
    );
  });
});
