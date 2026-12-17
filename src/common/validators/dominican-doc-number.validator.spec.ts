import { validate } from 'class-validator';
import { IsDominicanDocNumber } from './dominican-doc-number.validator';

class AnyDocDto {
  @IsDominicanDocNumber(undefined)
  rnc: string;

  constructor(rnc: string) {
    this.rnc = rnc;
  }
}

class TypedDocDto {
  docType: 'CEDULA' | 'RNC' | 'PASAPORTE';

  @IsDominicanDocNumber('docType')
  docNumber: string;

  constructor(docType: 'CEDULA' | 'RNC' | 'PASAPORTE', docNumber: string) {
    this.docType = docType;
    this.docNumber = docNumber;
  }
}

describe('IsDominicanDocNumber', () => {
  it('acepta un RNC de 9 dígitos sin tipo conocido (ej. Proveedores)', async () => {
    const errors = await validate(new AnyDocDto('131889902'));
    expect(errors).toHaveLength(0);
  });

  it('acepta una cédula de 11 dígitos sin tipo conocido', async () => {
    const errors = await validate(new AnyDocDto('00111111111'));
    expect(errors).toHaveLength(0);
  });

  it('tolera guiones y espacios al contar dígitos', async () => {
    const errors = await validate(new AnyDocDto('1-31-88990-2'));
    expect(errors).toHaveLength(0);
  });

  it('rechaza un número que no calza ni con RNC ni con cédula', async () => {
    const errors = await validate(new AnyDocDto('12345'));
    expect(errors.length).toBeGreaterThan(0);
  });

  it('exige exactamente 9 dígitos cuando docType=RNC', async () => {
    const tooShort = await validate(new TypedDocDto('RNC', '12345678'));
    expect(tooShort.length).toBeGreaterThan(0);

    const ok = await validate(new TypedDocDto('RNC', '123456789'));
    expect(ok).toHaveLength(0);
  });

  it('exige exactamente 11 dígitos cuando docType=CEDULA', async () => {
    const tooShort = await validate(new TypedDocDto('CEDULA', '1234567890'));
    expect(tooShort.length).toBeGreaterThan(0);

    const ok = await validate(new TypedDocDto('CEDULA', '00112345678'));
    expect(ok).toHaveLength(0);
  });

  it('no valida formato cuando docType=PASAPORTE', async () => {
    const errors = await validate(new TypedDocDto('PASAPORTE', 'AB1234567'));
    expect(errors).toHaveLength(0);
  });
});
