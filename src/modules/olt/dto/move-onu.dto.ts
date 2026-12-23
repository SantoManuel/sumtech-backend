import { IsString, IsNotEmpty, IsUUID } from 'class-validator';

/**
 * Reubicación física de una ONU ya autorizada hacia otro puerto PON -- de la
 * misma OLT o de una OLT distinta (Benchmark SmartOLT "Move ONU"). A
 * diferencia de `MigrateOnuDto` (reemplazo de hardware, mismo puerto, nuevo
 * serial), acá el equipo físico es el mismo: el serial no cambia, solo su
 * ubicación en la red óptica.
 */
export class MoveOnuDto {
  @IsUUID()
  targetOltId: string;

  @IsString()
  @IsNotEmpty({ message: 'La interfaz PON de destino es obligatoria' })
  targetPonInterface: string;
}
