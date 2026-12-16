# Túneles VPN administrados

La vista `/dashboard/red/tuneles` administra WireGuard y SSTP. Se integra con la ficha del MikroTik, mantiene ambos túneles durante una migración y distingue sesión VPN, autenticación API, SSH y acceso TCP a las OLT.

## Despliegue

1. Desplegar `sumtech-wg-agent` actualizado: push a GitHub (`SantoManuel/sumtech-wg-agent`, rama `main`), Coolify redeploya el recurso Docker Compose en el host VPN (desde 2026-12-16; antes se editaba el servidor a mano vía tarball/SSH, sin control de versiones — ver el README del repo). El agente amplía la API WireGuard existente; sus rutas antiguas `/peers` siguen disponibles.
2. Configurar en el backend, **solo en runtime**, `VPN_AGENT_URL` y `VPN_AGENT_TOKEN`. Nunca usar variables `NEXT_PUBLIC_*` para el token. Las variables `WIREGUARD_AGENT_URL/TOKEN` se admiten como fallback para instalaciones existentes.
3. Desplegar el backend. El entrypoint habitual ejecuta automáticamente la migración de plataforma `005_vpn_tunnels.sql`. No hay migración de tenant ni es necesario activar sincronización de esquema.
4. Desplegar el frontend y entrar en **Red & Operaciones → Túneles VPN**. Se requiere rol `ADMIN` o `GERENTE` y feature `MIKROTIK`.
5. Para incorporar infraestructura previa, el operador asigna los túneles a sus tenant y nodo en el manifiesto del agente; en la vista se pulsa **Incorporar túneles existentes**. No se descubren ni reclaman túneles ajenos basándose únicamente en una IP introducida por un usuario.

Los cambios de frontend/backend se publican mediante el flujo habitual de GitHub y Coolify. Actualizar el agente no publica automáticamente la nueva vista.

### Preparación realizada en la VPS de Azua-Centro

- Agente interno en `http://10.0.1.1:8787`, enlazado solo a la dirección del bridge privado.
- Las variables de runtime del backend quedaron guardadas cifradas en Coolify para el próximo despliegue; las credenciales no están habilitadas en previews.
- Estado persistente del agente: `/var/lib/sumtech-vpn/tunnels.json`, permisos `0600`.
- Se incorporaron al inventario del agente SSTP `10.253.0.2` y WireGuard `172.16.100.5`, con propietario explícito Azua-Centro.
- WireGuard conserva sus `allowed-ips`, incluidos los segmentos de gestión y TR-069. Su retirada y regeneración quedan protegidas.
- La configuración SSTP acepta clientes con IP pública cambiante y lee credenciales de `/var/lib/sumtech-vpn/chap-secrets`; no se reinició el túnel para este cambio.
- El agente no recibe las claves privadas de los certificados CA/servidor SSTP.

## Uso

1. Crear un túnel y elegir un MikroTik existente o registrar uno nuevo con sus credenciales RouterOS actuales.
2. Elegir WireGuard para RouterOS 7 o SSTP para la versión compatible del equipo. En v6 se utiliza API binaria. No se garantiza soporte genérico de todas las versiones anteriores.
3. El backend reserva una IP única en la base de plataforma, genera credenciales exclusivas y solicita al agente configurar el servidor y los puertos de gestión.
4. Copiar los comandos o descargar el `.rsc`. Ejecutar como administrador en RouterOS. SSTP incluye el certificado público CA mediante comandos de consola, sin subir archivos, y activa la validación de identidad del servidor. El reloj del MikroTik debe ser correcto.
5. Pulsar **Verificar**. La sesión VPN puede estar conectada aunque las credenciales API o los permisos SSH sean incorrectos; los estados se muestran por separado.
6. Pulsar **Usar para administrar**. Primero se verifican API y acceso TCP a las OLT asociadas. El otro túnel permanece activo.

Los nodos nuevos se registran en modo `MANUAL` y sin dirección primaria hasta que se verifique y seleccione el túnel. No se habilitan automáticamente cortes, aprovisionamiento, WAN o cambios de perfiles.

## Operaciones y límites

