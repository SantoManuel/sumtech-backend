import {
  IsArray,
  ArrayMinSize,
  IsString,
  IsOptional,
  IsUUID,
  ValidateNested,
  MaxLength,
  Matches,
} from 'class-validator';
import { Type } from 'class-transformer';

export class CustomAcsDto {
  @IsString()
  @MaxLength(255)
  @Matches(/^https?:\/\/[^\s]+$/, {
    message: 'La URL del ACS debe comenzar con http:// o https:// y no contener espacios.',
  })
  acsUrl: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9_@.+,=!?%$*:/-]+$/, {
    message: 'El usuario del ACS contiene caracteres no permitidos.',
  })
  tr069AcsUsername?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9_@.+,=!?%$*:/-]+$/, {
    message: 'La contraseña del ACS contiene caracteres no permitidos.',
  })
  tr069AcsPassword?: string;
}

export class BatchTr069AcsDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Debe seleccionar al menos una ONU para migrar.' })
  @IsUUID('4', { each: true, message: 'Cada ID de ONU debe ser un UUID válido.' })
  onuIds: string[];

  @IsOptional()
  @IsUUID('4', { message: 'El ID de la red TR-069 debe ser un UUID válido.' })
  tr069NetworkId?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CustomAcsDto)
  customAcs?: CustomAcsDto;
}

/**
 * "Todas las que coinciden con este filtro" -- mismas condiciones que
 * OnuManagementService.findAll()/findAllIds() (oltId/status/search), para que
 * "seleccionar todo" en /dashboard/red resuelva EXACTAMENTE lo que el
 * operador ve en la tabla, sin importar cuántas páginas sean (bug real,
 * ver informe "Seleccionar todo, a medias", 2026-12-03).
 */
export class OnuAcsBatchFilterDto {
  @IsOptional()
  @IsUUID('4', { message: 'oltId debe ser un UUID válido.' })
  oltId?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  search?: string;
}

/**
 * DTO público de `POST /olt/onus/batch-tr069-acs`: acepta una selección
 * manual explícita (`onuIds`, selección curada por el operador entre
 * páginas) O un filtro a resolver server-side (`filter`, "seleccionar todas
 * las N que coinciden") -- nunca ambos. El servicio resuelve cualquiera de
 * los dos a una lista concreta de IDs ANTES de encolar el trabajo, que queda
 * fija en OnuAcsBatchEntity.onuIds (snapshot, no se vuelve a resolver el
 * filtro durante el procesamiento).
 */
export class CreateOnuAcsBatchDto {
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1, { message: 'onuIds no puede ser un arreglo vacío.' })
  @IsUUID('4', { each: true, message: 'Cada ID de ONU debe ser un UUID válido.' })
  onuIds?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => OnuAcsBatchFilterDto)
  filter?: OnuAcsBatchFilterDto;

  @IsOptional()
  @IsUUID('4', { message: 'El ID de la red TR-069 debe ser un UUID válido.' })
  tr069NetworkId?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CustomAcsDto)
  customAcs?: CustomAcsDto;
}

