import {
  normalizeDocNumber,
  inferDocType,
  mapEstadoToContractStatus,
  parsePlanInternet,
  extractPlanNamePrice,
  stripMbpsSuffix,
  matchPlanByName,
  parseInstallDate,
  parseGpsCoordinates,
  parseSaldo,
  buildLocationKey,
  parsePlanPrecio,
  classifyLegacyPlan,
  parseDiaCorte,
  parsePagosResumen,
  parseUltimaFacturaPagada,
} from './legacy-field-mappers';

describe('normalizeDocNumber', () => {
  it('quita guiones y espacios, y pone en mayúsculas', () => {
    expect(normalizeDocNumber('010-00000000-0')).toBe('010000000000');
    expect(normalizeDocNumber(' abc-123 ')).toBe('ABC123');
  });

  it('con string vacío o undefined devuelve string vacío', () => {
    expect(normalizeDocNumber('')).toBe('');
    expect(normalizeDocNumber(undefined as any)).toBe('');
  });
});

describe('inferDocType', () => {
  it('11 dígitos -> CEDULA con confianza', () => {
    expect(inferDocType('001-1234567-8')).toEqual({ docType: 'CEDULA', confident: true });
  });

  it('9 dígitos -> RNC con confianza', () => {
    expect(inferDocType('131000000')).toEqual({ docType: 'RNC', confident: true });
  });

  it('formato irreconocible -> CEDULA sin confianza (nunca bloquea la fila)', () => {
    expect(inferDocType('X-12345')).toEqual({ docType: 'CEDULA', confident: false });
  });

  it('vacío -> CEDULA sin confianza', () => {
    expect(inferDocType('')).toEqual({ docType: 'CEDULA', confident: false });
  });
});

describe('mapEstadoToContractStatus', () => {
  it('mapea sinónimos en español e inglés, sin distinguir acentos/mayúsculas', () => {
    expect(mapEstadoToContractStatus('Activo')).toEqual({ status: 'ACTIVE', recognized: true });
    expect(mapEstadoToContractStatus('SUSPENDIDO')).toEqual({ status: 'SUSPENDED', recognized: true });
    expect(mapEstadoToContractStatus('cortado')).toEqual({ status: 'TERMINATED', recognized: true });
    expect(mapEstadoToContractStatus('pendiente')).toEqual({ status: 'PENDING_INSTALL', recognized: true });
  });

  it('vacío -> PENDING_INSTALL, recognized=true (no es un valor desconocido, simplemente no vino)', () => {
    expect(mapEstadoToContractStatus('')).toEqual({ status: 'PENDING_INSTALL', recognized: true });
  });

  it('valor desconocido -> PENDING_INSTALL, recognized=false (para marcar revisión, nunca bloquea)', () => {
    expect(mapEstadoToContractStatus('en el limbo')).toEqual({ status: 'PENDING_INSTALL', recognized: false });
  });
});

describe('parsePlanInternet', () => {
  it('parsea el formato "50.0 Mbps 1600.00"', () => {
    expect(parsePlanInternet('50.0 Mbps 1600.00')).toEqual({ speedMbps: 50, monthlyPrice: 1600 });
  });

  it('tolera separador de miles y símbolo de moneda en el precio', () => {
    expect(parsePlanInternet('100 Mbps RD$1,600.00')).toEqual({ speedMbps: 100, monthlyPrice: 1600 });
  });

  it('sin precio detectable, monthlyPrice queda en 0 (no descarta la velocidad)', () => {
    expect(parsePlanInternet('50 Mbps')).toEqual({ speedMbps: 50, monthlyPrice: 0 });
  });

  it('sin "Mbps" reconocible -> null', () => {
    expect(parsePlanInternet('Plan Premium')).toBeNull();
  });

  it('vacío -> null', () => {
    expect(parsePlanInternet('')).toBeNull();
  });

  it('redondea velocidades fraccionarias (ej. "1.5 Mbps 650.00" del archivo real de Los Toros) — PlanEntity.speedMbps es columna int, un float rompe la query con "invalid input syntax for type integer"', () => {
    expect(parsePlanInternet('1.5 Mbps 650.00')).toEqual({ speedMbps: 2, monthlyPrice: 650 });
  });
});

describe('extractPlanNamePrice', () => {
  it('separa el nombre comercial del precio final ("PYME Basico 2800.00")', () => {
    expect(extractPlanNamePrice('PYME Basico 2800.00')).toEqual({ namePart: 'PYME Basico', price: 2800 });
  });

  it('tolera separador de miles en el precio', () => {
    expect(extractPlanNamePrice('Plan Oro 1,600.00')).toEqual({ namePart: 'Plan Oro', price: 1600 });
  });

  it('sin precio decimal al final -> null', () => {
    expect(extractPlanNamePrice('PYME Basico')).toBeNull();
  });

  it('vacío -> null', () => {
    expect(extractPlanNamePrice('')).toBeNull();
  });
});

