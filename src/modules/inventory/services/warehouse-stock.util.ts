import { BadRequestException, NotFoundException } from '@nestjs/common';
import { EntityManager, Repository } from 'typeorm';
import { ProductEntity } from '../entities/product.entity';
import { WarehouseEntity } from '../entities/warehouse.entity';
import { WarehouseStockEntity } from '../entities/warehouse-stock.entity';

/**
 * Incrementa/decrementa el TOTAL agregado del producto (`stockCurrent`), de
 * forma atómica (UPDATE ... WHERE stock_current >= delta), sin necesidad de
 * lock explícito: la propia sentencia UPDATE serializa las escrituras
 * concurrentes sobre la fila. No distingue almacén -- para eso ver
 * `adjustProductWarehouseStock`, que mantiene el desglose real por almacén
 * en `inv.warehouse_stock` y llama a esta función para mantener el agregado
 * sincronizado en la misma transacción.
 */
export async function adjustWarehouseStock(manager: EntityManager, productId: string, delta: number): Promise<void> {
  if (delta === 0) return;
  const qb = manager
    .createQueryBuilder()
    .update(ProductEntity)
    .set({ stockCurrent: () => `stock_current + (${delta})` })
    .where('id = :productId', { productId });
  if (delta < 0) {
    qb.andWhere('stock_current >= :required', { required: Math.abs(delta) });
  }
  const result = await qb.execute();
  if (!result.affected) {
    throw new BadRequestException('Stock insuficiente en almacén para completar el movimiento');
  }
}

export async function resolveWarehouse(
  warehouseRepo: Repository<WarehouseEntity>,
  warehouseId?: string,
): Promise<WarehouseEntity> {
  if (warehouseId) {
    const warehouse = await warehouseRepo.findOneBy({ id: warehouseId });
    if (!warehouse) {
      throw new NotFoundException(`Almacén ${warehouseId} no encontrado`);
    }
    return warehouse;
  }
  const warehouse = await warehouseRepo.findOne({ where: { isActive: true }, order: { createdAt: 'ASC' } });
  if (!warehouse) {
    throw new BadRequestException('No hay ningún almacén activo configurado en el sistema');
  }
  return warehouse;
}

/**
 * Incrementa/decrementa la existencia real de un producto a granel en UN
 * almacén específico (`inv.warehouse_stock`), con lock pesimista sobre esa
 * fila para serializar escrituras concurrentes, y mantiene sincronizado
 * `ProductEntity.stockCurrent` (el total agregado que siguen leyendo las
 * alertas de stock bajo, el dashboard y la verificación de stock al
 * facturar) llamando a `adjustWarehouseStock` en la misma transacción.
 */
export async function adjustProductWarehouseStock(
  manager: EntityManager,
  productId: string,
  warehouseId: string,
  delta: number,
): Promise<void> {
  if (delta === 0) return;
  const repo = manager.getRepository(WarehouseStockEntity);
  const existing = await repo.findOne({ where: { productId, warehouseId }, lock: { mode: 'pessimistic_write' } });

  if (!existing) {
    if (delta < 0) {
      throw new BadRequestException('No hay existencia registrada de este producto en ese almacén');
    }
    await repo.save(repo.create({ productId, warehouseId, quantity: delta }));
  } else {
    const newQuantity = Number(existing.quantity) + delta;
    if (newQuantity < 0) {
      throw new BadRequestException(
        `Stock insuficiente en ese almacén para este producto. Disponible: ${existing.quantity}, solicitado: ${Math.abs(delta)}`,
      );
    }
    existing.quantity = newQuantity;
    await repo.save(existing);
  }

  await adjustWarehouseStock(manager, productId, delta);
}
