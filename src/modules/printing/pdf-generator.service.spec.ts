import { Test, TestingModule } from '@nestjs/testing';
import { PdfGeneratorService } from './pdf-generator.service';
import { InvoiceReceiptMetadata, ContractPdfData } from './pdf-generator.types';

// Generar un PDF real (pdfkit) + código QR (qrcode) por test es más pesado
// que el resto de la suite -- corriendo solo, este archivo tarda ~25s/47
// tests sin problema, pero bajo la contención de CPU de correr junto a los
// otros ~200 archivos de prueba del repo, ocasionalmente un test puntual
// supera el timeout por defecto de Jest (5000ms) sin que haya ningún error
// de lógica (bug real confirmado 2026-12-03, reproducido de forma estable:
// 47/47 en verde en corridas aisladas repetidas). No es una prueba colgada
// ni un fallo de aserción, solo necesita más margen bajo carga.
jest.setTimeout(20000);

/**
 * pdfkit escribe el texto de los content streams como cadenas hexadecimales
 * dentro de operadores `Tj`/`TJ` (codificación WinAnsi, que para el rango ASCII
 * coincide byte a byte con el código de carácter). Para poder verificar el
 * contenido real de un PDF sin depender de un parser completo, se decodifican
 * esas cadenas hex de vuelta a texto plano.
 */
function decodeHex(hex: string): string {
  const cleaned = hex.replace(/\s+/g, '');
  let text = '';
  for (let i = 0; i + 1 < cleaned.length; i += 2) {
    text += String.fromCharCode(parseInt(cleaned.substr(i, 2), 16));
  }
  return text;
}

function countPdfPages(buffer: Buffer): number {
  const raw = buffer.toString('latin1');
  const match = raw.match(/\/Type\s*\/Pages[\s\S]*?\/Count\s+(\d+)/);
  return match ? parseInt(match[1], 10) : 0;
}

function extractPdfText(buffer: Buffer): string {
  const raw = buffer.toString('latin1');
  // Cada operador Tj/TJ es un "run" de texto (p. ej. una línea o llamada a
  // .text()); dentro de un mismo run los tokens hex van pegados (los splits
  // internos son solo ajustes de kerning, no separadores de palabra), pero
  // entre runs distintos sí se preserva un espacio para no fusionar palabras
  // de llamadas .text() separadas.
  const runs: string[] = [];

  const tjRegex = /<([0-9a-fA-F\s]+)>\s*Tj/g;
  let match: RegExpExecArray | null;
  while ((match = tjRegex.exec(raw))) {
    runs.push(decodeHex(match[1]));
  }

  const tjArrayRegex = /\[((?:\s*(?:<[0-9a-fA-F\s]+>|-?[\d.]+))+)\s*\]\s*TJ/g;
  while ((match = tjArrayRegex.exec(raw))) {
    const innerHexTokens = match[1].match(/<[0-9a-fA-F\s]+>/g) || [];
    runs.push(innerHexTokens.map((h) => decodeHex(h.slice(1, -1))).join(''));
  }

  return runs.join(' ');
}

