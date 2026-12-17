import { Entity, PrimaryGeneratedColumn, Column, ManyToOne, JoinColumn, UpdateDateColumn, Unique } from 'typeorm';
import { ProductEntity } from './product.entity';
import { WarehouseEntity } from './warehouse.entity';

/**
 * Existencia real de un material a granel (no serializado) en un almacén
 * específico. `ProductEntity.stockCurrent` sigue existiendo como el total
 * agregado (suma de todas las filas de esta tabla para ese producto) --
 * se mantiene sincronizado en la misma transacción que escribe acá, para no
 * romper las alertas de stock bajo, el dashboard ni la verificación de stock
 * al facturar, que siguen leyendo el agregado. Esta tabla es la fuente de
 * verdad de "cuánto hay en CADA almacén".
 */
@Entity({ schema: 'inv', name: 'warehouse_stock' })
@Unique('uq_warehouse_stock_product_warehouse', ['productId', 'warehouseId'])
export class WarehouseStockEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'product_id', type: 'uuid' })
  productId: string;

  @ManyToOne(() => ProductEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'product_id' })
  product: ProductEntity;

  @Column({ name: 'warehouse_id', type: 'uuid' })
  warehouseId: string;

  @ManyToOne(() => WarehouseEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'warehouse_id' })
  warehouse: WarehouseEntity;

  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  quantity: number;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp with time zone' })
  updatedAt: Date;
}
