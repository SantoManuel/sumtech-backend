-- Elimina protected_reason de platform.vpn_tunnels. Solo existió para los 3
-- túneles legacy migrados el 2026-12-05 (Tabara_Abajo, Azua-Centro, Rancho
-- Arriba_) -- el único código que alguna vez la ASIGNABA era el script de
-- esa migración puntual (migrate_legacy_wireguard_tunnels.ts, ya borrado),
-- que no se vuelve a correr: no hay un flujo recurrente de "importar túnel"
-- que vuelva a necesitar este candado.
--
-- Los 3 casos ya están resueltos:
--   - Tabara_Abajo: auditado y desbloqueado (2026-12-16).
--   - Azua-Centro: auditado y desbloqueado (ver migración 007).
--   - Rancho Arriba_: reemplazado por un túnel nuevo; el túnel viejo con el
--     peer muerto quedó deshabilitado (enabled=false) y no administra nada.
ALTER TABLE platform.vpn_tunnels
  DROP COLUMN IF EXISTS protected_reason;
