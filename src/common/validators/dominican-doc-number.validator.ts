import { registerDecorator, ValidationArguments, ValidationOptions } from 'class-validator';

function digitsOnly(value: string): string {
  return (value || '').replace(/[^0-9]/g, '');
}

function isValidRnc(value: string): boolean {
  return digitsOnly(value).length === 9;
}

function isValidCedula(value: string): boolean {
  return digitsOnly(value).length === 11;
}

/**
 * Valida un número de documento fiscal/identidad dominicano, tolerando
 * guiones y espacios (ej. "1-31-88990-2", "001-1234567-8"): RNC = 9 dígitos,
 * Cédula = 11. No valida dígito verificador (algoritmo módulo 11 de la
 * DGII) -- solo la longitud, para atajar basura evidente sin bloquear
 * documentos reales con formato no estandarizado dentro del sistema.
 *
 * `docTypeProperty` indica el nombre de OTRA propiedad del mismo DTO que
 * contiene 'CEDULA' | 'RNC' | 'PASAPORTE' (ej. en Clientes, donde el tipo de
 * documento es explícito). Pasar `undefined` cuando el campo puede ser
 * cualquiera de los dos indistintamente (ej. el RNC de Proveedores, que
 * también acepta cédula de persona física) -- Pasaporte nunca se valida por
 * formato, es alfanumérico libre según el país de origen.
 */
export function IsDominicanDocNumber(docTypeProperty: string | undefined, validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isDominicanDocNumber',
      target: object.constructor,
      propertyName,
      options: {
        message: 'Debe ser un RNC válido (9 dígitos) o una cédula válida (11 dígitos)',
        ...validationOptions,
      },
      validator: {
        validate(value: unknown, args: ValidationArguments) {
          if (typeof value !== 'string' || !value.trim()) return true; // @IsNotEmpty/@IsOptional ya cubren esto
          const docType = docTypeProperty ? (args.object as Record<string, unknown>)[docTypeProperty] : undefined;
          if (docType === 'PASAPORTE') return true;
          if (docType === 'CEDULA') return isValidCedula(value);
          if (docType === 'RNC') return isValidRnc(value);
          return isValidRnc(value) || isValidCedula(value);
        },
      },
    });
  };
}