describe('stripMbpsSuffix', () => {
  it('quita el sufijo de velocidad del nombre del catálogo', () => {
    expect(stripMbpsSuffix('PYME Básico 50 Mbps')).toBe('PYME Básico');
    expect(stripMbpsSuffix('PYME Pro 100 Mbps')).toBe('PYME Pro');
  });

  it('sin sufijo de Mbps, devuelve el nombre tal cual (trim)', () => {
    expect(stripMbpsSuffix('  Plan Oro  ')).toBe('Plan Oro');
  });
});

describe('matchPlanByName', () => {
  const catalog = [
    { name: 'PYME Básico 50 Mbps', monthlyPrice: 2800 },
    { name: 'PYME Pro 100 Mbps', monthlyPrice: 4500 },
  ];

  it('empareja por nombre (sin tildes/mayúsculas) + precio exacto', () => {
    expect(matchPlanByName('PYME Basico 2800.00', catalog)).toBe(catalog[0]);
    expect(matchPlanByName('pyme pro 4500.00', catalog)).toBe(catalog[1]);
  });

  it('mismo nombre pero precio distinto -> null (no asume el plan homónimo)', () => {
    expect(matchPlanByName('PYME Basico 3000.00', catalog)).toBeNull();
  });

  it('nombre sin ningún plan parecido en el catálogo -> null', () => {
    expect(matchPlanByName('Plan Corporativo Especial 3000.00', catalog)).toBeNull();
  });

  it('formato "Mbps" reconocible por parsePlanInternet -> null (no es su formato, no debe interferir)', () => {
    expect(matchPlanByName('50.0 Mbps 1600.00', catalog)).toBeNull();
  });
});

describe('parseInstallDate', () => {
  it('parsea "20/01/2024 12:55" -> "2024-01-20"', () => {
    expect(parseInstallDate('20/01/2024 12:55')).toBe('2024-01-20');
  });

  it('parsea solo fecha sin hora', () => {
    expect(parseInstallDate('05/03/2023')).toBe('2023-03-05');
  });

  it('formato inválido -> null', () => {
    expect(parseInstallDate('no-es-fecha')).toBeNull();
    expect(parseInstallDate('13/45/2024')).toBeNull();
  });

  it('vacío -> null', () => {
    expect(parseInstallDate('')).toBeNull();
  });
});

describe('parseGpsCoordinates', () => {
  it('parsea "18.4861,-69.9312"', () => {
    expect(parseGpsCoordinates('18.4861,-69.9312')).toEqual({ lat: 18.4861, lng: -69.9312 });
  });

  it('tolera espacios alrededor de la coma', () => {
    expect(parseGpsCoordinates('18.4861, -69.9312')).toEqual({ lat: 18.4861, lng: -69.9312 });
  });

  it('fuera de rango -> null', () => {
    expect(parseGpsCoordinates('200,200')).toBeNull();
  });

  it('vacío o sin coma -> null', () => {
    expect(parseGpsCoordinates('')).toBeNull();
    expect(parseGpsCoordinates('18.4861')).toBeNull();
  });
});

describe('parseSaldo', () => {
  it('parsea "200,00" (coma decimal) -> 200', () => {
    expect(parseSaldo('200,00')).toBe(200);
  });

  it('parsea "1,600.00" (coma de miles + punto decimal) -> 1600', () => {
    expect(parseSaldo('1,600.00')).toBe(1600);
  });

  it('parsea "RD$500" -> 500', () => {
    expect(parseSaldo('RD$500')).toBe(500);
  });

  it('vacío, "0" o negativo -> 0', () => {
    expect(parseSaldo('')).toBe(0);
    expect(parseSaldo('0')).toBe(0);
    expect(parseSaldo('-50')).toBe(0);
  });

  it('texto no numérico -> 0 (nunca lanza)', () => {
    expect(parseSaldo('al día')).toBe(0);
  });
});

describe('buildLocationKey', () => {
  it('normaliza mayúsculas y espacios para agrupar variantes del mismo lugar', () => {
    expect(buildLocationKey('Las Yayas', 'Azua')).toBe(buildLocationKey('  las yayas  ', 'AZUA'));
  });

  it('barrios distintos producen claves distintas', () => {
    expect(buildLocationKey('Las Yayas', 'Azua')).not.toBe(buildLocationKey('Ensanche Ozama', 'Azua'));
  });
});

describe('parsePlanPrecio', () => {
  it('parsea "850,00" -> 850', () => {
    expect(parsePlanPrecio('850,00')).toBe(850);
  });

  it('nunca descarta un precio bajo (ej. "1,00" del caso "Solo Cable") — Decisión B', () => {
    expect(parsePlanPrecio('1,00')).toBe(1);
  });

  it('vacío o "0" -> null (no hay precio de donde partir)', () => {
    expect(parsePlanPrecio('')).toBeNull();
    expect(parsePlanPrecio('0,00')).toBeNull();
  });
});

