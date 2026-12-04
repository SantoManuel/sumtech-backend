import { roundHalfUp } from './currency-rounding.util';

describe('roundHalfUp', () => {
  it('redondea hacia arriba un empate exacto en el tercer decimal (regla DGII: >=5 sube)', () => {
    expect(roundHalfUp(249.75 * 0.18)).toBe(44.96); // caso real: plan RD$999 prorrateado 7/28 días
  });

  it('corrige el bug clásico de toFixed(2) con 1.005', () => {
    expect(roundHalfUp(1.005)).toBe(1.01);
  });

  it('corrige el bug clásico de toFixed(2) con 2.675', () => {
    expect(roundHalfUp(2.675)).toBe(2.68);
  });

  it('sube en un empate exacto de 3 decimales (10.125)', () => {
    expect(roundHalfUp(10.125)).toBe(10.13);
  });

  it('no sube si el tercer decimal es menor que 5 (10.124)', () => {
    expect(roundHalfUp(10.124)).toBe(10.12);
  });

  it('deja intactos los valores que ya tienen 2 decimales exactos', () => {
    expect(roundHalfUp(179.82)).toBe(179.82);
    expect(roundHalfUp(0)).toBe(0);
  });
});
