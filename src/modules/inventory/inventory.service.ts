import { Injectable, Inject, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, QueryRunner, DataSource, In } from 'typeorm';
import { TENANT_DATA_SOURCE } from '../../common/tenancy/tenant-datasource.provider';
import { ProductEntity } from './entities/product.entity';
import { SerialNumberEntity } from './entities/serial-number.entity';
import { StockMovementEntity } from './entities/stock-movement.entity';
import { WarehouseEntity } from './entities/warehouse.entity';
import { WarehouseStockEntity } from './entities/warehouse-stock.entity';
import { CategoryEntity } from './entities/category.entity';
import { SupplierEntity } from './entities/supplier.entity';
import { EmployeeEntity } from '../employees/entities/employee.entity';
import { CreateProductDto, UpdateProductDto } from './dto/create-product.dto';
import { AssignSerialDto } from './dto/assign-serial.dto';
import { CreateWarehouseDto, UpdateWarehouseDto } from './dto/create-warehouse.dto';
import { CreateSupplierDto, UpdateSupplierDto } from './dto/supplier.dto';
import { RecordMovementDto } from './dto/record-movement.dto';
import { CreateCategoryDto, UpdateCategoryDto } from './dto/category.dto';
import { FilterProductDto, FilterBulkStockDto } from './dto/filter-inventory.dto';
import { TransferBulkStockDto } from './dto/transfer-bulk-stock.dto';
import { PaginationDto } from '../../common/dto/pagination.dto';
import { EquipmentMovementService } from './services/equipment-movement.service';
import { adjustProductWarehouseStock, resolveWarehouse } from './services/warehouse-stock.util';

@Injectable()
export class InventoryService {
  constructor(
    @Inject(TENANT_DATA_SOURCE) private readonly dataSource: DataSource,
    private readonly equipmentMovementService: EquipmentMovementService,
    @InjectRepository(ProductEntity)
    private readonly productRepository: Repository<ProductEntity>,
    @InjectRepository(SerialNumberEntity)
    private readonly serialRepository: Repository<SerialNumberEntity>,
    @InjectRepository(StockMovementEntity)
    private readonly movementRepository: Repository<StockMovementEntity>,
    @InjectRepository(WarehouseEntity)
    private readonly warehouseRepository: Repository<WarehouseEntity>,
    @InjectRepository(WarehouseStockEntity)
    private readonly warehouseStockRepository: Repository<WarehouseStockEntity>,
    @InjectRepository(CategoryEntity)
    private readonly categoryRepository: Repository<CategoryEntity>,
    @InjectRepository(SupplierEntity)
    private readonly supplierRepository: Repository<SupplierEntity>,
    @InjectRepository(EmployeeEntity)
    private readonly employeeRepository: Repository<EmployeeEntity>,
  ) {}

