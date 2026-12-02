CREATE TABLE IF NOT EXISTS platform.vpn_tunnels (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES platform.tenants(id),
 node_id uuid,
 name varchar(150) NOT NULL,
 type varchar(20) NOT NULL CHECK (type IN ('WIREGUARD','SSTP')),
 assigned_ip varchar(45) NOT NULL UNIQUE,
 local_ip varchar(45) NOT NULL,
 status varchar(30) NOT NULL DEFAULT 'PENDING',
 enabled boolean NOT NULL DEFAULT true,
 server_host varchar(255) NOT NULL,
 server_port integer NOT NULL,
 server_public_key text,
 public_key text,
 private_key_enc text,
 username varchar(80),
 password_enc text,
 interface_name varchar(30) NOT NULL,
 protected_reason text,
 last_error text,
 last_seen_at timestamptz,
 last_checked_at timestamptz,
 checks jsonb NOT NULL DEFAULT '{}',
 allowed_ports jsonb NOT NULL DEFAULT '[]',
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vpn_tunnels_tenant_node_idx ON platform.vpn_tunnels(tenant_id,node_id);
CREATE UNIQUE INDEX IF NOT EXISTS vpn_tunnels_enabled_node_type_idx ON platform.vpn_tunnels(tenant_id,node_id,type) WHERE enabled AND node_id IS NOT NULL;
