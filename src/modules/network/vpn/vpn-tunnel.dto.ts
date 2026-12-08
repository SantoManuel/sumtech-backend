import { IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

export class CreateVpnTunnelDto {
  @IsString() @IsNotEmpty() @MaxLength(150) name: string;
  @IsIn(['WIREGUARD', 'SSTP']) type: 'WIREGUARD' | 'SSTP';
  @IsOptional() @IsUUID() nodeId?: string;
  @IsOptional() @IsString() @MaxLength(100) apiUser?: string;
  @IsOptional() @IsString() @MaxLength(200) apiPassword?: string;
  @IsOptional() @IsIn(['REST', 'ROUTEROS_API']) transportType?: 'REST' | 'ROUTEROS_API';
  @IsOptional() @IsInt() @Min(1) @Max(65535) apiPort?: number;
  @IsOptional() @IsBoolean() useHttps?: boolean;
}
export class VpnEnabledDto { @IsBoolean() enabled: boolean; }
export class Tr069BridgeDto { @IsOptional() @IsUUID() nodeVlanId?: string; }
