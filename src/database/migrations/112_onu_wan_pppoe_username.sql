-- Additive tenant migration. No device commands.
-- Persiste el usuario PPPoE realmente aplicado en la WAN de la ONU (OMCI o
-- TR-069), sin importar si viene de un contrato o fue introducido manualmente.
-- Antes, una ONU sin contrato vinculado no tenia forma de recordar "con que
-- usuario deberia estar conectada" una vez que TR-069 perdia esa credencial
-- al enviarla a GenieACS. Ver GET /olt/onus/:id/internet-status.
ALTER TABLE net.onu_service_config
  ADD COLUMN IF NOT EXISTS wan_pppoe_username varchar(100);
