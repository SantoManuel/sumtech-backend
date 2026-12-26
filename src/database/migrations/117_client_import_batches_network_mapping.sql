-- Mapeo de "Router" (nodo de red) para la importacion masiva de clientes,
-- mismo patron que "location_mapping" (migracion previa de esta misma
-- tabla): guarda, por nombre de nodo legacy, si se emparejo a un
-- NetworkNodeEntity ya existente o si hay que crear uno nuevo. Ver
-- Plan_Implementacion_Importacion_Completa_Clientes_Legacy.md, Fase 3.
ALTER TABLE "com"."client_import_batches"
  ADD COLUMN IF NOT EXISTS "network_mapping" JSONB NOT NULL DEFAULT '{}'::jsonb;
