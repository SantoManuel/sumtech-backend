import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';

export type VpnTunnelType = 'WIREGUARD' | 'SSTP';
export type VpnTunnelStatus = 'PENDING' | 'READY' | 'CONNECTED' | 'DISCONNECTED' | 'ERROR' | 'DISABLED';

/** Global addresses; every operation must also constrain tenantId. Secrets never leave list/detail DTOs. */
@Entity({ schema: 'platform', name: 'vpn_tunnels' })
@Index(['tenantId', 'nodeId'])
export class VpnTunnelEntity {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'tenant_id', type: 'uuid' }) tenantId: string;
  @Column({ name: 'node_id', type: 'uuid', nullable: true }) nodeId: string | null;
  @Column({ length: 150 }) name: string;
  @Column({ length: 20 }) type: VpnTunnelType;
  @Column({ name: 'assigned_ip', length: 45, unique: true }) assignedIp: string;
  @Column({ name: 'local_ip', length: 45 }) localIp: string;
  @Column({ length: 30, default: 'PENDING' }) status: VpnTunnelStatus;
  @Column({ default: true }) enabled: boolean;
  @Column({ name: 'server_host', length: 255 }) serverHost: string;
  @Column({ name: 'server_port', type: 'int' }) serverPort: number;
  @Column({ name: 'server_public_key', type: 'text', nullable: true }) serverPublicKey: string | null;
  @Column({ name: 'public_key', type: 'text', nullable: true }) publicKey: string | null;
  @Column({ name: 'private_key_enc', type: 'text', nullable: true, select: false }) privateKeyEnc: string | null;
  @Column({ type: 'varchar', length: 80, nullable: true }) username: string | null;
  @Column({ name: 'password_enc', type: 'text', nullable: true, select: false }) passwordEnc: string | null;
  @Column({ name: 'interface_name', length: 30 }) interfaceName: string;
  @Column({ name: 'protected_reason', type: 'text', nullable: true }) protectedReason: string | null;
  @Column({ name: 'last_error', type: 'text', nullable: true }) lastError: string | null;
  @Column({ name: 'last_seen_at', type: 'timestamptz', nullable: true }) lastSeenAt: Date | null;
  @Column({ name: 'last_checked_at', type: 'timestamptz', nullable: true }) lastCheckedAt: Date | null;
  @Column({ type: 'jsonb', default: () => "'{}'" }) checks: Record<string, unknown>;
  @Column({ name: 'allowed_ports', type: 'jsonb', default: () => "'[]'" }) allowedPorts: number[];
  /** CIDRs extra permitidos al peer WireGuard (gestión de OLT, portal de suspensión, etc.), además de assignedIp/32. Null = solo assignedIp/32. */
  @Column({ name: 'allowed_ips', type: 'text', nullable: true }) allowedIps: string | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt: Date;
}
