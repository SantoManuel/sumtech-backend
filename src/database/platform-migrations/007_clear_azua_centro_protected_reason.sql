-- Desbloquea el túnel legacy de Azua-Centro WIREGUARD (id
-- b3fc07da-30ee-599d-9829-557c853e6838), migrado el 2026-12-05 desde el
-- sistema per-nodo anterior con protected_reason puesto a propósito (ver
-- comentario de clear_tabara_abajo_protected_reason.ts, el caso gemelo ya
-- resuelto, que ya mencionaba a este túnel como pendiente).
--
-- Auditoría completada (2026-12-23), mismos 3 criterios que Tabara_Abajo:
--   1. wg show wg0 dump en el host real: el peer de este túnel tiene
--      exactamente 172.16.100.5/32,192.168.44.0/24 en sus allowed-ips --
--      coincide con la fila de esta tabla.
--   2. El agente ya tiene el id real de este túnel en su propio estado
--      (confirmado: ya generaba las reglas de firewall de gestión para
--      172.16.100.5).
--   3. El túnel está verificado/conectado (Túnel VPN/API RouterOS/Consola
--      SSH todos "Verificado" en /dashboard/red/tuneles).
--
-- Causa raíz que esto resuelve: protected_reason excluía a este túnel de la
-- excepción de firewall que abre el puerto 7547 (GenieACS) en el hub (ver
-- sumtech-wg-agent/src/vpn.ts, firewallRules()) -- por eso "Asegurar puente
-- TR-069" aplicaba las reglas NAT del router pero el hub nunca dejaba pasar
-- el tráfico real hacia GenieACS (confirmado en vivo: conexión TCP en
-- syn-sent permanente, sin ninguna regla ACCEPT para 172.16.100.5:7547 en
-- la cadena SUMTECH-VPN).
--
-- Rancho Arriba_ NO se toca acá -- tiene un bug de conectividad real
-- independiente (peer muerto hace 48+ días, management_ip mal configurada)
-- y necesita su propia decisión antes de auditarse.
UPDATE platform.vpn_tunnels
SET protected_reason = NULL
WHERE id = 'b3fc07da-30ee-599d-9829-557c853e6838';