describe('classifyLegacyPlan', () => {
  it('"20Mbps 850.00" con Plan Precio=850 -> INTERNET, prioriza Plan Precio', () => {
    expect(classifyLegacyPlan('20Mbps 850.00', 850)).toEqual({
      speedMbps: 20,
      monthlyPrice: 850,
      serviceType: 'INTERNET',
      name: 'Plan Importado 20 Mbps',
    });
  });

  it('con "Mbps" pero SIN Plan Precio, usa el precio embebido en el texto', () => {
    expect(classifyLegacyPlan('50.0 Mbps 1600.00', null)).toEqual({
      speedMbps: 50,
      monthlyPrice: 1600,
      serviceType: 'INTERNET',
      name: 'Plan Importado 50 Mbps',
    });
  });

  it('"SERVICIO IPTV" sin "Mbps", con Plan Precio -> TV (ISC 10% vía serviceType, no INTERNET)', () => {
    expect(classifyLegacyPlan('SERVICIO IPTV', 450)).toEqual({
      speedMbps: 0,
      monthlyPrice: 450,
      serviceType: 'TV',
      name: 'Plan Importado — SERVICIO IPTV',
    });
  });

  it('"COMBO BASICO/850+450" sin "Mbps", con Plan Precio -> DUAL', () => {
    expect(classifyLegacyPlan('COMBO BASICO/850+450', 1300)).toEqual({
      speedMbps: 0,
      monthlyPrice: 1300,
      serviceType: 'DUAL',
      name: 'Plan Importado — COMBO BASICO/850+450',
    });
  });

  it('"Plan Combo 0 - Solo Cable" con Plan Precio=$1 SÍ se clasifica (no se descarta por precio bajo — Decisión B)', () => {
    expect(classifyLegacyPlan('Plan Combo 0 - Solo Cable', 1)).toEqual({
      speedMbps: 0,
      monthlyPrice: 1,
      serviceType: 'DUAL',
      name: 'Plan Importado — Plan Combo 0 - Solo Cable',
    });
  });

  it('texto sin "Mbps"/IPTV/Combo pero con Plan Precio (ej. "PLAN TUYO") -> INTERNET genérico, no se pierde', () => {
    expect(classifyLegacyPlan('PLAN TUYO', 750)).toEqual({
      speedMbps: 0,
      monthlyPrice: 750,
      serviceType: 'INTERNET',
      name: 'Plan Importado — PLAN TUYO',
    });
  });

  it('sin "Mbps" y sin Plan Precio -> null (no hay de dónde sacar un precio, nunca se inventa)', () => {
    expect(classifyLegacyPlan('Plan Corporativo Especial', null)).toBeNull();
  });
});

describe('parseDiaCorte', () => {
  it('"6/1/2027" -> día 6, fecha completa 2027-01-06', () => {
    expect(parseDiaCorte('6/1/2027')).toEqual({ raw: '6/1/2027', fullDate: '2027-01-06', dayOfMonth: 6 });
  });

  it('vacío o formato irreconocible -> dayOfMonth null (el llamador cae al default)', () => {
    expect(parseDiaCorte('')).toEqual({ raw: '', fullDate: null, dayOfMonth: null });
    expect(parseDiaCorte('no aplica')).toEqual({ raw: 'no aplica', fullDate: null, dayOfMonth: null });
  });
});

describe('parsePagosResumen', () => {
  it('"0, $0.00" -> count 0, amount 0', () => {
    expect(parsePagosResumen('0, $0.00')).toEqual({ count: 0, amount: 0 });
  });

  it('"13, $11050.00" -> count 13, amount 11050', () => {
    expect(parsePagosResumen('13, $11050.00')).toEqual({ count: 13, amount: 11050 });
  });

  it('vacío o formato irreconocible -> { count: 0, amount: 0 }, nunca lanza', () => {
    expect(parsePagosResumen('')).toEqual({ count: 0, amount: 0 });
    expect(parsePagosResumen('texto raro')).toEqual({ count: 0, amount: 0 });
  });
});

describe('parseUltimaFacturaPagada', () => {
  it('"#52169 - 22/12/2026" -> numero 52169, fecha 2026-12-22', () => {
    expect(parseUltimaFacturaPagada('#52169 - 22/12/2026')).toEqual({ numero: '52169', fecha: '2026-12-22' });
  });

  it('vacío o formato irreconocible -> ambos null', () => {
    expect(parseUltimaFacturaPagada('')).toEqual({ numero: null, fecha: null });
    expect(parseUltimaFacturaPagada('sin factura')).toEqual({ numero: null, fecha: null });
  });
});
