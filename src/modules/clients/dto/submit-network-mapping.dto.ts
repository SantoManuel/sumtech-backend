import { Type } from 'class-transformer';
import { IsArray, IsOptional, IsString, IsUUID, ValidateNested } from 'class-validator';

export class CreateNewNetworkNodeDto {
  @IsString()
  name: string;

  @IsUUID()
  zoneId: string;
}

export class NetworkMappingEntryDto {
  /** Clave devuelta por GET /clients/import/:batchId (buildNetworkNodeKey del backend). */
  @IsString()
  legacyNetworkNodeKey: string;

  @IsOptional()
  @IsUUID()
  nodeId?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CreateNewNetworkNodeDto)
  createNew?: CreateNewNetworkNodeDto;
}

export class SubmitNetworkMappingDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => NetworkMappingEntryDto)
  mappings: NetworkMappingEntryDto[];
}
