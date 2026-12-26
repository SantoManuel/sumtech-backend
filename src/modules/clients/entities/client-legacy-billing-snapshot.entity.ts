import { Entity, PrimaryGeneratedColumn, Column, ManyToOne, JoinColumn, CreateDateColumn } from 'typeorm';
import { ContractEntity } from './contract.entity';
import { ClientImportBatchEntity } from './client-import-batch.entity';

/**
 * Snapshot de solo lectura del historial de facturacion del sistema WISP
 * anterior (Estado Facturas / Dia de Corte / Pagos Pendientes / Pagos
 * Realizados / Ultima Factura Pagada), capturado al importar masivamente un
 * cliente legacy. NO participa en ninguna logica de facturacion en vivo —
 * es contexto historico para el operador, no una tabla de pagos real (el
 * export solo trae un conteo + monto acumulado, no facturas individuales).
 * Ver Plan_Implementacion_Importacion_Completa_Clientes_Legacy.md, seccion 3.2.
 */
@Entity({ schema: 'com', name: 'client_legacy_billing_snapshots' })
export class ClientLegacyBillingSnapshotEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'contract_id', type: 'uuid' })
  contractId: string;

  @ManyToOne(() => ContractEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'contract_id' })
  contract?: ContractEntity;

  @Column({ name: 'import_batch_id', type: 'uuid', nullable: true })
  importBatchId?: string | null;

  @ManyToOne(() => ClientImportBatchEntity, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'import_batch_id' })
  importBatch?: ClientImportBatchEntity | null;

  @Column({ name: 'source_system', type: 'varchar', length: 50, default: 'legacy_wisp' })
  sourceSystem: string;

  @Column({ name: 'estado_facturas_raw', type: 'varchar', length: 100, nullable: true })
  estadoFacturasRaw?: string | null;

  @Column({ name: 'dia_corte_raw', type: 'varchar', length: 50, nullable: true })
  diaCorteRaw?: string | null;

  @Column({ name: 'dia_corte_fecha', type: 'date', nullable: true })
  diaCorteFecha?: string | null;

  @Column({ name: 'pagos_pendientes_count', type: 'int', default: 0 })
  pagosPendientesCount: number;

  @Column({ name: 'pagos_pendientes_amount', type: 'decimal', precision: 12, scale: 2, default: 0 })
  pagosPendientesAmount: number;

  @Column({ name: 'pagos_realizados_count', type: 'int', default: 0 })
  pagosRealizadosCount: number;

  @Column({ name: 'pagos_realizados_amount', type: 'decimal', precision: 12, scale: 2, default: 0 })
  pagosRealizadosAmount: number;

  @Column({ name: 'ultima_factura_pagada_numero', type: 'varchar', length: 50, nullable: true })
  ultimaFacturaPagadaNumero?: string | null;

  @Column({ name: 'ultima_factura_pagada_fecha', type: 'date', nullable: true })
  ultimaFacturaPagadaFecha?: string | null;

  @Column({ name: 'saldo_original', type: 'decimal', precision: 12, scale: 2, default: 0 })
  saldoOriginal: number;

  // Descuento legacy: se guarda aqui (solo lectura), no en ContractEntity —
  // el descuento se aplica al momento de cobrar (POS), no es un atributo del
  // plan/contrato. No participa en el calculo de ninguna factura.
  @Column({ name: 'descuento_original', type: 'decimal', precision: 10, scale: 2, default: 0 })
  descuentoOriginal: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp with time zone' })
  createdAt: Date;
}
