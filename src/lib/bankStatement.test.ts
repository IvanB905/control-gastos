import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { parseBankSpreadsheet, parsePdfItems, type PdfItem } from './bankStatement';
import { findLikelyDuplicates } from './duplicateMovements';

// Fictitious data that follows the layout of Bancolombia statements.
const workbook = (sheets: Record<string, unknown[][]>) => {
  const book = XLSX.utils.book_new();
  Object.entries(sheets).forEach(([name, rows]) => XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name));
  return XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
};
const brief = (rows: { fecha: string; tipo: string; flujo: string; monto: number; moneda: string }[]) =>
  rows.map((row) => [row.fecha, row.tipo, row.flujo, row.monto, row.moneda]);

const savingsHeader = (from: string, to: string) => [
  ['Información Cliente:'], ['CLIENTE', 'DIRECCIÓN', 'CIUDAD'], ['PERSONA DE PRUEBA', 'Calle 1', 'CIUDAD'],
  ['Información General:'], ['DESDE', 'HASTA', 'TIPO CUENTA', 'NRO CUENTA', 'SUCURSAL'],
  [from, to, 'CUENTA DE AHORROS', '00000001234', 'SUCURSAL'],
];
const savingsTable = [['Movimientos:'], ['FECHA', 'DESCRIPCIÓN', 'SUCURSAL', 'DCTO.', 'VALOR', 'SALDO']];

const savingsStatement = () => workbook({
  Extracto: [
    ...savingsHeader('2026/11/30', '2027/02/28'),
    ['Resumen:'], ['SALDO ANTERIOR', 'TOTAL ABONOS'], ['1,000.00', '.35'],
    ...savingsTable,
    ['31/12', 'ABONO INTERESES AHORROS', '', '', '.35', '1,000.35'],
    ['2/01', 'COMPRA EN  TIENDA D1', '', '', '-12,500.50', '900.00'],
    // Every page repeats the client block and the table header.
    ...savingsHeader('2026/11/30', '2027/02/28'), ...savingsTable,
    ['3/01', 'COBRO INTERESES', '', '', '-1,000.00', '900.00'],
    ['4/01', 'PAGO DE NOMI EMPRESA', '', '', '2,000,000.00', '900.00'],
    ['', 'FIN ESTADO DE CUENTA'],
  ],
});

const cardSheet = (currency: string, rows: unknown[][]) => [
  ['Información Cliente:'], ['Cliente', '', 'Dirección'], ['PERSONA DE PRUEBA', '', 'Calle 1'],
  ['Información de la Tarjeta', '************9876'], ['Moneda: ', currency],
  ['Movimientos durante el periodo'],
  ['Número de autorización', 'Fecha', 'Movimientos', 'Valor Movimiento', 'Número de cuotas', 'Valor cuota/abono'],
  ...rows,
];

describe('extracto de ahorros en Excel', () => {
  it('deduce el año del periodo y omite los encabezados repetidos', async () => {
    const result = await parseBankSpreadsheet(savingsStatement(), 'extracto.xlsx');
    expect(result.errors).toEqual([]);
    expect(brief(result.rows)).toEqual([
      ['2026-12-31', 'ingreso', 'entrada', 0.35, 'COP'],
      ['2027-01-02', 'gasto', 'salida', 12500.5, 'COP'],
      ['2027-01-03', 'gasto', 'salida', 1000, 'COP'],
      ['2027-01-04', 'ingreso', 'entrada', 2000000, 'COP'],
    ]);
    expect(result.rows[0].sourceAccount).toBe('Ahorros Bancolombia 1234');
  });

  it('informa las fechas sin año cuando no hay periodo', async () => {
    const result = await parseBankSpreadsheet(workbook({ Hoja: [['Fecha', 'Descripción', 'Valor'], ['2/01', 'COMPRA', '-10']] }), 'x.xlsx');
    expect(result.rows).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
  });

  it('sigue leyendo el listado de movimientos con fecha completa', async () => {
    const result = await parseBankSpreadsheet(workbook({ Hoja: [['Fecha', 'Descripción', 'Valor'], ['2026-11-01', 'COMPRA', -10]] }), 'x.xlsx');
    expect(result.rows[0].sourceAccount).toBe('Bancolombia Nómina');
    expect(brief(result.rows)).toEqual([['2026-11-01', 'gasto', 'salida', 10, 'COP']]);
  });
});

const expectedCard = [
  ['2026-09-30', 'gasto', 'salida', 9500, 'COP'],
  ['2026-09-16', 'transferencia', 'entrada', 150000.25, 'COP'],
  ['2026-09-04', 'gasto', 'salida', 1200000, 'COP'],
];

