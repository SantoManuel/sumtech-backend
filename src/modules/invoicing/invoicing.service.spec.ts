import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { NotFoundException, ConflictException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { InvoicingService } from './invoicing.service';
import { InvoiceEntity } from './entities/invoice.entity';
import { EcfSequenceEntity } from './entities/ecf-sequence.entity';
import { SaleEntity } from '../pos/entities/sale.entity';
import { SaleDetailEntity } from '../pos/entities/sale-detail.entity';
import { TicketEntity } from '../tickets/entities/ticket.entity';
import { ProductEntity } from '../inventory/entities/product.entity';
import { SerialNumberEntity } from '../inventory/entities/serial-number.entity';
import { ClientEntity } from '../clients/entities/client.entity';
import { ContractEntity } from '../clients/entities/contract.entity';
import { PlanEntity } from '../plans/entities/plan.entity';
import { DgiiXmlGeneratorService } from './dgii/dgii-xml-generator.service';
import { DgiiClientService } from './dgii/dgii-client.service';
import { DgiiSignerService } from './dgii/dgii-signer.service';
import { PdfGeneratorService } from '../printing/pdf-generator.service';
import { DataSource } from 'typeorm';
import { TENANT_DATA_SOURCE } from '../../common/tenancy/tenant-datasource.provider';
import { Role } from '../../common/enums/role.enum';
import { BillingSettingsEntity } from '../billing/entities/billing-settings.entity';
import { MinioStorageService } from '../storage/minio-storage.service';
import { TenantContextService } from '../../common/tenancy/tenant-context.service';

describe('InvoicingService', () => {
  let service: InvoicingService;
  let sequenceRepo: any;
  let invoiceRepo: any;
  let saleRepo: any;
  let qrSaleRepo: any;
  let qrSaleDetailRepo: any;
  let qrInvoiceRepo: any;
  let queryRunnerMock: any;
  let dataSourceMock: any;
  let billingSettingsRepoMock: any;
  let minioStorageMock: any;
  let tenantContextMock: any;

  beforeEach(async () => {
    sequenceRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((dto) => ({ ...dto, id: 'seq-1' })),
      save: jest.fn((entity) => Promise.resolve(entity)),
    };

    const invoiceQueryBuilder: any = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    invoiceRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((dto) => ({ ...dto, id: 'inv-1' })),
      save: jest.fn((entity) => Promise.resolve(entity)),
      createQueryBuilder: jest.fn(() => invoiceQueryBuilder),
    };

    saleRepo = {
      findOne: jest.fn(),
    };

    qrSaleRepo = {
      create: jest.fn((dto: any) => dto),
      save: jest.fn((entity: any) => Promise.resolve({ id: 'credit-sale-1', ...entity })),
    };
    qrSaleDetailRepo = {
      create: jest.fn((dto: any) => dto),
      save: jest.fn((entity: any) => Promise.resolve(entity)),
    };
    qrInvoiceRepo = {
      create: jest.fn((dto: any) => dto),
      save: jest.fn((entity: any) => Promise.resolve({ id: 'credit-note-1', ...entity })),
    };

    queryRunnerMock = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      manager: {
        getRepository: jest.fn((entity: any) => {
          if (entity === EcfSequenceEntity) return sequenceRepo;
          if (entity === SaleEntity) return qrSaleRepo;
          if (entity === SaleDetailEntity) return qrSaleDetailRepo;
          if (entity === InvoiceEntity) return qrInvoiceRepo;
          throw new Error(`Entidad no mockeada en queryRunner.manager.getRepository: ${entity?.name}`);
        }),
      },
    };
    billingSettingsRepoMock = {
      findOne: jest.fn().mockResolvedValue(null),
    };
    dataSourceMock = {
      createQueryRunner: jest.fn(() => queryRunnerMock),
      getRepository: jest.fn((entity: any) => {
        if (entity === BillingSettingsEntity) return billingSettingsRepoMock;
        return {};
      }),
    };
    minioStorageMock = {
      uploadBuffer: jest.fn().mockResolvedValue('tenant-1/invoices/inv-1/E310000000005.xml'),
    };
    tenantContextMock = {
      hasContext: jest.fn().mockReturnValue(true),
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getSlug: jest.fn().mockReturnValue('tenant-1-slug'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicingService,
        DgiiXmlGeneratorService,
        DgiiSignerService,
        {
          provide: DgiiClientService,
          useValue: {
            getConfig: jest.fn().mockReturnValue({
              rncEmisor: '131000000',
              razonSocialEmisor: 'SUMTECH TELECOM SRL',
            }),
            submitEcf: jest.fn().mockResolvedValue({
              trackId: 'TRK-DGII-123456',
              status: 'ACCEPTED',
              securityCode: 'A1B2C3',
              qrCodeUrl: 'https://ecf.dgii.gov.do/testecf/consultatimbre?rncemisor=131000000',
              signedXml: '<ECF></ECF>',
              responseMessage: 'Timbrado Aceptado',
              timestamp: new Date(),
            }),
            submitRfce: jest.fn().mockResolvedValue({
              trackId: 'TRK-RFCE-123456',
              status: 'ACCEPTED',
              securityCode: 'A1B2C3',
              qrCodeUrl: 'https://fc.dgii.gov.do/testecf/consultatimbrefc?rncemisor=131000000',
              signedXml: '<RFCE></RFCE>',
              responseMessage: 'Resumen RFCE Aceptado',
              timestamp: new Date(),
            }),
            queryTrackIdStatus: jest.fn().mockResolvedValue({
              trackId: 'TRK-DGII-123456',
              estado: 'ACEPTADO',
              mensaje: 'Comprobante procesado exitosamente',
            }),
          },
        },
        { provide: getRepositoryToken(InvoiceEntity), useValue: invoiceRepo },
        { provide: getRepositoryToken(EcfSequenceEntity), useValue: sequenceRepo },
        { provide: getRepositoryToken(SaleEntity), useValue: saleRepo },
        { provide: getRepositoryToken(TicketEntity), useValue: {} },
        { provide: getRepositoryToken(ProductEntity), useValue: {} },
        { provide: getRepositoryToken(SerialNumberEntity), useValue: {} },
        { provide: getRepositoryToken(ClientEntity), useValue: {} },
        { provide: getRepositoryToken(ContractEntity), useValue: {} },
        { provide: getRepositoryToken(PlanEntity), useValue: {} },
        {
          provide: PdfGeneratorService,
          useValue: {
            generateInvoiceA4Pdf: jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4 fake')),
          },
        },
        { provide: TENANT_DATA_SOURCE, useValue: dataSourceMock },
        { provide: MinioStorageService, useValue: minioStorageMock },
        { provide: TenantContextService, useValue: tenantContextMock },
      ],
    }).compile();

    service = module.get<InvoicingService>(InvoicingService);
  });

  it('debe estar definido', () => {
    expect(service).toBeDefined();
  });

  it('debe generar y reservar la secuencia correlativa de forma correcta para E31', async () => {
    sequenceRepo.findOne.mockResolvedValue({
      id: 'seq-e31',
      ncfType: 'E31',
      currentSequence: 5,
      endSequence: 10000,
      expiryDate: '31-12-2028',
    });

    const result = await service.getNextNcfSequence('E31');
    expect(result.ncfNumber).toBe('E310000000005');
    expect(result.expiryDate).toBe('31-12-2028');
    expect(sequenceRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        currentSequence: 6,
      }),
    );
  });

  it('debe emitir y timbrar una factura e-CF asociada a una venta', async () => {
    saleRepo.findOne.mockResolvedValue({
      id: 'sale-100',
      clientId: 'client-1',
      subtotal: 1000,
      itbisTotal: 180,
      grandTotal: 1180,
      client: {
        id: 'client-1',
        name: 'Cliente VIP',
        docType: 'RNC',
        docNumber: '131000001',
      },
      details: [
        {
          itemType: 'PLAN_SUBSCRIPTION',
          concept: 'Fibra Simétrica 100Mbps',
          quantity: 1,
          unitPrice: 1000,
          itbisAmount: 180,
          subtotal: 1000,
        },
      ],
    });

    sequenceRepo.findOne.mockResolvedValue({
      id: 'seq-e31',
      ncfType: 'E31',
      currentSequence: 1,
      endSequence: 1000,
    });

    const invoice = await service.emitInvoice({
      saleId: 'sale-100',
      ncfType: 'E31',
    });

    expect(invoice).toBeDefined();
    expect(invoice.ncfNumber).toBe('E310000000001');
    expect(invoice.dgiiStatus).toBe('ACCEPTED');
    expect(invoice.securityCode).toBe('A1B2C3');
    expect(invoiceRepo.save).toHaveBeenCalled();
  });

  describe('findAll', () => {
    it('aplica paginación por defecto (page=1, limit=15) y devuelve la forma paginada estándar', async () => {
      const result = await service.findAll({});

      expect(result).toEqual({ data: [], total: 0, page: 1, limit: 15, totalPages: 0 });
      expect(invoiceRepo.createQueryBuilder).toHaveBeenCalledWith('invoice');
    });

    it('aplica filtros de status y clientId cuando se proveen', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({ status: 'PENDING_PAYMENT', clientId: 'client-1', page: 2, limit: 10 });

      expect(qb.andWhere).toHaveBeenCalledWith('invoice.status = :status', { status: 'PENDING_PAYMENT' });
      expect(qb.andWhere).toHaveBeenCalledWith('invoice.clientId = :clientId', { clientId: 'client-1' });
      expect(qb.skip).toHaveBeenCalledWith(10);
      expect(qb.take).toHaveBeenCalledWith(10);
    });

    it('openOnly=true filtra por los 3 estados abiertos (PENDING_PAYMENT/EN_GRACIA/VENCIDA), no por un único status', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({ openOnly: true });

      expect(qb.andWhere).toHaveBeenCalledWith('invoice.status IN (:...openStatuses)', {
        openStatuses: ['PENDING_PAYMENT', 'EN_GRACIA', 'VENCIDA'],
      });
    });

    it('openOnly=true tiene prioridad sobre status si ambos vienen presentes', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({ openOnly: true, status: 'ISSUED' });

      expect(qb.andWhere).toHaveBeenCalledWith('invoice.status IN (:...openStatuses)', expect.anything());
      expect(qb.andWhere).not.toHaveBeenCalledWith('invoice.status = :status', { status: 'ISSUED' });
    });

    it('sin sortBy/sortDir mantiene el orden actual (issuedAt DESC) usado por /dashboard/facturas', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({});

      expect(qb.orderBy).toHaveBeenCalledWith('invoice.issuedAt', 'DESC');
    });

    it('aplica sortBy=dueDate/sortDir=ASC cuando se solicita (listado de cobro del POS)', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({ sortBy: 'dueDate', sortDir: 'ASC' });

      expect(qb.orderBy).toHaveBeenCalledWith('invoice.dueDate', 'ASC');
    });

    it('aplica el rango de fecha de vencimiento (dueDateFrom/dueDateTo) cuando se provee', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({ dueDateFrom: '2026-08-01', dueDateTo: '2026-08-31' });

      expect(qb.andWhere).toHaveBeenCalledWith('invoice.dueDate >= :dueDateFrom', { dueDateFrom: '2026-08-01' });
      expect(qb.andWhere).toHaveBeenCalledWith('invoice.dueDate <= :dueDateTo', { dueDateTo: '2026-08-31' });
    });

    it('no aplica filtro de fecha de vencimiento cuando no se provee', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({});

      expect(qb.andWhere).not.toHaveBeenCalledWith(expect.stringContaining('dueDate'), expect.anything());
    });

    it('dueStatus=OVERDUE filtra solo facturas cuya fecha de vencimiento ya pasó', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({ dueStatus: 'OVERDUE' });

      expect(qb.andWhere).toHaveBeenCalledWith('invoice.dueDate < CURRENT_DATE');
    });

    it('dueStatus=UPCOMING usa 7 días por defecto cuando no se especifica upcomingDays', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({ dueStatus: 'UPCOMING' });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'invoice.dueDate BETWEEN CURRENT_DATE AND CURRENT_DATE + make_interval(days => :upcomingDays)',
        { upcomingDays: 7 },
      );
    });

    it('dueStatus=UPCOMING respeta upcomingDays cuando se especifica', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({ dueStatus: 'UPCOMING', upcomingDays: 15 });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'invoice.dueDate BETWEEN CURRENT_DATE AND CURRENT_DATE + make_interval(days => :upcomingDays)',
        { upcomingDays: 15 },
      );
    });

    it('sin dueStatus no aplica ningún filtro de vencidas/próximas', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({});

      expect(qb.andWhere).not.toHaveBeenCalledWith('invoice.dueDate < CURRENT_DATE');
      expect(qb.andWhere).not.toHaveBeenCalledWith(expect.stringContaining('make_interval'), expect.anything());
    });

    it('aplica el join a la dirección primaria del cliente y filtra por sectorId cuando se provee', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({ sectorId: 'sector-1' });

      expect(qb.leftJoin).toHaveBeenCalledWith('client.addresses', 'address', 'address.isPrimary = true');
      expect(qb.andWhere).toHaveBeenCalledWith('address.sectorId = :sectorId', { sectorId: 'sector-1' });
    });

    it('sin sectorId no aplica el filtro de sector (aunque el join a addresses siempre se agrega)', async () => {
      const qb = invoiceRepo.createQueryBuilder();
      await service.findAll({});

      expect(qb.leftJoin).toHaveBeenCalledWith('client.addresses', 'address', 'address.isPrimary = true');
      expect(qb.andWhere).not.toHaveBeenCalledWith(expect.stringContaining('sectorId'), expect.anything());
    });
  });

  it('emitInvoice asigna clientId/contractId/montos propios de la factura (no solo los de la venta)', async () => {
    saleRepo.findOne.mockResolvedValue({
      id: 'sale-100',
      clientId: 'client-1',
      contractId: 'contract-9',
      subtotal: 1000,
      itbisTotal: 180,
      grandTotal: 1180,
      client: { id: 'client-1', name: 'Cliente VIP', docType: 'RNC', docNumber: '131000001' },
      details: [
        {
          itemType: 'PLAN_SUBSCRIPTION',
          concept: 'Fibra Simétrica 100Mbps',
          quantity: 1,
          unitPrice: 1000,
          itbisAmount: 180,
          subtotal: 1000,
        },
      ],
    });
    sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e31', ncfType: 'E31', currentSequence: 1, endSequence: 1000 });

    const invoice = await service.emitInvoice({ saleId: 'sale-100', ncfType: 'E31' });

    expect(invoice.clientId).toBe('client-1');
    expect(invoice.contractId).toBe('contract-9');
    expect(invoice.subtotal).toBe(1000);
    expect(invoice.itbisTotal).toBe(180);
    expect(invoice.grandTotal).toBe(1180);
    expect(invoice.status).toBe('ISSUED');
    expect(invoice.paidAt).toBeInstanceOf(Date);
  });

  describe('UnidadMedida y FechaVencimientoSecuencia en el XML e-CF (RI/DGII)', () => {
    it('declara UnidadMedida=43 (UND) solo para ítems de hardware, y la omite para servicios', async () => {
      saleRepo.findOne.mockResolvedValue({
        id: 'sale-200',
        clientId: 'client-1',
        subtotal: 1500,
        itbisTotal: 270,
        grandTotal: 1770,
        client: { id: 'client-1', name: 'Cliente VIP', docType: 'RNC', docNumber: '131000001' },
        details: [
          { itemType: 'PLAN_SUBSCRIPTION', concept: 'Fibra 100Mbps', quantity: 1, unitPrice: 1000, itbisAmount: 180, subtotal: 1000 },
          { itemType: 'PRODUCT_HARDWARE', concept: 'Router GPON', quantity: 1, unitPrice: 500, itbisAmount: 90, subtotal: 500 },
        ],
      });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e31', ncfType: 'E31', currentSequence: 1, endSequence: 1000, expiryDate: '31-12-2028' });
      const genSpy = jest.spyOn((service as any).xmlGenerator, 'generateEcfXml');

      await service.emitInvoice({ saleId: 'sale-200', ncfType: 'E31' });

      const callArgs = genSpy.mock.calls[0][0] as any;
      expect(callArgs.items[0].unidadMedida).toBeUndefined();
      expect(callArgs.items[1].unidadMedida).toBe(43);
      expect(callArgs.indicadorMontoGravado).toBe('0');
    });

    it('asigna IndicadorMontoGravado="0" en E31 cuando la factura tiene ítems gravados (evita error 176 DGII)', async () => {
      saleRepo.findOne.mockResolvedValue({
        id: 'sale-e31-gravado',
        clientId: 'client-1',
        subtotal: 1000,
        itbisTotal: 180,
        grandTotal: 1180,
        client: { id: 'client-1', name: 'Empresa Cliente', docType: 'RNC', docNumber: '131000001' },
        details: [
          { itemType: 'PLAN_SUBSCRIPTION', concept: 'Servicio Internet Fibra', quantity: 1, unitPrice: 1000, itbisAmount: 180, subtotal: 1000 },
        ],
      });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e31', ncfType: 'E31', currentSequence: 3, endSequence: 1000, expiryDate: '31-12-2028' });
      const genSpy = jest.spyOn((service as any).xmlGenerator, 'generateEcfXml');

      await service.emitInvoice({ saleId: 'sale-e31-gravado', ncfType: 'E31' });

      expect(genSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          ncfType: 'E31',
          indicadorMontoGravado: '0',
        }),
      );
    });

    it('omite IndicadorMontoGravado en E31 cuando todos los ítems son exentos', async () => {
      saleRepo.findOne.mockResolvedValue({
        id: 'sale-e31-exento',
        clientId: 'client-1',
        subtotal: 1000,
        itbisTotal: 0,
        grandTotal: 1000,
        client: { id: 'client-1', name: 'Empresa Exenta', docType: 'RNC', docNumber: '131000001' },
        details: [
          { itemType: 'PLAN_SUBSCRIPTION', concept: 'Servicio Exento', quantity: 1, unitPrice: 1000, itbisAmount: 0, subtotal: 1000 },
        ],
      });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e31', ncfType: 'E31', currentSequence: 4, endSequence: 1000, expiryDate: '31-12-2028' });
      const genSpy = jest.spyOn((service as any).xmlGenerator, 'generateEcfXml');

      await service.emitInvoice({ saleId: 'sale-e31-exento', ncfType: 'E31' });

      expect(genSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          ncfType: 'E31',
          indicadorMontoGravado: undefined,
        }),
      );
    });

    it('en comprobantes E44 (Regímenes Especiales), fuerza IndicadorFacturacion="4" y anula ITBIS/CDT/ISC (evita error 244 DGII)', async () => {
      saleRepo.findOne.mockResolvedValue({
        id: 'sale-e44',
        clientId: 'client-zf',
        subtotal: 50000,
        itbisTotal: 9000,
        cdtAmount: 1000,
        iscTotal: 5000,
        grandTotal: 65000,
        client: { id: 'client-zf', name: 'Zona Franca Santiago S.A.', docType: 'RNC', docNumber: '131880681' },
        details: [
          { itemType: 'PLAN_SUBSCRIPTION', concept: 'Enlace Dedicado 1Gbps', quantity: 1, unitPrice: 50000, itbisAmount: 9000, subtotal: 50000 },
        ],
      });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e44', ncfType: 'E44', currentSequence: 2, endSequence: 1000, expiryDate: '31-12-2028' });
      const genSpy = jest.spyOn((service as any).xmlGenerator, 'generateEcfXml');

      await service.emitInvoice({ saleId: 'sale-e44', ncfType: 'E44' });

      const payload = genSpy.mock.calls[genSpy.mock.calls.length - 1][0] as any;
      expect(payload.ncfType).toBe('E44');
      expect(payload.items[0].indicadorFacturacion).toBe('4');
      expect(payload.items[0].itbisRate).toBe(0);
      expect(payload.items[0].itbisMonto).toBe(0);
      expect(payload.items[0].tiposImpuestoAdicional).toBeUndefined();
      expect(payload.impuestosAdicionales).toBeUndefined();
      expect(payload.indicadorMontoGravado).toBeUndefined();
    });

    it('pasa el vencimiento real de la secuencia (no un valor fijo) como FechaVencimientoSecuencia', async () => {
      saleRepo.findOne.mockResolvedValue({
        id: 'sale-201',
        clientId: 'client-1',
        subtotal: 1000,
        itbisTotal: 180,
        grandTotal: 1180,
        client: { id: 'client-1', name: 'Cliente VIP', docType: 'RNC', docNumber: '131000001' },
        details: [{ itemType: 'PLAN_SUBSCRIPTION', concept: 'Fibra 100Mbps', quantity: 1, unitPrice: 1000, itbisAmount: 180, subtotal: 1000 }],
      });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e31', ncfType: 'E31', currentSequence: 1, endSequence: 1000, expiryDate: '15-06-2027' });
      const genSpy = jest.spyOn((service as any).xmlGenerator, 'generateEcfXml');

      await service.emitInvoice({ saleId: 'sale-201', ncfType: 'E31' });

      expect(genSpy).toHaveBeenCalledWith(expect.objectContaining({ fechaVencimientoSecuencia: '15-06-2027' }));
    });

    it('persiste ncfExpiryDate en la factura para E31 (crédito fiscal), no para E32 (consumo)', async () => {
      const baseSale = {
        id: 'sale-202',
        clientId: 'client-1',
        subtotal: 1000,
        itbisTotal: 180,
        grandTotal: 1180,
        client: { id: 'client-1', name: 'Cliente VIP', docType: 'RNC', docNumber: '131000001' },
        details: [{ itemType: 'PLAN_SUBSCRIPTION', concept: 'Fibra 100Mbps', quantity: 1, unitPrice: 1000, itbisAmount: 180, subtotal: 1000 }],
      };

      saleRepo.findOne.mockResolvedValue({ ...baseSale, id: 'sale-e31' });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e31', ncfType: 'E31', currentSequence: 1, endSequence: 1000, expiryDate: '31-12-2028' });
      const e31Invoice = await service.emitInvoice({ saleId: 'sale-e31', ncfType: 'E31' });
      expect(e31Invoice.ncfExpiryDate).toBe('31-12-2028');

      saleRepo.findOne.mockResolvedValue({ ...baseSale, id: 'sale-e32' });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e32', ncfType: 'E32', currentSequence: 1, endSequence: 1000, expiryDate: '31-12-2028' });
      const e32Invoice = await service.emitInvoice({ saleId: 'sale-e32', ncfType: 'E32' });
      expect(e32Invoice.ncfExpiryDate).toBeUndefined();
    });
  });

  describe('getReceiptMetadata — unidadMedida por ítem', () => {
    it('etiqueta hardware como UND y todo lo demás como SERV', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-1',
        status: 'ISSUED',
        ncfNumber: 'E3200000001',
        ncfType: 'E32',
        issuedAt: new Date('2026-08-01'),
        sale: {
          id: 'sale-1',
          paymentMethod: 'CASH',
          subtotal: 1500,
          discountAmount: 0,
          itbisTotal: 270,
          grandTotal: 1770,
          client: { name: 'Cliente VIP', docType: 'RNC', docNumber: '131000001' },
          details: [
            { itemType: 'PLAN_SUBSCRIPTION', concept: 'Fibra 100Mbps', quantity: 1, unitPrice: 1000, itbisAmount: 180, subtotal: 1000 },
            { itemType: 'PRODUCT_HARDWARE', concept: 'Router GPON', quantity: 1, unitPrice: 500, itbisAmount: 90, subtotal: 500 },
          ],
        },
      });

      const metadata = await service.getReceiptMetadata('inv-1');
      expect(metadata.sale.details[0].unidadMedida).toBe('SERV');
      expect(metadata.sale.details[1].unidadMedida).toBe('UND');
    });
  });

  describe('settleInvoice', () => {
    it('lanza NotFoundException si la factura no existe', async () => {
      invoiceRepo.findOne.mockResolvedValue(null);

      await expect(service.settleInvoice('inv-x', {} as any, 'E32')).rejects.toThrow(NotFoundException);
    });

    it('lanza ConflictException si la factura no está PENDING_PAYMENT', async () => {
      invoiceRepo.findOne.mockResolvedValue({ id: 'inv-1', status: 'ISSUED' });

      await expect(service.settleInvoice('inv-1', {} as any, 'E32')).rejects.toThrow(ConflictException);
    });

    it('SÍ liquida una factura EN_GRACIA (regresión: no debe volverse incobrable al envejecer)', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-1',
        status: 'EN_GRACIA',
        subtotal: 2195,
        itbisTotal: 395.1,
        cdtAmount: 0,
        grandTotal: 2590.1,
      });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e32', ncfType: 'E32', currentSequence: 1, endSequence: 1000 });

      const sale = {
        id: 'sale-200',
        clientId: 'client-1',
        subtotal: 2195,
        itbisTotal: 395.1,
        grandTotal: 2590.1,
        client: { docType: 'CEDULA', docNumber: '00112223334', name: 'Juan Perez' },
        details: [],
      };

      const invoice = await service.settleInvoice('inv-1', sale as any, 'E32');
      expect(invoice.status).toBe('ISSUED');
    });

    it('SÍ liquida una factura VENCIDA (regresión: no debe volverse incobrable al envejecer)', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-1',
        status: 'VENCIDA',
        subtotal: 2195,
        itbisTotal: 395.1,
        cdtAmount: 0,
        grandTotal: 2590.1,
      });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e32', ncfType: 'E32', currentSequence: 1, endSequence: 1000 });

      const sale = {
        id: 'sale-200',
        clientId: 'client-1',
        subtotal: 2195,
        itbisTotal: 395.1,
        grandTotal: 2590.1,
        client: { docType: 'CEDULA', docNumber: '00112223334', name: 'Juan Perez' },
        details: [],
      };

      const invoice = await service.settleInvoice('inv-1', sale as any, 'E32');
      expect(invoice.status).toBe('ISSUED');
    });

    it('timbra y liquida una factura PENDING_PAYMENT, asignando NCF y marcándola ISSUED', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-1',
        status: 'PENDING_PAYMENT',
        subtotal: 2195,
        itbisTotal: 395.1,
        cdtAmount: 43.9,
        grandTotal: 2634,
        concept: 'Combo Dúo - Septiembre 2026',
      });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e32', ncfType: 'E32', currentSequence: 1, endSequence: 1000 });

      const sale = {
        id: 'sale-200',
        clientId: 'client-1',
        subtotal: 2195,
        itbisTotal: 395.1,
        grandTotal: 2634,
        client: { id: 'client-1', name: 'Juan Perez', docType: 'CEDULA', docNumber: '00112223334' },
        details: [
          {
            itemType: 'PLAN_SUBSCRIPTION',
            concept: 'Combo Dúo - Septiembre 2026',
            quantity: 1,
            unitPrice: 2195,
            itbisAmount: 395.1,
            subtotal: 2195,
          },
        ],
      };

      const invoice = await service.settleInvoice('inv-1', sale as any, 'E32');

      expect(invoice.status).toBe('ISSUED');
      expect(invoice.saleId).toBe('sale-200');
      expect(invoice.ncfNumber).toBe('E320000000001');
      expect(invoice.paidAt).toBeInstanceOf(Date);
      expect(invoiceRepo.save).toHaveBeenCalled();
    });

    it('declara el CDT de la factura como impuesto adicional (código 002) en el XML e-CF', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-1',
        status: 'PENDING_PAYMENT',
        subtotal: 2195,
        itbisTotal: 395.1,
        cdtAmount: 43.9,
        grandTotal: 2634,
      });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e32', ncfType: 'E32', currentSequence: 1, endSequence: 1000 });
      const genSpy = jest.spyOn((service as any).xmlGenerator, 'generateEcfXml');

      const sale = {
        id: 'sale-200',
        clientId: 'client-1',
        subtotal: 2195,
        itbisTotal: 395.1,
        grandTotal: 2634,
        client: { docType: 'CEDULA', docNumber: '00112223334', name: 'Juan Perez' },
        details: [
          {
            itemType: 'PLAN_SUBSCRIPTION',
            concept: 'Combo Dúo',
            quantity: 1,
            unitPrice: 2195,
            itbisAmount: 395.1,
            subtotal: 2195,
          },
        ],
      };

      await service.settleInvoice('inv-1', sale as any, 'E32');

      expect(genSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          impuestosAdicionales: [expect.objectContaining({ tipoImpuesto: '002', monto: 43.9 })],
        }),
      );
    });

    it('no incluye impuestos adicionales en el XML si la factura no tiene CDT', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-1',
        status: 'PENDING_PAYMENT',
        subtotal: 1250,
        itbisTotal: 225,
        cdtAmount: 0,
        grandTotal: 1475,
      });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e32', ncfType: 'E32', currentSequence: 1, endSequence: 1000 });
      const genSpy = jest.spyOn((service as any).xmlGenerator, 'generateEcfXml');

      const sale = {
        id: 'sale-201',
        clientId: 'client-1',
        subtotal: 1250,
        itbisTotal: 225,
        grandTotal: 1475,
        client: { docType: 'CEDULA', docNumber: '00112223335', name: 'Ana Gomez' },
        details: [
          {
            itemType: 'PLAN_SUBSCRIPTION',
            concept: 'Fibra 50',
            quantity: 1,
            unitPrice: 1250,
            itbisAmount: 225,
            subtotal: 1250,
          },
        ],
      };

      await service.settleInvoice('inv-1', sale as any, 'E32');

      expect(genSpy).toHaveBeenCalledWith(expect.objectContaining({ impuestosAdicionales: undefined }));
    });
  });

  describe('voidInvoice', () => {
    it('lanza NotFoundException si la factura no existe', async () => {
      invoiceRepo.findOne.mockResolvedValue(null);

      await expect(service.voidInvoice('inv-x')).rejects.toThrow(NotFoundException);
    });

    it('anula una factura PENDING_PAYMENT', async () => {
      invoiceRepo.findOne.mockResolvedValue({ id: 'inv-1', status: 'PENDING_PAYMENT' });

      const result = await service.voidInvoice('inv-1');

      expect(result.status).toBe('VOIDED');
      expect(invoiceRepo.save).toHaveBeenCalledWith(expect.objectContaining({ status: 'VOIDED' }));
    });

    it('anula una factura EN_GRACIA (regresión: sigue sin NCF, sigue siendo anulable)', async () => {
      invoiceRepo.findOne.mockResolvedValue({ id: 'inv-1', status: 'EN_GRACIA' });

      const result = await service.voidInvoice('inv-1');

      expect(result.status).toBe('VOIDED');
    });

    it('anula una factura VENCIDA (regresión: sigue sin NCF, sigue siendo anulable)', async () => {
      invoiceRepo.findOne.mockResolvedValue({ id: 'inv-1', status: 'VENCIDA' });

      const result = await service.voidInvoice('inv-1');

      expect(result.status).toBe('VOIDED');
    });

    it('lanza ConflictException si la factura ya está ISSUED (requiere Nota de Crédito)', async () => {
      invoiceRepo.findOne.mockResolvedValue({ id: 'inv-1', status: 'ISSUED' });

      await expect(service.voidInvoice('inv-1')).rejects.toThrow(ConflictException);
    });

    it('sí anula una factura ISSUED si dgiiStatus es REJECTED (regresión: factura colisionada/rechazada)', async () => {
      invoiceRepo.findOne.mockResolvedValue({ id: 'inv-1', status: 'ISSUED', dgiiStatus: 'REJECTED' });

      const result = await service.voidInvoice('inv-1');

      expect(result.status).toBe('VOIDED');
    });

    it('lanza ConflictException si la factura ya está VOIDED', async () => {
      invoiceRepo.findOne.mockResolvedValue({ id: 'inv-1', status: 'VOIDED' });

      await expect(service.voidInvoice('inv-1')).rejects.toThrow(ConflictException);
    });
  });

  describe('createCreditNote', () => {
    const makeIssuedInvoice = (overrides: any = {}) => ({
      id: 'inv-original',
      status: 'ISSUED',
      ncfNumber: 'E310000001701',
      issuedAt: new Date(),
      clientId: 'client-1',
      contractId: 'contract-1',
      subtotal: 1000,
      itbisTotal: 180,
      cdtAmount: 0,
      grandTotal: 1180,
      sale: {
        userId: 'user-cajero-1',
        paymentMethod: 'CASH',
        details: [
          { itemType: 'PLAN_SUBSCRIPTION', itemId: 'plan-1', concept: 'Fibra 100', quantity: 1, unitPrice: 1000, itbisAmount: 180, subtotal: 1000 },
        ],
      },
      ...overrides,
    });

    beforeEach(() => {
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e34', ncfType: 'E34', currentSequence: 1, endSequence: 1000 });
    });

    it('lanza NotFoundException si la factura original no existe', async () => {
      invoiceRepo.findOne.mockResolvedValueOnce(null);

      await expect(service.createCreditNote('inv-x', 'Motivo', 'user-1', [Role.ADMIN])).rejects.toThrow(
        NotFoundException,
      );
    });

    it('lanza ConflictException si la factura no está ISSUED', async () => {
      invoiceRepo.findOne.mockResolvedValueOnce(makeIssuedInvoice({ status: 'PENDING_PAYMENT' }));

      await expect(
        service.createCreditNote('inv-original', 'Motivo', 'user-1', [Role.ADMIN]),
      ).rejects.toThrow(ConflictException);
    });

    it('lanza ConflictException si se intenta anular una Nota de Crédito (encadenamiento)', async () => {
      invoiceRepo.findOne.mockResolvedValueOnce(makeIssuedInvoice({ ncfType: 'E34' }));

      await expect(
        service.createCreditNote('inv-original', 'Motivo', 'user-1', [Role.ADMIN]),
      ).rejects.toThrow(ConflictException);
    });

    it('lanza ConflictException si ya existe una Nota de Crédito para esta factura', async () => {
      invoiceRepo.findOne
        .mockResolvedValueOnce(makeIssuedInvoice())
        .mockResolvedValueOnce({ id: 'credit-note-existing', ncfNumber: 'E340000000001' });

      await expect(
        service.createCreditNote('inv-original', 'Motivo', 'user-1', [Role.ADMIN]),
      ).rejects.toThrow(ConflictException);
    });

    it('CAJERO no puede anular una factura que no cobró él mismo', async () => {
      invoiceRepo.findOne
        .mockResolvedValueOnce(makeIssuedInvoice({ sale: { userId: 'otro-cajero', details: [] } }))
        .mockResolvedValueOnce(null);

      await expect(
        service.createCreditNote('inv-original', 'Motivo', 'user-cajero-1', [Role.CAJERO]),
      ).rejects.toThrow(ForbiddenException);
    });

    it('CAJERO no puede anular una factura de más de 48 horas, aunque la haya cobrado él mismo', async () => {
      const oldDate = new Date(Date.now() - 49 * 60 * 60 * 1000);
      invoiceRepo.findOne
        .mockResolvedValueOnce(makeIssuedInvoice({ issuedAt: oldDate, sale: { userId: 'user-cajero-1', details: [] } }))
        .mockResolvedValueOnce(null);

      await expect(
        service.createCreditNote('inv-original', 'Motivo', 'user-cajero-1', [Role.CAJERO]),
      ).rejects.toThrow(ConflictException);
    });

    it('CAJERO sí puede anular su propia factura dentro de las 48 horas', async () => {
      invoiceRepo.findOne.mockResolvedValueOnce(makeIssuedInvoice()).mockResolvedValueOnce(null);

      const result = await service.createCreditNote('inv-original', 'Motivo válido', 'user-cajero-1', [Role.CAJERO]);

      expect(result.ncfType).toBe('E34');
      expect(result.originalInvoiceId).toBe('inv-original');
      expect(result.ncfModificado).toBe('E310000001701');
      expect(result.grandTotal).toBe(1180);
    });

    it('CAJERO respeta la ventana configurada dinámicamente en BillingSettingsEntity (ej. 24 horas)', async () => {
      billingSettingsRepoMock.findOne.mockResolvedValue({ cashierVoidWindowHours: 24 });
      const issued25HoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
      invoiceRepo.findOne
        .mockResolvedValueOnce(makeIssuedInvoice({ issuedAt: issued25HoursAgo, sale: { userId: 'user-cajero-1', details: [] } }))
        .mockResolvedValueOnce(null);

      await expect(
        service.createCreditNote('inv-original', 'Motivo', 'user-cajero-1', [Role.CAJERO]),
      ).rejects.toThrow('Esta factura tiene más de 24 horas desde su emisión');
    });

    it('CAJERO sí puede anular si está dentro de la ventana configurada dinámicamente (ej. 72 horas)', async () => {
      billingSettingsRepoMock.findOne.mockResolvedValue({ cashierVoidWindowHours: 72 });
      const issued50HoursAgo = new Date(Date.now() - 50 * 60 * 60 * 1000);
      invoiceRepo.findOne
        .mockResolvedValueOnce(makeIssuedInvoice({ issuedAt: issued50HoursAgo, sale: { userId: 'user-cajero-1', details: [] } }))
        .mockResolvedValueOnce(null);

      const result = await service.createCreditNote('inv-original', 'Anulación dentro de 72h', 'user-cajero-1', [Role.CAJERO]);
      expect(result.ncfType).toBe('E34');
      expect(result.originalInvoiceId).toBe('inv-original');
    });

    it('ADMIN puede anular cualquier factura sin restricción de autoría/tiempo', async () => {
      const oldDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
      invoiceRepo.findOne
        .mockResolvedValueOnce(makeIssuedInvoice({ issuedAt: oldDate, sale: { userId: 'otro-usuario', details: [] } }))
        .mockResolvedValueOnce(null);

      const result = await service.createCreditNote('inv-original', 'Motivo', 'admin-1', [Role.ADMIN]);

      expect(result.ncfType).toBe('E34');
    });

    it('indicadorNotaCredito es "0" cuando la Nota de Crédito se emite dentro de 30 días', async () => {
      invoiceRepo.findOne.mockResolvedValueOnce(makeIssuedInvoice()).mockResolvedValueOnce(null);
      const genSpy = jest.spyOn((service as any).xmlGenerator, 'generateEcfXml');

      await service.createCreditNote('inv-original', 'Motivo', 'admin-1', [Role.ADMIN]);

      expect(genSpy).toHaveBeenCalledWith(expect.objectContaining({ indicadorNotaCredito: '0' }));
    });

    it('indicadorNotaCredito es "1" cuando la Nota de Crédito se emite después de 30 días', async () => {
      const oldDate = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000);
      invoiceRepo.findOne.mockResolvedValueOnce(makeIssuedInvoice({ issuedAt: oldDate })).mockResolvedValueOnce(null);
      const genSpy = jest.spyOn((service as any).xmlGenerator, 'generateEcfXml');

      await service.createCreditNote('inv-original', 'Motivo', 'admin-1', [Role.ADMIN]);

      expect(genSpy).toHaveBeenCalledWith(expect.objectContaining({ indicadorNotaCredito: '1' }));
    });

    it('hace rollback de la transacción si falla el envío a la DGII', async () => {
      invoiceRepo.findOne.mockResolvedValueOnce(makeIssuedInvoice()).mockResolvedValueOnce(null);
      qrSaleRepo.save.mockRejectedValueOnce(new Error('DB down'));

      await expect(service.createCreditNote('inv-original', 'Motivo', 'admin-1', [Role.ADMIN])).rejects.toThrow(
        'DB down',
      );
      expect(queryRunnerMock.rollbackTransaction).toHaveBeenCalled();
      expect(queryRunnerMock.commitTransaction).not.toHaveBeenCalled();
    });
  });

  describe('generateInvoicePdf', () => {
    it('arma los metadatos del recibo y delega la generación del PDF A4 al PdfGeneratorService', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-1',
        status: 'ISSUED',
        ncfNumber: 'E3200000001',
        ncfType: 'E32',
        securityCode: 'A1B2C3',
        issuedAt: new Date('2026-08-01'),
        contingencyMode: false,
        sale: {
          id: 'sale-1',
          paymentMethod: 'CASH',
          subtotal: 1000,
          discountAmount: 0,
          itbisTotal: 180,
          grandTotal: 1180,
          client: { name: 'Cliente VIP', docType: 'RNC', docNumber: '131000001', email: 'a@a.com' },
          details: [{ concept: 'Fibra 100', quantity: 1, unitPrice: 1000, itbisAmount: 180, subtotal: 1000 }],
        },
      });

      const pdfGenerator = (service as any).pdfGenerator as { generateInvoiceA4Pdf: jest.Mock };
      const buffer = await service.generateInvoicePdf('inv-1');

      expect(buffer.toString('latin1')).toContain('%PDF-1.4');
      expect(pdfGenerator.generateInvoiceA4Pdf).toHaveBeenCalledWith(
        expect.objectContaining({
          invoice: expect.objectContaining({ ncfNumber: 'E3200000001' }),
          client: expect.objectContaining({ name: 'Cliente VIP' }),
        }),
      );
    });

    it('genera el PDF en modo Aviso de Cobro / Proforma si la factura está PENDING_PAYMENT (sin venta asociada)', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-2',
        status: 'PENDING_PAYMENT',
        sale: null,
        subtotal: 1500,
        itbisTotal: 270,
        grandTotal: 1770,
        concept: 'Plan Fibra 50Mbps - Octubre 2026',
        dueDate: '2026-10-31',
        billingPeriodStart: '2026-10-01',
        billingPeriodEnd: '2026-10-31',
        client: { name: 'Juan Pérez', docType: 'CEDULA', docNumber: '001-0000000-0', email: 'juan@correo.com' },
      });

      const pdfGenerator = (service as any).pdfGenerator as { generateInvoiceA4Pdf: jest.Mock };
      const buffer = await service.generateInvoicePdf('inv-2');

      expect(buffer.toString('latin1')).toContain('%PDF-1.4');
      expect(pdfGenerator.generateInvoiceA4Pdf).toHaveBeenCalledWith(
        expect.objectContaining({
          invoice: expect.objectContaining({
            isProforma: true,
            ncfType: 'AVISO DE COBRO',
          }),
          client: expect.objectContaining({ name: 'Juan Pérez' }),
          sale: expect.objectContaining({
            paymentMethod: 'PENDIENTE DE PAGO',
            grandTotal: 1770,
          }),
        }),
      );
    });

    it('utiliza la información de CompanyService cuando está disponible para el encabezado del PDF A4', async () => {
      const mockCompanyService = {
        getCompanyFiscalInfo: jest.fn().mockResolvedValue({
          rnc: '132000000',
          razonSocial: 'SUMTECH DEL CIBAO SRL',
          nombreComercial: 'SUMTECH SANTIAGO',
          direccion: 'Calle del Sol #10',
          telefono: '809-580-0000',
          correo: 'cibao@sumtech.do',
        }),
      };

      (service as any).companyService = mockCompanyService;

      const sale = {
        id: 'sale-3',
        client: { name: 'Cliente Santiago', docNumber: '031000000' },
        user: { username: 'cajero1' },
        details: [],
        subtotal: 1000,
        discountAmount: 0,
        itbisTotal: 180,
        grandTotal: 1180,
      };
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-3',
        ncfNumber: 'E3100000002',
        ncfType: 'E31',
        sale,
        issuedAt: new Date(),
      });

      const pdfGenerator = (service as any).pdfGenerator;
      await service.generateInvoicePdf('inv-3');

      expect(mockCompanyService.getCompanyFiscalInfo).toHaveBeenCalled();
      expect(pdfGenerator.generateInvoiceA4Pdf).toHaveBeenCalledWith(
        expect.objectContaining({
          company: expect.objectContaining({
            rnc: '132000000',
            razonSocial: 'SUMTECH DEL CIBAO SRL',
            nombreComercial: 'SUMTECH SANTIAGO',
          }),
        }),
      );
    });
  });

  describe('syncDgiiStatus', () => {
    it('lanza BadRequestException si la factura no tiene dgiiTrackId', async () => {
      invoiceRepo.findOne.mockResolvedValue({ id: 'inv-no-track', ncfNumber: 'E3100000001' });
      await expect(service.syncDgiiStatus('inv-no-track')).rejects.toThrow(BadRequestException);
    });

    it('actualiza el estado de la factura a ACCEPTED si DGII responde ACEPTADO', async () => {
      const mockInv = {
        id: 'inv-trk',
        ncfNumber: 'E3100000001',
        dgiiTrackId: 'TRK-DGII-123456',
        dgiiStatus: 'CONTINGENCY',
      };
      invoiceRepo.findOne.mockResolvedValue(mockInv);
      const updated = await service.syncDgiiStatus('inv-trk');
      expect(updated.dgiiStatus).toBe('ACCEPTED');
      expect(updated.contingencyMode).toBe(false);
      expect(invoiceRepo.save).toHaveBeenCalled();
    });

    it('rechaza BadRequestException para TrackIDs sintéticos TRK-CONTINGENCY-* sin sobrescribir responseMessage', async () => {
      const mockInv = {
        id: 'inv-cont',
        ncfNumber: 'E320000000150',
        dgiiTrackId: 'TRK-CONTINGENCY-RFCE-1795890617773',
        dgiiStatus: 'CONTINGENCY',
        responseMessage: 'Resumen RFCE emitido en Contingencia por indisponibilidad de enlace DGII',
      };
      invoiceRepo.findOne.mockResolvedValue(mockInv);

      await expect(service.syncDgiiStatus('inv-cont')).rejects.toThrow(BadRequestException);
      expect(invoiceRepo.save).not.toHaveBeenCalled();
      expect(mockInv.responseMessage).toBe('Resumen RFCE emitido en Contingencia por indisponibilidad de enlace DGII');
    });
  });

  describe('rechazo pre-vuelo (XSD/firma) — persistencia del detalle del error', () => {
    it('guarda validationErrors en dgiiResponse cuando el e-CF es rechazado antes de transmitirse', async () => {
      const dgiiClient = (service as any).dgiiClient;
      dgiiClient.submitEcf.mockResolvedValueOnce({
        trackId: 'TRK-XSD-ERR-1700000000000',
        status: 'REJECTED',
        securityCode: 'ABC123',
        qrCodeUrl: 'https://ecf.dgii.gov.do/testecf/consultatimbre?rncemisor=131000000',
        signedXml: '<ECF></ECF>',
        responseMessage: 'El documento no cumple el esquema XSD oficial de la DGII — no fue enviado.',
        timestamp: new Date(),
        validationErrors: ["Element 'RazonSocialComprador': This element is not expected."],
      });

      saleRepo.findOne.mockResolvedValue({
        id: 'sale-rej-1',
        clientId: 'client-1',
        subtotal: 1000,
        itbisTotal: 180,
        grandTotal: 1180,
        client: { id: 'client-1', name: 'Cliente Rechazado', docType: 'RNC', docNumber: '131000001' },
        details: [
          { itemType: 'PLAN_SUBSCRIPTION', concept: 'Fibra', quantity: 1, unitPrice: 1000, itbisAmount: 180, subtotal: 1000 },
        ],
      });
      sequenceRepo.findOne.mockResolvedValue({ id: 'seq-e31', ncfType: 'E31', currentSequence: 1, endSequence: 1000 });

      const invoice = await service.emitInvoice({ saleId: 'sale-rej-1', ncfType: 'E31' });

      expect(invoice.dgiiStatus).toBe('REJECTED');
      expect(invoice.dgiiResponse).toEqual({
        preflightRejection: true,
        trackId: 'TRK-XSD-ERR-1700000000000',
        validationErrors: ["Element 'RazonSocialComprador': This element is not expected."],
      });
    });
  });

  describe('resendRejectedInvoiceToDgii (reintento de rechazo pre-vuelo, mismo e-NCF)', () => {
    const baseSale = {
      id: 'sale-200',
      clientId: 'client-1',
      subtotal: 1000,
      itbisTotal: 180,
      grandTotal: 1180,
      client: { id: 'client-1', name: 'Cliente VIP', docType: 'RNC', docNumber: '131000001' },
      details: [
        { itemType: 'PLAN_SUBSCRIPTION', concept: 'Fibra Simétrica 100Mbps', quantity: 1, unitPrice: 1000, itbisAmount: 180, subtotal: 1000 },
      ],
    };

    it('reutiliza el mismo e-NCF (no consume la secuencia) y retransmite exitosamente', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-rejected-1',
        ncfNumber: 'E310000000007',
        ncfType: 'E31',
        ncfExpiryDate: '31-12-2028',
        dgiiStatus: 'REJECTED',
        dgiiTrackId: 'TRK-XSD-ERR-1700000000000',
        subtotal: 1000,
        cdtAmount: 0,
        iscAmount: 0,
        sale: baseSale,
      });

      const invoice = await service.resendRejectedInvoiceToDgii('inv-rejected-1');

      expect(invoice.ncfNumber).toBe('E310000000007');
      expect(invoice.dgiiStatus).toBe('ACCEPTED');
      // No debe haberse consultado la secuencia: se reutilizó el e-NCF existente.
      expect(sequenceRepo.findOne).not.toHaveBeenCalled();
      expect(invoiceRepo.save).toHaveBeenCalled();
    });

    it('rechaza el reintento si la factura no está REJECTED', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-accepted-1',
        ncfNumber: 'E310000000008',
        ncfType: 'E31',
        dgiiStatus: 'ACCEPTED',
        dgiiTrackId: 'TRK-DGII-999',
        sale: baseSale,
      });

      await expect(service.resendRejectedInvoiceToDgii('inv-accepted-1')).rejects.toThrow(ConflictException);
    });

    it('rechaza el reintento si el rechazo fue DE la DGII (ya transmitido), no pre-vuelo', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-dgii-rejected-1',
        ncfNumber: 'E310000000009',
        ncfType: 'E31',
        dgiiStatus: 'REJECTED',
        dgiiTrackId: 'TRK-DGII-555',
        sale: baseSale,
      });

      await expect(service.resendRejectedInvoiceToDgii('inv-dgii-rejected-1')).rejects.toThrow(ConflictException);
    });

    it('retransmite una factura E32 en CONTINGENCY preservando e-NCF, securityCode y signedXmlContent', async () => {
      const dgiiClient = (service as any).dgiiClient;
      const submitRfceSpy = jest.spyOn(dgiiClient, 'submitRfce').mockResolvedValueOnce({
        trackId: 'REAL-RFCE-TRACK-999',
        status: 'ACCEPTED',
        securityCode: 'NEW_IGNORED',
        qrCodeUrl: 'https://fc.dgii.gov.do/ecf/consultatimbre?...',
        responseMessage: 'Resumen RFCE recibido y aceptado por DGII',
        timestamp: new Date(),
        signedAt: new Date(),
        signedXml: '<RFCE>...</RFCE>',
      });

      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-cont-rfce-1',
        ncfNumber: 'E320000000150',
        ncfType: 'E32',
        dgiiStatus: 'CONTINGENCY',
        dgiiTrackId: 'TRK-CONTINGENCY-RFCE-1795890617773',
        contingencyMode: true,
        securityCode: 'ZQngnR',
        signedXmlContent: '<ECF><OriginalSigned /></ECF>',
        qrCodeContent: 'https://fc.dgii.gov.do/ecf/consultatimbre?codigoseguridad=ZQngnR',
        subtotal: 1000,
        itbisTotal: 180,
        grandTotal: 1180,
        cdtAmount: 0,
        iscAmount: 0,
        paidAt: new Date('2026-11-28T18:30:17Z'),
        client: { id: 'c1', name: 'Consumidor Final', docNumber: '00100000000' },
      });

      const updated = await service.resendRejectedInvoiceToDgii('inv-cont-rfce-1');

      expect(submitRfceSpy).toHaveBeenCalledWith(
        expect.stringContaining('<CodigoSeguridadeCF>ZQngnR</CodigoSeguridadeCF>'),
        'E320000000150',
        1180,
      );
      expect(updated.ncfNumber).toBe('E320000000150');
      expect(updated.securityCode).toBe('ZQngnR');
      expect(updated.signedXmlContent).toBe('<ECF><OriginalSigned /></ECF>');
      expect(updated.dgiiStatus).toBe('ACCEPTED');
      expect(updated.contingencyMode).toBe(false);
      expect(updated.dgiiTrackId).toBe('REAL-RFCE-TRACK-999');
    });
  });

  describe('getInvoiceXml', () => {
    it('lanza NotFoundException si la factura no tiene signedXmlContent', async () => {
      invoiceRepo.findOne.mockResolvedValue({ id: 'inv-no-xml' });
      await expect(service.getInvoiceXml('inv-no-xml')).rejects.toThrow(NotFoundException);
    });

    it('retorna el nombre de archivo y el contenido XML firmado', async () => {
      invoiceRepo.findOne.mockResolvedValue({
        id: 'inv-with-xml',
        ncfNumber: 'E3100000001',
        signedXmlContent: '<ECF>Firmado</ECF>',
      });
      const result = await service.getInvoiceXml('inv-with-xml');
      expect(result.filename).toBe('E3100000001.xml');
      expect(result.xmlContent).toBe('<ECF>Firmado</ECF>');
    });
  });

  describe('archiveSettledInvoice (archivado fiscal en MinIO)', () => {
    const invoiceConXmlYConstancia: any = {
      id: 'inv-1',
      ncfNumber: 'E320000000001',
      signedXmlContent: '<ECF>Firmado</ECF>',
      dgiiResponse: { estado: 'ACEPTADO', trackId: 'TRK-1' },
      paidAt: new Date('2026-10-09T15:30:00'),
    };

    it('sube el XML firmado y la constancia al bucket fiscal, organizado por año/mes/día de paidAt', async () => {
      await service.archiveSettledInvoice(invoiceConXmlYConstancia);

      expect(minioStorageMock.uploadBuffer).toHaveBeenCalledWith(
        expect.any(Buffer),
        'E320000000001.xml',
        'tenant-1/invoices/2026/10/09',
        'application/xml',
        'sumtech-fiscal-documents',
      );
      expect(minioStorageMock.uploadBuffer).toHaveBeenCalledWith(
        expect.any(Buffer),
        'E320000000001-constancia.json',
        'tenant-1/invoices/2026/10/09',
        'application/json',
        'sumtech-fiscal-documents',
      );
    });

    it('usa la fecha actual como respaldo si la factura no tiene paidAt (defensivo)', async () => {
      const now = new Date();
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');

      await service.archiveSettledInvoice({
        id: 'inv-sin-paidAt',
        ncfNumber: 'E320000000099',
        signedXmlContent: '<ECF/>',
      } as any);

      expect(minioStorageMock.uploadBuffer).toHaveBeenCalledWith(
        expect.any(Buffer),
        'E320000000099.xml',
        `tenant-1/invoices/${yyyy}/${mm}/${dd}`,
        'application/xml',
        'sumtech-fiscal-documents',
      );
    });

    it('no sube nada si no hay contexto de tenant activo (defensivo)', async () => {
      tenantContextMock.hasContext.mockReturnValue(false);

      await service.archiveSettledInvoice(invoiceConXmlYConstancia);

      expect(minioStorageMock.uploadBuffer).not.toHaveBeenCalled();
    });

    it('no sube nada si la factura no tiene ni XML firmado ni respuesta DGII', async () => {
      await service.archiveSettledInvoice({ id: 'inv-2' } as any);

      expect(minioStorageMock.uploadBuffer).not.toHaveBeenCalled();
    });

    it('nunca propaga un fallo de MinIO — el cobro ya quedó persistido en pos.invoices', async () => {
      minioStorageMock.uploadBuffer.mockRejectedValue(new Error('MinIO no disponible'));

      await expect(service.archiveSettledInvoice(invoiceConXmlYConstancia)).resolves.toBeUndefined();
    });

    it('emitDirect() también archiva en MinIO tras su propio commit (hallazgo: antes quedaba fuera del archivado)', async () => {
      (service as any).clientRepository = {
        findOne: jest.fn().mockResolvedValue({ id: 'client-1', docType: 'CEDULA', docNumber: '00112223334', name: 'Juan Perez' }),
      };
      jest.spyOn(service as any, 'buildEcfPayload').mockResolvedValue({
        ncfNumber: 'E320000000077',
        ncfType: 'E32',
        dgiiStatus: 'ACCEPTED',
        signedXmlContent: '<ECF>Directo</ECF>',
        dgiiResponse: { estado: 'ACEPTADO' },
      });

      const invoice = await service.emitDirect({
        clientId: 'client-1',
        ncfType: 'E32',
        concept: 'Instalación de equipo',
        subtotal: 1000,
        paymentMethod: 'CASH',
      });

      const now = new Date();
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');

      expect(invoice.ncfNumber).toBe('E320000000077');
      expect(queryRunnerMock.commitTransaction).toHaveBeenCalled();
      expect(minioStorageMock.uploadBuffer).toHaveBeenCalledWith(
        expect.any(Buffer),
        'E320000000077.xml',
        `tenant-1/invoices/${yyyy}/${mm}/${dd}`,
        'application/xml',
        'sumtech-fiscal-documents',
      );
    });
  });

  describe('Gestión de Secuencias e-CF (getAllSequences & updateSequence)', () => {
    it('getAllSequences devuelve exclusivamente comprobantes tipo E y calcula métricas', async () => {
      sequenceRepo.find.mockResolvedValueOnce([
        {
          id: 'seq-1',
          ncfType: 'E31',
          serie: 'E',
          currentSequence: 10,
          startSequence: 1,
          endSequence: 100,
          authorizationNumber: '6005450276',
          expiryDate: '31-12-2026',
          alertRemaining: 20,
          isActive: true,
          updatedAt: new Date(),
        },
        {
          id: 'seq-2',
          ncfType: 'B01',
          serie: 'B',
          currentSequence: 5,
          startSequence: 1,
          endSequence: 100,
          authorizationNumber: '6005450276',
          expiryDate: '31-12-2026',
          alertRemaining: 10,
          isActive: true,
          updatedAt: new Date(),
        },
      ]);
      sequenceRepo.findOne.mockResolvedValue({ id: 'exists' });

      const res = await service.getAllSequences();
      expect(res).toBeDefined();
      expect(res.every((s: any) => s.ncfType.startsWith('E'))).toBe(true);
      const e31 = res.find((s: any) => s.ncfType === 'E31');
      expect(e31).toBeDefined();
      expect(e31?.remaining).toBe(91); // 100 - 10 + 1
      expect(e31?.nextNcfFormatted).toBe('E310000000010');
      expect(e31?.isLowRemaining).toBe(false);
    });

    it('updateSequence valida que la secuencia actual esté dentro del rango autorizado', async () => {
      sequenceRepo.findOne.mockResolvedValueOnce({
        id: 'seq-1',
        ncfType: 'E31',
        currentSequence: 10,
        startSequence: 1,
        endSequence: 100,
        authorizationNumber: '6005450276',
        expiryDate: '31-12-2026',
        alertRemaining: 20,
        isActive: true,
      });

      await expect(
        service.updateSequence('seq-1', { currentSequence: 150 })
      ).rejects.toThrow('debe estar dentro del rango autorizado');
    });

    it('updateSequence actualiza correctamente y recalcula métricas', async () => {
      const mockSeq = {
        id: 'seq-1',
        ncfType: 'E31',
        currentSequence: 10,
        startSequence: 1,
        endSequence: 100,
        authorizationNumber: '6005450276',
        expiryDate: '31-12-2026',
        alertRemaining: 20,
        isActive: true,
        updatedAt: new Date(),
      };
      sequenceRepo.findOne.mockResolvedValueOnce(mockSeq);
      sequenceRepo.save.mockImplementationOnce(async (saved) => ({ ...mockSeq, ...saved }));

      const res = await service.updateSequence('seq-1', {
        currentSequence: 85,
        alertRemaining: 20,
      }, 'user-admin-1');

      expect(res.currentSequence).toBe(85);
      expect(res.remaining).toBe(16); // 100 - 85 + 1
      expect(res.isLowRemaining).toBe(true);
      expect(res.nextNcfFormatted).toBe('E310000000085');
    });

    it('updateSequence lanza ConflictException si el correlativo colisiona con facturas existentes y resolveConflicts no está activo', async () => {
      const mockSeq = {
        id: 'seq-1',
        ncfType: 'E31',
        currentSequence: 10,
        startSequence: 1,
        endSequence: 100,
        authorizationNumber: '6005450276',
        expiryDate: '31-12-2026',
        alertRemaining: 20,
        isActive: true,
      };
      sequenceRepo.findOne.mockResolvedValueOnce(mockSeq);

      // Simular que existe una factura conflictiva con E310000000001
      const conflictQb: any = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValueOnce([{ id: 'inv-test-1', ncfNumber: 'E310000000001' }]),
      };
      invoiceRepo.createQueryBuilder.mockReturnValueOnce(conflictQb);

      await expect(
        service.updateSequence('seq-1', { currentSequence: 1, resolveConflicts: false }, 'admin'),
      ).rejects.toThrow(ConflictException);
    });

    it('updateSequence archiva las facturas conflictivas con prefijo TEST_ cuando resolveConflicts es true', async () => {
      const mockSeq = {
        id: 'seq-1',
        ncfType: 'E31',
        currentSequence: 10,
        startSequence: 1,
        endSequence: 100,
        authorizationNumber: '6005450276',
        expiryDate: '31-12-2026',
        alertRemaining: 20,
        isActive: true,
      };
      sequenceRepo.findOne.mockResolvedValueOnce(mockSeq);
      sequenceRepo.save.mockImplementationOnce(async (saved) => ({ ...mockSeq, ...saved }));

      const executeMock = jest.fn().mockResolvedValueOnce({ affected: 1 });
      const selectQb: any = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValueOnce([{ id: 'inv-test-1', ncfNumber: 'E310000000001' }]),
      };
      const updateQb: any = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: executeMock,
      };

      invoiceRepo.createQueryBuilder
        .mockReturnValueOnce(selectQb)
        .mockReturnValueOnce(updateQb);

      const res = await service.updateSequence(
        'seq-1',
        { currentSequence: 1, resolveConflicts: true },
        'admin',
      );

      expect(res.currentSequence).toBe(1);
      expect(res.nextNcfFormatted).toBe('E310000000001');
      expect(res.hasConflict).toBe(false);
      expect(executeMock).toHaveBeenCalled();
    });

    it('getNextNcfSequence auto-avanza atómicamente si el correlativo calculado ya existe en pos.invoices', async () => {
      const mockSeq = {
        id: 'seq-1',
        ncfType: 'E31',
        currentSequence: 1,
        startSequence: 1,
        endSequence: 100,
        authorizationNumber: '6005450276',
        expiryDate: '31-12-2026',
        isActive: true,
      };
      sequenceRepo.findOne.mockResolvedValueOnce(mockSeq);
      sequenceRepo.save.mockImplementationOnce(async (saved) => ({ ...mockSeq, ...saved }));

      // Simular que E310000000001 existe, pero E310000000002 está libre
      invoiceRepo.findOne
        .mockResolvedValueOnce({ id: 'inv-existing', ncfNumber: 'E310000000001' })
        .mockResolvedValueOnce(null);

      const res = await service.getNextNcfSequence('E31');
      expect(res.ncfNumber).toBe('E310000000002');
      expect(mockSeq.currentSequence).toBe(3); // Incrementó a 3 para la próxima
    });
  });
});


