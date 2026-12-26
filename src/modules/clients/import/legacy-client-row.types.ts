/**
 * Fila del export legacy relevante para importar clientes Y su acceso de
 * red (Fase 3 del plan de importación — ver Plan_Implementacion_
 * Importacion_Completa_Clientes_Legacy.md). "Acción" no se mapea: es una
 * columna de interfaz del sistema viejo, no un dato del cliente.
 *
 * `src/database/scripts/legacy-network-import` (el script CLI, solo CSV)
 * sigue existiendo para reimportaciones puntuales fuera del dashboard, pero
 * ya no es el único camino — `ClientsImportProcessor` ahora vincula
 * Usuario/Servicio/Ip/Router/Zona en la misma pasada que crea el contrato.
 */
export interface LegacyClientRow {
  /** 1-based, contando el encabezado como fila 1 — para señalar la fila exacta en el reporte de errores. */
  rowNumber: number;
  nombre: string;
  docNumber: string;
  telefono: string;
  direccion: string;
  barrio: string;
  ciudadMunicipio: string;
  coordenadas: string;
  estado: string;
  planInternet: string;
  fechaInstalacion: string;
  saldo: string;
  /** Precio numerico de respaldo cuando "Plan Internet" no trae "Mbps" (ej. "SERVICIO IPTV" -> 450). */
  planPrecio: string;
  /** Descuento mensual legacy, en RD$ — se guarda como referencia historica, no toca facturacion (ver ClientLegacyBillingSnapshotEntity). */
  descuento: string;
  /** Dia de corte/facturacion legacy, formato fecha completa (ej. "6/1/2027") — se usa el dia-del-mes para ContractEntity.billingDay. */
  diaCorte: string;
  estadoFacturas: string;
  pagosPendientes: string;
  pagosRealizados: string;
  ultimaFacturaPagada: string;
  /** Nombre de la Zona legacy — informativo; la Zona real de un nodo NUEVO se elige en el mapeo (ver NetworkMappingTarget). */
  zona: string;
  /** Nombre del nodo (MikroTik/OLT) legacy — se resuelve contra NetworkNodeEntity.name, ver buildNetworkNodeKey(). */
  router: string;
  /** Usuario PPPoE ya configurado en el equipo real — se guarda tal cual, nunca se crea/edita el secreto en el router. */
  usuario: string;
  /** Código/alias de servicio legacy (ej. "M1517"). */
  servicio: string;
  /** IP ya asignada en el equipo real. */
  ip: string;
}

export interface LegacyClientParseResult {
  rows: LegacyClientRow[];
  recognizedColumns: string[];
}
