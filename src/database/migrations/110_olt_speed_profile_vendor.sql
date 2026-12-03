-- ==============================================================================
-- MIGRACIÓN 110: Fabricante en perfiles de velocidad OLT
-- Sin esto, getOltProfilesCatalog() no tiene forma de filtrar el catálogo de
-- respaldo (cuando la OLT no responde al descubrimiento en vivo) por
-- fabricante -- mezclaba perfiles TCONT/Traffic de OLTs de TODOS los
-- fabricantes del tenant. NULL = perfil genérico existente, compatible con
-- cualquier fabricante (retrocompatible con los datos ya cargados).
-- ==============================================================================

ALTER TABLE "net"."olt_speed_profiles"
  ADD COLUMN IF NOT EXISTS "vendor" VARCHAR(50);
