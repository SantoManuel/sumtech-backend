import { buildVpnScript, rosQuote } from './vpn-script';
import { VpnTunnelEntity } from '../../platform/entities/vpn-tunnel.entity';

const tunnel = { id: '11111111-1111-4111-8111-111111111111', type: 'SSTP', interfaceName: 'st-11111111',
  serverHost: '66.94.107.219', serverPort: 4443, assignedIp: '10.253.0.9', localIp: '10.253.0.1', username: 'st-user' } as VpnTunnelEntity;
const management = { transport: 'ROUTEROS_API', port: 18728, https: false, sshPort: 2222 };
describe('VPN script', () => {
  it('escapes RouterOS interpolation and quotes, including certificate newlines', () => {
    expect(rosQuote('a"$x\\\nb')).toBe('"a\\"\\$x\\\\\\nb"');
  });
  it('installs CA from console and validates SSTP server without default route', () => {
    const script = buildVpnScript(tunnel, 'unique-password', management, { pem: 'PEM\nDATA', commonName: 'Sumtech CA' });
    expect(script).toContain('contents="PEM\\nDATA"');
    expect(script).toContain('verify-server-certificate=yes');
    expect(script).toContain('verify-server-address-from-certificate=yes');
    expect(script).toContain('add-default-route=no');
    expect(script).toContain('port=4443');
    expect(script).toContain('/ip service set api disabled=no port=18728');
    expect(script).toContain('/ip service set ssh disabled=no port=2222');
    expect(script).not.toMatch(/no onu|\/ip route remove|wg-sumtech|\breset-configuration\b/);
  });
  it('does not silently generate SSTP with certificate checks disabled', () => {
    expect(() => buildVpnScript(tunnel, 'secret', management)).toThrow('certificado');
  });
  it('uses dedicated interface and guards all WireGuard creations for retries', () => {
    const script = buildVpnScript({ ...tunnel, type: 'WIREGUARD', publicKey: 'public', serverPublicKey: 'server', serverPort: 51820 } as VpnTunnelEntity, 'private', management);
    expect(script).toContain('endpoint-port=51820');
    expect(script).toContain('allowed-address="10.253.0.1/32"');
    expect(script).toContain('persistent-keepalive=25s');
    expect(script.match(/:if \(\[:len/g)!.length).toBeGreaterThanOrEqual(4);
    expect(script).not.toContain('0.0.0.0/0');
  });
  it('includes allowed-address on the peer add itself, not only the follow-up set', () => {
    // Otherwise RouterOS's interactive console prompts for the missing mandatory
    // field, and the next pasted script line gets consumed as that prompt's answer.
    const script = buildVpnScript({ ...tunnel, type: 'WIREGUARD', publicKey: 'public', serverPublicKey: 'server', serverPort: 51820 } as VpnTunnelEntity, 'private', management);
    const addLine = script.split('\n').find((l) => l.includes('/interface wireguard peers add'))!;
    expect(addLine).toContain('allowed-address="10.253.0.1/32"');
    expect(addLine).toContain('endpoint-address="66.94.107.219"');
    expect(addLine).toContain('persistent-keepalive=25s');
  });
  it('installs a netwatch watchdog that restarts the wireguard interface on drop', () => {
    const script = buildVpnScript({ ...tunnel, type: 'WIREGUARD', publicKey: 'public', serverPublicKey: 'server', serverPort: 51820 } as VpnTunnelEntity, 'private', management);
    expect(script).toContain('/tool netwatch add host="10.253.0.1" interval=30s timeout=3s');
    expect(script).toContain('/interface wireguard disable st-11111111; :delay 2s; /interface wireguard enable st-11111111');
  });
  it('installs a netwatch watchdog that restarts the sstp-client interface on drop', () => {
    const script = buildVpnScript(tunnel, 'unique-password', management, { pem: 'PEM\nDATA', commonName: 'Sumtech CA' });
    expect(script).toContain('/interface sstp-client disable st-11111111; :delay 2s; /interface sstp-client enable st-11111111');
  });
  it('includes user/password on the sstp-client add itself, not only the follow-up set', () => {
    // Otherwise RouterOS's interactive console prompts for the missing mandatory
    // field, and the next pasted script line (the whole follow-up set command)
    // gets consumed as that prompt's answer, leaving the interface disabled with
    // garbage credentials and no error shown.
    const script = buildVpnScript(tunnel, 'unique-password', management, { pem: 'PEM\nDATA', commonName: 'Sumtech CA' });
    const addLine = script.split('\n').find((l) => l.includes('/interface sstp-client add'))!;
    expect(addLine).toContain('user="st-user"');
    expect(addLine).toContain('password="unique-password"');
    expect(addLine).toContain('port=4443');
  });
  it('re-enables the interface\'s /ip address on every run, not just on first creation', () => {
    // Otherwise, if the address entry ever ends up disabled (manual toggle,
    // an interrupted earlier run), re-running the script never flips it back
    // on: the WireGuard handshake keeps working (it doesn't depend on this
    // address), but the router has no local IP to originate/accept real IP
    // traffic from -- ping and any TCP connection fail even though the
    // tunnel shows "Conectado".
    const script = buildVpnScript({ ...tunnel, type: 'WIREGUARD', publicKey: 'public', serverPublicKey: 'server', serverPort: 51820 } as VpnTunnelEntity, 'private', management);
    expect(script).toContain('/ip address set [find where interface="st-11111111"] address="10.253.0.9/32" disabled=no');
  });
  it('refreshes the input/forward firewall rules' + ' via "set" when they already exist, not just "add" guarded by :if len==0', () => {
    // Otherwise, changing the node's api/ssh port in Sumtech and re-running
    // the script never actually updates the real firewall on the router --
    // the existing rule's dst-port stays frozen at whatever it was the first
    // time, silently blocking the new port forever.
    const script = buildVpnScript({ ...tunnel, type: 'WIREGUARD', publicKey: 'public', serverPublicKey: 'server', serverPort: 51820 } as VpnTunnelEntity, 'private', management);
    expect(script).toContain('/ip firewall filter set [find where comment="Sumtech VPN input 11111111-1111-4111-8111-111111111111"] in-interface="st-11111111" src-address="10.253.0.1/32" protocol=tcp dst-port="18728,2222"');
    expect(script).toContain('/ip firewall filter set [find where comment="Sumtech VPN forward 11111111-1111-4111-8111-111111111111"] in-interface="st-11111111" src-address="10.253.0.1/32" connection-nat-state=dstnat');
  });
  it('bypasses multi-WAN load-balancing for traffic to the hub', () => {
    const script = buildVpnScript(tunnel, 'unique-password', management, { pem: 'PEM\nDATA', commonName: 'Sumtech CA' });
    expect(script).toContain('/ip firewall mangle add chain=output dst-address="66.94.107.219" action=accept');
    expect(script).toContain('place-before=$firstMangleId');
  });
});
