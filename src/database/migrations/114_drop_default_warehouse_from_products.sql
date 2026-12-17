-- ==============================================================================
-- MIGRACIÓN 114: Quitar "Almacén / Bodega por Defecto" del catálogo de productos
-- ==============================================================================
-- La migración 019 agregó `default_warehouse_id` pensando en fijar un almacén
-- al SKU. En la práctica esto confundía: el campo nunca fue una asignación
-- exclusiva (solo pre-rellenaba formularios y servía de respaldo en ventas de
-- mostrador), pero su nombre y su presencia en la ficha del producto daban la
-- impresión contraria. El almacén de un artículo a granel SIEMPRE debe
-- decidirse al registrar una entrada real (Bodega, manual o importación de
-- unidades serializadas) -- nunca en la definición del catálogo/SKU.
--
-- No hay backfill que hacer: `inv.warehouse_stock` (migración 113) ya es la
-- fuente de verdad del desglose real por almacén y no depende de esta columna
-- más que como criterio de respaldo en su backfill inicial, que ya corrió.

-- 1. Quitar el índice -------------------------------------------------------------
DROP INDEX IF EXISTS "inv"."idx_products_default_warehouse";

-- 2. Quitar la clave foránea -------------------------------------------------------
ALTER TABLE "inv"."products"
  DROP CONSTRAINT IF EXISTS "fk_products_default_warehouse";

-- 3. Quitar la columna --------------------------------------------------------------
ALTER TABLE "inv"."products"
  DROP COLUMN IF EXISTS "default_warehouse_id";