  async findAllProducts(filterDto: FilterProductDto) {
    const page = filterDto.page || 1;
    const limit = filterDto.limit || 10;
    const skip = (page - 1) * limit;

    const query = this.productRepository
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.category', 'category')
      .leftJoinAndSelect('p.supplier', 'supplier')
      .skip(skip)
      .take(limit);

    if (filterDto.categoryId) {
      query.andWhere('p.categoryId = :categoryId', { categoryId: filterDto.categoryId });
    }

    if (filterDto.requiresSerial !== undefined) {
      query.andWhere('p.requiresSerial = :requiresSerial', { requiresSerial: filterDto.requiresSerial });
    }

    if (filterDto.warehouseId) {
      // Solo productos a granel con existencia real (>0) en ese almacén -- un
      // producto serializado se filtra por almacén desde /inventory/equipment,
      // no desde acá (su existencia vive por unidad, no en warehouse_stock).
      // Para ver la cantidad exacta en ESE almacén, use el desglose de
      // GET /inventory/products/:id/warehouse-stock.
      query.innerJoin(WarehouseStockEntity, 'ws', 'ws.productId = p.id AND ws.warehouseId = :warehouseId AND ws.quantity > 0', {
        warehouseId: filterDto.warehouseId,
      });
    }

    if (filterDto.search) {
      query.andWhere(
        '(p.name ILIKE :search OR p.sku ILIKE :search OR p.brand ILIKE :search OR p.model ILIKE :search)',
        { search: `%${filterDto.search}%` },
      );
    }

    const [data, total] = await query.orderBy('p.name', 'ASC').getManyAndCount();
    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  /**
   * El agregado (`stockCurrent`) puede estar "saludable" sostenido por
   * existencia en un almacén que nadie usa mientras el almacén real de
   * consumo está en cero -- se adjunta el desglose real por almacén
   * (`inv.warehouse_stock`) de cada producto a granel en alerta, para que se
   * vea DÓNDE falta, no solo que falta. No aplica a productos serializados
   * (su ubicación vive en Trazabilidad de Equipos, no en esta tabla).
   */
  async findLowStock(): Promise<Array<ProductEntity & { warehouseBreakdown: { warehouseId: string; warehouseName: string; quantity: number }[] }>> {
    const products = await this.productRepository
      .createQueryBuilder('p')
      .where('p.stockCurrent <= p.stockMinimum')
      .orderBy('p.stockCurrent', 'ASC')
      .getMany();

    const granelIds = products.filter((p) => !p.requiresSerial).map((p) => p.id);
    const breakdownByProduct = new Map<string, { warehouseId: string; warehouseName: string; quantity: number }[]>();

    if (granelIds.length > 0) {
      const stockRows = await this.warehouseStockRepository.find({
        where: { productId: In(granelIds) },
        relations: ['warehouse'],
      });
      for (const row of stockRows) {
        const list = breakdownByProduct.get(row.productId) || [];
        list.push({ warehouseId: row.warehouseId, warehouseName: row.warehouse?.name || '—', quantity: Number(row.quantity) });
        breakdownByProduct.set(row.productId, list);
      }
    }

    return products.map((p) => ({ ...p, warehouseBreakdown: breakdownByProduct.get(p.id) || [] }));
  }

  async findProductById(id: string): Promise<ProductEntity> {
    const prod = await this.productRepository.findOne({
      where: { id },
      relations: ['serials', 'category', 'supplier'],
    });
    if (!prod) {
      throw new NotFoundException(`Producto con ID ${id} no encontrado`);
    }
    return prod;
  }

  /** Desglose real de existencia por almacén de un producto a granel (fuente de verdad: inv.warehouse_stock). */
  async getProductWarehouseStock(productId: string): Promise<WarehouseStockEntity[]> {
    return this.warehouseStockRepository.find({
      where: { productId },
      relations: ['warehouse'],
      order: { quantity: 'DESC' },
    });
  }

  /**
   * Listado filtrable de TODO el material a granel con existencia real (>0)
   * en algún almacén -- la contraparte de `findEquipment` (equipo serializado)
   * para que "Trazabilidad de Equipos" pueda mostrar también lo que no tiene
   * serial/MAC en vez de limitarse a equipo individual.
   */
  async findBulkStock(filter: FilterBulkStockDto) {
    const page = filter.page || 1;
    const limit = filter.limit || 10;
    const skip = (page - 1) * limit;

    const query = this.warehouseStockRepository
      .createQueryBuilder('ws')
      .leftJoinAndSelect('ws.product', 'product')
      .leftJoinAndSelect('product.category', 'category')
      .leftJoinAndSelect('product.supplier', 'supplier')
      .leftJoinAndSelect('ws.warehouse', 'warehouse')
      .where('ws.quantity > 0');

    if (filter.warehouseId) query.andWhere('ws.warehouseId = :warehouseId', { warehouseId: filter.warehouseId });
    if (filter.categoryId) query.andWhere('category.id = :categoryId', { categoryId: filter.categoryId });
    if (filter.supplierId) query.andWhere('supplier.id = :supplierId', { supplierId: filter.supplierId });
    if (filter.sku) query.andWhere('product.sku = :sku', { sku: filter.sku });
    if (filter.search) {
      query.andWhere(
        '(product.name ILIKE :search OR product.sku ILIKE :search OR product.brand ILIKE :search OR product.model ILIKE :search OR product.barcode ILIKE :search)',
        { search: `%${filter.search}%` },
      );
    }

    const [data, total] = await query
      .orderBy('product.name', 'ASC')
      .addOrderBy('warehouse.name', 'ASC')
      .skip(skip)
      .take(limit)
      .getManyAndCount();

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  /**
   * Mueve `quantity` de un producto a granel de un almacén a otro -- la
   * contraparte de EquipmentMovementService.transferirAlmacen para material
   * sin serial/MAC. No cambia el agregado (`stockCurrent`): sale de un
   * almacén y entra al otro en la misma transacción, por eso ambas llamadas
   * a `adjustProductWarehouseStock` se anulan entre sí en el total.
   */
  async transferBulkStock(dto: TransferBulkStockDto, userId: string): Promise<ProductEntity> {
    const product = await this.productRepository.findOneBy({ id: dto.productId });
    if (!product) {
      throw new NotFoundException(`Producto ${dto.productId} no encontrado`);
    }
    if (product.requiresSerial) {
      throw new BadRequestException(
        'Este producto requiere serial/MAC; use la transferencia de equipo en Trazabilidad de Equipos, no esta',
      );
    }
    if (dto.fromWarehouseId === dto.toWarehouseId) {
      throw new BadRequestException('El almacén de origen y de destino no pueden ser el mismo');
    }

    return this.dataSource.transaction(async (manager) => {
      const warehouseRepo = manager.getRepository(WarehouseEntity);
      const [fromWarehouse, toWarehouse] = await Promise.all([
        warehouseRepo.findOneBy({ id: dto.fromWarehouseId }),
        warehouseRepo.findOneBy({ id: dto.toWarehouseId }),
      ]);
      if (!fromWarehouse) throw new NotFoundException(`Almacén ${dto.fromWarehouseId} no encontrado`);
      if (!toWarehouse) throw new NotFoundException(`Almacén ${dto.toWarehouseId} no encontrado`);

      const previousStock = product.stockCurrent;

      await adjustProductWarehouseStock(manager, product.id, dto.fromWarehouseId, -dto.quantity);
      await adjustProductWarehouseStock(manager, product.id, dto.toWarehouseId, dto.quantity);

      const updated = await manager.getRepository(ProductEntity).findOneByOrFail({ id: product.id });

      await manager.getRepository(StockMovementEntity).save(
        manager.getRepository(StockMovementEntity).create({
          productId: product.id,
          movementType: 'ADJUSTMENT',
          quantity: dto.quantity,
          previousStock,
          newStock: updated.stockCurrent,
          userId,
          notes: `Transferencia de ${dto.quantity} ${product.unitOfMeasure || 'UNIDAD'} de ${fromWarehouse.name} a ${toWarehouse.name}${dto.notes ? ` — ${dto.notes}` : ''}`,
        }),
      );

      return updated;
    });
  }

  async createProduct(dto: CreateProductDto): Promise<ProductEntity> {
    const existing = await this.productRepository.findOneBy({ sku: dto.sku });
    if (existing) {
      throw new BadRequestException(`Ya existe un producto con el SKU "${dto.sku}"`);
    }
    const product = this.productRepository.create(dto);
    return this.productRepository.save(product);
  }

  async updateProduct(id: string, dto: UpdateProductDto): Promise<ProductEntity> {
    const product = await this.productRepository.findOneBy({ id });
    if (!product) {
      throw new NotFoundException(`Producto con ID ${id} no encontrado`);
    }
    if (dto.sku && dto.sku !== product.sku) {
      const existing = await this.productRepository.findOneBy({ sku: dto.sku });
      if (existing && existing.id !== id) {
        throw new BadRequestException(`Ya existe un producto con el SKU "${dto.sku}"`);
      }
    }
    Object.assign(product, dto);
    return this.productRepository.save(product);
  }

  async findSerials(productId?: string, status?: string) {
    const query = this.serialRepository
      .createQueryBuilder('s')
      .leftJoinAndSelect('s.product', 'product')
      .leftJoinAndSelect('s.client', 'client');

    if (productId) query.andWhere('s.productId = :productId', { productId });
    if (status) query.andWhere('s.status = :status', { status });

    return query.orderBy('s.serialNumber', 'ASC').getMany();
  }

  /**
   * Asignación directa a cliente sin pasar por un técnico (ej. venta de mostrador
   * donde el cliente se lleva el equipo). Para el flujo normal de instalación en
   * campo (almacén → técnico → cliente), use EquipmentMovementService.
   */
  async assignSerial(dto: AssignSerialDto): Promise<SerialNumberEntity> {
    const serial = await this.serialRepository.findOne({
      where: { serialNumber: dto.serialNumber },
      relations: ['product'],
    });

    if (!serial) {
      throw new NotFoundException(`Serial ${dto.serialNumber} no encontrado`);
    }
    if (serial.status !== 'AVAILABLE' && serial.status !== 'RESERVED') {
      throw new BadRequestException(`El serial ${dto.serialNumber} no está disponible (Estado: ${serial.status})`);
    }

    serial.clientId = dto.clientId;
    serial.status = 'ASSIGNED_TO_CLIENT';
    serial.assignedAt = new Date();

    return this.serialRepository.save(serial);
  }

  /**
   * Para productos a granel, descuenta automáticamente del almacén activo
   * más antiguo (`resolveWarehouse` sin almacén explícito) -- el punto de
   * venta nunca pide elegir almacén.
   *
   * Para productos serializados, exige el/los serial(es) concretos que se
   * están vendiendo (uno por unidad) y los transfiere de verdad al cliente
   * vía EquipmentMovementService.instalarEnClienteDirectoWithManager --
   * antes solo se restaba el agregado sin tocar ningún SerialNumberEntity,
   * dejando la unidad física "disponible en almacén" para siempre en
   * Trazabilidad de Equipos y sin ninguna guarda de concurrencia real.
   */
  async reserveStockForSale(
    items: { productId: string; quantity: number; serialNumbers?: string[] }[],
    sale: { clientId: string; contractId?: string; userId: string },
    queryRunner?: QueryRunner,
  ): Promise<void> {
    const manager = queryRunner ? queryRunner.manager : this.dataSource.manager;
    const productRepo = manager.getRepository(ProductEntity);

    for (const item of items) {
      const prod = await productRepo.findOneBy({ id: item.productId });
      if (!prod) {
        throw new NotFoundException(`Producto ${item.productId} no encontrado para reserva`);
      }
      if (prod.stockCurrent < item.quantity) {
        throw new BadRequestException(`Stock insuficiente para el producto ${prod.name}. Disponible: ${prod.stockCurrent}, Solicitado: ${item.quantity}`);
      }

      if (prod.requiresSerial) {
        if (!item.serialNumbers || item.serialNumbers.length !== item.quantity) {
          throw new BadRequestException(
            `Debe indicar exactamente ${item.quantity} serial(es)/MAC para el producto "${prod.name}"`,
          );
        }
        if (new Set(item.serialNumbers).size !== item.serialNumbers.length) {
          throw new BadRequestException(`Seriales repetidos en la misma venta para el producto "${prod.name}"`);
        }

        for (const serialNumber of item.serialNumbers) {
          const serial = await manager.getRepository(SerialNumberEntity).findOneBy({ serialNumber });
          if (!serial) {
            throw new NotFoundException(`Serial "${serialNumber}" no encontrado`);
          }
          if (serial.productId !== prod.id) {
            throw new BadRequestException(`El serial "${serialNumber}" no corresponde al producto "${prod.name}"`);
          }
          await this.equipmentMovementService.instalarEnClienteDirectoWithManager(
            manager,
            serial.id,
            { clientId: sale.clientId, contractId: sale.contractId },
            sale.userId,
          );
        }
      } else {
        const warehouse = await resolveWarehouse(manager.getRepository(WarehouseEntity));
        await adjustProductWarehouseStock(manager, prod.id, warehouse.id, -item.quantity);
      }
    }
  }

  /**
   * Ingreso/salida manual de almacén ("reposición simple", sin orden de compra formal).
   * - Producto serializado + IN_PURCHASE: crea un EquipmentItem por cada serial enviado.
   * - Producto a granel: ajusta ProductEntity.stockCurrent y deja kardex en StockMovementEntity.
   */
  async recordMovement(dto: RecordMovementDto, userId: string) {
    const product = await this.productRepository.findOneBy({ id: dto.productId });
    if (!product) {
      throw new NotFoundException(`Producto ${dto.productId} no encontrado`);
    }

    if (product.requiresSerial) {
      return this.recordSerializedEntry(product, dto, userId);
    }
    return this.recordBulkMovement(product, dto, userId);
  }

  private async recordSerializedEntry(product: ProductEntity, dto: RecordMovementDto, userId: string) {
    if (dto.movementType !== 'IN_PURCHASE') {
      throw new BadRequestException(
        'Para productos serializados, use los endpoints de /inventory/equipment/* para todo movimiento distinto a un ingreso inicial',
      );
    }
    if (!dto.serials || dto.serials.length === 0) {
      throw new BadRequestException('Debe indicar la lista de seriales/MAC a ingresar para un producto serializado');
    }
    if (dto.quantity && dto.quantity !== dto.serials.length) {
      throw new BadRequestException(
        `La cantidad indicada (${dto.quantity}) no coincide con la cantidad de seriales enviados (${dto.serials.length})`,
      );
    }
    const serialSet = new Set(dto.serials.map((s) => s.serialNumber));
    const providedMacs = dto.serials.map((s) => s.macAddress).filter((mac): mac is string => !!mac);
    const macSet = new Set(providedMacs);
    if (serialSet.size !== dto.serials.length || macSet.size !== providedMacs.length) {
      throw new BadRequestException('Se enviaron seriales o direcciones MAC duplicadas en la misma solicitud');
    }

    const equipmentCreated: SerialNumberEntity[] = [];
    for (const item of dto.serials) {
      equipmentCreated.push(
        await this.equipmentMovementService.ingresarEquipo(
          {
            productId: product.id,
            serialNumber: item.serialNumber,
            macAddress: item.macAddress,
            warehouseId: dto.warehouseId,
          },
          userId,
        ),
      );
    }

    const updatedProduct = await this.productRepository.findOneByOrFail({ id: product.id });
    return { product: updatedProduct, equipmentCreated };
  }

  private async recordBulkMovement(product: ProductEntity, dto: RecordMovementDto, userId: string) {
    if (dto.serials && dto.serials.length > 0) {
      throw new BadRequestException('El producto no requiere seriales; no envíe la lista de seriales');
    }

    return this.dataSource.transaction(async (manager) => {
      const previousStock = product.stockCurrent;
      let delta: number;
      let quantityForKardex: number;

      if (dto.movementType === 'ADJUSTMENT') {
        if (!dto.adjustmentDelta) {
          throw new BadRequestException('Debe indicar adjustmentDelta (distinto de 0) para un movimiento de ajuste');
        }
        delta = dto.adjustmentDelta;
        quantityForKardex = Math.abs(delta);
      } else {
        if (!dto.quantity) {
          throw new BadRequestException('Debe indicar quantity para este tipo de movimiento');
        }
        delta = dto.movementType === 'IN_PURCHASE' || dto.movementType === 'IN_REPAIR_RETURN' ? dto.quantity : -dto.quantity;
        quantityForKardex = dto.quantity;
      }

      const warehouse = await resolveWarehouse(manager.getRepository(WarehouseEntity), dto.warehouseId);
      await adjustProductWarehouseStock(manager, product.id, warehouse.id, delta);
      const updated = await manager.getRepository(ProductEntity).findOneByOrFail({ id: product.id });

      await manager.getRepository(StockMovementEntity).save(
        manager.getRepository(StockMovementEntity).create({
          productId: product.id,
          movementType: dto.movementType,
          quantity: quantityForKardex,
          previousStock,
          newStock: updated.stockCurrent,
          userId,
          notes: dto.notes,
        }),
      );

      return updated;
    });
  }

  /** Lista liviana de técnicos activos para selectores de UI (sin datos sensibles como salario). */
  async listTechnicians(): Promise<{ id: string; cedula: string; jobTitle: string; username?: string }[]> {
    const employees = await this.employeeRepository.find({
      where: { isActive: true },
      relations: ['user', 'user.roles'],
    });
    return employees
      .filter((e) => e.user?.roles?.some((r) => r.name === 'TECNICO'))
      .map((e) => ({ id: e.id, cedula: e.cedula, jobTitle: e.jobTitle, username: e.user?.username }))
      .sort((a, b) => (a.username || '').localeCompare(b.username || ''));
  }

  async findWarehouses(): Promise<WarehouseEntity[]> {
    return this.warehouseRepository.find({
      relations: ['country', 'province', 'municipality', 'sector'],
      order: { name: 'ASC' },
    });
  }

  async findWarehouseById(id: string): Promise<WarehouseEntity> {
    const warehouse = await this.warehouseRepository.findOne({
      where: { id },
      relations: ['country', 'province', 'municipality', 'sector'],
    });
    if (!warehouse) {
      throw new NotFoundException(`Almacén con ID ${id} no encontrado`);
    }
    return warehouse;
  }

  async createWarehouse(dto: CreateWarehouseDto): Promise<WarehouseEntity> {
    const existing = await this.warehouseRepository.findOneBy({ name: dto.name });
    if (existing) {
      throw new BadRequestException(`Ya existe un almacén con el nombre "${dto.name}"`);
    }
    if (dto.code) {
      const existingCode = await this.warehouseRepository.findOneBy({ code: dto.code });
      if (existingCode) {
        throw new BadRequestException(`Ya existe un almacén con el código "${dto.code}"`);
      }
    }
    const warehouse = this.warehouseRepository.create(dto);
    const saved = await this.warehouseRepository.save(warehouse);
    return this.findWarehouseById(saved.id);
  }

  async updateWarehouse(id: string, dto: UpdateWarehouseDto): Promise<WarehouseEntity> {
    const warehouse = await this.warehouseRepository.findOneBy({ id });
    if (!warehouse) {
      throw new NotFoundException(`Almacén con ID ${id} no encontrado`);
    }

    if (dto.name && dto.name !== warehouse.name) {
      const existing = await this.warehouseRepository.findOneBy({ name: dto.name });
      if (existing && existing.id !== id) {
        throw new BadRequestException(`Ya existe un almacén con el nombre "${dto.name}"`);
      }
    }

    if (dto.code && dto.code !== warehouse.code) {
      const existingCode = await this.warehouseRepository.findOneBy({ code: dto.code });
      if (existingCode && existingCode.id !== id) {
        throw new BadRequestException(`Ya existe un almacén con el código "${dto.code}"`);
      }
    }

    Object.assign(warehouse, dto);
    await this.warehouseRepository.save(warehouse);
    return this.findWarehouseById(id);
  }

  // ---------- Categorías ----------

  async findAllCategories(): Promise<CategoryEntity[]> {
    return this.categoryRepository.find({ order: { name: 'ASC' } });
  }

  async findCategoryById(id: string): Promise<CategoryEntity> {
    const category = await this.categoryRepository.findOneBy({ id });
    if (!category) {
      throw new NotFoundException(`Categoría ${id} no encontrada`);
    }
    return category;
  }

  async createCategory(dto: CreateCategoryDto): Promise<CategoryEntity> {
    const existing = await this.categoryRepository.findOneBy({ code: dto.code });
    if (existing) {
      throw new BadRequestException(`Ya existe una categoría con el código "${dto.code}"`);
    }
    return this.categoryRepository.save(this.categoryRepository.create(dto));
  }

  async updateCategory(id: string, dto: UpdateCategoryDto): Promise<CategoryEntity> {
    const category = await this.findCategoryById(id);
    Object.assign(category, dto);
    return this.categoryRepository.save(category);
  }

  // ---------- Búsqueda unificada (escaneo rápido) ----------

  /**
   * Resuelve un código escaneado (serial, MAC o SKU) a un equipo o producto, en
   * ese orden. Pensado para alimentar el flujo de escaneo del Despacho por Lotes:
   * un equipo se agrega directo a la línea, un producto a granel pide cantidad.
   */
  async lookupByCode(
    code: string,
  ): Promise<{ type: 'EQUIPMENT'; equipment: SerialNumberEntity } | { type: 'PRODUCT'; product: ProductEntity }> {
    const trimmed = code?.trim();
    if (!trimmed) {
      throw new BadRequestException('Debe indicar un código para buscar');
    }

    const equipment = await this.serialRepository.findOne({
      where: [{ serialNumber: trimmed }, { macAddress: trimmed }],
      relations: ['product', 'product.category', 'product.supplier'],
    });
    if (equipment) {
      return { type: 'EQUIPMENT', equipment };
    }

    const product = await this.productRepository.findOne({
      where: [{ sku: trimmed }, { barcode: trimmed }, { manufacturerCode: trimmed }],
      relations: ['category', 'supplier'],
    });
    if (product) {
      return { type: 'PRODUCT', product };
    }

    throw new NotFoundException(`No se encontró ningún equipo ni producto con el código "${trimmed}"`);
  }

  // ---------- Proveedores ----------

  async findSuppliers(search?: string, isActive?: boolean): Promise<SupplierEntity[]> {
    const query = this.supplierRepository.createQueryBuilder('s').orderBy('s.businessName', 'ASC');
    if (isActive !== undefined) {
      query.andWhere('s.isActive = :isActive', { isActive });
    }
    if (search) {
      query.andWhere(
        '(s.businessName ILIKE :search OR s.tradeName ILIKE :search OR s.rnc ILIKE :search OR s.contactPerson ILIKE :search)',
        { search: `%${search}%` },
      );
    }
    return query.getMany();
  }

  async findSupplierById(id: string): Promise<SupplierEntity> {
    const supplier = await this.supplierRepository.findOneBy({ id });
    if (!supplier) {
      throw new NotFoundException(`Proveedor con ID ${id} no encontrado`);
    }
    return supplier;
  }

  async createSupplier(dto: CreateSupplierDto): Promise<SupplierEntity> {
    const existing = await this.supplierRepository.findOneBy({ rnc: dto.rnc });
    if (existing) {
      throw new BadRequestException(`Ya existe un proveedor registrado con el RNC "${dto.rnc}"`);
    }
    const supplier = this.supplierRepository.create(dto);
    return this.supplierRepository.save(supplier);
  }

  async updateSupplier(id: string, dto: UpdateSupplierDto): Promise<SupplierEntity> {
    const supplier = await this.supplierRepository.findOneBy({ id });
    if (!supplier) {
      throw new NotFoundException(`Proveedor con ID ${id} no encontrado`);
    }
    if (dto.rnc && dto.rnc !== supplier.rnc) {
      const existing = await this.supplierRepository.findOneBy({ rnc: dto.rnc });
      if (existing && existing.id !== id) {
        throw new BadRequestException(`Ya existe un proveedor registrado con el RNC "${dto.rnc}"`);
      }
    }
    Object.assign(supplier, dto);
    return this.supplierRepository.save(supplier);
  }
}
