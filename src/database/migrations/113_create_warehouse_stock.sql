-- ==============================================================================
-- MIGRACIÓN 113: Stock de materiales a granel por almacén (inv.warehouse_stock)
-- ==============================================================================
-- Hasta ahora, el stock de productos a granel (no serializados) era un único
-- número global por producto (inv.products.stock_current), sin importar en
-- qué almacén estuviera físicamente. Esta migración introduce el desglose
-- real por almacén. inv.products.stock_current SE MANTIENE como total
-- agregado (sigue alimentando alertas de stock bajo, dashboard y la
-- verificación de stock al facturar) -- esta tabla nueva es la fuente de
-- verdad de "cuánto hay en CADA almacén".

-- 1. Crear la tabla ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "inv"."warehouse_stock" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "product_id" UUID NOT NULL,
  "warehouse_id" UUID NOT NULL,
  "quantity" NUMERIC(12,2) NOT NULL DEFAULT 0,
  "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

-- 2. Claves foráneas ----------------------------------------------------------------
DO $$ BEGIN
  ALTER TABLE "inv"."warehouse_stock"
    ADD CONSTRAINT "fk_warehouse_stock_product" FOREIGN KEY ("product_id")
    REFERENCES "inv"."products"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "inv"."warehouse_stock"
    ADD CONSTRAINT "fk_warehouse_stock_warehouse" FOREIGN KEY ("warehouse_id")
    REFERENCES "inv"."warehouses"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 3. Única fila por producto+almacén, e índices de búsqueda ------------------------
CREATE UNIQUE INDEX IF NOT EXISTS "uq_warehouse_stock_product_warehouse"
  ON "inv"."warehouse_stock" ("product_id", "warehouse_id");
CREATE INDEX IF NOT EXISTS "idx_warehouse_stock_warehouse" ON "inv"."warehouse_stock" ("warehouse_id");
CREATE INDEX IF NOT EXISTS "idx_warehouse_stock_product" ON "inv"."warehouse_stock" ("product_id");

-- 4. Backfill: una fila por producto a granel con stock, usando su almacén por
--    defecto si lo tiene, o si no el almacén activo más viejo (misma convención
--    que la migración 019 y que warehouse-stock.util.ts::resolveWarehouse).
--    IMPORTANTE: esto es una suposición razonable, no un hecho físico -- el
--    kardex histórico (inv.stock_movements) nunca registró almacén, así que no
--    hay forma de reconstruir en qué almacén estaba realmente cada unidad. Tras
--    desplegar esta migración, corresponde un conteo físico real por almacén y
--    corregir con el ajuste por almacén de la Fase 2.
INSERT INTO "inv"."warehouse_stock" ("product_id", "warehouse_id", "quantity")
SELECT
  p."id",
  COALESCE(
    p."default_warehouse_id",
    (SELECT w."id" FROM "inv"."warehouses" w WHERE w."is_active" = TRUE ORDER BY w."created_at" ASC LIMIT 1)
  ),
  p."stock_current"
FROM "inv"."products" p
WHERE p."requires_serial" = FALSE
  AND p."stock_current" > 0
  AND COALESCE(
    p."default_warehouse_id",
    (SELECT w."id" FROM "inv"."warehouses" w WHERE w."is_active" = TRUE ORDER BY w."created_at" ASC LIMIT 1)
  ) IS NOT NULL
ON CONFLICT ("product_id", "warehouse_id") DO NOTHING;
