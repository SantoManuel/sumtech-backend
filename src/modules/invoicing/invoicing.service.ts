import { Injectable, Inject, NotFoundException, ConflictException, ForbiddenException, BadRequestException, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, QueryRunner, DataSource, Between } from 'typeorm';
import { TENANT_DATA_SOURCE } from '../../common/tenancy/tenant-datasource.provider';
import { InvoiceEntity } from './entities/invoice.entity';
import { EcfSequenceEntity } from './entities/ecf-sequence.entity';
import { SaleEntity } from '../pos/entities/sale.entity';
import { SaleDetailEntity } from '../pos/entities/sale-detail.entity';
import { Role } from '../../common/enums/role.enum';
import { TicketEntity } from '../tickets/entities/ticket.entity';
import { ProductEntity } from '../inventory/entities/product.entity';
import { SerialNumberEntity } from '../inventory/entities/serial-number.entity';
import { ClientEntity } from '../clients/entities/client.entity';
import { ContractEntity } from '../clients/entities/contract.entity';
import { PlanEntity } from '../plans/entities/plan.entity';
import { EmitInvoiceDto } from './dto/emit-invoice.dto';
import { GenerateEcfDto } from './dto/generate-ecf.dto';
import { UpdateEcfSequenceDto } from './dto/update-ecf-sequence.dto';
import { DgiiXmlGeneratorService, EcfItemInput, UNIDAD_MEDIDA_UND, usesNcfExpiryDate, sanitizeProvincia } from './dgii/dgii-xml-generator.service';
import {
  DgiiClientService,
  DgiiSendResult,
  isContingencyTrackId,
  isPreflightRejectionTrackId,
} from './dgii/dgii-client.service';
import { DgiiSignerService } from './dgii/dgii-signer.service';
import { PdfGeneratorService } from '../printing/pdf-generator.service';
import { InvoiceReceiptMetadata } from '../printing/pdf-generator.types';
import { CompanyService } from '../company/company.service';
import { isOpenInvoiceStatus, OPEN_INVOICE_STATUSES } from './invoice-status.util';
import { roundHalfUp } from '../../common/utils/currency-rounding.util';
import { BillingSettingsEntity } from '../billing/entities/billing-settings.entity';
import { formatDateDgii, dateKeyDgii } from '../../common/utils/dgii-date.util';
import { MinioStorageService } from '../storage/minio-storage.service';
import { TenantContextService } from '../../common/tenancy/tenant-context.service';
import { loadMinioConfig, MinioConfig } from '../../config/minio.config';

export const ECF_SEQUENCE_METADATA: Record<string, { name: string; description: string }> = {
  E31: {
    name: 'Factura de Crédito Fiscal Electrónica',
    description: 'Clientes corporativos o personas físicas con RNC para sustentar costos y gastos tributarios (B2B).'
  },
  E32: {
    name: 'Factura de Consumo Electrónica',
    description: 'Consumidores finales sin valor de crédito fiscal (B2C, ventas por defecto en POS).'
  },
  E33: {
    name: 'Nota de Débito Electrónica',
    description: 'Para recuperar costos o gastos adicionales incurridos luego de la emisión de una factura.'
  },
  E34: {
    name: 'Nota de Crédito Electrónica',
    description: 'Para anular o rectificar facturas electrónicas emitidas previamente.'
  },
  E44: {
    name: 'Regímenes Especiales de Tributación Electrónico',
    description: 'Facturación a clientes amparados bajo regímenes especiales de tributación o exención de ITBIS.'
  },
  E45: {
    name: 'Comprobante Gubernamental Electrónico',
    description: 'Ventas de bienes o servicios a instituciones gubernamentales del Estado Dominicano.'
  },
};

@Injectable()
export class InvoicingService {
  private readonly logger = new Logger(InvoicingService.name);
  private readonly minioConfig: MinioConfig = loadMinioConfig();

  constructor(
    @InjectRepository(InvoiceEntity)
    private readonly invoiceRepository: Repository<InvoiceEntity>,
    @InjectRepository(EcfSequenceEntity)
    private readonly sequenceRepository: Repository<EcfSequenceEntity>,
    @InjectRepository(SaleEntity)
    private readonly saleRepository: Repository<SaleEntity>,
    @InjectRepository(TicketEntity)
    private readonly ticketRepository: Repository<TicketEntity>,
    @InjectRepository(ProductEntity)
    private readonly productRepository: Repository<ProductEntity>,
    @InjectRepository(SerialNumberEntity)
    private readonly serialRepository: Repository<SerialNumberEntity>,
    @InjectRepository(ClientEntity)
    private readonly clientRepository: Repository<ClientEntity>,
    @InjectRepository(ContractEntity)
    private readonly contractRepository: Repository<ContractEntity>,
    @InjectRepository(PlanEntity)
    private readonly planRepository: Repository<PlanEntity>,
    private readonly xmlGenerator: DgiiXmlGeneratorService,
    private readonly dgiiClient: DgiiClientService,
    private readonly signerService: DgiiSignerService,
    private readonly pdfGenerator: PdfGeneratorService,
    @Inject(TENANT_DATA_SOURCE) private readonly dataSource: DataSource,
    private readonly minioStorage: MinioStorageService,
    private readonly tenantContext: TenantContextService,
    @Optional() private readonly companyService?: CompanyService,
  ) { }

  /**
   * Obtiene y reserva atómicamente la siguiente secuencia correlativa para el tipo de comprobante.
   * Retorna también el `expiryDate` de la secuencia (vencimiento de la autorización DGII vigente
   * al momento del timbrado) para persistirlo en la factura — no en `sale.dueDate`, que es la
   * fecha de cobro de la factura y no tiene relación con la secuencia de NCF.
   */
  async getNextNcfSequence(
    ncfType: 'E31' | 'E32' | 'E33' | 'E34' | 'E44' | 'E45' | 'B01' | 'B02',
    queryRunner?: QueryRunner,
  ): Promise<{ ncfNumber: string; expiryDate: string }> {
    const seqRepo = queryRunner
      ? queryRunner.manager.getRepository(EcfSequenceEntity)
      : this.sequenceRepository;

    let sequenceRecord = await seqRepo.findOne({ where: { ncfType } });

    if (!sequenceRecord) {
      // Inicializar secuencia por defecto si no existe
      sequenceRecord = seqRepo.create({
        ncfType,
        serie: ncfType.startsWith('E') ? 'E' : 'B',
        currentSequence: 1,
        startSequence: 1,
        endSequence: 500000,
        authorizationNumber: '6005450276',
        expiryDate: '31-12-2026',
        isActive: true,
        alertRemaining: 50,
      });
      sequenceRecord = await seqRepo.save(sequenceRecord);
    }

    if (sequenceRecord.isActive === false) {
      throw new BadRequestException(
        `El tipo de comprobante ${ncfType} se encuentra inactivo. Habilítelo en la configuración de la DGII.`
      );
    }

    const currentSeqNum = Number(sequenceRecord.currentSequence);

    if (currentSeqNum > Number(sequenceRecord.endSequence)) {
      throw new BadRequestException(
        `El rango de secuencias autorizadas para ${ncfType} se ha agotado. Contacte a la administración para renovar en DGII.`,
      );
    }

    const padLength = ncfType.startsWith('E') ? 10 : 8;
    const invoiceRepo = queryRunner
      ? queryRunner.manager.getRepository(InvoiceEntity)
      : this.invoiceRepository;

    let targetSeqNum = currentSeqNum;
    let formattedSeq = targetSeqNum.toString().padStart(padLength, '0');
    let ncfNumber = `${ncfType}${formattedSeq}`;

    // Blindaje defensivo de última milla: auto-detectar si el número está ocupado
    // y avanzar automáticamente para evitar 500 duplicate key en el POS
    if (invoiceRepo?.findOne) {
      const maxScan = 100;
      let scanCount = 0;
      while (scanCount < maxScan) {
        const existing = await invoiceRepo.findOne({
          where: { ncfNumber },
          select: ['id', 'ncfNumber'],
        });
        if (!existing || existing.ncfNumber !== ncfNumber) {
          break;
        }
        this.logger.warn(
          `[Auto-Avance e-CF] El número fiscal ${ncfNumber} ya existe en pos.invoices. Auto-avanzando al siguiente correlativo...`,
        );
        targetSeqNum++;
        if (targetSeqNum > Number(sequenceRecord.endSequence)) {
          throw new BadRequestException(
            `El rango de secuencias autorizadas para ${ncfType} se ha agotado al buscar correlativo disponible.`,
          );
        }
        formattedSeq = targetSeqNum.toString().padStart(padLength, '0');
        ncfNumber = `${ncfType}${formattedSeq}`;
        scanCount++;
      }
    }

    // Incrementar secuencia
    sequenceRecord.currentSequence = targetSeqNum + 1;
    await seqRepo.save(sequenceRecord);

    return { ncfNumber, expiryDate: sequenceRecord.expiryDate };
  }

