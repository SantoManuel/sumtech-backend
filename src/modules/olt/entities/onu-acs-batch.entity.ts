import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Tr069NetworkEntity } from './tr069-network.entity';

export type OnuAcsBatchStatus = 'QUEUED' | 'PROCESSING' | 'DONE' | 'FAILED';

export interface OnuAcsBatchResultItem {
  onuId: string;
  serialNumber?: string;
  onuInterface: string;
  ok: boolean;
  error?: string;
}

/**
 * Trabajo en segundo plano (BullMQ) para la migración masiva de ACS TR-069
 * -- ver OnuAcsBatchService/OnuAcsBatchProcessor. Persiste progreso
 * incremental (processedItems/successCount/failedCount/results) a medida que
 * cada OLT termina de procesarse, no solo al final: con cientos de ONUs en
 * varias OLTs, el procesamiento real (una sesión Telnet secuencial por OLT)
 * puede tardar minutos -- sin esto, un reinicio del worker a mitad de camino
 * dejaba sin saber qué se alcanzó a aplicar (bug real, ver informe
 * "Seleccionar todo, a medias", 2026-12-03). Mismo patrón que
 * ClientImportBatchEntity para la importación masiva de clientes.
 */
@Entity({ schema: 'net', name: 'onu_acs_batches' })
export class OnuAcsBatchEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 20, default: 'QUEUED' })
  status: OnuAcsBatchStatus;

  /** Snapshot resuelto al crear el batch -- ya sea de una selección manual o de un filtro ("todas las que coinciden con oltId/status/search"). Fijo desde la creación: no vuelve a resolver el filtro durante el procesamiento. */
  @Column({ name: 'onu_ids', type: 'jsonb' })
  onuIds: string[];

  @Column({ name: 'total_items', type: 'int', default: 0 })
  totalItems: number;

  @Column({ name: 'processed_items', type: 'int', default: 0 })
  processedItems: number;

  @Column({ name: 'success_count', type: 'int', default: 0 })
  successCount: number;

  @Column({ name: 'failed_count', type: 'int', default: 0 })
  failedCount: number;

  @Column({ type: 'jsonb', default: [] })
  results: OnuAcsBatchResultItem[];

  @Column({ name: 'tr069_network_id', type: 'uuid', nullable: true })
  tr069NetworkId?: string;

  @ManyToOne(() => Tr069NetworkEntity, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'tr069_network_id' })
  tr069Network?: Tr069NetworkEntity;

  @Column({ name: 'custom_acs_url', type: 'varchar', length: 255, nullable: true })
  customAcsUrl?: string;

  @Column({ name: 'custom_acs_username', type: 'varchar', length: 128, nullable: true })
  customAcsUsername?: string;

  /** Cifrada con el mismo util que pppoePasswordEnc (ver network-connectivity/utils/crypto.util.ts) -- nunca en texto plano. */
  @Column({ name: 'custom_acs_password_enc', type: 'text', nullable: true })
  customAcsPasswordEnc?: string;

  @Column({ name: 'created_by', type: 'uuid', nullable: true })
  createdBy?: string;

  @Column({ name: 'failure_reason', type: 'text', nullable: true })
  failureReason?: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp with time zone' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp with time zone' })
  updatedAt: Date;

  @Column({ name: 'completed_at', type: 'timestamp with time zone', nullable: true })
  completedAt?: Date;
}
