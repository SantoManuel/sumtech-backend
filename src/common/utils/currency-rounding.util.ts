/**
 * `Number.prototype.toFixed(2)` NO implementa de forma confiable la regla de
 * redondeo "round-half-up" que exige la DGII para montos de e-CF (mirar el
 * tercer decimal: si es >=5, sube) -- hereda el error de representación
 * binaria de punto flotante (IEEE-754), así que empates exactos como
 * 249.75 * 0.18 = 44.955 se redondean hacia abajo (44.95) en vez de hacia
 * arriba (44.96). Ver Informe_Diagnostico_Redondeo_Decimales_ITBIS_Planes.md.
 *
 * Esta corrección con Number.EPSILON es el workaround estándar documentado
 * para ese defecto específico de JS -- única fuente de verdad para redondear
 * montos fiscales (ITBIS/CDT/ISC/subtotales/totales) en todo el backend.
 */
export function roundHalfUp(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