  /**
   * Construye las líneas fiscales, firma y envía el e-CF a la DGII para una venta
   * ya persistida. Compartido entre emitInvoice() (venta+factura ad-hoc, timbrado
   * inmediato) y settleInvoice() (liquidación de una factura recurrente PENDING_PAYMENT
   * ya existente) para no duplicar la lógica de construcción/envío del e-CF.
   */
  private async buildEcfPayload(
    sale: SaleEntity,
    ncfType: 'E31' | 'E32' | 'E33' | 'E34' | 'E44' | 'E45' | 'B01' | 'B02',
    options?: {
      ncfModificado?: string;
      fechaNcfModificado?: string;
      codigoModificacion?: '1' | '2' | '3' | '4' | '5';
      razonModificacion?: string;
      indicadorNotaCredito?: '0' | '1';
      indicadorMontoGravado?: '0' | '1';
      // CDT (Contribución al Desarrollo de las Telecomunicaciones, Ley 153-98 Art.
      // 45, código DGII '002') u otro impuesto adicional propio de la factura.
      cdtAmount?: number;
      cdtTasa?: number;
      // ISC a las Telecomunicaciones (Ley 253-12, código DGII '004' —
      // "Servicios de Telecomunicaciones", ver ecf-31.xsd).
      iscAmount?: number;
      iscTasa?: number;
      // Reintento de un e-CF rechazado PRE-VUELO (ver resendRejectedInvoiceToDgii):
      // la DGII nunca lo recibió, así que se reutiliza el mismo e-NCF ya
      // reservado en vez de consumir uno nuevo de la secuencia.
      forcedNcf?: { ncfNumber: string; ncfExpiryDate?: string };
    },
    queryRunner?: QueryRunner,
  ) {
    // 1. Obtener correlativo autorizado (o reutilizar el de un reintento)
    const { ncfNumber, expiryDate: sequenceExpiryDate } = options?.forcedNcf
      ? { ncfNumber: options.forcedNcf.ncfNumber, expiryDate: options.forcedNcf.ncfExpiryDate }
      : await this.getNextNcfSequence(ncfType, queryRunner);

    if (!sale.client && sale.clientId && this.clientRepository) {
      try {
        const foundClient = await this.clientRepository.findOne({ where: { id: sale.clientId } });
        if (foundClient) {
          sale.client = foundClient;
        }
      } catch {
        // Ignorar si el repositorio de cliente no está disponible en este contexto
      }
    }

    // 2. Mapear líneas de detalle al formato fiscal DGII
    // Para E44 (Regímenes Especiales), la DGII solo permite indicador '4' (Exento) o '0' (No Facturable)
    // [Código de error DGII 244]. No puede llevar tasas ni montos de ITBIS ni impuestos adicionales (CDT/ISC).
    const isSpecialRegimeDoc = ncfType === 'E44';

    const ecfItems: EcfItemInput[] = (sale.details || []).map((detail, index) => {
      const isHardware = detail.itemType === 'PRODUCT_HARDWARE';
      const isDetailZero = (detail as any).indicadorFacturacion === '0';
      const isExempt = isSpecialRegimeDoc || Number(detail.itbisAmount) === 0;
      return {
        numeroLinea: index + 1,
        nombreItem: detail.concept,
        indicadorBienoServicio: isHardware ? '1' : '2',
        indicadorFacturacion: isDetailZero ? '0' : (isExempt ? '4' : '1'), // 1=18% gravado, 4=exento, 0=no facturable
        cantidad: Number(detail.quantity),
        precioUnitario: Number(detail.unitPrice),
        montoItem: Number(detail.subtotal),
        itbisRate: isExempt ? 0 : 0.18,
        itbisMonto: isExempt ? 0 : Number(detail.itbisAmount),
        unidadMedida: isHardware ? UNIDAD_MEDIDA_UND : undefined,
      };
    });

    if (ecfItems.length === 0) {
      ecfItems.push({
        numeroLinea: 1,
        nombreItem: 'Servicio de Internet Fibra Óptica',
        indicadorBienoServicio: '2',
        indicadorFacturacion: isSpecialRegimeDoc ? '4' : '1',
        cantidad: 1,
        precioUnitario: Number(sale.subtotal),
        montoItem: Number(sale.subtotal),
        itbisRate: isSpecialRegimeDoc ? 0 : 0.18,
        itbisMonto: isSpecialRegimeDoc ? 0 : Number(sale.itbisTotal),
      });
    }

    const cdtAmount = isSpecialRegimeDoc ? 0 : Number(options?.cdtAmount || 0);
    const iscAmount = isSpecialRegimeDoc ? 0 : Number(options?.iscAmount || 0);
    const tiposImpuestoAdicional: string[] = [];
    if (cdtAmount > 0) tiposImpuestoAdicional.push('002');
    if (iscAmount > 0) tiposImpuestoAdicional.push('004');
    if (tiposImpuestoAdicional.length > 0) {
      ecfItems[0].tiposImpuestoAdicional = tiposImpuestoAdicional;
    }

    const dgiiCfg = await this.dgiiClient.getConfig();
    let effectiveConfig = dgiiCfg;
    if (this.companyService) {
      const fiscal = await this.companyService.getCompanyFiscalInfo();
      effectiveConfig = {
        ...dgiiCfg,
        rncEmisor: fiscal.rnc || dgiiCfg.rncEmisor,
        razonSocialEmisor: fiscal.razonSocial || dgiiCfg.razonSocialEmisor,
        nombreComercial: fiscal.nombreComercial || dgiiCfg.nombreComercial,
        direccionEmisor: fiscal.direccion || dgiiCfg.direccionEmisor,
        municipioEmisor: fiscal.municipio || dgiiCfg.municipioEmisor,
        provinciaEmisor: sanitizeProvincia(fiscal.provincia || dgiiCfg.provinciaEmisor),
        correoEmisor: fiscal.correo || dgiiCfg.correoEmisor,
        telefonoEmisor: fiscal.telefono || dgiiCfg.telefonoEmisor,
        webSite: fiscal.website || dgiiCfg.webSite,
      };
    }

    // 3. Generar XML e-CF conforme a XSD
    // IndicadorMontoGravado:
    // Conforme a la normativa oficial DGII y sus esquemas (ecf-31, ecf-32, ecf-33, ecf-34, ecf-41, ecf-45):
    //   '0' = Los montos en las líneas de detalle NO tienen ITBIS incluido (precio neto antes de impuestos).
    //   '1' = Los montos en las líneas de detalle SÍ tienen ITBIS incluido.
    // En Sumtech, los precios unitarios y subtotales se registran netos (sin ITBIS).
    // Si la factura tiene ítems gravados (indicadorFacturacion 1, 2 o 3 / ITBIS > 0),
    // la DGII exige obligatoriamente IndicadorMontoGravado (Código 176 si falta).
    // Si la factura es 100% exenta, se omite según la especificación técnica de la DGII.
    const supportsIndicadorMontoGravado = ['E31', 'E32', 'E33', 'E34', 'E41', 'E45'].includes(ncfType);
    const hasGravado = ecfItems.some((item) =>
      ['1', '2', '3'].includes(item.indicadorFacturacion || ''),
    );
    const resolvedIndicadorMontoGravado =
      options?.indicadorMontoGravado ??
      (supportsIndicadorMontoGravado && hasGravado ? '0' : undefined);

    const ecfPayload = {
      ncfType,
      eNcf: ncfNumber,
      fechaEmision: new Date(),
      rncComprador: sale.client?.docNumber,
      razonSocialComprador: sale.client?.name || 'Consumidor Final',
      correoComprador: sale.client?.email,
      ncfModificado: options?.ncfModificado,
      fechaNcfModificado: options?.fechaNcfModificado,
      codigoModificacion: options?.codigoModificacion,
      razonModificacion: options?.razonModificacion,
      indicadorNotaCredito: options?.indicadorNotaCredito,
      indicadorMontoGravado: resolvedIndicadorMontoGravado,
      items: ecfItems,
      impuestosAdicionales: (() => {
        const list: Array<{ tipoImpuesto: string; tasa: number; monto: number }> = [];
        if (cdtAmount > 0) list.push({ tipoImpuesto: '002', tasa: Number(options?.cdtTasa || 0), monto: cdtAmount });
        if (iscAmount > 0) list.push({ tipoImpuesto: '004', tasa: Number(options?.iscTasa || 0), monto: iscAmount });
        return list.length > 0 ? list : undefined;
      })(),
      fechaVencimientoSecuencia: sequenceExpiryDate,
    };

    const rawXml = this.companyService
      ? this.xmlGenerator.generateEcfXml(ecfPayload, effectiveConfig)
      : this.xmlGenerator.generateEcfXml(ecfPayload);

    // 4. Firmar digitalmente y enviar a los servicios web de la DGII
    // Conforme a la normativa oficial DGII y validado en certificación:
    // Las facturas de consumo menor (< RD$250,000, tipo E32) se envían como RFCE
    // a través del canal dedicado fc.dgii.gov.do (baseUrlRfce).
    const isConsumoMenor = ncfType === 'E32' && Number(sale.grandTotal) < 250000;
    let sendResult: DgiiSendResult;
    let baseSignedXml: string | undefined;
    let baseSecurityCode: string | undefined;

    if (isConsumoMenor) {
      // 1. Firmar el e-CF base subyacente para extraer su Código de Seguridad real (6 caracteres)
      const dgiiConfig = await this.dgiiClient.getConfig();
      const signedBase = this.signerService.signXml(rawXml, dgiiConfig.certPath, dgiiConfig.certPassword);
      baseSecurityCode = signedBase.securityCode;
      baseSignedXml = signedBase.signedXml;

      // 2. Construir el Resumen RFCE conforme al esquema oficial rfce-32.xsd
      const rfceRawXml = this.xmlGenerator.generateRfceXml(
        ncfNumber,
        effectiveConfig.rncEmisor,
        Number(sale.grandTotal),
        Number(sale.itbisTotal),
        baseSecurityCode,
        {
          razonSocialEmisor: effectiveConfig.razonSocialEmisor,
          fechaEmision: this.formatDateDgii(new Date()),
          rncComprador: sale.client?.docNumber,
          razonSocialComprador: sale.client?.name || 'Consumidor Final',
          montoGravadoTotal: Number(sale.subtotal),
          montoGravadoI1: Number(sale.subtotal),
          totalItbis1: Number(sale.itbisTotal),
          impuestosAdicionales: [
            { tipoImpuesto: '002', monto: cdtAmount },
            { tipoImpuesto: '004', monto: iscAmount },
          ],
        },
      );

      // 3. Transmitir el Resumen RFCE por el canal oficial fc.dgii.gov.do
      sendResult = await this.dgiiClient.submitRfce(rfceRawXml, ncfNumber, Number(sale.grandTotal));
    } else {
      sendResult = await this.dgiiClient.submitEcf(
        rawXml,
        ncfNumber,
        Number(sale.grandTotal),
        ncfType,
        sale.client?.docNumber,
      );
    }

    return {
      ncfNumber,
      ncfType,
      // Vencimiento de la secuencia de NCF autorizada al momento del timbrado —
      // no confundir con la fecha de cobro de la factura (sale.dueDate). Solo
      // aplica a comprobantes con crédito fiscal (no E32/E34).
      ncfExpiryDate: usesNcfExpiryDate(ncfType) ? sequenceExpiryDate : undefined,
      dgiiStatus: sendResult.status,
      dgiiTrackId: sendResult.trackId,
      securityCode: baseSecurityCode || sendResult.securityCode,
      qrCodeContent:
        baseSignedXml
          ? this.xmlGenerator.buildQrUrlFromSignedXml(baseSignedXml, effectiveConfig.environment)
          : sendResult.qrCodeUrl,
      signedXmlContent: baseSignedXml || sendResult.signedXml,
      responseMessage: sendResult.responseMessage,
      // `rawResponse` solo existe si el documento se transmitió a la DGII. Un
      // rechazo pre-vuelo (firma/XSD local, ver isPreflightRejectionTrackId)
      // no tiene rawResponse — sin esto, el detalle exacto del error solo
      // quedaba en el log del proceso y se perdía en el siguiente deploy.
      dgiiResponse:
        sendResult.rawResponse ??
        (sendResult.validationErrors?.length
          ? { preflightRejection: true, trackId: sendResult.trackId, validationErrors: sendResult.validationErrors }
          : undefined),
      contingencyMode: sendResult.status === 'CONTINGENCY',
      buyerDocType: sale.client?.docType,
      buyerDocNumber: sale.client?.docNumber,
      buyerName: sale.client?.name,
      taxSummary: {
        montoGravadoTotal: Number(sale.subtotal),
        montoGravadoI1: Number(sale.subtotal),
        montoGravadoI2: 0,
        montoExento: 0,
        totalITBIS: Number(sale.itbisTotal),
        totalITBIS1: Number(sale.itbisTotal),
        montoTotal: Number(sale.grandTotal),
      },
    };
  }