describe('extracto de Mastercard', () => {
  it('lee compras como gasto, abonos como entrada y respeta la moneda (Excel)', async () => {
    const result = await parseBankSpreadsheet(workbook({
      DOLARES: cardSheet('DOLARES', [['T00001', '04/09/2026', 'TIENDA WEB', '7,25', '1/36', '0,20'], ['', '', 'VR MONEDA ORIG 6.0 NLD']]),
      PESOS: cardSheet('PESOS', [
        ['000001', '30/09/2026', 'CUOTA DE MANEJO', '9.500,00', '', '9.500,00'],
        ['C00001', '16/09/2026', 'ABONO DEBITO AUTOMATICO', '-150.000,25', '', '-150.000,25'],
        ['T00002', '04/09/2026', 'MERCADO PAGO', '1.200.000,00', '1/3', '400.000,00'],
        ['Movimientos antes del periodo'],
        ['Número de autorización', 'Fecha', 'Movimientos', 'Valor Movimiento'],
        ['T00003', '01/08/2026', 'MERCADO PAGO', '300.000,00'],
      ]),
    }), 'extracto.xlsx');
    expect(result.errors).toEqual([]);
    expect(brief(result.rows)).toEqual([['2026-09-04', 'gasto', 'salida', 7.25, 'USD'], ...expectedCard]);
    expect(new Set(result.rows.map((row) => row.sourceAccount))).toEqual(new Set(['Mastercard Bancolombia 9876']));
    expect(result.rows.at(-1)?.categoriaSugerida).toBe('Otros gastos');
    expect(result.notices).toHaveLength(1);
  });

  it('lee el mismo contenido desde el PDF', () => {
    const line = (y: number, ...cells: [number, string][]): PdfItem[] => cells.map(([x, text]) => ({ page: 1, x, y, text }));
    const result = parsePdfItems([
      ...line(760, [485, 'Tarjeta: ************9876'], [485, 'Tarjeta: ************9876']),
      ...line(741, [180, 'ESTADO DE CUENTA EN:'], [266, 'PESOS']),
      ...line(587, [30, 'Nuevos movimientos entre 30 ago hasta 30 sep']),
      ...line(536, [40, '000001'], [86, '30/09/2026'], [156, 'CUOTA DE MANEJO'], [267, '$ 9.500,00'], [374, '$ 9.500,00']),
      ...line(511, [40, 'C00001'], [86, '16/09/2026'], [140, 'ABONO DEBITO AUTOMATICO'], [262, '$ -150.000,25']),
      ...line(486, [40, 'T00002'], [86, '04/09/2026'], [160, 'MERCADO PAGO'], [264, '$ 1.200.000,00'], [332, '1/3']),
      ...line(447, [30, 'Movimientos antes de 30 ago']),
      ...line(396, [40, 'T00003'], [86, '01/08/2026'], [160, 'MERCADO PAGO'], [264, '$ 300.000,00']),
    ]);
    expect(result.errors).toEqual([]);
    expect(brief(result.rows)).toEqual(expectedCard);
    expect(result.notices).toHaveLength(1);
  });
});

describe('extracto de ahorros en PDF', () => {
  it('incluye montos menores a un peso y comparte huella con el Excel', async () => {
    const line = (y: number, ...cells: [number, string][]): PdfItem[] => cells.map(([x, text]) => ({ page: 1, x, y, text }));
    const pdf = parsePdfItems([
      ...line(699, [332, 'DESDE: 2026/11/30'], [450, 'HASTA:'], [490, '2027/02/28']),
      ...line(665, [332, 'NÚMERO'], [400, '00000001234']),
      ...line(400, [35, '31/12'], [79, 'ABONO INTERESES'], [156, 'AHORROS'], [487, '.35'], [554, '1,000.35']),
      ...line(390, [35, '2/01'], [79, 'COMPRA EN'], [140, 'TIENDA D1'], [470, '-12,500.50'], [554, '900.00']),
    ]);
    const excel = await parseBankSpreadsheet(savingsStatement(), 'extracto.xlsx');
    expect(pdf.errors).toEqual([]);
    expect(pdf.rows.map((row) => row.fingerprint)).toEqual(excel.rows.slice(0, 2).map((row) => row.fingerprint));
  });
});

describe('movimientos ya registrados por otra vía', () => {
  const importRow = (fecha: string, monto: number, tipo: string, flujo: string) => ({ fecha, monto, tipo, flujo }) as any;
  const movement = (cuenta_id: string, fecha: string, monto: number, tipo: string, notas = '') => ({ cuenta_id, fecha, monto, tipo, notas, estado: 'completado' }) as any;
  const accounts = [{ id: 'banco', tipo: 'banco' }, { id: 'tarjeta', tipo: 'tarjeta_credito' }] as any;

  it('cada movimiento existente cubre una sola fila', () => {
    const rows = [importRow('2026-09-01', 100, 'gasto', 'salida'), importRow('2026-09-01', 100, 'gasto', 'salida'), importRow('2026-09-01', 100, 'ingreso', 'entrada')];
    const found = findLikelyDuplicates(rows, () => 'banco', [movement('banco', '2026-09-01', 100, 'gasto')], accounts);
    expect([...found]).toEqual([rows[0]]);
  });

  it('reconoce el pago de la tarjeta registrado desde el banco unos días antes', () => {
    const payment = importRow('2026-09-16', 500, 'transferencia', 'entrada');
    const purchase = importRow('2026-09-16', 500, 'gasto', 'salida');
    const movements = [movement('banco', '2026-09-14', 500, 'transferencia', '[flujo:salida][destino:tarjeta]')];
    expect([...findLikelyDuplicates([payment, purchase], () => 'tarjeta', movements, accounts)]).toEqual([payment]);
  });

  it('no confunde cuentas distintas ni movimientos pendientes', () => {
    const rows = [importRow('2026-09-01', 100, 'gasto', 'salida')];
    const movements = [movement('tarjeta', '2026-09-01', 100, 'gasto'), { ...movement('banco', '2026-09-01', 100, 'gasto'), estado: 'pendiente' }];
    expect(findLikelyDuplicates(rows, () => 'banco', movements, accounts).size).toBe(0);
  });
});
