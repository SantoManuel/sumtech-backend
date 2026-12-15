import { IsBoolean, IsOptional, IsString, IsUUID, MaxLength, Matches } from 'class-validator';

export class Tr069OperationDto {
  @IsUUID() tr069NetworkId: string;
  @IsOptional() @IsString() @MaxLength(128) @Matches(/^[A-Za-z0-9_@.+,=!?%$*:/-]+$/) tr069AcsUsername?: string;
  @IsOptional() @IsString() @MaxLength(128) @Matches(/^[A-Za-z0-9_@.+,=!?%$*:/-]+$/) tr069AcsPassword?: string;
  /**
   * Confirmación explícita del operador (ver ApplyTr069ProfileModal): permite
   * reasignar un puerto LAN YA ocupado por Internet a la VLAN de gestión
   * cuando no queda ninguno libre -- solo lo usa HiosoDriver
   * (planManagementVlanPort), el resto de los fabricantes lo ignora.
   */
  @IsOptional() @IsBoolean() allowTr069PortReassignment?: boolean;
}