  /**
   * Timbra una venta realizada en el POS generando el e-CF conforme a la DGII
   */
  async emitInvoice(dto: EmitInvoiceDto, queryRunner?: QueryRunner): Promise<InvoiceEntity> {
    const invoiceRepo = queryRunner ? queryRunner.manager.getRepository(InvoiceEntity) : this.invoiceRepository;
    const saleRepo = queryRunner ? queryRunner.manager.getRepository(SaleEntity) : this.saleRepository;

    const sale = await saleRepo.findOne({
      where: { id: dto.saleId },
      relations: ['client', 'details'],
    });

    if (!sale) {
      throw new NotFoundException(`Venta con ID ${dto.saleId} no encontrada`);
    }

    const existingInvoice = await invoiceRepo.findOne({ where: { saleId: dto.saleId } });
    if (existingInvoice) {
      throw new ConflictException(`La venta ${dto.saleId} ya cuenta con una factura emitida (${existingInvoice.ncfNumber})`);
    }

    // Ventas ad-hoc de POS también pueden llevar CDT/ISC (ver PosService.checkout
    // y TaxCalculationService) — antes de este fix, sale.cdtAmount se calculaba
    // pero nunca se leía aquí, así que nunca llegaba al XML de la DGII ni a la
    // factura impresa en esta ruta.
    const cdtAmount = Number(sale.cdtAmount || 0);
    const iscAmount = Number(sale.iscTotal || 0);
    const saleSubtotal = Number(sale.subtotal || 0);
    const cdtTasa = cdtAmount > 0 && saleSubtotal > 0 ? (cdtAmount / saleSubtotal) * 100 : 0;
    const iscTasa = iscAmount > 0 && saleSubtotal > 0 ? (iscAmount / saleSubtotal) * 100 : 0;

    const ecfPayload = await this.buildEcfPayload(sale, dto.ncfType, { cdtAmount, cdtTasa, iscAmount, iscTasa }, queryRunner);

    // Venta+factura ad-hoc (hardware/instalación/reparación): se paga y se timbra
    // atómicamente, sin pasar por el estado PENDING_PAYMENT.
    const invoice = invoiceRepo.create({
      saleId: sale.id,
      clientId: sale.clientId,
      contractId: sale.contractId,
      status: 'ISSUED',
      subtotal: Number(sale.subtotal),
      itbisTotal: Number(sale.itbisTotal),
      cdtAmount,
      iscAmount,
      grandTotal: Number(sale.grandTotal),
      paidAt: new Date(),
      ...ecfPayload,
      issuedAt: new Date(),
    });

    return invoiceRepo.save(invoice);
  }

  /**
   * Liquida una factura recurrente PENDING_PAYMENT: asigna el correlativo NCF y
   * timbra ante la DGII solo en este momento (nunca al generarse la factura),
   * preservando el correlativo secuencial exigido. `sale` debe ser una venta ya
   * persistida (creada por el llamador, ej. PosService.collectInvoices) cuyos
   * montos coincidan exactamente con los de la factura.
   */
  async settleInvoice(
    invoiceId: string,
    sale: SaleEntity,
    ncfType: 'E31' | 'E32' | 'E33' | 'E34' | 'E44' | 'E45' | 'B01' | 'B02',
    queryRunner?: QueryRunner,
  ): Promise<InvoiceEntity> {
    const invoiceRepo = queryRunner ? queryRunner.manager.getRepository(InvoiceEntity) : this.invoiceRepository;

    const invoice = await invoiceRepo.findOne({
      where: { id: invoiceId },
      relations: ['client'],
    });
    if (!invoice) {
      throw new NotFoundException(`Factura con ID ${invoiceId} no encontrada`);
    }
    if (!isOpenInvoiceStatus(invoice.status)) {
      throw new ConflictException(
        `La factura ${invoiceId} no está pendiente de pago (estado actual: ${invoice.status})`,
      );
    }

    if (!sale.client && invoice.client) {
      sale.client = invoice.client;
    }

    const cdtAmount = Number(invoice.cdtAmount || 0);
    const iscAmount = Number(invoice.iscAmount || 0);
    const invoiceSubtotal = Number(invoice.subtotal || 0);
    const cdtTasa = cdtAmount > 0 && invoiceSubtotal > 0 ? (cdtAmount / invoiceSubtotal) * 100 : 0;
    const iscTasa = iscAmount > 0 && invoiceSubtotal > 0 ? (iscAmount / invoiceSubtotal) * 100 : 0;

    const ecfPayload = await this.buildEcfPayload(sale, ncfType, { cdtAmount, cdtTasa, iscAmount, iscTasa }, queryRunner);

    Object.assign(invoice, ecfPayload, {
      saleId: sale.id,
      status: 'ISSUED' as const,
      paidAt: new Date(),
    });

    return invoiceRepo.save(invoice);
  }

  /**
   * Reintenta el envío a la DGII de una factura rechazada PRE-VUELO (firma
   * XMLDSig o validación XSD local fallidas, ver `isPreflightRejectionTrackId`)
   * o emitida en modo CONTINGENCIA (`CONTINGENCY` / `TRK-CONTINGENCY-*`).
   *
   * En ambos casos el e-NCF ya reservado se reutiliza sin consumir uno nuevo.
   * Para CONTINGENCIA se preservan además el `securityCode` y el XML firmado
   * originales para no invalidar el QR ya entregado al cliente.
   */
  async resendRejectedInvoiceToDgii(invoiceId: string): Promise<InvoiceEntity> {
    const invoice = await this.findById(invoiceId);

    const isContingency = invoice.dgiiStatus === 'CONTINGENCY' || isContingencyTrackId(invoice.dgiiTrackId);
    const isPreflightReject = invoice.dgiiStatus === 'REJECTED' && isPreflightRejectionTrackId(invoice.dgiiTrackId);

    if (!isContingency && !isPreflightReject) {
      throw new ConflictException(
        `La factura ${invoice.ncfNumber || invoiceId} no es reintentable: solo se puede reenviar un rechazo previo ` +
          `a la transmisión (firma/XSD local) o un comprobante en CONTINGENCY. Estado DGII actual: ${invoice.dgiiStatus} / trackId ${invoice.dgiiTrackId || 'N/A'}.`,
      );
    }

    if (isContingency) {
      return this.retransmitContingencyInvoice(invoice);
    }

    if (!invoice.sale || !invoice.ncfNumber || !invoice.ncfType) {
      throw new ConflictException(
        `La factura ${invoiceId} no tiene una venta asociada o le falta el e-NCF/tipo — no se puede reconstruir el e-CF.`,
      );
    }

    const sale = invoice.sale;
    if (!sale.client && invoice.client) {
      sale.client = invoice.client;
    }

    const cdtAmount = Number(invoice.cdtAmount || 0);
    const iscAmount = Number(invoice.iscAmount || 0);
    const invoiceSubtotal = Number(invoice.subtotal || 0);
    const cdtTasa = cdtAmount > 0 && invoiceSubtotal > 0 ? (cdtAmount / invoiceSubtotal) * 100 : 0;
    const iscTasa = iscAmount > 0 && invoiceSubtotal > 0 ? (iscAmount / invoiceSubtotal) * 100 : 0;

    const ecfPayload = await this.buildEcfPayload(sale, invoice.ncfType, {
      cdtAmount,
      cdtTasa,
      iscAmount,
      iscTasa,
      forcedNcf: { ncfNumber: invoice.ncfNumber, ncfExpiryDate: invoice.ncfExpiryDate },
    });

    Object.assign(invoice, ecfPayload);
    const saved = await this.invoiceRepository.save(invoice);
    await this.archiveFiscalDocuments(saved);
    return saved;
  }

  /**
   * Retransmite a la DGII una factura que quedó en estado `CONTINGENCY`,
   * conservando su e-NCF, Código de Seguridad y XML base firmado originales.
   */
  async retransmitContingencyInvoice(invoice: InvoiceEntity): Promise<InvoiceEntity> {
    if (!invoice.ncfNumber || !invoice.ncfType) {
      throw new ConflictException(`La factura ${invoice.id} no tiene e-NCF o tipo configurado.`);
    }

    const dgiiConfig = await this.dgiiClient.getConfig();
    const fiscal = this.companyService ? await this.companyService.getCompanyFiscalInfo() : undefined;
    const isConsumoMenor = invoice.ncfType === 'E32' && Number(invoice.grandTotal) < 250000;

    let sendResult: DgiiSendResult;

    if (isConsumoMenor && invoice.securityCode) {
      const emisorRnc = fiscal?.rnc || dgiiConfig.rncEmisor;
      const emisorNombre = fiscal?.razonSocial || dgiiConfig.razonSocialEmisor || 'SUMTECH';
      const emissionDate = invoice.paidAt
        ? new Date(invoice.paidAt)
        : invoice.issuedAt
          ? new Date(invoice.issuedAt)
          : new Date();
      const rfceRawXml = this.xmlGenerator.generateRfceXml(
        invoice.ncfNumber,
        emisorRnc,
        Number(invoice.grandTotal),
        Number(invoice.itbisTotal || 0),
        invoice.securityCode,
        {
          razonSocialEmisor: emisorNombre,
          fechaEmision: this.formatDateDgii(emissionDate),
          rncComprador: invoice.buyerDocNumber || invoice.client?.docNumber || invoice.sale?.client?.docNumber,
          razonSocialComprador:
            invoice.buyerName || invoice.client?.name || invoice.sale?.client?.name || 'Consumidor Final',
          montoGravadoTotal: Number(invoice.subtotal || 0),
          montoGravadoI1: Number(invoice.subtotal || 0),
          totalItbis1: Number(invoice.itbisTotal || 0),
          impuestosAdicionales: [
            { tipoImpuesto: '002', monto: Number(invoice.cdtAmount || 0) },
            { tipoImpuesto: '004', monto: Number(invoice.iscAmount || 0) },
          ],
        },
      );
      sendResult = await this.dgiiClient.submitRfce(rfceRawXml, invoice.ncfNumber, Number(invoice.grandTotal));
    } else if (invoice.signedXmlContent) {
      sendResult = await this.dgiiClient.transmitSignedEcfXml(
        invoice.signedXmlContent,
        invoice.ncfNumber,
        invoice.ncfType,
        invoice.securityCode,
      );
    } else if (invoice.sale) {
      const sale = invoice.sale;
      if (!sale.client && invoice.client) {
        sale.client = invoice.client;
      }
      const cdtAmount = Number(invoice.cdtAmount || 0);
      const iscAmount = Number(invoice.iscAmount || 0);
      const invoiceSubtotal = Number(invoice.subtotal || 0);
      const ecfPayload = await this.buildEcfPayload(sale, invoice.ncfType, {
        cdtAmount,
        cdtTasa: cdtAmount > 0 && invoiceSubtotal > 0 ? (cdtAmount / invoiceSubtotal) * 100 : 0,
        iscAmount,
        iscTasa: iscAmount > 0 && invoiceSubtotal > 0 ? (iscAmount / invoiceSubtotal) * 100 : 0,
        forcedNcf: { ncfNumber: invoice.ncfNumber, ncfExpiryDate: invoice.ncfExpiryDate },
      });
      Object.assign(invoice, ecfPayload);
      const saved = await this.invoiceRepository.save(invoice);
      await this.archiveFiscalDocuments(saved);
      return saved;
    } else {
      throw new ConflictException(
        `La factura ${invoice.ncfNumber} en CONTINGENCY no tiene XML firmado ni venta asociada para retransmitir.`,
      );
    }

    invoice.dgiiStatus = sendResult.status;
    invoice.dgiiTrackId = sendResult.trackId;
    invoice.responseMessage = sendResult.responseMessage;
    invoice.contingencyMode = sendResult.status === 'CONTINGENCY';
    if (sendResult.rawResponse !== undefined) {
      invoice.dgiiResponse = sendResult.rawResponse;
    } else if (sendResult.validationErrors?.length) {
      invoice.dgiiResponse = {
        preflightRejection: true,
        trackId: sendResult.trackId,
        validationErrors: sendResult.validationErrors,
      };
    }

    // Preservar XML base y QR originales si ya existían (especialmente crítico para RFCE)
    if (!invoice.signedXmlContent && sendResult.signedXml) {
      invoice.signedXmlContent = sendResult.signedXml;
    }
    if (!invoice.qrCodeContent && sendResult.qrCodeUrl) {
      invoice.qrCodeContent = sendResult.qrCodeUrl;
    }
    if (!invoice.securityCode && sendResult.securityCode) {
      invoice.securityCode = sendResult.securityCode;
    }

    const saved = await this.invoiceRepository.save(invoice);
    await this.archiveFiscalDocuments(saved);
    return saved;
  }

