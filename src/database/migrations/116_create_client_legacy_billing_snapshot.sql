-- Snapshot de solo lectura del historial de facturacion del sistema WISP
-- anterior, capturado al momento de la importacion masiva de clientes. NO
-- participa en ninguna logica de facturacion en vivo (no es una tabla de
-- pagos real: el export legacy solo trae un conteo + monto acumulado, no
-- facturas individuales). Existe para que el operador pueda ver el contexto
-- historico del cliente en su ficha sin perderlo al migrar. Ver
-- Plan_Implementacion_Importacion_Completa_Clientes_Legacy.md, seccion 3.2.
-- "descuento_original" tambien vive aqui, no en contracts: el Descuento legacy
-- se aplica al momento de cobrar (POS), no es un atributo del plan/contrato
-- (Decision A, confirmada por el usuario) -- queda como dato de referencia.
CREATE TABLE IF NOT EXISTS "com"."client_legacy_billing_snapshots" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "contract_id" UUID NOT NULL,
  "import_batch_id" UUID,
  "source_system" VARCHAR(50) NOT NULL DEFAULT 'legacy_wisp',
  "estado_facturas_raw" VARCHAR(100),
  "dia_corte_raw" VARCHAR(50),
  "dia_corte_fecha" DATE,
  "pagos_pendientes_count" INT NOT NULL DEFAULT 0,
  "pagos_pendientes_amount" NUMERIC(12,2) NOT NULL DEFAULT 0,
  "pagos_realizados_count" INT NOT NULL DEFAULT 0,
  "pagos_realizados_amount" NUMERIC(12,2) NOT NULL DEFAULT 0,
  "ultima_factura_pagada_numero" VARCHAR(50),
  "ultima_factura_pagada_fecha" DATE,
  "saldo_original" NUMERIC(12,2) NOT NULL DEFAULT 0,
  "descuento_original" NUMERIC(10,2) NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  ALTER TABLE "com"."client_legacy_billing_snapshots"
    ADD CONSTRAINT "fk_legacy_billing_snapshot_contract" FOREIGN KEY ("contract_id")
    REFERENCES "com"."contracts"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "com"."client_legacy_billing_snapshots"
    ADD CONSTRAINT "fk_legacy_billing_snapshot_batch" FOREIGN KEY ("import_batch_id")
    REFERENCES "com"."client_import_batches"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "uq_legacy_billing_snapshot_contract"
  ON "com"."client_legacy_billing_snapshots" ("contract_id");
