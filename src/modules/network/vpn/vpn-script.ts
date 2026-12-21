import { VpnTunnelEntity } from '../../platform/entities/vpn-tunnel.entity';

/** RouterOS strings interpolate $, unlike JSON. Quote all external values. */
export const rosQuote = (value: string) => `"${value.replace(/[\\"$]/g, '\\$&').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`;

export function buildVpnScript(t: VpnTunnelEntity, secret: string, management: {
  transport: string; port: number; https: boolean; sshPort: number;
}, ca?: { pem: string; commonName: string }): string {
  const q = rosQuote;
  const iface = q(t.interfaceName);
  const label = q(`Sumtech VPN ${t.id}`);
  const lines = ['# Sumtech - ejecutar como administrador RouterOS.', '# No cambia la WAN ni agrega una ruta por defecto.',
    '# Contiene una credencial exclusiva de este tunel. No compartir.', ''];
  if (t.type === 'SSTP') {
    if (!ca?.pem || !ca.commonName) throw new Error('El agente debe proporcionar el certificado CA para SSTP.');
    const file = `st-ca-${t.id.slice(0, 8)}`;
    lines.push(
      `:if ([:len [/certificate find where common-name=${q(ca.commonName)}]] = 0) do={`,
      `  /file print file=${q(file)}`,
      '  :delay 1s',
      `  /file set [find where name=${q(`${file}.txt`)}] contents=${q(ca.pem)}`,
      `  /certificate import file-name=${q(`${file}.txt`)} passphrase=""`,
      `  /file remove [find where name=${q(`${file}.txt`)}]`, '}',
      `/certificate set [find where common-name=${q(ca.commonName)}] trusted=yes`,
      `:if ([:len [/ppp profile find where name=${iface}]] = 0) do={ /ppp profile add name=${iface} use-encryption=no use-compression=no change-tcp-mss=yes }`,
      `:if ([:len [/interface sstp-client find where name=${iface}]] = 0) do={ /interface sstp-client add name=${iface} connect-to=${q(t.serverHost)} port=${t.serverPort} user=${q(t.username!)} password=${q(secret)} profile=${iface} authentication=mschap2 verify-server-certificate=yes verify-server-address-from-certificate=yes tls-version=only-1.2 add-default-route=no max-mtu=1400 max-mru=1400 disabled=yes }`,
      `/interface sstp-client set [find where name=${iface}] connect-to=${q(t.serverHost)} port=${t.serverPort} user=${q(t.username!)} password=${q(secret)} profile=${iface} authentication=mschap2 verify-server-certificate=yes verify-server-address-from-certificate=yes tls-version=only-1.2 add-default-route=no max-mtu=1400 max-mru=1400 disabled=no comment=${label}`,
    );
  } else {
    lines.push(
      `:if ([:len [/interface wireguard find where name=${iface}]] = 0) do={ /interface wireguard add name=${iface} private-key=${q(secret)} }`,
      `/interface wireguard set [find where name=${iface}] private-key=${q(secret)} disabled=no comment=${label}`,
      `:if ([:len [/ip address find where interface=${iface}]] = 0) do={ /ip address add address=${q(`${t.assignedIp}/32`)} interface=${iface} }`,
      // "add" guardado solo corre la primera vez -- si la dirección quedó
      // deshabilitada por cualquier motivo (manual, o una corrida anterior
      // interrumpida), re-correr el script nunca la reactivaba: el handshake
      // de WireGuard sigue funcionando igual (no depende de esta dirección),
      // pero SIN ella el router no tiene de dónde originar/aceptar tráfico IP
      // real -- ping y cualquier conexión TCP fallan aunque el túnel se vea
      // "Conectado". El "set" la reafirma en cada corrida, igual que ya se
      // hace con la interfaz y el peer.
      `/ip address set [find where interface=${iface}] address=${q(`${t.assignedIp}/32`)} disabled=no`,
      `:if ([:len [/interface wireguard peers find where interface=${iface}]] = 0) do={ /interface wireguard peers add interface=${iface} public-key=${q(t.serverPublicKey!)} endpoint-address=${q(t.serverHost)} endpoint-port=${t.serverPort} allowed-address=${q(`${t.localIp}/32`)} persistent-keepalive=25s }`,
      `/interface wireguard peers set [find where interface=${iface}] public-key=${q(t.serverPublicKey!)} endpoint-address=${q(t.serverHost)} endpoint-port=${t.serverPort} allowed-address=${q(`${t.localIp}/32`)} persistent-keepalive=25s`,
      `:if ([:len [/ip route find where comment=${label}]] = 0) do={ /ip route add dst-address=${q(`${t.localIp}/32`)} gateway=${iface} comment=${label} }`,
    );
  }
  const service = management.transport === 'ROUTEROS_API' ? 'api' : management.https ? 'www-ssl' : 'www';
  // Preserve any service source restrictions, appending this hub only.
  for (const [name, port] of [[service, management.port], ['ssh', management.sshPort]] as [string, number][]) {
    lines.push(`:do {`, `  :local a [/ip service get ${name} address]`,
      '  :if ([:len $a] > 0) do={', '    :local present false', '    :local addresses ""',
      `    :foreach item in=$a do={ :set addresses ($addresses . [:tostr $item] . ","); :if (([:tostr $item] = ${q(t.localIp)}) || ([:tostr $item] = ${q(`${t.localIp}/32`)})) do={ :set present true } }`,
      `    :if ($present = false) do={`,
      `      :set addresses ($addresses . ${q(`${t.localIp}/32`)})`,
      // A parsed literal avoids RouterOS versions rejecting a computed typed address array.
      `      :local update [:parse (${q(`/ip service set ${name} address="`)} . $addresses . ${q('"')})]`,
      '      $update', '    }', '  }',
      `  /ip service set ${name} disabled=no port=${port}`, '}');
  }
  const ports = [...new Set([management.port, management.sshPort])].join(',');
  const fwLabel = q(`Sumtech VPN input ${t.id}`);
  // La regla ya existía: solo "add" (guardado por :if len==0) nunca la vuelve
  // a tocar, así que un cambio posterior de puerto (API/SSH) en Sumtech
  // quedaba sin aplicar en el firewall real -- el equipo seguía bloqueando el
  // puerto nuevo indefinidamente aunque el servicio y el túnel estuvieran
  // bien. El "set" en el else la mantiene sincronizada en cada corrida,
  // igual que ya se hace con los puertos de /ip service más abajo.
  lines.push(`:if ([:len [/ip firewall filter find where comment=${fwLabel}]] = 0) do={`,
    `  :if ([:len [/ip firewall filter find]] > 0) do={`,
    `    /ip firewall filter add chain=input action=accept in-interface=${iface} src-address=${q(`${t.localIp}/32`)} protocol=tcp dst-port=${q(ports)} comment=${fwLabel} place-before=0`,
    '  } else={', `    /ip firewall filter add chain=input action=accept in-interface=${iface} src-address=${q(`${t.localIp}/32`)} protocol=tcp dst-port=${q(ports)} comment=${fwLabel}`, '  }',
    '} else={',
    `  /ip firewall filter set [find where comment=${fwLabel}] in-interface=${iface} src-address=${q(`${t.localIp}/32`)} protocol=tcp dst-port=${q(ports)}`,
    '}',
    `:if ([:len [/ip firewall filter find where comment=${q(`Sumtech VPN forward ${t.id}`)}]] = 0) do={`,
    `  /ip firewall filter add chain=forward action=accept in-interface=${iface} src-address=${q(`${t.localIp}/32`)} connection-nat-state=dstnat comment=${q(`Sumtech VPN forward ${t.id}`)} place-before=0`,
    '} else={',
    `  /ip firewall filter set [find where comment=${q(`Sumtech VPN forward ${t.id}`)}] in-interface=${iface} src-address=${q(`${t.localIp}/32`)} connection-nat-state=dstnat`,
    '}');

  // Auto-recuperacion: si el equipo pierde contacto con el hub (cambio de WAN,
  // IP dinamica, etc.) sin esto el tunel puede quedar colgado indefinidamente
  // hasta que alguien reinicie la interfaz a mano.
  const watchLabel = q(`Sumtech VPN watchdog ${t.id}`);
  const ifaceKind = t.type === 'SSTP' ? 'sstp-client' : 'wireguard';
  const downScript = `/log warning "[Sumtech Watchdog] Tunel caido. Reiniciando ${t.interfaceName}..."; /interface ${ifaceKind} disable ${t.interfaceName}; :delay 2s; /interface ${ifaceKind} enable ${t.interfaceName}`;
  const upScript = `/log info "[Sumtech Watchdog] Tunel restablecido con el Hub."`;
  lines.push(
    `:if ([:len [/tool netwatch find where comment=${watchLabel}]] = 0) do={`,
    `  /tool netwatch add host=${q(t.localIp)} interval=30s timeout=3s comment=${watchLabel} down-script=${q(downScript)} up-script=${q(upScript)}`,
    '} else={',
    `  /tool netwatch set [find where comment=${watchLabel}] host=${q(t.localIp)} interval=30s timeout=3s down-script=${q(downScript)} up-script=${q(upScript)}`,
    '}',
  );

  // Bypass de balanceo Multi-WAN (mangle): garantiza que el trafico hacia el
  // servidor central nunca se desvie por PCC ni por un enlace secundario caido.
  const multiwanLabel = q(`Sumtech VPN multiwan ${t.id}`);
  lines.push(
    `:if ([:len [/ip firewall mangle find where comment=${multiwanLabel}]] = 0) do={`,
    '  :local firstMangleId ""',
    '  :foreach ruleId in=[/ip firewall mangle find where chain="output"] do={',
    '    :if ($firstMangleId = "") do={ :set firstMangleId $ruleId }',
    '  }',
    '  :if ($firstMangleId != "") do={',
    `    /ip firewall mangle add chain=output dst-address=${q(t.serverHost)} action=accept place-before=$firstMangleId comment=${multiwanLabel}`,
    '  } else={',
    `    /ip firewall mangle add chain=output dst-address=${q(t.serverHost)} action=accept comment=${multiwanLabel}`,
    '  }',
    '}',
  );

  lines.push(':put "Tunel configurado. Vuelve a Sumtech y pulsa Verificar."');
  return `${lines.join('\n')}\n`;
}