  /**
   * Recupera y retransmite en lote las facturas en estado `CONTINGENCY` del
   * tenant activo. Se detiene si la DGII continúa inalcanzable para no saturar
   * los reintentos en un enlace caído.
   */
  async recoverContingencyInvoicesForCurrentTenant(
    limit = 20,
  ): Promise<{ attempted: number; recovered: number; failed: number }> {
    const dgiiConfig = await this.dgiiClient.getConfig();
    if (dgiiConfig.environment === 'sandbox') {
      return { attempted: 0, recovered: 0, failed: 0 };
    }

    const pending = await this.invoiceRepository.find({
      where: { status: 'ISSUED', dgiiStatus: 'CONTINGENCY' },
      relations: ['client', 'sale', 'sale.client', 'sale.details'],
      order: { paidAt: 'ASC', issuedAt: 'ASC' },
      take: limit,
    });

    let attempted = 0;
    let recovered = 0;
    let failed = 0;

    for (const inv of pending) {
      attempted++;
      try {
        const updated = await this.retransmitContingencyInvoice(inv);
        if (updated.dgiiStatus === 'ACCEPTED' || updated.dgiiStatus === 'PENDING') {
          recovered++;
        } else if (updated.dgiiStatus === 'CONTINGENCY') {
          failed++;
          // Enlace aún caído: abortar el resto del lote hasta el próximo ciclo
          break;
        } else {
          failed++;
        }
      } catch (err: any) {
        failed++;
        this.logger.warn(
          `Error retransmitiendo factura en contingencia ${inv.ncfNumber || inv.id}: ${err.message}`,
        );
      }
    }

    return { attempted, recovered, failed };
  }

  /**
   * Archiva una copia del XML firmado y la constancia DGII en MinIO, adicional
   * (nunca sustituta) a `pos.invoices.signed_xml_content`/`dgii_response`, que
   * siguen siendo la fuente de verdad. Aislado por tenant vía `tenantId` (UUID
   * permanente, a diferencia del slug) para que los documentos de un tenant
   * nunca puedan mezclarse con los de otro. Organizado por fecha de emisión
   * real (año/mes/día) para poder resolver de inmediato una solicitud de la
   * DGII por período. Best-effort: un fallo acá jamás debe interrumpir el
   * cobro ni la emisión del comprobante, porque el dato ya quedó persistido
   * en la base de datos transaccional del tenant.
   */
  private async archiveFiscalDocuments(invoice: InvoiceEntity): Promise<void> {
    if (!invoice.signedXmlContent && !invoice.dgiiResponse) {
      return;
    }
    if (!this.tenantContext.hasContext()) {
      return;
    }

    // `paidAt` (no `issuedAt`, un @CreateDateColumn que se congela en el
    // INSERT original de la factura PENDING_PAYMENT) es el único campo que
    // refleja, en los 4 métodos que emiten/liquidan una factura, el momento
    // real del timbrado ante la DGII.
    const emittedAt = invoice.paidAt ? new Date(invoice.paidAt) : new Date();
    const [yyyy, mm, dd] = dateKeyDgii(emittedAt).split('-');
    const basePrefix = `${this.tenantContext.getTenantId()}/invoices/${yyyy}/${mm}/${dd}`;
    const fileBaseName = invoice.ncfNumber || invoice.id;

    try {
      if (invoice.signedXmlContent) {
        await this.minioStorage.uploadBuffer(
          Buffer.from(invoice.signedXmlContent, 'utf-8'),
          `${fileBaseName}.xml`,
          basePrefix,
          'application/xml',
          this.minioConfig.fiscalDocumentsBucket,
        );
      }
      if (invoice.dgiiResponse) {
        await this.minioStorage.uploadBuffer(
          Buffer.from(JSON.stringify(invoice.dgiiResponse, null, 2), 'utf-8'),
          `${fileBaseName}-constancia.json`,
          basePrefix,
          'application/json',
          this.minioConfig.fiscalDocumentsBucket,
        );
      }
    } catch (err: any) {
      this.logger.error(`No se pudo archivar en MinIO la factura ${invoice.id}: ${err.message}`, err.stack);
    }
  }

  /**
   * Punto de entrada público para que otros módulos (ej. PosService, después de
   * confirmar su propia transacción) disparen el archivado fiscal en MinIO.
   */
  async archiveSettledInvoice(invoice: InvoiceEntity): Promise<void> {
    return this.archiveFiscalDocuments(invoice);
  }

  /**
   * Anula una factura PENDING_PAYMENT generada por error, antes de que tenga
   * NCF asignado — sin impacto fiscal. Una factura ya ISSUED (e-CF timbrado
   * ante la DGII) no puede anularse por esta vía: legalmente requiere una
   * Nota de Crédito (E34), fuera de alcance de este método.
   */
  async voidInvoice(invoiceId: string): Promise<InvoiceEntity> {
    const invoice = await this.invoiceRepository.findOne({ where: { id: invoiceId } });
    if (!invoice) {
      throw new NotFoundException(`Factura con ID ${invoiceId} no encontrada`);
    }
    const isRejectedByDgii = invoice.dgiiStatus === 'REJECTED';
    if (!isOpenInvoiceStatus(invoice.status) && !isRejectedByDgii) {
      throw new ConflictException(
        `Solo se pueden anular facturas pendientes de pago (PENDING_PAYMENT/EN_GRACIA/VENCIDA) o comprobantes rechazados por la DGII — estado actual: ${invoice.status}. Una factura ISSUED válida requiere una Nota de Crédito.`,
      );
    }
    invoice.status = 'VOIDED';
    return this.invoiceRepository.save(invoice);
  }

