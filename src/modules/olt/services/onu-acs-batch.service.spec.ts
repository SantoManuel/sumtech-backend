import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { OnuAcsBatchService, ONU_ACS_BATCH_QUEUE } from './onu-acs-batch.service';
import { OnuAcsBatchEntity } from '../entities/onu-acs-batch.entity';
import { OnuManagementService } from './onu-management.service';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';
import { decryptCredential } from '../../network-connectivity/utils/crypto.util';

describe('OnuAcsBatchService', () => {
  let service: OnuAcsBatchService;
  let batchRepo: any;
  let queue: any;
  let onuManagementService: any;

  beforeEach(async () => {
    const batches = new Map<string, OnuAcsBatchEntity>();
    let counter = 0;
    batchRepo = {
      create: jest.fn((dto: any) => ({ ...dto })),
      save: jest.fn((entity: any) => {
        const saved = { ...entity, id: entity.id || `batch-${++counter}` };
        batches.set(saved.id, saved);
        return Promise.resolve(saved);
      }),
      findOneBy: jest.fn(({ id }: any) => Promise.resolve(batches.get(id) || null)),
    };
    queue = { add: jest.fn().mockResolvedValue(undefined) };
    onuManagementService = {
      findAllIds: jest.fn().mockResolvedValue(['onu-1', 'onu-2']),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OnuAcsBatchService,
        { provide: getRepositoryToken(OnuAcsBatchEntity), useValue: batchRepo },
        { provide: getQueueToken(ONU_ACS_BATCH_QUEUE), useValue: queue },
        { provide: OnuManagementService, useValue: onuManagementService },
        { provide: TenantContextService, useValue: { getSlug: jest.fn().mockReturnValue('tenant-test') } },
      ],
    }).compile();

    service = module.get<OnuAcsBatchService>(OnuAcsBatchService);
  });

  it('debe estar definido', () => {
    expect(service).toBeDefined();
  });

  describe('create', () => {
    it('sin onuIds ni filter -> BadRequestException', async () => {
      await expect(service.create({ tr069NetworkId: 'tr069-1' } as any)).rejects.toThrow(BadRequestException);
    });

    it('con onuIds y filter a la vez -> BadRequestException', async () => {
      await expect(
        service.create({ onuIds: ['onu-1'], filter: { oltId: 'olt-1' }, tr069NetworkId: 'tr069-1' } as any),
      ).rejects.toThrow(BadRequestException);
      expect(onuManagementService.findAllIds).not.toHaveBeenCalled();
    });

    it('sin tr069NetworkId ni customAcs.acsUrl -> BadRequestException', async () => {
      await expect(service.create({ onuIds: ['onu-1'] } as any)).rejects.toThrow(BadRequestException);
    });

    it('filter que no resuelve ninguna ONU -> BadRequestException', async () => {
      onuManagementService.findAllIds.mockResolvedValue([]);
      await expect(
        service.create({ filter: { oltId: 'olt-1' }, tr069NetworkId: 'tr069-1' } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('selección manual (onuIds): deduplica, congela la lista y encola el job', async () => {
      const batch = await service.create(
        { onuIds: ['onu-1', 'onu-2', 'onu-1'], tr069NetworkId: 'tr069-1' } as any,
        'user-1',
      );

      expect(onuManagementService.findAllIds).not.toHaveBeenCalled();
      expect(batch.onuIds).toEqual(['onu-1', 'onu-2']);
      expect(batch.totalItems).toBe(2);
      expect(batch.status).toBe('QUEUED');
      expect(batch.createdBy).toBe('user-1');

      expect(queue.add).toHaveBeenCalledWith(
        'process-batch',
        { batchId: batch.id, tenantSlug: 'tenant-test' },
        expect.objectContaining({ removeOnComplete: true, removeOnFail: false }),
      );
    });

    it('selección por filter: resuelve TODAS las ONUs que coinciden server-side, no solo la página visible', async () => {
      onuManagementService.findAllIds.mockResolvedValue(['onu-10', 'onu-11', 'onu-12']);

      const batch = await service.create(
        { filter: { oltId: 'olt-9', status: 'ACTIVE' }, tr069NetworkId: 'tr069-1' } as any,
        'user-1',
      );

      expect(onuManagementService.findAllIds).toHaveBeenCalledWith({ oltId: 'olt-9', status: 'ACTIVE' });
      expect(batch.onuIds).toEqual(['onu-10', 'onu-11', 'onu-12']);
      expect(batch.totalItems).toBe(3);
    });

    it('customAcs.tr069AcsPassword se cifra antes de persistir (nunca en texto plano)', async () => {
      const batch = await service.create({
        onuIds: ['onu-1'],
        customAcs: { acsUrl: 'http://acs.example.com', tr069AcsUsername: 'admin', tr069AcsPassword: 'secreto123' },
      } as any);

      expect(batch.customAcsUrl).toBe('http://acs.example.com');
      expect(batch.customAcsUsername).toBe('admin');
      expect(batch.customAcsPasswordEnc).toBeDefined();
      expect(batch.customAcsPasswordEnc).not.toContain('secreto123');
      expect(decryptCredential(batch.customAcsPasswordEnc!)).toBe('secreto123');
    });

    it('customAcs sin password no genera customAcsPasswordEnc', async () => {
      const batch = await service.create({
        onuIds: ['onu-1'],
        customAcs: { acsUrl: 'http://acs.example.com' },
      } as any);

      expect(batch.customAcsPasswordEnc).toBeUndefined();
    });
  });

  describe('getStatus', () => {
    it('batch inexistente -> NotFoundException', async () => {
      await expect(service.getStatus('no-existe')).rejects.toThrow(NotFoundException);
    });

    it('devuelve el batch persistido', async () => {
      const created = await service.create({ onuIds: ['onu-1'], tr069NetworkId: 'tr069-1' } as any);
      const found = await service.getStatus(created.id);
      expect(found.id).toBe(created.id);
      expect(found.status).toBe('QUEUED');
    });
  });
});
