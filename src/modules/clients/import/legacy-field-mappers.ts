export type ImportContractStatus = 'PENDING_INSTALL' | 'ACTIVE' | 'SUSPENDED' | 'TERMINATED';
export type ImportDocType = 'CEDULA' | 'RNC' | 'PASAPORTE';

/**
 * Quita todo lo que no sea letra o número, en mayúsculas — misma normalización
 * que usa normalizeDocNumber() en legacy-network-import/build-import-plan.ts,
 * a propósito: la Fase 04 (import de red) busca el cliente por este mismo
 * criterio, así que ambas importaciones deben coincidir en cómo comparan.
 */
export function normalizeDocNumber(docNumber: string): string {
  return (docNumber || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

/**
 * Infiere el tipo de documento a partir del formato. Nunca bloquea la fila:
 * si no reconoce el patrón, devuelve CEDULA con confident=false para que el
 * llamador pueda marcar la fila para revisión manual sin descartar al cliente.
 */
export function inferDocType(docNumber: string): { docType: ImportDocType; confident: boolean } {
  const normalized = normalizeDocNumber(docNumber);
  // Cédula dominicana: 11 dígitos (con o sin guiones en el original).
  if (/^\d{11}$/.test(normalized)) {
    return { docType: 'CEDULA', confident: true };
  }
  // RNC: 9 dígitos.
  if (/^\d{9}$/.test(normalized)) {
    return { docType: 'RNC', confident: true };
  }
  return { docType: 'CEDULA', confident: false };
}

const ESTADO_SYNONYMS: Record<string, ImportContractStatus> = {
  activo: 'ACTIVE',
  active: 'ACTIVE',
  suspendido: 'SUSPENDED',
  suspended: 'SUSPENDED',
  pendiente: 'PENDING_INSTALL',
  pending: 'PENDING_INSTALL',
  cortado: 'TERMINATED',
  desconectado: 'TERMINATED',
  cancelado: 'TERMINATED',
  terminado: 'TERMINATED',
  cut: 'TERMINATED',
};

/**
 * Mapea el "Estado" legacy (del servicio de internet) al status del
 * contrato. Un valor vacío o no reconocido nunca bloquea la fila — degrada a
 * PENDING_INSTALL con recognized=false para revisión manual posterior.
 */
export function mapEstadoToContractStatus(raw: string): { status: ImportContractStatus; recognized: boolean } {
  const key = (raw || '')
    .normalize('NFD')
    .replace(new RegExp('[\\u0300-\\u036f]', 'g'), '')
    .toLowerCase()
    .trim();
  if (!key) return { status: 'PENDING_INSTALL', recognized: true };
  const mapped = ESTADO_SYNONYMS[key];
  return mapped ? { status: mapped, recognized: true } : { status: 'PENDING_INSTALL', recognized: false };
}

/**
 * Parsea "50.0 Mbps 1600.00" -> { speedMbps: 50, monthlyPrice: 1600 }.
 * Tolera separador de miles y símbolo de moneda en el precio ("RD$1,600.00").
 * Devuelve null si no se puede extraer una velocidad válida — el llamador
 * decide qué hacer (nunca se asume un plan por defecto).
 */
export function parsePlanInternet(raw: string): { speedMbps: number; monthlyPrice: number } | null {
  if (!raw) return null;
  const speedMatch = raw.match(/([\d.]+)\s*mbps/i);
  if (!speedMatch) return null;

  // Redondeado a entero: PlanEntity.speedMbps es columna "int" — un valor
  // fraccionario (ej. "1.5 Mbps" en archivos legacy reales) rompe cualquier
  // query contra esa columna con "invalid input syntax for type integer".
  const speedMbps = Math.round(parseFloat(speedMatch[1]));
  if (!Number.isFinite(speedMbps) || speedMbps <= 0) return null;

  const afterSpeed = raw.slice((speedMatch.index ?? 0) + speedMatch[0].length);
  const priceMatch = afterSpeed.match(/([\d,]+\.?\d*)/);
  const monthlyPrice = priceMatch ? parseFloat(priceMatch[1].replace(/,/g, '')) : 0;
  if (!Number.isFinite(monthlyPrice) || monthlyPrice < 0) return null;

  return { speedMbps, monthlyPrice };
}

/**
 * Extrae nombre + precio de un "Plan Internet" legado que NO trae velocidad
 * explícita, solo un nombre comercial y el precio al final (ej. "PYME
 * Basico 2800.00" -> { namePart: "PYME Basico", price: 2800 }). Este es el
 * formato de los planes empresariales por tier — parsePlanInternet() no lo
 * reconoce porque no hay ningún "Mbps" en el texto.
 */
export function extractPlanNamePrice(raw: string): { namePart: string; price: number } | null {
  if (!raw) return null;
  const match = raw.trim().match(/^(.*?)\s+([\d,]+\.\d{1,2})\s*$/);
  if (!match) return null;
  const namePart = match[1].trim();
  const price = parseFloat(match[2].replace(/,/g, ''));
  if (!namePart || !Number.isFinite(price) || price <= 0) return null;
  return { namePart, price };
}

/** Quita el sufijo "<velocidad> Mbps" de un nombre de plan del catálogo, para poder compararlo contra el nombre comercial de extractPlanNamePrice() (ej. "PYME Básico 50 Mbps" -> "PYME Básico"). */
export function stripMbpsSuffix(name: string): string {
  return (name || '').replace(/\s*[\d.]+\s*mbps\s*$/i, '').trim();
}

/**
 * Empareja un "Plan Internet" legado sin velocidad explícita (ej. "PYME
 * Basico 2800.00") contra el catálogo de planes existente, comparando el
 * nombre comercial (sin tildes/mayúsculas, sin el sufijo "Mbps") Y el precio
 * exacto — las dos condiciones a la vez, para no asignarle a un cliente un
 * plan homónimo con otro precio. Sin match único -> null (el llamador decide
 * qué hacer; nunca se inventa una velocidad).
 */
export function matchPlanByName<T extends { name: string; monthlyPrice: number | string }>(
  raw: string,
  existingPlans: T[],
): T | null {
  const extracted = extractPlanNamePrice(raw);
  if (!extracted) return null;

  const normalizedNamePart = normalizeGeoName(extracted.namePart);
  const candidates = existingPlans.filter(
    (plan) => normalizeGeoName(stripMbpsSuffix(plan.name)) === normalizedNamePart && Number(plan.monthlyPrice) === extracted.price,
  );
  return candidates.length === 1 ? candidates[0] : null;
}

/** Parsea "20/01/2024 12:55" (o solo la fecha) -> "2024-01-20". Null si no calza el patrón. */
export function parseInstallDate(raw: string): string | null {
  if (!raw) return null;
  const match = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!match) return null;
  const [, day, month, year] = match;
  const d = parseInt(day, 10);
  const m = parseInt(month, 10);
  const y = parseInt(year, 10);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Parsea "18.4861,-69.9312" -> { lat, lng }. Null si falta, está vacío o fuera de rango. */
export function parseGpsCoordinates(raw: string): { lat: number; lng: number } | null {
  if (!raw || !raw.includes(',')) return null;
  const [latRaw, lngRaw] = raw.split(',').map((v) => v.trim());
  const lat = parseFloat(latRaw);
  const lng = parseFloat(lngRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

/** Parsea "200,00" / "1,600.00" / "" -> número. Nunca lanza; vacío o inválido = 0. */
export function parseSaldo(raw: string): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/[^\d,.-]/g, '');
  if (!cleaned) return 0;
  // Formato "200,00" (coma decimal, típico de exports en español) vs "1,600.00"
  // (coma de miles): si hay coma Y punto, la coma es separador de miles; si
  // solo hay coma, es el separador decimal.
  let normalized = cleaned;
  if (cleaned.includes(',') && cleaned.includes('.')) {
    normalized = cleaned.replace(/,/g, '');
  } else if (cleaned.includes(',')) {
    normalized = cleaned.replace(',', '.');
  }
  const value = parseFloat(normalized);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Precio numérico de respaldo de "Plan Precio" — se usa cuando "Plan
 * Internet" no trae "Mbps" (ej. "SERVICIO IPTV" -> 450, "Plan Combo 0 -
 * Solo Cable" -> 1). Nunca se descarta por ser bajo: el principio es no
 * inventar ni perder información, solo usar el dato que ya está en el
 * archivo (ver Decisión B, Plan_Implementacion_Importacion_Completa_
 * Clientes_Legacy.md sección 1).
 */
export function parsePlanPrecio(raw: string): number | null {
  const value = parseSaldo(raw);
  return value > 0 ? value : null;
}

export interface ClassifiedLegacyPlan {
  speedMbps: number;
  monthlyPrice: number;
  serviceType: 'INTERNET' | 'TV' | 'DUAL';
  name: string;
}

/**
 * Clasifica un "Plan Internet" legacy para crear/emparejar un PlanEntity.
 * Si el texto trae "Mbps", usa esa velocidad y prioriza "Plan Precio" como
 * precio (si viene) sobre el precio embebido en el propio texto — son el
 * mismo valor en los casos observados, pero "Plan Precio" es la columna
 * dedicada. Si el texto NO trae "Mbps" (IPTV/Combo/otros), usa "Plan
 * Precio" como único precio posible; sin ese dato, no hay de dónde sacar un
 * precio y la fila queda sin contrato (nunca se inventa uno).
 *
 * serviceType importa para el ISC a telecomunicaciones (Ley 253-12): 0% en
 * INTERNET puro, 10% en TV/DUAL — ver resolvePlan() en
 * clients-import.processor.ts.
 */
export function classifyLegacyPlan(raw: string, planPrecio: number | null): ClassifiedLegacyPlan | null {
  const mbpsParsed = parsePlanInternet(raw);
  if (mbpsParsed) {
    return {
      speedMbps: mbpsParsed.speedMbps,
      monthlyPrice: planPrecio ?? mbpsParsed.monthlyPrice,
      serviceType: 'INTERNET',
      name: `Plan Importado ${mbpsParsed.speedMbps} Mbps`,
    };
  }

  if (planPrecio === null) return null;

  const normalized = normalizeGeoName(raw);
  const label = (raw || '').trim();
  if (normalized.includes('iptv')) {
    return { speedMbps: 0, monthlyPrice: planPrecio, serviceType: 'TV', name: `Plan Importado — ${label}` };
  }
  if (normalized.includes('combo')) {
    return { speedMbps: 0, monthlyPrice: planPrecio, serviceType: 'DUAL', name: `Plan Importado — ${label}` };
  }
  // Texto sin "Mbps"/"IPTV"/"Combo" pero con "Plan Precio" (ej. "PLAN
  // TUYO"): no se pierde el cliente ni se inventa un precio — se crea como
  // INTERNET genérico con el precio real de la columna.
  return { speedMbps: 0, monthlyPrice: planPrecio, serviceType: 'INTERNET', name: `Plan Importado — ${label}` };
}

/**
 * "6/1/2027" -> { raw, fullDate: "2027-01-06", dayOfMonth: 6 }. Mismo patrón
 * d/m/y que parseInstallDate(); el "Día de Corte" legacy es el día del mes
 * del ciclo de facturación del cliente, proyectado a su próxima ocurrencia
 * (confirmado contra datos reales — ver el plan de importación), equivalente
 * a ContractEntity.billingDay, no una fecha de suspensión literal.
 */
export function parseDiaCorte(raw: string): { raw: string; fullDate: string | null; dayOfMonth: number | null } {
  const trimmed = (raw || '').trim();
  const match = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!match) return { raw: trimmed, fullDate: null, dayOfMonth: null };
  const day = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const year = parseInt(match[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return { raw: trimmed, fullDate: null, dayOfMonth: null };
  return {
    raw: trimmed,
    fullDate: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    dayOfMonth: day,
  };
}

/** "0, $0.00" / "13, $11050.00" -> { count, amount }. Nunca lanza; sin match = { count: 0, amount: 0 }. */
export function parsePagosResumen(raw: string): { count: number; amount: number } {
  const match = (raw || '').match(/^\s*(\d+)\s*,\s*\$?\s*([\d,.-]+)/);
  if (!match) return { count: 0, amount: 0 };
  return { count: parseInt(match[1], 10), amount: parseSaldo(match[2]) };
}

/** "#52169 - 22/12/2026" -> { numero: "52169", fecha: "2026-12-22" }. Null en ambos si no calza el patrón. */
export function parseUltimaFacturaPagada(raw: string): { numero: string | null; fecha: string | null } {
  const match = (raw || '').match(/#?(\d+)\s*-\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!match) return { numero: null, fecha: null };
  const [, numero, d, m, y] = match;
  const day = parseInt(d, 10);
  const month = parseInt(m, 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return { numero, fecha: null };
  return { numero, fecha: `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
}

/** Clave estable para agrupar filas por ubicación legacy (Barrio + Ciudad/Municipio). */
export function buildLocationKey(barrio: string, ciudadMunicipio: string): string {
  return `${(barrio || '').trim().toUpperCase()}||${(ciudadMunicipio || '').trim().toUpperCase()}`;
}

export type NetworkConnectionStatus = 'ACTIVE' | 'SUSPENDED' | 'CUT' | 'PENDING';

const NETWORK_STATUS_SYNONYMS: Record<string, NetworkConnectionStatus> = {
  activo: 'ACTIVE',
  active: 'ACTIVE',
  suspendido: 'SUSPENDED',
  suspended: 'SUSPENDED',
  cortado: 'CUT',
  desconectado: 'CUT',
  cancelado: 'CUT',
  cut: 'CUT',
  pendiente: 'PENDING',
  pending: 'PENDING',
};

/**
 * Mapea el "Estado" legacy al estado de CONEXIÓN de red (distinto del estado
 * de CONTRATO que arma mapEstadoToContractStatus() — mismo texto origen, dos
 * destinos independientes, igual que ya lo trataba el script CLI
 * src/database/scripts/legacy-network-import/build-import-plan.ts). Vacío ->
 * 'PENDING'. No reconocido -> lanza (nunca asume un estado de red a ciegas;
 * la fila queda como error para revisión manual, el cliente/contrato ya
 * creados no se pierden).
 */
export function mapConnectionStatus(raw: string): NetworkConnectionStatus {
  const key = normalizeGeoName(raw);
  if (!key) return 'PENDING';
  const mapped = NETWORK_STATUS_SYNONYMS[key];
  if (!mapped) throw new Error(`Estado de red desconocido: "${raw}".`);
  return mapped;
}

/** Clave estable para agrupar filas por nodo de red legacy (columna "Router"). Vacío = sin dato de red en esta fila. */
export function buildNetworkNodeKey(router: string): string {
  return normalizeGeoName(router);
}

/**
 * Normaliza un nombre geográfico (Municipio/Sector) para compararlo contra el
 * catálogo sin que tildes, mayúsculas o espacios repetidos generen falsos
 * negativos — mismo criterio que normalizeHeader() en legacy-client-parser.ts.
 */
export function normalizeGeoName(value: string): string {
  return (value || '')
    .normalize('NFD')
    .replace(new RegExp('[\\u0300-\\u036f]', 'g'), '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}