  /**
   * Anula ante la DGII una factura ya ISSUED (e-CF timbrado) emitiendo una
   * Nota de Crédito (E34, CodigoModificacion=1 "Anula el NCF modificado") que
   * referencia la factura original — la única forma legal de reversar un e-CF
   * ya aceptado (no se edita ni se borra el original, que permanece ISSUED
   * para siempre como registro fiscal). Los montos de la Nota de Crédito
   * espejan exactamente los de la factura original (positivos, la reversión
   * se marca por tipo de documento + InformacionReferencia, no por signo).
   *
   * CAJERO solo puede anular facturas que él mismo cobró y dentro de las 48
   * horas de emitidas; ADMIN/GERENTE no tienen esa restricción.
   */
  async createCreditNote(
    originalInvoiceId: string,
    razonModificacion: string,
    requestingUserId: string,
    requestingRoles: string[],
  ): Promise<InvoiceEntity> {
    const original = await this.invoiceRepository.findOne({
      where: { id: originalInvoiceId },
      relations: ['sale', 'sale.details'],
    });
    if (!original) {
      throw new NotFoundException(`Factura con ID ${originalInvoiceId} no encontrada`);
    }
    if (original.ncfType === 'E34') {
      throw new ConflictException(
        'No se puede emitir una Nota de Crédito sobre otra Nota de Crédito. Referencia la factura original.',
      );
    }
    if (original.status !== 'ISSUED') {
      throw new ConflictException(
        `Solo se pueden anular ante la DGII facturas ISSUED (estado actual: ${original.status}). Una PENDING_PAYMENT se anula con el endpoint de anulación directa.`,
      );
    }

    const existingCreditNote = await this.invoiceRepository.findOne({ where: { originalInvoiceId } });
    if (existingCreditNote) {
      throw new ConflictException(
        `La factura ${original.ncfNumber} ya tiene una Nota de Crédito emitida (${existingCreditNote.ncfNumber})`,
      );
    }

    const isSupervisor = requestingRoles.includes(Role.ADMIN) || requestingRoles.includes(Role.GERENTE);
    if (!isSupervisor) {
      if (original.sale?.userId !== requestingUserId) {
        throw new ForbiddenException('Solo puedes anular ante la DGII facturas que tú mismo procesaste.');
      }
      const hoursSinceIssued = (Date.now() - new Date(original.issuedAt).getTime()) / (1000 * 60 * 60);
      let voidWindowHours = 48;
      try {
        const billingRepo = this.dataSource.getRepository(BillingSettingsEntity);
        const settings = await billingRepo.findOne({ where: {} });
        if (settings && typeof settings.cashierVoidWindowHours === 'number') {
          voidWindowHours = settings.cashierVoidWindowHours;
        }
      } catch (err: any) {
        this.logger.warn(`No se pudo leer cashierVoidWindowHours de BillingSettingsEntity: ${err?.message}`);
      }

      if (hoursSinceIssued > voidWindowHours) {
        throw new ConflictException(
          `Esta factura tiene más de ${voidWindowHours} horas desde su emisión — solo un ADMIN o GERENTE puede anularla.`,
        );
      }
    }

    const daysSinceIssued = Math.floor(
      (Date.now() - new Date(original.issuedAt).getTime()) / (1000 * 60 * 60 * 24),
    );
    const indicadorNotaCredito: '0' | '1' = daysSinceIssued <= 30 ? '0' : '1';

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const saleDetailRepo = queryRunner.manager.getRepository(SaleDetailEntity);
      const saleRepo = queryRunner.manager.getRepository(SaleEntity);

      const mirroredDetails = (original.sale?.details || []).map((d) =>
        saleDetailRepo.create({
          itemType: d.itemType,
          itemId: d.itemId,
          concept: d.concept,
          quantity: d.quantity,
          unitPrice: d.unitPrice,
          itbisAmount: d.itbisAmount,
          subtotal: d.subtotal,
        }),
      );

      const creditSale = saleRepo.create({
        clientId: original.clientId,
        contractId: original.contractId,
        userId: requestingUserId,
        subtotal: Number(original.subtotal || 0),
        itbisTotal: Number(original.itbisTotal || 0),
        cdtAmount: Number(original.cdtAmount || 0),
        iscTotal: Number(original.iscAmount || 0),
        grandTotal: Number(original.grandTotal || 0),
        paymentMethod: original.sale?.paymentMethod || 'CASH',
        status: 'PAID',
        notes: `Nota de Crédito — Anulación de factura ${original.ncfNumber}`,
        details: mirroredDetails,
      });
      const savedCreditSale = await saleRepo.save(creditSale);

      const cdtAmount = Number(original.cdtAmount || 0);
      const iscAmount = Number(original.iscAmount || 0);
      const originalSubtotal = Number(original.subtotal || 0);
      const cdtTasa = cdtAmount > 0 && originalSubtotal > 0 ? (cdtAmount / originalSubtotal) * 100 : 0;
      const iscTasa = iscAmount > 0 && originalSubtotal > 0 ? (iscAmount / originalSubtotal) * 100 : 0;

      const ecfPayload = await this.buildEcfPayload(
        savedCreditSale,
        'E34',
        {
          ncfModificado: original.ncfNumber,
          fechaNcfModificado: this.formatDateDgii(original.issuedAt),
          codigoModificacion: '1',
          razonModificacion,
          indicadorNotaCredito,
          cdtAmount,
          cdtTasa,
          iscAmount,
          iscTasa,
        },
        queryRunner,
      );

      const creditNoteInvoice = queryRunner.manager.getRepository(InvoiceEntity).create({
        saleId: savedCreditSale.id,
        clientId: original.clientId,
        contractId: original.contractId,
        status: 'ISSUED' as const,
        originalInvoiceId: original.id,
        ncfModificado: original.ncfNumber,
        codigoModificacion: '1' as const,
        razonModificacion,
        subtotal: originalSubtotal,
        itbisTotal: Number(original.itbisTotal || 0),
        cdtAmount,
        iscAmount,
        grandTotal: Number(original.grandTotal || 0),
        concept: `Nota de Crédito — Anulación de factura ${original.ncfNumber}`,
        paidAt: new Date(),
        ...ecfPayload,
      });
      const saved = await queryRunner.manager.getRepository(InvoiceEntity).save(creditNoteInvoice);

      await queryRunner.commitTransaction();
      return saved;
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.logger.error(`Error emitiendo Nota de Crédito para la factura ${originalInvoiceId}: ${error.message}`, error.stack);
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  private formatDateDgii(date: Date): string {
    return formatDateDgii(date);
  }

  private normalizeSalePaymentMethod(
    pm?: string,
  ): 'CASH' | 'CARD_DEBIT' | 'CARD_CREDIT' | 'BANK_TRANSFER' | 'MIXED' {
    if (!pm) return 'CASH';
    const upper = pm.toUpperCase().trim();
    if (upper === 'TRANSFER' || upper === 'TRANSFERENCIA' || upper === 'BANK_TRANSFER') return 'BANK_TRANSFER';
    if (upper === 'CARD_CREDIT' || upper === 'CREDIT' || upper === 'TC') return 'CARD_CREDIT';
    if (upper === 'CARD_DEBIT' || upper === 'CARD' || upper === 'TARJETA' || upper === 'TD') return 'CARD_DEBIT';
    if (upper === 'MIXED' || upper === 'MIXTO') return 'MIXED';
    return 'CASH';
  }

  async findAll(dto: {
    page?: number;
    limit?: number;
    status?: string;
    openOnly?: boolean;
    clientId?: string;
    search?: string;
    dueDateFrom?: string;
    dueDateTo?: string;
    dueStatus?: 'OVERDUE' | 'UPCOMING';
    upcomingDays?: number;
    sectorId?: string;
    sortBy?: 'issuedAt' | 'dueDate';
    sortDir?: 'ASC' | 'DESC';
  }) {
    const page = dto.page || 1;
    const limit = dto.limit || 15;
    const skip = (page - 1) * limit;

    const query = this.invoiceRepository
      .createQueryBuilder('invoice')
      .leftJoinAndSelect('invoice.client', 'client')
      .leftJoinAndSelect('invoice.contract', 'contract')
      .leftJoinAndSelect('contract.plan', 'plan')
      .leftJoinAndSelect('invoice.sale', 'sale')
      .leftJoinAndSelect('invoice.creditNote', 'creditNote')
      .leftJoin('client.addresses', 'address', 'address.isPrimary = true')
      .orderBy(`invoice.${dto.sortBy || 'issuedAt'}`, dto.sortDir || 'DESC')
      .skip(skip)
      .take(limit);

    if (dto.openOnly) {
      // "todavía debe pagarse" — usado por el listado cross-cliente de
      // facturas cobrables del POS, que debe seguir mostrando una factura aun
      // cuando envejece de PENDING_PAYMENT a EN_GRACIA/VENCIDA.
      query.andWhere('invoice.status IN (:...openStatuses)', { openStatuses: OPEN_INVOICE_STATUSES });
    } else if (dto.status) {
      query.andWhere('invoice.status = :status', { status: dto.status });
    }
    if (dto.clientId) {
      query.andWhere('invoice.clientId = :clientId', { clientId: dto.clientId });
    }
    if (dto.dueDateFrom) {
      query.andWhere('invoice.dueDate >= :dueDateFrom', { dueDateFrom: dto.dueDateFrom });
    }
    if (dto.dueDateTo) {
      query.andWhere('invoice.dueDate <= :dueDateTo', { dueDateTo: dto.dueDateTo });
    }
    if (dto.dueStatus === 'OVERDUE') {
      query.andWhere('invoice.dueDate < CURRENT_DATE');
    } else if (dto.dueStatus === 'UPCOMING') {
      const upcomingDays = dto.upcomingDays || 7;
      query.andWhere("invoice.dueDate BETWEEN CURRENT_DATE AND CURRENT_DATE + make_interval(days => :upcomingDays)", {
        upcomingDays,
      });
    }
    if (dto.sectorId) {
      query.andWhere('address.sectorId = :sectorId', { sectorId: dto.sectorId });
    }
    if (dto.search) {
      query.andWhere('(client.name ILIKE :search OR client.docNumber ILIKE :search OR invoice.ncfNumber ILIKE :search)', {
        search: `%${dto.search}%`,
      });
    }

    const [data, total] = await query.getManyAndCount();
    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async findBySaleId(saleId: string): Promise<InvoiceEntity> {
    const invoice = await this.invoiceRepository.findOne({
      where: { saleId },
      relations: ['sale', 'sale.client', 'sale.details', 'sale.user'],
    });
    if (!invoice) {
      throw new NotFoundException(`Factura no encontrada para la venta ${saleId}`);
    }
    return invoice;
  }

  async findById(id: string): Promise<InvoiceEntity> {
    const invoice = await this.invoiceRepository.findOne({
      where: { id },
      // 'client'/'contract'/'contract.plan' se cargan siempre (existen en la
      // propia factura desde su generación); 'sale.*' solo aplica una vez
      // liquidada (ISSUED) — para PENDING_PAYMENT esas relaciones son null.
      relations: [
        'client',
        'contract',
        'contract.plan',
        'sale',
        'sale.client',
        'sale.details',
        'sale.user',
        'originalInvoice',
        'creditNote',
      ],
    });
    if (!invoice) {
      throw new NotFoundException(`Factura con ID ${id} no encontrada`);
    }
    return invoice;
  }

  /**
   * Sincroniza el estado fiscal de la factura con la DGII consultando su TrackID.
   * Actualiza dgiiStatus, responseMessage y dgiiResponse en la base de datos.
   */
  async syncDgiiStatus(id: string): Promise<InvoiceEntity> {
    const invoice = await this.findById(id);
    if (!invoice.dgiiTrackId) {
      throw new BadRequestException(
        `La factura ${invoice.ncfNumber || id} no cuenta con un TrackID de la DGII para consultar.`,
      );
    }

    if (isContingencyTrackId(invoice.dgiiTrackId) || isPreflightRejectionTrackId(invoice.dgiiTrackId)) {
      throw new BadRequestException(
        `El TrackID ${invoice.dgiiTrackId} es un identificador local y no existe en la DGII. Use "Reintentar envío a DGII" para transmitir el comprobante.`,
      );
    }

    const queryResult = await this.dgiiClient.queryTrackIdStatus(invoice.dgiiTrackId);

    const estadoStr = String(queryResult?.estado || queryResult?.status || '').toUpperCase();
    if (
      estadoStr === 'ACEPTADO' ||
      estadoStr === '0' ||
      estadoStr.includes('APROB') ||
      estadoStr.includes('ACEPT')
    ) {
      invoice.dgiiStatus = 'ACCEPTED';
      invoice.contingencyMode = false;
    } else if (estadoStr === 'RECHAZADO' || estadoStr.includes('RECHAZ')) {
      invoice.dgiiStatus = 'REJECTED';
    } else if (estadoStr === 'CONTINGENCIA') {
      invoice.dgiiStatus = 'CONTINGENCY';
    }

    if (queryResult?.mensaje && estadoStr !== 'NO_ENCONTRADO') {
      invoice.responseMessage = queryResult.mensaje;
    }
    invoice.dgiiResponse = queryResult;

    return this.invoiceRepository.save(invoice);
  }

  /**
   * Obtiene el XML firmado de la factura para descarga o integración fiscal.
   */
  async getInvoiceXml(id: string): Promise<{ filename: string; xmlContent: string }> {
    const invoice = await this.findById(id);
    if (!invoice.signedXmlContent) {
      throw new NotFoundException(
        `No existe XML firmado registrado para la factura ${invoice.ncfNumber || id}.`,
      );
    }
    const filename = `${invoice.ncfNumber || id}.xml`;
    return { filename, xmlContent: invoice.signedXmlContent };
  }

    /**
   * Obtiene el listado completo y detallado de todas las secuencias e-CF autorizadas
   * con métricas de consumo, remanente y salud fiscal (exclusivamente electrónicas).
   */
  async getAllSequences() {
    const requiredTypes: Array<'E31' | 'E32' | 'E33' | 'E34' | 'E44' | 'E45'> = [
      'E31', 'E32', 'E33', 'E34', 'E44', 'E45'
    ];

    for (const t of requiredTypes) {
      const exists = await this.sequenceRepository.findOne({ where: { ncfType: t } });
      if (!exists) {
        await this.sequenceRepository.save(
          this.sequenceRepository.create({
            ncfType: t,
            serie: 'E',
            currentSequence: 1,
            startSequence: 1,
            endSequence: 100000,
            authorizationNumber: '6005450276',
            expiryDate: '31-12-2026',
            isActive: true,
            alertRemaining: 50,
          }),
        );
      }
    }

    const sequences = await this.sequenceRepository.find({ order: { ncfType: 'ASC' } });
    const ecfSequences = sequences.filter((s) => s.ncfType.startsWith('E'));

    return Promise.all(
      ecfSequences.map(async (s) => {
        const current = Number(s.currentSequence);
        const start = Number(s.startSequence || 1);
        const end = Number(s.endSequence);
        const remaining = Math.max(0, end - current + 1);
        const totalRange = Math.max(1, end - start + 1);
        const consumed = Math.max(0, current - start);
        const consumptionPercentage = Math.min(100, Math.max(0, Math.round((consumed / totalRange) * 100)));
        const isLowRemaining = remaining <= Number(s.alertRemaining || 50);
        const isCritical = remaining <= 10;
        const padLength = s.ncfType.startsWith('E') ? 10 : 8;
        const nextNcfFormatted = `${s.ncfType}${current.toString().padStart(padLength, '0')}`;

        let hasConflict = false;
        let conflictingNcf: string | undefined = undefined;
        let conflictingCount = 0;

        try {
          if (this.invoiceRepository?.createQueryBuilder) {
            const conflicting = await this.invoiceRepository
              .createQueryBuilder('i')
              .where('i.ncf_type = :ncfType', { ncfType: s.ncfType })
              .andWhere('i.ncf_number NOT LIKE :testPrefix', { testPrefix: 'TEST_%' })
              .andWhere('(i.ncf_number = :nextNcf OR i.ncf_number >= :nextNcf)', { nextNcf: nextNcfFormatted })
              .select(['i.id', 'i.ncfNumber'])
              .getMany();

            if (conflicting && conflicting.length > 0) {
              hasConflict = true;
              conflictingNcf = conflicting[0].ncfNumber;
              conflictingCount = conflicting.length;
            }
          }
        } catch (err: any) {
          this.logger.warn(`Error comprobando colisiones e-CF para ${s.ncfType}: ${err.message}`);
        }

        const meta = ECF_SEQUENCE_METADATA[s.ncfType] || {
          name: `Comprobante Electrónico ${s.ncfType}`,
          description: `Secuencia electrónica autorizada por DGII tipo ${s.ncfType}`,
        };

        return {
          id: s.id,
          ncfType: s.ncfType,
          name: meta.name,
          description: meta.description,
          serie: s.serie,
          currentSequence: current,
          startSequence: start,
          endSequence: end,
          authorizationNumber: s.authorizationNumber,
          expiryDate: s.expiryDate,
          alertRemaining: Number(s.alertRemaining || 50),
          isActive: s.isActive,
          remaining,
          consumptionPercentage,
          isLowRemaining,
          isCritical,
          nextNcfFormatted,
          hasConflict,
          conflictingNcf,
          conflictingCount,
          updatedAt: s.updatedAt,
        };
      }),
    );
  }

  /**
   * Actualiza los parámetros de una secuencia e-CF (rango, correlativo actual, autorización, etc.)
   */
  async updateSequence(id: string, dto: UpdateEcfSequenceDto, userId?: string) {
    let sequence = await this.sequenceRepository.findOne({ where: { id } });
    if (!sequence) {
      sequence = await this.sequenceRepository.findOne({ where: { ncfType: id as any } });
    }

    if (!sequence) {
      throw new NotFoundException(`Secuencia fiscal con identificador "${id}" no encontrada`);
    }

    const newStart = dto.startSequence !== undefined ? Number(dto.startSequence) : Number(sequence.startSequence);
    const newEnd = dto.endSequence !== undefined ? Number(dto.endSequence) : Number(sequence.endSequence);
    const newCurrent = dto.currentSequence !== undefined ? Number(dto.currentSequence) : Number(sequence.currentSequence);

    if (newStart > newEnd) {
      throw new BadRequestException(
        `La secuencia inicial (${newStart}) no puede ser mayor que la secuencia final (${newEnd}).`
      );
    }

    if (newCurrent < newStart || newCurrent > newEnd) {
      throw new BadRequestException(
        `La secuencia actual (${newCurrent}) debe estar dentro del rango autorizado [${newStart} - ${newEnd}].`
      );
    }

    const padLength = sequence.ncfType.startsWith('E') ? 10 : 8;
    const targetNextNcf = `${sequence.ncfType}${newCurrent.toString().padStart(padLength, '0')}`;

    // Validar posibles colisiones con facturas existentes en pos.invoices
    if (this.invoiceRepository?.createQueryBuilder) {
      try {
        const conflictingInvoices = await this.invoiceRepository
          .createQueryBuilder('i')
          .where('i.ncf_type = :ncfType', { ncfType: sequence.ncfType })
          .andWhere('i.ncf_number NOT LIKE :testPrefix', { testPrefix: 'TEST_%' })
          .andWhere('(i.ncf_number = :targetNextNcf OR i.ncf_number >= :targetNextNcf)', { targetNextNcf })
          .select(['i.id', 'i.ncfNumber'])
          .getMany();

        if (conflictingInvoices && conflictingInvoices.length > 0) {
          if (dto.resolveConflicts) {
            this.logger.log(
              `[Resolución de Secuencia DGII] Archivando ${conflictingInvoices.length} factura(s) de prueba conflictiva(s) para ${sequence.ncfType} (iniciando en ${targetNextNcf}) por usuario ${userId || 'SYSTEM'}`,
            );

            await this.invoiceRepository
              .createQueryBuilder()
              .update(InvoiceEntity)
              .set({
                ncfNumber: () => `'TEST_' || ncf_number`,
              })
              .where('ncf_type = :ncfType', { ncfType: sequence.ncfType })
              .andWhere('ncf_number NOT LIKE :testPrefix', { testPrefix: 'TEST_%' })
              .andWhere('(ncf_number = :targetNextNcf OR ncf_number >= :targetNextNcf)', { targetNextNcf })
              .execute();
          } else {
            throw new ConflictException(
              `Se detectaron ${conflictingInvoices.length} comprobante(s) existente(s) (ej: ${conflictingInvoices[0].ncfNumber}) que colisionan con el correlativo seleccionado (${targetNextNcf}). Active la opción de archivar comprobantes de prueba para liberar la secuencia.`,
            );
          }
        }
      } catch (err: any) {
        if (err instanceof ConflictException) throw err;
        this.logger.warn(`No se pudo verificar colisiones para ${sequence.ncfType}: ${err.message}`);
      }
    }

    if (dto.currentSequence !== undefined) sequence.currentSequence = newCurrent;
    if (dto.startSequence !== undefined) sequence.startSequence = newStart;
    if (dto.endSequence !== undefined) sequence.endSequence = newEnd;
    if (dto.authorizationNumber !== undefined) sequence.authorizationNumber = dto.authorizationNumber.trim();
    if (dto.expiryDate !== undefined) sequence.expiryDate = dto.expiryDate.trim();
    if (dto.alertRemaining !== undefined) sequence.alertRemaining = Number(dto.alertRemaining);
    if (dto.isActive !== undefined) sequence.isActive = dto.isActive;

    const saved = await this.sequenceRepository.save(sequence);

    this.logger.log(
      `Secuencia e-CF ${saved.ncfType} actualizada exitosamente (Actual: ${saved.currentSequence}, Rango: [${saved.startSequence}-${saved.endSequence}], Usuario: ${userId || 'SYSTEM'})`
    );

    const current = Number(saved.currentSequence);
    const start = Number(saved.startSequence || 1);
    const end = Number(saved.endSequence);
    const remaining = Math.max(0, end - current + 1);
    const totalRange = Math.max(1, end - start + 1);
    const consumed = Math.max(0, current - start);
    const consumptionPercentage = Math.min(100, Math.max(0, Math.round((consumed / totalRange) * 100)));
    const meta = ECF_SEQUENCE_METADATA[saved.ncfType] || {
      name: `Comprobante Electrónico ${saved.ncfType}`,
      description: `Secuencia electrónica autorizada por DGII tipo ${saved.ncfType}`,
    };

    return {
      id: saved.id,
      ncfType: saved.ncfType,
      name: meta.name,
      description: meta.description,
      serie: saved.serie,
      currentSequence: current,
      startSequence: start,
      endSequence: end,
      authorizationNumber: saved.authorizationNumber,
      expiryDate: saved.expiryDate,
      alertRemaining: Number(saved.alertRemaining || 50),
      isActive: saved.isActive,
      remaining,
      consumptionPercentage,
      isLowRemaining: remaining <= Number(saved.alertRemaining || 50),
      isCritical: remaining <= 10,
      nextNcfFormatted: `${saved.ncfType}${current.toString().padStart(padLength, '0')}`,
      hasConflict: false,
      conflictingNcf: null,
      conflictingCount: 0,
      updatedAt: saved.updatedAt,
    };
  }

  /**
   * Obtiene el estado y disponibilidad de las secuencias autorizadas
   */
  async getAvailableSequences() {
    let sequences = await this.sequenceRepository.find({ order: { ncfType: 'ASC' } });

    if (sequences.length === 0) {
      const defaultTypes: Array<'E31' | 'E32' | 'E33' | 'E34' | 'E44' | 'E45' | 'B01' | 'B02'> = [
        'E31', 'E32', 'E33', 'E34', 'E44', 'E45', 'B01', 'B02'
      ];
      for (const t of defaultTypes) {
        await this.sequenceRepository.save(
          this.sequenceRepository.create({
            ncfType: t,
            serie: t.startsWith('E') ? 'E' : 'B',
            currentSequence: 1,
            startSequence: 1,
            endSequence: 100000,
            authorizationNumber: '6005450276',
            expiryDate: '31-12-2026',
            isActive: true,
          })
        );
      }
      sequences = await this.sequenceRepository.find({ order: { ncfType: 'ASC' } });
    }

    return sequences.map((s) => {
      const current = Number(s.currentSequence);
      const end = Number(s.endSequence);
      const remaining = Math.max(0, end - current + 1);
      return {
        id: s.id,
        ncfType: s.ncfType,
        serie: s.serie,
        currentSequence: current,
        endSequence: end,
        remaining,
        expiryDate: s.expiryDate,
        isCritical: remaining <= s.alertRemaining,
        isActive: s.isActive,
      };
    });
  }

  /**
   * Metadatos para impresión de Ticket Térmico 80mm o Representación Impresa PDF
   */
  async getReceiptMetadata(invoiceId: string): Promise<InvoiceReceiptMetadata> {
    const invoice = await this.findById(invoiceId);

    let company: {
      rnc: string;
      razonSocial: string;
      nombreComercial?: string;
      direccion?: string;
      telefono?: string;
      correo?: string;
    };

    if (this.companyService) {
      const fiscal = await this.companyService.getCompanyFiscalInfo();
      const razonSocial = fiscal.razonSocial?.trim() || 'SUMTECH TELECOM S.R.L.';
      const nombreComercial = fiscal.nombreComercial?.trim();
      company = {
        rnc: fiscal.rnc || '131148697',
        razonSocial,
        nombreComercial: nombreComercial && nombreComercial !== razonSocial ? nombreComercial : undefined,
        direccion: fiscal.direccion,
        telefono: fiscal.telefono,
        correo: fiscal.correo,
      };
    } else {
      const config = await this.dgiiClient.getConfig();
      const razonSocial = config.razonSocialEmisor?.trim() || 'SUMTECH TELECOM S.R.L.';
      const nombreComercial = config.nombreComercial?.trim();
      company = {
        rnc: config.rncEmisor || '131148697',
        razonSocial,
        nombreComercial: nombreComercial && nombreComercial !== razonSocial ? nombreComercial : undefined,
        direccion: config.direccionEmisor,
        telefono: config.telefonoEmisor,
        correo: config.correoEmisor,
      };
    }

    const isIssued = invoice.status === 'ISSUED';

    // CASO 1: Factura emitida y cobrada (o con venta asociada en el POS)
    if (isIssued || invoice.sale) {
      const sale = invoice.sale;

      // Vigencia de secuencia DGII obligatoria para comprobantes con crédito fiscal (E31 / B01)
      const isExpiryRequired = usesNcfExpiryDate(invoice.ncfType || '');
      let effectiveNcfExpiryDate = invoice.ncfExpiryDate;
      if (isExpiryRequired && !effectiveNcfExpiryDate) {
        try {
          const seq = await this.sequenceRepository.findOne({ where: { ncfType: invoice.ncfType as any } });
          effectiveNcfExpiryDate = seq?.expiryDate || '31-12-2028';
        } catch {
          effectiveNcfExpiryDate = '31-12-2028';
        }
      }

      // Código QR oficial DGII: Fuente única de verdad a partir del XML firmado
      let qrCodeUrl = invoice.qrCodeContent;
      const isOfficialQr =
        qrCodeUrl &&
        !qrCodeUrl.includes('/consulta?encf=') &&
        (qrCodeUrl.includes('codigoseguridad') || qrCodeUrl.includes('consultatimbrefc'));

      const config = await this.dgiiClient.getConfig();

      // Deducir ambiente exacto del comprobante: respetar URL original si ya está timbrada, o usar config del tenant
      let invoiceEnv: 'ecf' | 'certecf' | 'testecf' | 'sandbox' = config.environment || 'testecf';
      if (invoice.qrCodeContent?.includes('/ecf/')) {
        invoiceEnv = 'ecf';
      } else if (invoice.qrCodeContent?.includes('/certecf/')) {
        invoiceEnv = 'certecf';
      } else if (invoice.qrCodeContent?.includes('/testecf/')) {
        invoiceEnv = 'testecf';
      }

      if (!isOfficialQr && invoice.signedXmlContent) {
        try {
          qrCodeUrl = this.xmlGenerator.buildQrUrlFromSignedXml(invoice.signedXmlContent, invoiceEnv);
        } catch {
          // Mantener qrCodeUrl actual si falla
        }
      }
      const isLegacyDummy = !qrCodeUrl || qrCodeUrl.includes('/consulta?encf=') || (!qrCodeUrl.includes('codigoseguridad') && !qrCodeUrl.includes('consultatimbrefc'));
      if (isLegacyDummy && invoice.ncfNumber) {
        try {
          qrCodeUrl = this.dgiiClient.generateQrCodeUrl(
            { ...config, environment: invoiceEnv },
            invoice.ncfNumber,
            Number(invoice.grandTotal || sale?.grandTotal || 0),
            invoice.securityCode || '000000',
            invoice.issuedAt || invoice.paidAt || new Date(),
            invoice.client?.docNumber || sale?.client?.docNumber,
          );
        } catch {
          // Mantener qrCodeUrl actual si falla
        }
      }

      // Detalle de ítems con fallback robusto
      const saleDetails = (sale?.details && sale.details.length > 0)
        ? sale.details.map((d) => ({
            concept: d.concept,
            quantity: d.quantity,
            unitPrice: Number(d.unitPrice),
            itbisAmount: Number(d.itbisAmount),
            subtotal: Number(d.subtotal),
            unidadMedida: d.itemType === 'PRODUCT_HARDWARE' ? 'UND' : 'SERV',
          }))
        : [
            {
              concept: invoice.concept || (invoice.contract?.plan?.name ? `${invoice.contract.plan.name} - Mensualidad de servicio` : 'Servicio de Telecomunicaciones de Internet'),
              quantity: 1,
              unitPrice: Number(invoice.subtotal || sale?.subtotal || 0),
              itbisAmount: Number(invoice.itbisTotal || sale?.itbisTotal || 0),
              subtotal: Number(invoice.subtotal || sale?.subtotal || 0),
              unidadMedida: 'SERV',
            },
          ];

      return {
        company,
        invoice: {
          id: invoice.id,
          ncfNumber: invoice.ncfNumber,
          ncfType: invoice.ncfType,
          ncfExpiryDate: effectiveNcfExpiryDate,
          dgiiStatus: invoice.dgiiStatus || 'ACCEPTED',
          securityCode: invoice.securityCode || '000000',
          qrCodeUrl,
          issuedAt: invoice.issuedAt || invoice.paidAt || new Date(),
          contingencyMode: invoice.contingencyMode,
          ncfModificado: invoice.ncfModificado,
          razonModificacion: invoice.razonModificacion,
          isProforma: false,
          signedXmlContent: invoice.signedXmlContent,
          environment: invoiceEnv,
        },
        client: {
          name: sale?.client?.name || invoice.client?.name || 'Consumidor Final',
          docNumber: sale?.client?.docNumber || invoice.client?.docNumber || '000000000',
          docType: sale?.client?.docType || invoice.client?.docType || 'Documento',
          email: sale?.client?.email || invoice.client?.email || 'N/A',
        },
        sale: {
          id: sale?.id || `sale-${invoice.id}`,
          paymentMethod: sale?.paymentMethod || 'Contado',
          billingPeriod: sale?.billingPeriod || invoice.billingPeriodStart || 'Mes Actual',
          dueDate: sale?.dueDate || invoice.dueDate || 'N/A',
          subtotal: Number(sale?.subtotal ?? invoice.subtotal ?? 0),
          discountAmount: Number(sale?.discountAmount || 0),
          itbisTotal: Number(sale?.itbisTotal ?? invoice.itbisTotal ?? 0),
          cdtAmount: Number(sale?.cdtAmount ?? invoice.cdtAmount ?? 0),
          iscAmount: Number(sale?.iscTotal ?? invoice.iscAmount ?? 0),
          grandTotal: Number(sale?.grandTotal ?? invoice.grandTotal ?? 0),
          cashier: sale?.user?.username || 'Caja Sumtech',
          details: saleDetails,
        },
      };
    }

    // CASO 2: Factura pendiente de pago (PENDING_PAYMENT, EN_GRACIA, VENCIDA)
    // Se proyecta como Aviso de Cobro / Factura Proforma sin consumir secuencias de la DGII
    const client = invoice.client;
    const contract = invoice.contract;
    const subtotal = Number(invoice.subtotal || 0);
    const itbisTotal = Number(invoice.itbisTotal || 0);
    const cdtAmount = Number(invoice.cdtAmount || 0);
    const iscAmount = Number(invoice.iscAmount || 0);
    const grandTotal = Number(invoice.grandTotal || (subtotal + itbisTotal + cdtAmount + iscAmount));
    const concept = invoice.concept || (contract?.plan?.name ? `${contract.plan.name} - Mensualidad de servicio` : 'Cargo recurrente de servicio');

    let billingPeriod = 'Mes Actual';
    if (invoice.billingPeriodStart && invoice.billingPeriodEnd) {
      billingPeriod = `${invoice.billingPeriodStart} al ${invoice.billingPeriodEnd}`;
    } else if (invoice.billingPeriodStart) {
      billingPeriod = `Período desde ${invoice.billingPeriodStart}`;
    }

    return {
      company,
      invoice: {
        id: invoice.id,
        ncfNumber: invoice.ncfNumber || `AVISO-${invoice.id.slice(0, 8).toUpperCase()}`,
        ncfType: invoice.ncfType || 'AVISO DE COBRO',
        ncfExpiryDate: undefined,
        dgiiStatus: invoice.status || 'PENDING_PAYMENT',
        securityCode: 'PROFORMA',
        qrCodeUrl: undefined,
        issuedAt: invoice.billingPeriodStart ? new Date(invoice.billingPeriodStart) : new Date(),
        contingencyMode: false,
        isProforma: true,
      },
      client: {
        name: client?.name || 'Abonado / Suscriptor',
        docNumber: client?.docNumber || 'N/A',
        docType: client?.docType || 'DOCUMENTO',
        email: client?.email || 'N/A',
      },
      sale: {
        id: `proforma-${invoice.id}`,
        paymentMethod: 'PENDIENTE DE PAGO',
        billingPeriod,
        dueDate: invoice.dueDate || 'Al Vencimiento',
        subtotal,
        discountAmount: 0,
        itbisTotal,
        cdtAmount,
        iscAmount,
        grandTotal,
        cashier: 'Facturación Automática',
        details: [
          {
            concept,
            quantity: 1,
            unitPrice: subtotal,
            itbisAmount: itbisTotal,
            subtotal,
            unidadMedida: 'SERV',
          },
        ],
      },
    };
  }

  /**
   * Emite una factura e-CF directa desde el módulo de Facturación (/dashboard/facturas)
   * creando la venta asociada, asignando e-NCF correlativo, firmando con certificado DGII
   * y timbrando ante los servicios web de la DGII.
   */
  async emitDirect(dto: {
    clientId: string;
    ncfType: 'E31' | 'E32' | 'B01' | 'B02';
    concept: string;
    subtotal: number;
    itbisAmount?: number;
    paymentMethod?: string;
    userId?: string;
  }): Promise<InvoiceEntity> {
    const client = await this.clientRepository.findOne({ where: { id: dto.clientId } });
    if (!client) {
      throw new NotFoundException(`Cliente con ID ${dto.clientId} no encontrado`);
    }

    const subtotal = Number(dto.subtotal || 0);
    if (subtotal <= 0) {
      throw new BadRequestException('El subtotal de la factura debe ser mayor a cero');
    }

    const isExempt = dto.ncfType === 'E32' && dto.itbisAmount === 0;
    const itbisTotal = dto.itbisAmount !== undefined ? Number(dto.itbisAmount) : (isExempt ? 0 : roundHalfUp(subtotal * 0.18));
    const grandTotal = roundHalfUp(subtotal + itbisTotal);
    const paymentMethod = this.normalizeSalePaymentMethod(dto.paymentMethod);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const saleRepo = queryRunner.manager.getRepository(SaleEntity);
      const detailRepo = queryRunner.manager.getRepository(SaleDetailEntity);
      const invoiceRepo = queryRunner.manager.getRepository(InvoiceEntity);

      const sale = saleRepo.create({
        clientId: client.id,
        userId: dto.userId || null,
        subtotal,
        itbisTotal,
        grandTotal,
        paymentMethod,
        status: 'PAID',
        paidAt: new Date(),
        notes: `Factura e-CF emitida directamente: ${dto.concept}`,
      } as any) as unknown as SaleEntity;
      const savedSale = await saleRepo.save(sale);

      const detail = detailRepo.create({
        saleId: savedSale.id,
        concept: dto.concept || 'Servicio de Telecomunicaciones de Internet',
        itemType: 'PLAN_SUBSCRIPTION',
        quantity: 1,
        unitPrice: subtotal,
        itbisAmount: itbisTotal,
        subtotal,
      } as any) as unknown as SaleDetailEntity;
      await detailRepo.save(detail);
      savedSale.details = [detail];
      savedSale.client = client;

      const ecfPayload = await this.buildEcfPayload(savedSale, dto.ncfType, undefined, queryRunner);

      const invoice = invoiceRepo.create({
        saleId: savedSale.id,
        clientId: client.id,
        status: 'ISSUED',
        subtotal,
        itbisTotal,
        grandTotal,
        concept: dto.concept,
        paidAt: new Date(),
        issuedAt: new Date(),
        ...ecfPayload,
      } as any) as unknown as InvoiceEntity;

      const savedInvoice = await invoiceRepo.save(invoice);
      await queryRunner.commitTransaction();
      await this.archiveFiscalDocuments(savedInvoice);
      return savedInvoice;
    } catch (err: any) {
      await queryRunner.rollbackTransaction();
      this.logger.error(`Error emitiendo factura directa: ${err.message}`, err.stack);
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Liquida y timbra directamente una factura PENDING_PAYMENT desde /dashboard/facturas
   * sin requerir redirigir al cajero/POS.
   */
  async settlePendingInvoice(
    invoiceId: string,
    dto: {
      ncfType?: 'E31' | 'E32' | 'B01' | 'B02';
      paymentMethod?: string;
      userId?: string;
    },
  ): Promise<InvoiceEntity> {
    const invoice = await this.findById(invoiceId);
    if (!isOpenInvoiceStatus(invoice.status)) {
      throw new ConflictException(`La factura ya no está pendiente de pago (estado: ${invoice.status})`);
    }

    const ncfType = dto.ncfType || (invoice.ncfType?.startsWith('E') ? (invoice.ncfType as any) : 'E32');
    const paymentMethod = this.normalizeSalePaymentMethod(dto.paymentMethod);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const saleRepo = queryRunner.manager.getRepository(SaleEntity);
      const detailRepo = queryRunner.manager.getRepository(SaleDetailEntity);

      const subtotal = Number(invoice.subtotal || 0);
      const itbisTotal = Number(invoice.itbisTotal || 0);
      const grandTotal = Number(invoice.grandTotal || (subtotal + itbisTotal));

      const sale = saleRepo.create({
        clientId: invoice.clientId,
        contractId: invoice.contractId,
        userId: dto.userId || null,
        subtotal,
        itbisTotal,
        grandTotal,
        paymentMethod,
        status: 'PAID',
        paidAt: new Date(),
        notes: `Cobro y timbrado de factura recurrente ${invoice.id}`,
      } as any) as unknown as SaleEntity;
      const savedSale = await saleRepo.save(sale);

      const concept = invoice.concept || (invoice.contract?.plan?.name ? `${invoice.contract.plan.name} - Mensualidad de servicio` : 'Servicio de Internet');
      const detail = detailRepo.create({
        saleId: savedSale.id,
        concept,
        itemType: 'PLAN_SUBSCRIPTION',
        quantity: 1,
        unitPrice: subtotal,
        itbisAmount: itbisTotal,
        subtotal,
      } as any) as unknown as SaleDetailEntity;
      await detailRepo.save(detail);
      savedSale.details = [detail];
      savedSale.client = invoice.client;

      const settled = await this.settleInvoice(invoiceId, savedSale, ncfType, queryRunner);
      await queryRunner.commitTransaction();
      await this.archiveFiscalDocuments(settled);
      return settled;
    } catch (err: any) {
      await queryRunner.rollbackTransaction();
      this.logger.error(`Error liquidando factura ${invoiceId}: ${err.message}`, err.stack);
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Representación Impresa (RI) en formato A4 conforme a la DGII, generada a
   * partir de los mismos metadatos usados para el ticket térmico de 80mm.
   */
  async generateInvoicePdf(invoiceId: string): Promise<Buffer> {
    const metadata = (await this.getReceiptMetadata(invoiceId)) as unknown as InvoiceReceiptMetadata;
    return this.pdfGenerator.generateInvoiceA4Pdf(metadata);
  }

  /**
   * PDF térmico de 80mm con el tamaño de página embebido en el documento —
   * ver el comentario en PdfGeneratorService.generateInvoiceThermalPdf para
   * el porqué (el @page CSS del ticket en pantalla no siempre se respeta al
   * imprimir físicamente).
   */
  async generateInvoiceThermalPdf(invoiceId: string): Promise<Buffer> {
    const metadata = (await this.getReceiptMetadata(invoiceId)) as unknown as InvoiceReceiptMetadata;
    return this.pdfGenerator.generateInvoiceThermalPdf(metadata);
  }

  // 1. Reporte Libro de Ventas DGII 607
  async getDGII607Report(startDate: string, endDate: string) {
    const invoices = await this.invoiceRepository.find({
      where: {
        issuedAt: Between(new Date(`${startDate}T00:00:00Z`), new Date(`${endDate}T23:59:59Z`)),
      },
      relations: ['sale', 'sale.client'],
      order: { issuedAt: 'ASC' },
    });

    return invoices.map((inv) => ({
      rncCedula: inv.sale?.client?.docNumber || 'N/A',
      tipoIdentificacion: inv.sale?.client?.docType === 'RNC' ? 1 : 2,
      numeroComprobante: inv.ncfNumber,
      tipoComprobante: inv.ncfType,
      fechaEmision: dateKeyDgii(inv.issuedAt),
      montoFacturado: Number(inv.sale?.subtotal || 0),
      itbisFacturado: Number(inv.sale?.itbisTotal || 0),
      montoTotal: Number(inv.sale?.grandTotal || 0),
      estadoDGII: inv.dgiiStatus,
      seguridad: inv.securityCode,
    }));
  }

  // 2. Reporte Operativo de SLA & Campo
  async getSlaReport(startDate?: string, endDate?: string) {
    let whereCondition = {};
    if (startDate && endDate) {
      whereCondition = {
        createdAt: Between(new Date(`${startDate}T00:00:00Z`), new Date(`${endDate}T23:59:59Z`)),
      };
    }

    const tickets = await this.ticketRepository.find({
      where: whereCondition,
      relations: [
        'client',
        'contract',
        'contract.plan',
        'contract.address',
        'assignedEmployee',
        'assignedEmployee.user',
        'slaPolicy',
      ],
      order: { createdAt: 'DESC' },
    });

    const totalTickets = tickets.length;
    const resolvedTickets = tickets.filter((t) => t.status === 'RESOLVED' || t.status === 'CLOSED');
    const openTickets = tickets.filter((t) => t.status === 'OPEN' || t.status === 'IN_PROGRESS' || t.status === 'ON_HOLD');

    let compliantTicketsCount = 0;
    let totalResolutionHours = 0;

    resolvedTickets.forEach((t) => {
      if (t.resolvedAt && t.dueDate) {
        if (new Date(t.resolvedAt) <= new Date(t.dueDate)) {
          compliantTicketsCount++;
        }
      } else {
        compliantTicketsCount++;
      }

      if (t.resolvedAt && t.createdAt) {
        const diffMs = new Date(t.resolvedAt).getTime() - new Date(t.createdAt).getTime();
        totalResolutionHours += Math.max(0.5, diffMs / (1000 * 60 * 60));
      }
    });

    const slaComplianceRate = resolvedTickets.length > 0
      ? Math.round((compliantTicketsCount / resolvedTickets.length) * 100)
      : 100;

    const avgResolutionHours = resolvedTickets.length > 0
      ? Number((totalResolutionHours / resolvedTickets.length).toFixed(1))
      : 0;

    const technicianMap = new Map<string, { username: string; total: number; resolved: number }>();
    tickets.forEach((t) => {
      const techName = t.assignedEmployee?.user?.username || 'Sin Asignar';
      const curr = technicianMap.get(techName) || { username: techName, total: 0, resolved: 0 };
      curr.total++;
      if (t.status === 'RESOLVED' || t.status === 'CLOSED') curr.resolved++;
      technicianMap.set(techName, curr);
    });

    return {
      summary: {
        totalTickets,
        resolvedTickets: resolvedTickets.length,
        openTickets: openTickets.length,
        slaComplianceRate,
        avgResolutionHours,
      },
      technicians: Array.from(technicianMap.values()),
      tickets: tickets.map((t) => ({
        ticketNumber: t.ticketNumber,
        clientName: t.client?.name || 'N/A',
        sector: t.contract?.address?.sector || 'N/A',
        type: t.type,
        priority: t.priority,
        status: t.status,
        technician: t.assignedEmployee?.user?.username || 'Sin Asignar',
        createdAt: t.createdAt ? t.createdAt.toISOString().split('T')[0] : '',
        dueDate: t.dueDate ? t.dueDate.toISOString().split('T')[0] : '',
        resolvedAt: t.resolvedAt ? t.resolvedAt.toISOString().split('T')[0] : '',
        slaStatus: !t.resolvedAt
          ? (t.dueDate && new Date() > new Date(t.dueDate) ? 'VENCIDO' : 'A_TIEMPO')
          : (t.dueDate && new Date(t.resolvedAt) <= new Date(t.dueDate) ? 'CUMPLIDO' : 'FUERA_SLA'),
      })),
    };
  }

  // 3. Reporte de Inventario & Valorización de Hardware
  async getInventoryValuationReport() {
    const products = await this.productRepository.find({
      relations: ['serials', 'category'],
      order: { name: 'ASC' },
    });

    let totalValuationCost = 0;
    let totalValuationSale = 0;
    let totalUnitsInStock = 0;
    let totalAssignedSerials = 0;
    let totalInStockSerials = 0;

    const formattedProducts = products.map((p) => {
      const cost = Number(p.costPrice || 0);
      const price = Number(p.salePrice || 0);
      const stock = Number(p.stockCurrent || 0);
      const minStock = Number(p.stockMinimum || 10);

      const valCost = cost * stock;
      const valSale = price * stock;
      const margin = price > 0 ? Number((((price - cost) / price) * 100).toFixed(1)) : 0;

      totalValuationCost += valCost;
      totalValuationSale += valSale;
      totalUnitsInStock += stock;

      const serials = p.serials || [];
      const assigned = serials.filter((s) => s.status === 'ASSIGNED_TO_CLIENT').length;
      const inStock = serials.filter((s) => s.status === 'AVAILABLE' || s.status === 'RESERVED').length;

      totalAssignedSerials += assigned;
      totalInStockSerials += inStock;

      return {
        id: p.id,
        sku: p.sku,
        name: p.name,
        category: p.category?.name,
        brand: p.brand,
        model: p.model,
        costPrice: cost,
        salePrice: price,
        marginPercentage: margin,
        stockCurrent: stock,
        stockMinimum: minStock,
        totalCostValue: valCost,
        totalSaleValue: valSale,
        isCritical: stock <= minStock,
        assignedSerials: assigned,
        inStockSerials: inStock,
      };
    });

    return {
      summary: {
        totalProductsCount: products.length,
        totalUnitsInStock,
        totalValuationCost,
        totalValuationSale,
        projectedGrossProfit: totalValuationSale - totalValuationCost,
        totalAssignedSerials,
        totalInStockSerials,
      },
      products: formattedProducts,
    };
  }

  // 4. Reporte Comercial & Cartera de Suscriptores (MRR / ARPU / Días de Pago)
  async getSubscribersReport() {
    const contracts = await this.contractRepository.find({
      relations: ['client', 'plan', 'address'],
      order: { createdAt: 'DESC' },
    });

    const activeContracts = contracts.filter((c) => c.status === 'ACTIVE');
    const pendingContracts = contracts.filter((c) => c.status === 'PENDING_INSTALL');
    const suspendedContracts = contracts.filter((c) => c.status === 'SUSPENDED');

    let mrr = 0;
    const planBreakdownMap = new Map<string, { name: string; count: number; monthlyPrice: number; totalRevenue: number }>();

    activeContracts.forEach((c) => {
      const planPrice = Number(c.plan?.monthlyPrice || 0);
      mrr += planPrice;

      const planName = c.plan?.name || 'Plan Estándar';
      const curr = planBreakdownMap.get(planName) || {
        name: planName,
        count: 0,
        monthlyPrice: planPrice,
        totalRevenue: 0,
      };
      curr.count++;
      curr.totalRevenue += planPrice;
      planBreakdownMap.set(planName, curr);
    });

    const arpu = activeContracts.length > 0 ? Number((mrr / activeContracts.length).toFixed(2)) : 0;

    return {
      summary: {
        totalContracts: contracts.length,
        activeSubscribers: activeContracts.length,
        pendingInstallations: pendingContracts.length,
        suspendedSubscribers: suspendedContracts.length,
        mrr,
        arpu,
      },
      plansDistribution: Array.from(planBreakdownMap.values()),
      subscribers: contracts.map((c) => ({
        contractNumber: c.contractNumber,
        clientName: c.client?.name || 'N/A',
        docNumber: c.client?.docNumber || 'N/A',
        planName: c.plan?.name || 'N/A',
        speed: c.plan?.speedMbps ? `${c.plan.speedMbps} Mbps` : 'N/A',
        monthlyFee: Number(c.plan?.monthlyPrice || 0),
        sector: c.address?.sector || 'Zona Central',
        billingDay: c.billingDay || 15,
        status: c.status,
        startDate: c.startDate,
      })),
    };
  }
}
