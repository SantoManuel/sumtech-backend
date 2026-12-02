-- ==============================================================================
-- MIGRACIÓN 109: Override manual de perfil de velocidad PPP por cliente
-- Permite asignar desde la ficha del cliente un perfil PPP de MikroTik
-- distinto al heredado del plan, elegido siempre de la lista real del router
-- (nunca texto libre desde la UI) -- no afecta en nada el flujo de ONU/OLT.
-- ==============================================================================

ALTER TABLE "net"."network_access"
  ADD COLUMN IF NOT EXISTS "ppp_profile_override" VARCHAR(100);