- **Aplicar / reintentar:** reconcilia el mismo ID y credencial; no crea otro túnel si falla el agente.
- **Verificar:** actualiza los puertos según el MikroTik y sus OLT antes de comprobar servicios. Telnet/SSH de una OLT se valida a nivel TCP; no se inicia sesión en ella.
- **Sincronización periódica:** cada minuto, para tenants activos y en prueba, actualiza la sesión VPN y los puertos cuando cambia la configuración del nodo o las OLT. No cambia automáticamente el túnel primario ni escribe en el router.
- **Rotar credenciales:** exige que el túnel no sea primario ni esté protegido. Tras rotar debe ejecutarse el nuevo script. El agente termina la sesión SSTP anterior o retira la clave WireGuard anterior para impedir validar una sesión con credenciales ya revocadas.
- **Desactivar:** revoca el acceso sin liberar la IP para otro cliente. No permite desactivar un túnel primario o con dependencias protegidas.
- No se puede eliminar un MikroTik con túneles habilitados.
- Las operaciones de creación, aplicación, descarga de scripts, selección, rotación y desactivación se registran en el historial del nodo, sin guardar contraseñas ni contenido del script.
- API binaria sigue teniendo las capacidades ya implementadas en el proyecto. La VPN no añade automáticamente operaciones de escritura a ese cliente.
- **Aplicar en MikroTik:** solo `ADMIN`, con confirmación explícita y otro acceso SSH disponible. Prepara el servidor, envía el script sin registrarlo en logs y verifica los servicios. Rechaza aplicar por el mismo túnel que va a configurar o sobre túneles importados protegidos. No cambia automáticamente la vía primaria.
- Si el router todavía es inaccesible, ejecutar el script inicial es necesario. No se hacen cambios de red silenciosamente en el dispositivo.

## Agente y recuperación

El agente usa token interno, comandos con argumentos sin shell, comprobación de propietario, escritura atómica y serialización de cambios. Mantiene usuarios PPP y peers no administrados. Una cadena propia de firewall permite únicamente los puertos declarados desde los CIDR privados del backend hacia cada IP administrada.

El origen permitido es configurable con `VPN_BACKEND_CIDRS`; no depende de una IP efímera del contenedor. Las reglas se restauran al iniciar el agente. No configurar varias instancias del agente sobre el mismo host/archivo de estado.

Tras cambios manuales en Docker/firewall, reconciliar sin alterar los túneles. El agente corre
como recurso Docker Compose en Coolify (desde 2026-12-16) con `network_mode: host`, así que
Coolify le asigna un nombre de contenedor propio en cada deploy — nunca asumir un nombre fijo,
resolverlo primero:

```sh
docker exec "$(docker ps --filter name=wg-agent --format '{{.Names}}')" \
  node -e "require('./dist/vpn').reconcileAll().catch(()=>process.exit(1))"
```

No eliminar el archivo de estado para solucionar un error: contiene las asignaciones, credenciales y protecciones. Respaldarlo junto con los directorios de WireGuard y SSTP con permisos de root. Las copias base de esta instalación están en `/opt/sumtech-vpn-agent/baseline` y `/opt/sumtech-sstp/baseline` (la instalación original manual, retirada tras migrar a Coolify — ver `sumtech-wg-agent/README.md`).

La retirada del agente debe planificarse: detenerlo no revoca automáticamente los túneles. No eliminar WireGuard antes de migrar las dependencias TR-069 verificadas.

## Pruebas

- Unitarias de ciclo de vida, aislamiento, protecciones y scripts en `src/modules/network/vpn`.
- PostgreSQL real: `vpn-postgres.integration.spec.ts`, habilitada solo con `VPN_TEST_DB_DATABASE`, `VPN_TEST_DB_PORT`, `VPN_TEST_DB_USER` y `VPN_TEST_DB_PASSWORD`. Solo acepta bases temporales con prefijo `sumtech_vpn_test_`; el operador crea y elimina esa base aislada.
- Agente: `npm test -- --runInBand` y `npm run build` en `sumtech-wg-agent`.
- Frontend: pruebas de la vista, sidebar, ficha del router y comprobación de compilación Next.js.
- Se comprobó el agente instalado y la continuidad de API, SSH y puertos OLT desde el contenedor real del backend.

La compatibilidad completa con un MikroTik v6 debe validarse en un equipo real: la prueba física disponible se realizó en RouterOS 7.23.7.
