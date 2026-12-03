import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import { OnuAcsBatchEntity } from '../entities/onu-acs-batch.entity';
import { CreateOnuAcsBatchDto } from '../dto/batch-tr069-acs.dto';
import { OnuManagementService } from './onu-management.service';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';
import { encryptCredential } from '../../network-connectivity/utils/crypto.util';

export const ONU_ACS_BATCH_QUEUE = 'onu-acs-batch';

/**
 * Migración masiva de ACS TR-069 como trabajo en segundo plano -- reemplaza
 * el procesamiento síncrono dentro de una sola petición HTTP
 * (OnuManagementService.batchUpdateTr069AcsUrl llamado directo desde el
 * controlador) por un job de BullMQ con progreso persistido en
 * OnuAcsBatchEntity, consultable en vivo. Ver informe "Seleccionar todo, a
 * medias" (2026-12-03): con cientos de ONUs en varias OLTs, la versión
 * síncrona arriesgaba un timeout de la petición a mitad de la migración real
 * contra equipos en producción, sin que nadie supiera qué se alcanzó a aplicar.
 */
@Injectable()
export class OnuAcsBatchService {
  constructor(
    @InjectRepository(OnuAcsBatchEntity)
    private readonly batchRepository: Repository<OnuAcsBatchEntity>,
    @InjectQueue(ONU_ACS_BATCH_QUEUE)
    private readonly queue: Queue,
    private readonly onuManagementService: OnuManagementService,
    private readonly tenantContext: TenantContextService,
  ) {}

  /**
   * Resuelve la selección (manual o por filtro) a una lista CONCRETA de IDs,
   * la congela en el batch (snapshot -- no se vuelve a resolver el filtro
   * durante el procesamiento, para que el alcance quede fijo y auditable
   * desde el momento en que el operador confirmó), y encola el trabajo.
   * Devuelve inmediatamente -- el procesamiento real lo hace
   * OnuAcsBatchProcessor en segundo plano.
   */
  async create(dto: CreateOnuAcsBatchDto, actorUserId?: string): Promise<OnuAcsBatchEntity> {
    if (!dto.onuIds && !dto.filter) {
      throw new BadRequestException('Debe indicar onuIds (selección manual) o filter (seleccionar todas las que coinciden).');
    }
    if (dto.onuIds && dto.filter) {
      throw new BadRequestException('Indique onuIds o filter, no ambos.');
    }
    if (!dto.tr069NetworkId && !dto.customAcs?.acsUrl) {
      throw new BadRequestException('Debe seleccionar una Red TR-069 o proporcionar la URL del ACS en customAcs.');
    }

    const onuIds = dto.onuIds
      ? Array.from(new Set(dto.onuIds))
      : await this.onuManagementService.findAllIds(dto.filter);

    if (onuIds.length === 0) {
      throw new BadRequestException('No hay ninguna ONU que coincida con la selección indicada.');
    }

    const batch = this.batchRepository.create({
      status: 'QUEUED',
      onuIds,
      totalItems: onuIds.length,
      tr069NetworkId: dto.tr069NetworkId,
      customAcsUrl: dto.customAcs?.acsUrl,
      customAcsUsername: dto.customAcs?.tr069AcsUsername,
      customAcsPasswordEnc: dto.customAcs?.tr069AcsPassword ? encryptCredential(dto.customAcs.tr069AcsPassword) : undefined,
      createdBy: actorUserId,
    });
    const saved = await this.batchRepository.save(batch);

    // El worker de BullMQ corre en su propio ciclo async, desconectado del
    // AsyncLocalStorage de este request -- no hereda el tenant resuelto por
    // TenantResolutionMiddleware. Por eso el slug viaja explícito en el
    // payload del job; ver OnuAcsBatchProcessor.process() (mismo patrón que
    // ClientsImportService.confirm()).
    const tenantSlug = this.tenantContext.getSlug();
    await this.queue.add(
      'process-batch',
      { batchId: saved.id, tenantSlug },
      { removeOnComplete: true, removeOnFail: false },
    );

    return saved;
  }

  async getStatus(batchId: string): Promise<OnuAcsBatchEntity> {
    const batch = await this.batchRepository.findOneBy({ id: batchId });
    if (!batch) {
      throw new NotFoundException(`Batch de migración ACS no encontrado: ${batchId}`);
    }
    return batch;
  }
}