describe('PdfGeneratorService', () => {
  let service: PdfGeneratorService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PdfGeneratorService],
    }).compile();

    service = module.get<PdfGeneratorService>(PdfGeneratorService);
  });

  it('debe estar definido', () => {
    expect(service).toBeDefined();
  });

  describe('generateInvoiceA4Pdf', () => {
    const metadata: InvoiceReceiptMetadata = {
      company: {
        rnc: '131000000',
        razonSocial: 'SUMTECH TELECOM S.R.L.',
        nombreComercial: 'SUMTECH FIBRA & TV',
        direccion: 'Av. 27 de Febrero, Santo Domingo',
        telefono: '809-555-0199',
        correo: 'facturacion@sumtech.com.do',
      },
      invoice: {
        id: 'inv-1',
        ncfNumber: 'E3200000042',
        ncfType: 'E32',
        dgiiStatus: 'ACCEPTED',
        securityCode: 'ZxQ7mK',
        qrCodeUrl: 'https://ecf.dgii.gov.do/testecf/consultatimbre?encf=E3200000042',
        issuedAt: new Date('2026-08-14T18:55:31Z'),
        contingencyMode: false,
      },
      client: {
        name: 'Juan Perez Distribuciones',
        docNumber: '131880681',
        docType: 'RNC',
        email: 'juan@cliente.com',
      },
      sale: {
        id: 'sale-1',
        paymentMethod: 'CASH',
        billingPeriod: 'Agosto 2026',
        dueDate: '2026-08-31',
        subtotal: 1500,
        discountAmount: 0,
        itbisTotal: 270,
        cdtAmount: 0,
        iscAmount: 0,
        grandTotal: 1770,
        cashier: 'Caja Principal',
        details: [
          { concept: 'Plan Fibra 100 Mbps', quantity: 1, unitPrice: 1500, itbisAmount: 270, subtotal: 1500, unidadMedida: 'SERV' },
        ],
      },
    };

    it('genera un Buffer con la firma %PDF- válida', async () => {
      const buffer = await service.generateInvoiceA4Pdf(metadata);
      expect(Buffer.isBuffer(buffer)).toBe(true);
      expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    });

    it('incluye el e-NCF, el nombre del cliente y el código de seguridad en el contenido', async () => {
      const buffer = await service.generateInvoiceA4Pdf(metadata);
      const text = extractPdfText(buffer);

      expect(text).toContain('E3200000042');
      expect(text).toContain('Juan');
      expect(text).toContain('ZxQ7mK');
    });

    it('incluye el detalle de la línea de factura y el total a pagar', async () => {
      const buffer = await service.generateInvoiceA4Pdf(metadata);
      const text = extractPdfText(buffer);

      expect(text).toContain('Plan Fibra');
      expect(text).toContain('TOTAL A PAGAR');
    });

    it('una factura de un solo ítem cabe en una única página (no se desborda el pie legal)', async () => {
      const buffer = await service.generateInvoiceA4Pdf(metadata);
      expect(countPdfPages(buffer)).toBe(1);
    });

    it('agrega una página adicional cuando el detalle no cabe en una sola página', async () => {
      const manyItems: InvoiceReceiptMetadata = {
        ...metadata,
        sale: {
          ...metadata.sale,
          details: Array.from({ length: 40 }, (_, i) => ({
            concept: `Item de prueba numero ${i + 1}`,
            quantity: 1,
            unitPrice: 100,
            itbisAmount: 18,
            subtotal: 100,
            unidadMedida: 'SERV',
          })),
        },
      };

      const buffer = await service.generateInvoiceA4Pdf(manyItems);
      expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(extractPdfText(buffer)).toContain('TOTAL A PAGAR');
    });

    it('muestra la columna UNIDAD con la etiqueta de cada ítem (SERV/UND)', async () => {
      const mixed: InvoiceReceiptMetadata = {
        ...metadata,
        sale: {
          ...metadata.sale,
          details: [
            { concept: 'Instalación Fibra', quantity: 1, unitPrice: 1000, itbisAmount: 180, subtotal: 1000, unidadMedida: 'SERV' },
            { concept: 'Router GPON', quantity: 1, unitPrice: 500, itbisAmount: 90, subtotal: 500, unidadMedida: 'UND' },
          ],
        },
      };

      const text = extractPdfText(await service.generateInvoiceA4Pdf(mixed));
      expect(text).toContain('UNIDAD');
      expect(text).toContain('SERV');
      expect(text).toContain('UND');
    });

    it('separa Subtotal Gravado y Subtotal Exento según el ITBIS de cada línea', async () => {
      const withExempt: InvoiceReceiptMetadata = {
        ...metadata,
        sale: {
          ...metadata.sale,
          subtotal: 1600,
          itbisTotal: 270,
          cdtAmount: 0,
          iscAmount: 0,
          grandTotal: 1870,
          details: [
            { concept: 'Plan Fibra 100 Mbps', quantity: 1, unitPrice: 1500, itbisAmount: 270, subtotal: 1500, unidadMedida: 'SERV' },
            { concept: 'Cargo exento', quantity: 1, unitPrice: 100, itbisAmount: 0, subtotal: 100, unidadMedida: 'SERV' },
          ],
        },
      };

      const text = extractPdfText(await service.generateInvoiceA4Pdf(withExempt));
      expect(text).toContain('Subtotal Gravado');
      expect(text).toContain('Subtotal Exento');
      expect(text).toContain('1,500.00');
      expect(text).toContain('100.00');
      expect(text).toContain('Total ITBIS (18%)');
    });

    it('muestra CDT e ISC como líneas separadas cuando la factura los lleva (antes se perdían dentro del total)', async () => {
      const withCdtAndIsc: InvoiceReceiptMetadata = {
        ...metadata,
        sale: {
          ...metadata.sale,
          subtotal: 3000,
          itbisTotal: 540,
          cdtAmount: 60,
          iscAmount: 300,
          grandTotal: 3900,
          details: [
            { concept: 'Dúo Fibra + TV', quantity: 1, unitPrice: 3000, itbisAmount: 540, subtotal: 3000, unidadMedida: 'SERV' },
          ],
        },
      };

      const text = extractPdfText(await service.generateInvoiceA4Pdf(withCdtAndIsc));
      expect(text).toContain('CDT');
      expect(text).toContain('ISC');
      expect(text).toContain('60.00');
      expect(text).toContain('300.00');
      expect(text).toContain('3,900.00');
    });

    it('no muestra líneas de CDT/ISC cuando ambos son 0', async () => {
      const text = extractPdfText(await service.generateInvoiceA4Pdf(metadata));
      expect(text).not.toContain('CDT');
      expect(text).not.toContain('ISC');
    });

    it('etiqueta "Total ITBIS:" sin porcentaje cuando la factura es totalmente exenta', async () => {
      const allExempt: InvoiceReceiptMetadata = {
        ...metadata,
        sale: {
          ...metadata.sale,
          subtotal: 1,
          itbisTotal: 0,
          cdtAmount: 0,
          iscAmount: 0,
          grandTotal: 1,
          details: [{ concept: 'Servicio exento', quantity: 1, unitPrice: 1, itbisAmount: 0, subtotal: 1, unidadMedida: 'SERV' }],
        },
      };

      const text = extractPdfText(await service.generateInvoiceA4Pdf(allExempt));
      expect(text).toContain('Total ITBIS:');
      expect(text).not.toContain('Total ITBIS (18%)');
    });

    it('no antepone "RD$" a los montos de línea ni del recuadro de totales — solo a TOTAL A PAGAR', async () => {
      const text = extractPdfText(await service.generateInvoiceA4Pdf(metadata));
      expect(text).not.toContain('RD$ 1,500.00');
      expect(text).toContain('RD$ 1,770.00');
    });

    it('no muestra "Fecha Vencimiento" para E32 (sin ncfExpiryDate)', async () => {
      const text = extractPdfText(await service.generateInvoiceA4Pdf(metadata));
      expect(text).not.toContain('Fecha Vencimiento');
    });

    it('no muestra "Fecha Vencimiento" para E32 incluso si ncfExpiryDate fue provisto (exento por normativa DGII)', async () => {
      const e32WithAccidentalExpiry: InvoiceReceiptMetadata = {
        ...metadata,
        invoice: { ...metadata.invoice, ncfType: 'E32', ncfNumber: 'E3200000010', ncfExpiryDate: '31-12-2028' },
      };
      const textA4 = extractPdfText(await service.generateInvoiceA4Pdf(e32WithAccidentalExpiry));
      expect(textA4).not.toContain('Fecha Vencimiento');

      const text80 = extractPdfText(await service.generateInvoiceThermalPdf(e32WithAccidentalExpiry));
      expect(text80).not.toContain('Fecha Vencimiento Secuencia');
    });

    it('muestra "Fecha Vencimiento Secuencia" con el vencimiento real de la secuencia de NCF (no la fecha de cobro)', async () => {
      const e31WithExpiry: InvoiceReceiptMetadata = {
        ...metadata,
        invoice: { ...metadata.invoice, ncfType: 'E31', ncfNumber: 'E3100000010', ncfExpiryDate: '31-12-2028' },
      };

      const text = extractPdfText(await service.generateInvoiceA4Pdf(e31WithExpiry));
      expect(text).toContain('Fecha Vencimiento Secuencia: 31-12-2028');
    });

    it('para una Nota de Crédito (E34) muestra el NCF Modificado y el Motivo de forma destacada', async () => {
      const creditNoteMetadata: InvoiceReceiptMetadata = {
        ...metadata,
        invoice: {
          ...metadata.invoice,
          ncfType: 'E34',
          ncfNumber: 'E340000000001',
          ncfModificado: 'E3100000001701',
          razonModificacion: 'Factura generada por error de plan',
        },
      };

      const text = extractPdfText(await service.generateInvoiceA4Pdf(creditNoteMetadata));
      expect(text).toContain('NOTA DE CRÉDITO ELECTRÓNICA');
      expect(text).toContain('NCF Modificado:');
      expect(text).toContain('E3100000001701');
      expect(text).toContain('Motivo:');
      expect(text).toContain('Factura generada por error de plan');
    });

    it('no muestra el bloque de Nota de Crédito para una factura normal (E32)', async () => {
      const text = extractPdfText(await service.generateInvoiceA4Pdf(metadata));
      expect(text).not.toContain('NCF Modificado:');
    });

    it('muestra el NCF Modificado y Motivo para una Nota de Débito (E33)', async () => {
      const debitNote: InvoiceReceiptMetadata = {
        ...metadata,
        invoice: {
          ...metadata.invoice,
          ncfType: 'E33',
          ncfNumber: 'E330000000001',
          ncfModificado: 'E310000000001',
          razonModificacion: 'Ajuste extraordinario de consumo',
        },
      };
      const text = extractPdfText(await service.generateInvoiceA4Pdf(debitNote));
      expect(text).toContain('NOTA DE DÉBITO ELECTRÓNICA');
      expect(text).toContain('NCF Modificado:');
      expect(text).toContain('E310000000001');
      expect(text).toContain('Ajuste extraordinario de consumo');
    });

    it('renderiza la denominación oficial exacta para E41, E43, E46, E47', async () => {
      for (const [type, labelPart] of [
        ['E41', 'COMPROBANTE DE COMPRAS'],
        ['E43', 'COMPROBANTE PARA GASTOS MENORES'],
        ['E46', 'COMPROBANTE PARA EXPORTACIONES'],
        ['E47', 'COMPROBANTE PARA PAGOS AL EXTERIOR'],
      ]) {
        const item: InvoiceReceiptMetadata = {
          ...metadata,
          invoice: { ...metadata.invoice, ncfType: type, ncfNumber: `${type}0000000001` },
        };
        const text = extractPdfText(await service.generateInvoiceA4Pdf(item)).replace(/\s+/g, ' ');
        expect(text).toContain(labelPart);
        expect(text).toContain('ELECTRÓNICO');
      }
    }, 15000);

    it('renderiza correctamente el Aviso de Cobro / Factura Proforma en A4 con su leyenda informativa', async () => {
      const proformaMetadata: InvoiceReceiptMetadata = {
        ...metadata,
        invoice: {
          ...metadata.invoice,
          ncfNumber: 'AVISO-A1B2C3D4',
          ncfType: 'AVISO DE COBRO',
          isProforma: true,
          dgiiStatus: 'PENDING_PAYMENT',
        },
        sale: {
          ...metadata.sale,
          paymentMethod: 'PENDIENTE DE PAGO',
          dueDate: '2026-11-15',
        },
      };

      const buffer = await service.generateInvoiceA4Pdf(proformaMetadata);
      expect(buffer.toString('latin1')).toContain('%PDF-');
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('AVISO DE COBRO');
      expect(text).toContain('NO VÁLIDO PARA CRÉDITO FISCAL');
      expect(text).toContain('PENDIENTE DE PAGO');
      expect(text).toContain('AVISO-A1B2C3D4');
    });
  });

  describe('generateInvoiceThermalPdf', () => {
    const metadata: InvoiceReceiptMetadata = {
      company: {
        rnc: '131000000',
        razonSocial: 'SUMTECH TELECOM S.R.L.',
        nombreComercial: 'SUMTECH FIBRA & TV',
        direccion: 'Av. 27 de Febrero, Santo Domingo',
        telefono: '809-555-0199',
        correo: 'facturacion@sumtech.com.do',
      },
      invoice: {
        id: 'inv-thermal-1',
        ncfNumber: 'E310000000001',
        ncfType: 'E31',
        dgiiStatus: 'ACCEPTED',
        securityCode: 'Ab12Cd',
        ncfExpiryDate: '31-12-2026',
        issuedAt: new Date('2026-10-02T15:30:00Z'),
        contingencyMode: false,
      },
      client: {
        name: 'Cliente Corporativo SRL',
        docNumber: '131880681',
        docType: 'RNC',
        email: 'corp@cliente.com',
      },
      sale: {
        id: 'sale-thermal-1',
        paymentMethod: 'CASH',
        billingPeriod: 'Octubre 2026',
        dueDate: '2026-10-31',
        subtotal: 5000,
        discountAmount: 0,
        itbisTotal: 900,
        cdtAmount: 0,
        iscAmount: 0,
        grandTotal: 5900,
        cashier: 'Caja Principal',
        details: [
          {
            concept: 'Internet Dedicado 100M',
            quantity: 1,
            unitPrice: 5000,
            itbisAmount: 900,
            subtotal: 5000,
            unidadMedida: 'SERV',
          },
        ],
      },
    };

    it('genera un Buffer térmico con la firma %PDF- válida', async () => {
      const buffer = await service.generateInvoiceThermalPdf(metadata);
      expect(Buffer.isBuffer(buffer)).toBe(true);
      expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    });

    it('incluye e-NCF, Código de Seguridad, Fecha Vencimiento y leyenda legal obligatoria', async () => {
      const text = extractPdfText(await service.generateInvoiceThermalPdf(metadata));
      expect(text).toContain('FACTURA DE CRÉDITO FISCAL ELECTRÓNICA');
      expect(text).toContain('E310000000001');
      expect(text).toContain('Ab12Cd');
      expect(text).toContain('Fecha Vencimiento Secuencia: 31-12-2026');
      expect(text).toContain('representación impresa de un Comprobante Fiscal');
      expect(text).toContain('normativa de la DGII');
    });

    it('incluye NCF Modificado y Motivo en el ticket cuando es Nota de Débito o Crédito', async () => {
      const nc: InvoiceReceiptMetadata = {
        ...metadata,
        invoice: {
          ...metadata.invoice,
          ncfType: 'E34',
          ncfNumber: 'E340000000001',
          ncfModificado: 'E310000000001',
          razonModificacion: 'Descuento comercial aplicado',
        },
      };
      const text = extractPdfText(await service.generateInvoiceThermalPdf(nc));
      expect(text).toContain('NCF Modificado: E310000000001');
      expect(text).toContain('Descuento comercial aplicado');
    });

    it('muestra CDT e ISC en el recibo térmico cuando la venta los lleva', async () => {
      const withCdtAndIsc: InvoiceReceiptMetadata = {
        ...metadata,
        sale: {
          ...metadata.sale,
          subtotal: 3000,
          itbisTotal: 540,
          cdtAmount: 60,
          iscAmount: 300,
          grandTotal: 3900,
          details: [
            { concept: 'Dúo Fibra + TV', quantity: 1, unitPrice: 3000, itbisAmount: 540, subtotal: 3000, unidadMedida: 'SERV' },
          ],
        },
      };
      const text = extractPdfText(await service.generateInvoiceThermalPdf(withCdtAndIsc));
      expect(text).toContain('CDT');
      expect(text).toContain('ISC');
      expect(text).toContain('3,900.00');
    });
  });

  describe('generateContractPdf', () => {
    const contractData: ContractPdfData = {
      company: {
        rnc: '131000000',
        razonSocial: 'SUMTECH TELECOM S.R.L.',
        nombreComercial: 'SUMTECH FIBRA & TV',
        direccion: 'Av. 27 de Febrero, Santo Domingo',
        telefono: '809-555-0199',
        correo: 'facturacion@sumtech.com.do',
      },
      contract: {
        contractNumber: 'CTR-000123',
        status: 'ACTIVE',
        startDate: '2026-03-01',
        billingDay: 15,
      },
      client: {
        name: 'Ana Gomez',
        docType: 'CEDULA',
        docNumber: '00112223334',
        email: 'ana@cliente.com',
        phone: '8095551234',
      },
      plan: {
        name: 'Fibra 100 Mbps',
        serviceType: 'INTERNET',
        speedMbps: 100,
        tvChannelsCount: 0,
        monthlyPrice: 1500,
      },
      address: {
        street: 'Calle Duarte',
        buildingNumber: '12',
        sector: 'Centro',
        municipality: 'Santo Domingo',
        city: 'Santo Domingo',
      },
    };

    it('genera un Buffer con la firma %PDF- válida', async () => {
      const buffer = await service.generateContractPdf(contractData);
      expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    });

    it('incluye el número de contrato, el cliente y el plan contratado', async () => {
      const buffer = await service.generateContractPdf(contractData);
      const text = extractPdfText(buffer);

      expect(text).toContain('CTR-000123');
      expect(text).toContain('Ana');
      expect(text).toContain('Fibra 100 Mbps');
    });

    it('incluye el bloque de clausulas generales placeholder', async () => {
      const buffer = await service.generateContractPdf(contractData);
      const text = extractPdfText(buffer);

      expect(text).toContain('GENERALES');
    });

    it('renderiza clausulas personalizadas del tenant cuando estan configuradas', async () => {
      const buffer = await service.generateContractPdf({
        ...contractData,
        company: {
          ...contractData.company,
          contractClauses: [
            '1. CLAUSULA PERSONALIZADA TENANT — El servicio es de alta velocidad garantizado.',
            '2. TERMINACION ESPECIAL — Puede cancelarse con 30 dias de anticipacion.',
          ],
        },
      });
      const text = extractPdfText(buffer);

      expect(text).toContain('CLAUSULA PERSONALIZADA TENANT');
      expect(text).toContain('alta velocidad garantizado');
      expect(text).toContain('TERMINACION ESPECIAL');
    });

    it('sin portalCredentials, no incluye la sección de acceso al portal', async () => {
      const buffer = await service.generateContractPdf(contractData);
      const text = extractPdfText(buffer);

      expect(text).not.toContain('PORTAL DE AUTOSERVICIO');
    });

    it('con portalCredentials, incluye usuario y contraseña en el PDF', async () => {
      const buffer = await service.generateContractPdf({
        ...contractData,
        portalCredentials: { username: 'ana001', password: 'Xy9pQr' },
      });
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');

      expect(text).toContain('ACCESO AL PORTAL DE AUTOSERVICIO');
      expect(text).toContain('ana001');
      expect(text).toContain('Xy9pQr');
    });

    it('con portalCredentials, el PDF sigue siendo válido y con el resto del contenido intacto', async () => {
      const buffer = await service.generateContractPdf({
        ...contractData,
        portalCredentials: { username: 'ana001', password: 'Xy9pQr' },
      });
      const text = extractPdfText(buffer);

      expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(text).toContain('CTR-000123');
      expect(text).toContain('Fibra 100 Mbps');
      expect(text).toContain('GENERALES');
    });

    // PNG transparente de 1x1 válido — suficiente para que pdfkit lo procese
    // como imagen real sin depender de un archivo de fixture en disco.
    const MINIMAL_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );

    it('no incluye ninguna leyenda de firma cuando "signatures" no viene definido (sin regresión)', async () => {
      const buffer = await service.generateContractPdf(contractData);
      const text = extractPdfText(buffer);

      expect(text).not.toContain('Firmado');
    });

    it('dibuja la firma del cliente con su leyenda cuando viene en signatures.client', async () => {
      const buffer = await service.generateContractPdf({
        ...contractData,
        signatures: {
          client: { imageBuffer: MINIMAL_PNG, signedByName: 'Carlos Mendoza', signedAt: new Date('2026-03-01T14:30:00Z') },
        },
      });

      expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      // El texto de la leyenda es largo y puede envolver en dos líneas dentro
      // del ancho de 200pt asignado — extractPdfText reconstruye cada línea
      // envuelta como un "run" separado y los une con un espacio, lo que
      // puede introducir un espacio doble justo en el punto de envoltura
      // (un artefacto de reconstrucción del helper de test, no del PDF real:
      // un lector de PDF real muestra el texto envuelto con espaciado normal).
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('Carlos Mendoza');
    });

    it('dibuja ambas firmas (cliente y empresa) de forma independiente', async () => {
      const buffer = await service.generateContractPdf({
        ...contractData,
        signatures: {
          client: { imageBuffer: MINIMAL_PNG, signedByName: 'Carlos Mendoza', signedAt: new Date('2026-03-01T14:30:00Z') },
          company: { imageBuffer: MINIMAL_PNG, signedByName: 'Maria Representante', signedAt: new Date('2026-03-01T15:00:00Z') },
        },
      });

      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('Carlos Mendoza');
      expect(text).toContain('Maria Representante');
    });

    it('genera un PDF válido cuando solo una de las dos partes firmó (parcial)', async () => {
      const buffer = await service.generateContractPdf({
        ...contractData,
        signatures: {
          company: { imageBuffer: MINIMAL_PNG, signedByName: 'Maria Representante', signedAt: new Date('2026-03-01T15:00:00Z') },
        },
      });

      expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('Maria Representante');
      expect(text).not.toContain('Carlos Mendoza');
    });
  });

  describe('generateClientsListPdf', () => {
    const company = {
      rnc: '131000000',
      razonSocial: 'SUMTECH TELECOM S.R.L.',
      nombreComercial: 'SUMTECH FIBRA & TV',
      direccion: 'Av. 27 de Febrero, Santo Domingo',
      telefono: '809-555-0199',
      correo: 'facturacion@sumtech.com.do',
    };

    function makeRow(overrides: Partial<import('./pdf-generator.types').ClientsListPdfRow> = {}) {
      return {
        nombre: 'Moises Perez',
        tipoCliente: 'Física',
        documento: 'CEDULA: 010-0000000-0',
        telefono: '8297477753',
        ubicacion: 'Las Yayas, Azua',
        planActivo: 'Fibra 100',
        estadoContrato: 'Activo',
        estadoCliente: 'Activo',
        fechaAlta: '15/01/2024',
        ...overrides,
      };
    }

    it('genera un PDF válido (firma %PDF-)', async () => {
      const buffer = await service.generateClientsListPdf({
        company,
        rows: [makeRow()],
        totalExportado: 1,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Ninguno',
      });
      expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    });

    it('incluye el nombre de la empresa, el título, el total, el usuario y el resumen de filtros', async () => {
      const buffer = await service.generateClientsListPdf({
        company,
        rows: [makeRow()],
        totalExportado: 1,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Plan: Fibra 100 · Estado: Activo',
      });
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('SUMTECH TELECOM S.R.L.');
      expect(text).toContain('LISTADO DE CLIENTES');
      expect(text).toContain('Total exportado: 1');
      expect(text).toContain('admin1');
      expect(text).toContain('Plan: Fibra 100');
    });

    it('renderiza el encabezado de la tabla y los valores de cada fila', async () => {
      const buffer = await service.generateClientsListPdf({
        company,
        rows: [makeRow({ nombre: 'Cliente Uno' }), makeRow({ nombre: 'Cliente Dos' })],
        totalExportado: 2,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Ninguno',
      });
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('Cliente');
      expect(text).toContain('Documento');
      expect(text).toContain('Plan Activo');
      expect(text).toContain('Cliente Uno');
      expect(text).toContain('Cliente Dos');
    });

    it('con 0 filas muestra un mensaje de "sin resultados" en vez de una tabla vacía silenciosa', async () => {
      const buffer = await service.generateClientsListPdf({
        company,
        rows: [],
        totalExportado: 0,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Estado: Inactivo',
      });
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('No se encontraron clientes');
    });

    it('pagina automáticamente cuando el listado no cabe en una sola hoja, numerando "Página X de Y"', async () => {
      const manyRows = Array.from({ length: 80 }, (_, i) => makeRow({ nombre: `Cliente ${i + 1}` }));
      const buffer = await service.generateClientsListPdf({
        company,
        rows: manyRows,
        totalExportado: manyRows.length,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Ninguno',
      });

      expect(countPdfPages(buffer)).toBeGreaterThan(1);
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('Página 1 de');
      expect(text).toContain('Cliente 80');
      // Bug real: el pie "Página X de Y" se dibujaba pegado al margen inferior
      // sin `height`, y PDFKit agregaba una página en blanco extra por cada
      // página real (duplicaba el total). Cada página real debe traer su propio
      // título -- si el conteo de páginas dobla al de encabezados, volvió el bug.
      const pageCount = countPdfPages(buffer);
      const headerOccurrences = (extractPdfText(buffer).match(/LISTADO DE CLIENTES/g) || []).length;
      expect(headerOccurrences).toBe(pageCount);
    });

    it('nunca genera una página sin encabezado cuando una columna angosta (no "nombre") tiene texto largo cerca del límite de página', async () => {
      const longUbicacion = 'Sector Los Guandules, Autopista Duarte Km 15, Santo Domingo Oeste, Provincia Santo Domingo, República Dominicana';
      const manyRows = Array.from({ length: 60 }, (_, i) =>
        makeRow({ nombre: `Cliente ${i + 1}`, ubicacion: longUbicacion }),
      );

      const buffer = await service.generateClientsListPdf({
        company,
        rows: manyRows,
        totalExportado: manyRows.length,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Ninguno',
      });

      const pageCount = countPdfPages(buffer);
      const text = extractPdfText(buffer);
      const headerOccurrences = (text.match(/LISTADO DE CLIENTES/g) || []).length;

      expect(pageCount).toBeGreaterThan(1);
      expect(headerOccurrences).toBe(pageCount);
    });
  });

  describe('generateEquipmentListPdf', () => {
    const company = {
      rnc: '131000000',
      razonSocial: 'SUMTECH TELECOM S.R.L.',
      nombreComercial: 'SUMTECH FIBRA & TV',
      direccion: 'Av. 27 de Febrero, Santo Domingo',
      telefono: '809-555-0199',
      correo: 'facturacion@sumtech.com.do',
    };

    function makeRow(overrides: Partial<import('./pdf-generator.types').EquipmentListPdfRow> = {}) {
      return {
        serial: 'SN-00123',
        mac: 'AA:BB:CC:DD:EE:FF',
        producto: 'ONU GPON XYZ',
        sku: 'ONU-100',
        categoria: 'ONU',
        proveedor: 'Huawei RD',
        ubicacion: 'En almacén — Almacén Central',
        condicion: 'NEW',
        ...overrides,
      };
    }

    it('genera un PDF válido (firma %PDF-)', async () => {
      const buffer = await service.generateEquipmentListPdf({
        company,
        rows: [makeRow()],
        totalExportado: 1,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Ninguno',
      });
      expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    });

    it('incluye el nombre de la empresa, el título, el total, el usuario y el resumen de filtros', async () => {
      const buffer = await service.generateEquipmentListPdf({
        company,
        rows: [makeRow()],
        totalExportado: 1,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Almacén: Central · Categoría: ONU',
      });
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('SUMTECH TELECOM S.R.L.');
      expect(text).toContain('TRAZABILIDAD DE EQUIPOS');
      expect(text).toContain('Total exportado: 1');
      expect(text).toContain('admin1');
      expect(text).toContain('Almacén: Central');
    });

    it('renderiza el encabezado de la tabla y los valores de cada fila (serial, MAC, SKU, proveedor)', async () => {
      const buffer = await service.generateEquipmentListPdf({
        company,
        rows: [makeRow({ serial: 'SN-UNO' }), makeRow({ serial: 'SN-DOS' })],
        totalExportado: 2,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Ninguno',
      });
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('Serial');
      expect(text).toContain('MAC');
      expect(text).toContain('SKU');
      expect(text).toContain('Proveedor');
      expect(text).toContain('SN-UNO');
      expect(text).toContain('SN-DOS');
      expect(text).toContain('ONU-100');
    });

    it('con 0 filas muestra un mensaje de "sin resultados" en vez de una tabla vacía silenciosa', async () => {
      const buffer = await service.generateEquipmentListPdf({
        company,
        rows: [],
        totalExportado: 0,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Categoría: Router',
      });
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('No se encontraron equipos');
    });

    it('pagina automáticamente cuando el listado no cabe en una sola hoja, numerando "Página X de Y"', async () => {
      const manyRows = Array.from({ length: 80 }, (_, i) => makeRow({ serial: `SN-${i + 1}` }));
      const buffer = await service.generateEquipmentListPdf({
        company,
        rows: manyRows,
        totalExportado: manyRows.length,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Ninguno',
      });

      expect(countPdfPages(buffer)).toBeGreaterThan(1);
      const text = extractPdfText(buffer).replace(/\s+/g, ' ');
      expect(text).toContain('Página 1 de');
      expect(text).toContain('SN-80');
      // Bug real: el pie "Página X de Y" se dibujaba pegado al margen inferior
      // sin `height`, y PDFKit agregaba una página en blanco extra por cada
      // página real (duplicaba el total). Cada página real debe traer su propio
      // título -- si el conteo de páginas dobla al de encabezados, volvió el bug.
      const pageCount = countPdfPages(buffer);
      const headerOccurrences = (extractPdfText(buffer).match(/TRAZABILIDAD DE EQUIPOS/g) || []).length;
      expect(headerOccurrences).toBe(pageCount);
    });

    it('nunca genera una página sin encabezado cuando una columna angosta (no "producto") tiene texto largo cerca del límite de página', async () => {
      // Bug real reproducido: la altura de fila se calculaba solo con `producto`,
      // así que un `proveedor`/`ubicacion` largo en una columna más angosta se
      // desbordaba sin que el código se enterara, y PDFKit insertaba su propia
      // página (sin encabezado) a mitad de la celda.
      const longProveedor = 'Distribuidora Internacional de Equipos de Telecomunicaciones y Redes S.A. de C.V.';
      const longUbicacion = 'Instalado en cliente — Juan Alberto De Los Santos Peña Hernández Martínez';
      const manyRows = Array.from({ length: 60 }, (_, i) =>
        makeRow({ serial: `SN-${i + 1}`, proveedor: longProveedor, ubicacion: longUbicacion }),
      );

      const buffer = await service.generateEquipmentListPdf({
        company,
        rows: manyRows,
        totalExportado: manyRows.length,
        generatedByUsername: 'admin1',
        generatedAt: new Date('2026-03-01T10:00:00Z'),
        filtersSummary: 'Ninguno',
      });

      const pageCount = countPdfPages(buffer);
      const text = extractPdfText(buffer);
      const headerOccurrences = (text.match(/TRAZABILIDAD DE EQUIPOS/g) || []).length;

      expect(pageCount).toBeGreaterThan(1);
      // Una ocurrencia del título por página -- si apareciera menos, significa que
      // se coló una página "fantasma" sin encabezado (el síntoma original: hojas
      // en blanco que PDFKit insertaba por su cuenta).
      expect(headerOccurrences).toBe(pageCount);
    });
  });
});
