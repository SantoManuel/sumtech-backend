import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn } from 'typeorm';

/**
 * Catálogo operativo de proveedores de inventario (de quién se compra
 * material/equipo). Deliberadamente SEPARADO del RNC emisor que aparece en
 * las facturas e-CF recibidas (`DgiiReceivedInvoice.rncEmisor`, texto libre
 * sin FK hacia acá) -- son dos dominios distintos: este es "a quién le
 * compro" (catálogo operativo), el otro es "qué RNC emitió esta factura
 * fiscal" (trazabilidad DGII). Cruzarlos (detectar que el mismo proveedor
 * real tiene ambos registros) es una decisión de negocio pendiente, no un
 * descuido -- no asumir que deberían fusionarse sin que alguien lo pida.
 */
@Entity({ schema: 'inv', name: 'suppliers' })
export class SupplierEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 20, unique: true })
  rnc: string;

  @Column({ name: 'business_name', type: 'varchar', length: 200 })
  businessName: string;

  @Column({ name: 'trade_name', type: 'varchar', length: 200, nullable: true })
  tradeName?: string;

  @Column({ type: 'varchar', length: 150, nullable: true })
  email?: string;

  @Column({ type: 'varchar', length: 30, nullable: true })
  phone?: string;

  @Column({ type: 'text', nullable: true })
  address?: string;

  @Column({ name: 'contact_person', type: 'varchar', length: 150, nullable: true })
  contactPerson?: string;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ type: 'text', nullable: true })
  notes?: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp with time zone' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp with time zone' })
  updatedAt: Date;
}
