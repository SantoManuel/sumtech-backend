import { BadRequestException, NotFoundException } from '@nestjs/common';

jest.mock('./services/warehouse-stock.util', () => ({
  adjustProductWarehouseStock: jest.fn(),
  resolveWarehouse: jest.fn(),
}));

import { InventoryService } from './inventory.service';
import { adjustProductWarehouseStock } from './services/warehouse-stock.util';
import { WarehouseEntity } from './entities/warehouse.entity';
import { ProductEntity } from './entities/product.entity';
import { StockMovementEntity } from './entities/stock-movement.entity';
import { SerialNumberEntity } from './entities/serial-number.entity';

/** Cubre solo `lookupByCode` (escaneo rápido) — el resto del servicio no tiene spec propio aún. */
describe('InventoryService.lookupByCode', () => {
  let serialRepository: any;
  let productRepository: any;
  let service: InventoryService;

  beforeEach(() => {
    serialRepository = { findOne: jest.fn() };
    productRepository = { findOne: jest.fn() };
    service = new InventoryService(
      {} as any,
      {} as any,
      productRepository,
      serialRepository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  it('rechaza un código vacío', async () => {
    await expect(service.lookupByCode('   ')).rejects.toThrow(BadRequestException);
  });

  it('resuelve un equipo cuando el código coincide con un serial o MAC', async () => {
    const equipment = { id: 'eq-1', serialNumber: 'SN-1' };
    serialRepository.findOne.mockResolvedValue(equipment);

    const result = await service.lookupByCode('SN-1');

    expect(result).toEqual({ type: 'EQUIPMENT', equipment });
    expect(productRepository.findOne).not.toHaveBeenCalled();
  });

  it('resuelve un producto a granel cuando el código coincide con un SKU', async () => {
    serialRepository.findOne.mockResolvedValue(null);
    const product = { id: 'p-1', sku: 'CON-SCAPC-100' };
    productRepository.findOne.mockResolvedValue(product);

    const result = await service.lookupByCode('CON-SCAPC-100');

    expect(result).toEqual({ type: 'PRODUCT', product });
  });

  it('lanza NotFoundException si el código no coincide con nada', async () => {
    serialRepository.findOne.mockResolvedValue(null);
    productRepository.findOne.mockResolvedValue(null);

    await expect(service.lookupByCode('CODIGO-INEXISTENTE')).rejects.toThrow(NotFoundException);
  });
});

describe('InventoryService.warehouses', () => {
  let warehouseRepository: any;
  let service: InventoryService;

  beforeEach(() => {
    warehouseRepository = {
      find: jest.fn().mockResolvedValue([{ id: 'wh-1', name: 'Almacén Central', code: 'WH-01' }]),
      findOne: jest.fn().mockResolvedValue({ id: 'wh-1', name: 'Almacén Central', code: 'WH-01' }),
      findOneBy: jest.fn(),
      create: jest.fn((dto) => ({ id: 'wh-new', ...dto })),
      save: jest.fn((w) => Promise.resolve(w)),
    };

    service = new InventoryService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      warehouseRepository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  it('lista todos los almacenes incluyendo relaciones geográficas', async () => {
    const warehouses = await service.findWarehouses();
    expect(warehouses).toHaveLength(1);
    expect(warehouseRepository.find).toHaveBeenCalledWith({
      relations: ['country', 'province', 'municipality', 'sector'],
      order: { name: 'ASC' },
    });
  });

  it('crea un almacén con código y ubicación geográfica', async () => {
    warehouseRepository.findOneBy.mockResolvedValue(null);
    const created = await service.createWarehouse({
      name: 'Sucursal Santiago',
      code: 'WH-STG-01',
      countryId: 'c-1',
      provinceId: 'p-1',
    });

    expect(created).toBeDefined();
    expect(warehouseRepository.save).toHaveBeenCalled();
  });

  it('rechaza crear un almacén con nombre duplicado', async () => {
    warehouseRepository.findOneBy.mockResolvedValue({ id: 'wh-1', name: 'Almacén Central' });
    await expect(
      service.createWarehouse({ name: 'Almacén Central' }),
    ).rejects.toThrow(BadRequestException);
  });

  it('actualiza un almacén existente', async () => {
    const existingWh = { id: 'wh-1', name: 'Almacén Original', code: 'WH-01' };
    warehouseRepository.findOneBy.mockImplementation(({ id, name, code }: any) => {
      if (id === 'wh-1') return Promise.resolve(existingWh);
      if (name === 'Almacén Actualizado') return Promise.resolve(null);
      if (code) return Promise.resolve(null);
      return Promise.resolve(null);
    });
    warehouseRepository.findOne.mockResolvedValue({ id: 'wh-1', name: 'Almacén Actualizado', code: 'WH-01' });

    const updated = await service.updateWarehouse('wh-1', {
      name: 'Almacén Actualizado',
      address: 'Nueva Dirección',
    });

    expect(updated.name).toBe('Almacén Actualizado');
    expect(warehouseRepository.save).toHaveBeenCalled();
  });
});

describe('InventoryService.productsAndSuppliers', () => {
  let productRepository: any;
  let supplierRepository: any;
  let service: InventoryService;

  beforeEach(() => {
    productRepository = {
      findOne: jest.fn(),
      findOneBy: jest.fn(),
      create: jest.fn((dto) => ({ id: 'p-new', ...dto })),
      save: jest.fn((p) => Promise.resolve(p)),
    };
    supplierRepository = {
      createQueryBuilder: jest.fn(() => ({
        orderBy: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([{ id: 'sup-1', rnc: '1-31-88990-2', businessName: 'Huawei' }]),
      })),
      findOneBy: jest.fn(),
      create: jest.fn((dto) => ({ id: 'sup-new', ...dto })),
      save: jest.fn((s) => Promise.resolve(s)),
    };

    service = new InventoryService(
      {} as any,
      {} as any,
      productRepository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      supplierRepository,
      {} as any,
    );
  });

  it('crea un producto con SKU y valida duplicados', async () => {
    productRepository.findOneBy.mockResolvedValue(null);
    const prod = await service.createProduct({
      sku: 'RB760IGS',
      name: 'Router MikroTik hEX S',
      categoryId: 'cat-1',
      brand: 'MikroTik',
      model: 'hEX S',
      costPrice: 4200,
      salePrice: 5800,
      stockMinimum: 5,
      requiresSerial: true,
    });

    expect(prod).toBeDefined();
    expect(productRepository.save).toHaveBeenCalled();
  });

  it('crea un proveedor con RNC y valida duplicados', async () => {
    supplierRepository.findOneBy.mockResolvedValue(null);
    const supplier = await service.createSupplier({
      rnc: '1-31-88990-2',
      businessName: 'Huawei Technologies Dominicana',
      tradeName: 'Huawei',
      email: 'ventas@huawei.do',
    });

    expect(supplier).toBeDefined();
    expect(supplierRepository.save).toHaveBeenCalled();
  });

  it('rechaza crear un proveedor con RNC duplicado', async () => {
    supplierRepository.findOneBy.mockResolvedValue({ id: 'sup-1', rnc: '1-31-88990-2' });
    await expect(
      service.createSupplier({
        rnc: '1-31-88990-2',
        businessName: 'Duplicado',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('actualiza un proveedor existente', async () => {
    const existing = { id: 'sup-1', rnc: '1-31-88990-2', businessName: 'Huawei' };
    supplierRepository.findOneBy.mockImplementation(({ id, rnc }: any) => {
      if (id === 'sup-1') return Promise.resolve(existing);
      return Promise.resolve(null);
    });

    const updated = await service.updateSupplier('sup-1', {
      tradeName: 'Huawei Technologies',
      phone: '(809) 555-0101',
    });

    expect(updated).toBeDefined();
    expect(supplierRepository.save).toHaveBeenCalled();
  });
});

describe('InventoryService.findAllProducts', () => {
  let productRepository: any;
  let service: InventoryService;
  let qb: any;

  beforeEach(() => {
    qb = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    };
    productRepository = { createQueryBuilder: jest.fn().mockReturnValue(qb) };

    service = new InventoryService({} as any, {} as any, productRepository, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  });

  it('sin filtro requiresSerial no agrega la cláusula WHERE correspondiente', async () => {
    await service.findAllProducts({ page: 1, limit: 10 } as any);
    expect(qb.andWhere).not.toHaveBeenCalledWith('p.requiresSerial = :requiresSerial', expect.anything());
  });

  it('requiresSerial=true filtra solo productos serializables', async () => {
    await service.findAllProducts({ page: 1, limit: 10, requiresSerial: true } as any);
    expect(qb.andWhere).toHaveBeenCalledWith('p.requiresSerial = :requiresSerial', { requiresSerial: true });
  });

  it('requiresSerial=false filtra solo productos a granel', async () => {
    await service.findAllProducts({ page: 1, limit: 10, requiresSerial: false } as any);
    expect(qb.andWhere).toHaveBeenCalledWith('p.requiresSerial = :requiresSerial', { requiresSerial: false });
  });
});



describe('InventoryService.findBulkStock', () => {
  let warehouseStockRepository: any;
  let service: InventoryService;
  let qb: any;

  beforeEach(() => {
    qb = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[{ id: 'ws-1' }], 1]),
    };
    warehouseStockRepository = { createQueryBuilder: jest.fn().mockReturnValue(qb) };

    service = new InventoryService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      warehouseStockRepository,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  it('siempre filtra por quantity > 0 y pagina el resultado', async () => {
    const result = await service.findBulkStock({ page: 1, limit: 10 } as any);
    expect(qb.where).toHaveBeenCalledWith('ws.quantity > 0');
    expect(result).toEqual({ data: [{ id: 'ws-1' }], total: 1, page: 1, limit: 10, totalPages: 1 });
  });

  it('aplica el filtro de almacén cuando se indica warehouseId', async () => {
    await service.findBulkStock({ warehouseId: 'w1' } as any);
    expect(qb.andWhere).toHaveBeenCalledWith('ws.warehouseId = :warehouseId', { warehouseId: 'w1' });
  });

  it('aplica categoría, proveedor, sku y búsqueda cuando se indican', async () => {
    await service.findBulkStock({ categoryId: 'c1', supplierId: 's1', sku: 'SKU-1', search: 'fusion' } as any);
    expect(qb.andWhere).toHaveBeenCalledWith('category.id = :categoryId', { categoryId: 'c1' });
    expect(qb.andWhere).toHaveBeenCalledWith('supplier.id = :supplierId', { supplierId: 's1' });
    expect(qb.andWhere).toHaveBeenCalledWith('product.sku = :sku', { sku: 'SKU-1' });
    expect(qb.andWhere).toHaveBeenCalledWith(
      '(product.name ILIKE :search OR product.sku ILIKE :search OR product.brand ILIKE :search OR product.model ILIKE :search OR product.barcode ILIKE :search)',
      { search: '%fusion%' },
    );
  });
});

describe('InventoryService.transferBulkStock', () => {
  let productRepository: any;
  let dataSource: any;
  let manager: any;
  let warehouseRepo: any;
  let productRepoInTx: any;
  let movementRepo: any;
  let service: InventoryService;

  beforeEach(() => {
    jest.clearAllMocks();
    productRepository = { findOneBy: jest.fn() };
    warehouseRepo = { findOneBy: jest.fn(({ id }: any) => Promise.resolve({ id, name: `Almacén ${id}` })) };
    productRepoInTx = { findOneByOrFail: jest.fn().mockResolvedValue({ id: 'p1', stockCurrent: 5 }) };
    movementRepo = { create: jest.fn((e: any) => e), save: jest.fn((e: any) => Promise.resolve(e)) };
    manager = {
      getRepository: jest.fn((entity: any) => {
        if (entity === WarehouseEntity) return warehouseRepo;
        if (entity === ProductEntity) return productRepoInTx;
        if (entity === StockMovementEntity) return movementRepo;
        return undefined;
      }),
    };
    dataSource = { transaction: jest.fn((cb: any) => cb(manager)) };

    service = new InventoryService(
      dataSource,
      {} as any,
      productRepository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  it('rechaza si el producto no existe', async () => {
    productRepository.findOneBy.mockResolvedValue(null);
    await expect(
      service.transferBulkStock({ productId: 'p1', fromWarehouseId: 'w1', toWarehouseId: 'w2', quantity: 2 } as any, 'user-1'),
    ).rejects.toThrow(NotFoundException);
  });

  it('rechaza si el producto requiere serial', async () => {
    productRepository.findOneBy.mockResolvedValue({ id: 'p1', requiresSerial: true });
    await expect(
      service.transferBulkStock({ productId: 'p1', fromWarehouseId: 'w1', toWarehouseId: 'w2', quantity: 2 } as any, 'user-1'),
    ).rejects.toThrow(BadRequestException);
  });

  it('rechaza si el almacén de origen y destino son el mismo', async () => {
    productRepository.findOneBy.mockResolvedValue({ id: 'p1', requiresSerial: false });
    await expect(
      service.transferBulkStock({ productId: 'p1', fromWarehouseId: 'w1', toWarehouseId: 'w1', quantity: 2 } as any, 'user-1'),
    ).rejects.toThrow(BadRequestException);
  });

  it('propaga el error si el almacén de origen no existe', async () => {
    productRepository.findOneBy.mockResolvedValue({ id: 'p1', requiresSerial: false });
    warehouseRepo.findOneBy.mockResolvedValueOnce(null);
    await expect(
      service.transferBulkStock({ productId: 'p1', fromWarehouseId: 'w1', toWarehouseId: 'w2', quantity: 2 } as any, 'user-1'),
    ).rejects.toThrow(NotFoundException);
  });

  it('descuenta del origen, incrementa el destino y registra el kardex sin cambiar el agregado', async () => {
    productRepository.findOneBy.mockResolvedValue({ id: 'p1', requiresSerial: false, unitOfMeasure: 'UNIDAD', stockCurrent: 5 });

    const result = await service.transferBulkStock(
      { productId: 'p1', fromWarehouseId: 'w1', toWarehouseId: 'w2', quantity: 2, notes: 'reparto' } as any,
      'user-1',
    );

    expect(adjustProductWarehouseStock).toHaveBeenCalledWith(manager, 'p1', 'w1', -2);
    expect(adjustProductWarehouseStock).toHaveBeenCalledWith(manager, 'p1', 'w2', 2);
    expect(movementRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ movementType: 'ADJUSTMENT', quantity: 2, previousStock: 5, newStock: 5 }),
    );
    expect(result.stockCurrent).toBe(5);
  });
});

describe('InventoryService.findLowStock', () => {
  let productRepository: any;
  let warehouseStockRepository: any;
  let service: InventoryService;
  let qb: any;

  beforeEach(() => {
    qb = {
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getMany: jest.fn(),
    };
    productRepository = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
    warehouseStockRepository = { find: jest.fn() };

    service = new InventoryService(
      {} as any,
      {} as any,
      productRepository,
      {} as any,
      {} as any,
      {} as any,
      warehouseStockRepository,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  it('no consulta warehouse_stock si no hay productos a granel en alerta', async () => {
    qb.getMany.mockResolvedValue([{ id: 'p-serial', requiresSerial: true, stockCurrent: 1, stockMinimum: 5 }]);

    const result = await service.findLowStock();

    expect(warehouseStockRepository.find).not.toHaveBeenCalled();
    expect(result[0].warehouseBreakdown).toEqual([]);
  });

  it('adjunta el desglose por almacén solo para productos a granel', async () => {
    qb.getMany.mockResolvedValue([
      { id: 'p-granel', requiresSerial: false, stockCurrent: 20, stockMinimum: 10 },
      { id: 'p-serial', requiresSerial: true, stockCurrent: 1, stockMinimum: 5 },
    ]);
    warehouseStockRepository.find.mockResolvedValue([
      { productId: 'p-granel', warehouseId: 'wh-1', quantity: 20, warehouse: { name: 'ALMACEN LEANDRO' } },
      { productId: 'p-granel', warehouseId: 'wh-2', quantity: 0, warehouse: { name: 'ALMACEN PRINCIPAL' } },
    ]);

    const result = await service.findLowStock();

    expect(warehouseStockRepository.find).toHaveBeenCalledWith({ where: { productId: expect.anything() }, relations: ['warehouse'] });
    const granel = result.find((p) => p.id === 'p-granel')!;
    expect(granel.warehouseBreakdown).toEqual([
      { warehouseId: 'wh-1', warehouseName: 'ALMACEN LEANDRO', quantity: 20 },
      { warehouseId: 'wh-2', warehouseName: 'ALMACEN PRINCIPAL', quantity: 0 },
    ]);
    const serial = result.find((p) => p.id === 'p-serial')!;
    expect(serial.warehouseBreakdown).toEqual([]);
  });
});

describe('InventoryService.reserveStockForSale', () => {
  let productRepository: any;
  let equipmentMovementService: any;
  let serialRepo: any;
  let manager: any;
  let service: InventoryService;

  beforeEach(() => {
    productRepository = { findOneBy: jest.fn() };
    serialRepo = { findOneBy: jest.fn() };
    equipmentMovementService = { instalarEnClienteDirectoWithManager: jest.fn().mockResolvedValue({}) };

    const repoMap = new Map<any, any>([
      [ProductEntity, productRepository],
      [SerialNumberEntity, serialRepo],
    ]);
    manager = { getRepository: jest.fn((entity: any) => repoMap.get(entity)) };

    service = new InventoryService(
      {} as any,
      equipmentMovementService,
      productRepository,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  const qr = () => ({ manager }) as any;

  it('rechaza si el producto no existe', async () => {
    productRepository.findOneBy.mockResolvedValue(null);
    await expect(
      service.reserveStockForSale([{ productId: 'p1', quantity: 1 }], { clientId: 'c1', userId: 'u1' }, qr()),
    ).rejects.toThrow(NotFoundException);
  });

  it('granel: rechaza si no hay stock agregado suficiente', async () => {
    productRepository.findOneBy.mockResolvedValue({ id: 'p1', name: 'Cable', requiresSerial: false, stockCurrent: 1 });
    await expect(
      service.reserveStockForSale([{ productId: 'p1', quantity: 5 }], { clientId: 'c1', userId: 'u1' }, qr()),
    ).rejects.toThrow(BadRequestException);
  });

  it('serializado: rechaza si no se envían seriales', async () => {
    productRepository.findOneBy.mockResolvedValue({ id: 'p1', name: 'Router', requiresSerial: true, stockCurrent: 5 });
    await expect(
      service.reserveStockForSale([{ productId: 'p1', quantity: 1 }], { clientId: 'c1', userId: 'u1' }, qr()),
    ).rejects.toThrow(BadRequestException);
    expect(equipmentMovementService.instalarEnClienteDirectoWithManager).not.toHaveBeenCalled();
  });

  it('serializado: rechaza si la cantidad de seriales no calza con quantity', async () => {
    productRepository.findOneBy.mockResolvedValue({ id: 'p1', name: 'Router', requiresSerial: true, stockCurrent: 5 });
    await expect(
      service.reserveStockForSale(
        [{ productId: 'p1', quantity: 2, serialNumbers: ['SN-1'] }],
        { clientId: 'c1', userId: 'u1' },
        qr(),
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('serializado: rechaza seriales repetidos en la misma venta', async () => {
    productRepository.findOneBy.mockResolvedValue({ id: 'p1', name: 'Router', requiresSerial: true, stockCurrent: 5 });
    await expect(
      service.reserveStockForSale(
        [{ productId: 'p1', quantity: 2, serialNumbers: ['SN-1', 'SN-1'] }],
        { clientId: 'c1', userId: 'u1' },
        qr(),
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('serializado: rechaza si el serial no existe', async () => {
    productRepository.findOneBy.mockResolvedValue({ id: 'p1', name: 'Router', requiresSerial: true, stockCurrent: 5 });
    serialRepo.findOneBy.mockResolvedValue(null);
    await expect(
      service.reserveStockForSale(
        [{ productId: 'p1', quantity: 1, serialNumbers: ['SN-404'] }],
        { clientId: 'c1', userId: 'u1' },
        qr(),
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('serializado: rechaza si el serial pertenece a otro producto', async () => {
    productRepository.findOneBy.mockResolvedValue({ id: 'p1', name: 'Router', requiresSerial: true, stockCurrent: 5 });
    serialRepo.findOneBy.mockResolvedValue({ id: 'eq-1', serialNumber: 'SN-1', productId: 'OTHER' });
    await expect(
      service.reserveStockForSale(
        [{ productId: 'p1', quantity: 1, serialNumbers: ['SN-1'] }],
        { clientId: 'c1', userId: 'u1' },
        qr(),
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('serializado: transfiere cada serial al cliente vía EquipmentMovementService, uno por uno', async () => {
    productRepository.findOneBy.mockResolvedValue({ id: 'p1', name: 'Router', requiresSerial: true, stockCurrent: 5 });
    serialRepo.findOneBy.mockImplementation(({ serialNumber }: any) =>
      Promise.resolve({ id: `eq-${serialNumber}`, serialNumber, productId: 'p1' }),
    );

    await service.reserveStockForSale(
      [{ productId: 'p1', quantity: 2, serialNumbers: ['SN-1', 'SN-2'] }],
      { clientId: 'client-1', contractId: 'contract-1', userId: 'user-1' },
      qr(),
    );

    expect(equipmentMovementService.instalarEnClienteDirectoWithManager).toHaveBeenCalledTimes(2);
    expect(equipmentMovementService.instalarEnClienteDirectoWithManager).toHaveBeenCalledWith(
      manager,
      'eq-SN-1',
      { clientId: 'client-1', contractId: 'contract-1' },
      'user-1',
    );
    expect(equipmentMovementService.instalarEnClienteDirectoWithManager).toHaveBeenCalledWith(
      manager,
      'eq-SN-2',
      { clientId: 'client-1', contractId: 'contract-1' },
      'user-1',
    );
  });
});
