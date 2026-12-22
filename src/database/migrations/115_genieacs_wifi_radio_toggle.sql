-- Additive tenant migration. No device commands.
-- Soporte para el toggle de encender/apagar el radio WiFi de una ONU desde
-- la Ficha 360 (ver GenieAcsWifiService.toggleWifiRadio). "wifi_enabled"
-- cachea el último estado conocido del radio (null si nunca se consultó/
-- cambió), mismo patrón que ssid/ssid_5g. El nuevo valor del enum de
-- auditoría sigue el mismo patrón que la migración 095 (acciones genéricas
-- TR-069): no se puede quitar un valor de un ENUM de Postgres sin recrear el
-- tipo, así que el rollback manual de esa parte queda documentado abajo.
ALTER TABLE "net"."genieacs_devices"
  ADD COLUMN IF NOT EXISTS "wifi_enabled" BOOLEAN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'genieacs_audit_log_action_enum') THEN
    ALTER TYPE "net"."genieacs_audit_log_action_enum" ADD VALUE IF NOT EXISTS 'WIFI_RADIO_TOGGLE';
  END IF;
END $$;

-- Rollback manual:
--   ALTER TABLE "net"."genieacs_devices" DROP COLUMN IF EXISTS "wifi_enabled";
--   No se puede quitar un valor de un ENUM de Postgres sin recrear el tipo.
