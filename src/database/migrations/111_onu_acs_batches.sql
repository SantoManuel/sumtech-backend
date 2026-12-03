-- ==============================================================================
-- MIGRACIÓN 111: Migración masiva de ACS TR-069 como trabajo en segundo plano
-- Antes, "Migrar ACS" de N ONUs procesaba TODO sincrónicamente dentro de una
-- sola petición HTTP (una sesión Telnet por OLT, un comando OMCI por ONU,
-- uno por uno) -- con cientos de ONUs seleccionadas, el riesgo real era que
-- la petición se cayera a mitad de camino por timeout, sin que nadie supiera
-- qué se alcanzó a aplicar. Esta tabla persiste el progreso incremental
-- (igual que net.client_import_batches para la importación de clientes) para
-- que un worker de BullMQ pueda procesar el lote de fondo, con progreso
-- consultable en vivo y recuperable si el proceso se reinicia a mitad de camino.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS "net"."onu_acs_batches" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "status" VARCHAR(20) NOT NULL DEFAULT 'QUEUED',
  "onu_ids" JSONB NOT NULL,
  "total_items" INT NOT NULL DEFAULT 0,
  "processed_items" INT NOT NULL DEFAULT 0,
  "success_count" INT NOT NULL DEFAULT 0,
  "failed_count" INT NOT NULL DEFAULT 0,
  "results" JSONB NOT NULL DEFAULT '[]',
  "tr069_network_id" UUID REFERENCES "net"."tr069_networks"("id") ON DELETE SET NULL,
  "custom_acs_url" VARCHAR(255),
  "custom_acs_username" VARCHAR(128),
  "custom_acs_password_enc" TEXT,
  "created_by" UUID,
  "failure_reason" TEXT,
  "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  "completed_at" TIMESTAMP WITH TIME ZONE
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_onu_acs_batches_status'
  ) THEN
    ALTER TABLE "net"."onu_acs_batches"
      ADD CONSTRAINT "chk_onu_acs_batches_status"
      CHECK ("status" IN ('QUEUED', 'PROCESSING', 'DONE', 'FAILED'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "idx_onu_acs_batches_status" ON "net"."onu_acs_batches" ("status");
