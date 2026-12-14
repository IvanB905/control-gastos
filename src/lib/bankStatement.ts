import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { fingerprintImport, parseBankCsv, type ImportRow, type ParsedImport } from './bankCsv';
import type { TipoMoneda } from '../types';

type CellValue = string | number | Date | null | undefined;

function normalizeHeader(value: CellValue): string {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es-CO').trim();
}

function parseExcelDate(value: CellValue, XLSX: typeof import('xlsx')): string | null {
  let date: Date;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'number') {
    const parsed = XLSX.SSF.parse_date_code(value);
    if (!parsed) return null;
    date = new Date(parsed.y, parsed.m - 1, parsed.d);
  } else {
    const text = String(value ?? '').trim();
    const iso = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if (iso) {
      date = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
      if (date.getFullYear() !== Number(iso[1]) || date.getMonth() !== Number(iso[2]) - 1 || date.getDate() !== Number(iso[3])) return null;
      return `${iso[1]}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    }
    const match = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
    if (!match) return null;
    let year = Number(match[3]);
    if (year < 100) year += year < 70 ? 2000 : 1900;
    date = new Date(year, Number(match[2]) - 1, Number(match[1]));
  }
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseAmount(value: CellValue): number {
  if (typeof value === 'number') return value;
  let cleaned = String(value ?? '').replace(/[$\s]/g, '');
  const comma = cleaned.lastIndexOf(',');
  const period = cleaned.lastIndexOf('.');
  if (comma >= 0 && period >= 0) {
    cleaned = comma > period ? cleaned.replace(/\./g, '').replace(',', '.') : cleaned.replace(/,/g, '');
  } else if (comma >= 0) {
    cleaned = /,\d{3}$/.test(cleaned) ? cleaned.replace(/,/g, '') : cleaned.replace(',', '.');
  } else if (/\.\d{3}$/.test(cleaned)) {
    cleaned = cleaned.replace(/\./g, '');
  }
  return Number(cleaned);
}

function expenseCategory(text: string): string {
  if (text.includes('partners telecom') || text.includes('une epm')) return 'Telefonía y servicios';
  if (text.includes('interes') || /\bmanejo\b|\bcomision|\b4x1000\b|\bgmf\b/.test(text)) return 'Comisiones bancarias';
  if (text.includes('compra intl') || text.includes('google') || text.includes('apple') || text.includes('opencode')) return 'Servicios digitales';
  if (text.includes('eds ') || text.includes('combustible')) return 'Combustible';
  // Mercado Pago is a payment gateway, not a grocery store.
  if (text.includes('mercado pago')) return 'Otros gastos';
  if (text.includes('mercado') || text.includes('autoservic') || text.includes('tienda d1') || text.includes('dollarcity') || text.includes('rappi') || text.includes('el original')) return 'Mercado';
  return 'Otros gastos';
}

type Classification = Pick<ImportRow, 'tipo' | 'categoriaSugerida' | 'flujo'>;

function classify(description: string, signedAmount: number): Classification {
  const text = normalizeHeader(description);
  const flujo = signedAmount < 0 ? 'salida' : 'entrada';
  if (text.includes('partners telecom') || text.includes('une epm')) {
    return { tipo: 'gasto', categoriaSugerida: expenseCategory(text), flujo: 'salida' };
  }
  if (/\b(transf|transferencias?|retiros?)\b/.test(text) || text.includes('pago suc virt tc master') || text.includes('pago autom tc master')) {
    return { tipo: 'transferencia', categoriaSugerida: 'Transferencia', flujo };
  }
  if (signedAmount > 0) {
    const payroll = text.includes('nomi') || text.includes('nomina') || text.includes('salario');
    return { tipo: 'ingreso', categoriaSugerida: payroll ? 'Salario' : 'Rendimientos / Inversiones', flujo };
  }
  return { tipo: 'gasto', categoriaSugerida: expenseCategory(text), flujo };
}

// signedAmount is the effect on the card balance: purchases are negative.
function classifyCard(description: string, signedAmount: number): Classification {
  const text = normalizeHeader(description);
  if (signedAmount < 0) return { tipo: 'gasto', categoriaSugerida: expenseCategory(text), flujo: 'salida' };
  if (/^(abono|pago)\b/.test(text)) return { tipo: 'transferencia', categoriaSugerida: 'Transferencia', flujo: 'entrada' };
  return { tipo: 'ingreso', categoriaSugerida: 'Devolución', flujo: 'entrada' };
}

interface RowSource { account: string; currency: TipoMoneda; isCard: boolean }

function createRowCollector() {
  const rows: ImportRow[] = [];
  const occurrences = new Map<string, number>();
  return {
    rows,
    add(source: RowSource, date: string, description: string, signedAmount: number, reference: string) {
      const classification = (source.isCard ? classifyCard : classify)(description, signedAmount);
      const amount = Math.abs(signedAmount);
      const key = fingerprintImport([date, source.account, classification.tipo, description, amount.toFixed(2), source.currency]);
      const occurrence = (occurrences.get(key) || 0) + 1;
      occurrences.set(key, occurrence);
      rows.push({
        sourceAccount: source.account,
        fecha: date,
        descripcion: description,
        monto: amount,
        moneda: source.currency,
        notas: reference ? `Referencia bancaria: ${reference}` : '',
        fingerprint: `${key}-${occurrence}`,
        ...classification,
      });
    },
  };
}

const savingsAccountName = (accountNumber: string) => `Ahorros Bancolombia ${accountNumber.slice(-4)}`;
const cardAccountName = (lastDigits: string) => `Mastercard Bancolombia ${lastDigits}`.trim();
const previousPeriodNotice = (count: number) =>
  `${count} compra(s) a cuotas de periodos anteriores no se importan: solo se repiten en el extracto mientras tengan cuotas.`;

interface StatementPeriod { from: string; to: string }

// Savings statements print dates as day/month; the year comes from the period.
function resolveDayMonth(text: string, period: StatementPeriod | null): string | null {
  const match = text.trim().match(/^(\d{1,2})\/(\d{1,2})$/);
  if (!match || !period) return null;
  const [day, month] = [Number(match[1]), Number(match[2])];
  for (let year = Number(period.to.slice(0, 4)); year >= Number(period.from.slice(0, 4)); year -= 1) {
    const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (date < period.from || date > period.to) continue;
    const parsed = new Date(year, month - 1, day);
    return parsed.getMonth() === month - 1 && parsed.getDate() === day ? date : null;
  }
  return null;
}

const bankHeaders = {
  fecha: ['fecha', 'date'],
  descripcion: ['descripcion', 'description', 'movimiento', 'movimientos', 'concepto'],
  valor: ['valor', 'monto', 'amount', 'valor del movimiento', 'valor movimiento'],
  referencia: ['referencia', 'referencia 1', 'documento', 'numero de autorizacion'],
};

export async function parseBankSpreadsheet(buffer: ArrayBuffer, filename: string): Promise<ParsedImport> {
  const XLSX = await import('xlsx');
  if (/\.xls$/i.test(filename) && !/\.xlsx$/i.test(filename)) {
    const codepages = await import('xlsx/dist/cpexcel.full.mjs');
    XLSX.set_cptable(codepages);
  }
  const workbook = XLSX.read(buffer, { type: 'array', cellDates: false, raw: true });
  if (workbook.SheetNames.length > 20) return { rows: [], errors: ['El archivo supera el límite de 20 hojas.'] };
  const errors: string[] = [];
  const collector = createRowCollector();
  let foundTable = false;
  let previousPeriodRows = 0;

  workbook.SheetNames.forEach((sheetName) => {
    const sheet = workbook.Sheets[sheetName];
    const values = XLSX.utils.sheet_to_json<CellValue[]>(sheet, { header: 1, raw: true, defval: null, blankrows: false });
    if (values.length > 20_000) {
      errors.push(`${sheetName}: la hoja supera el límite de 20.000 filas.`);
      return;
    }

    const isCard = filename.toLocaleLowerCase('es-CO').includes('mastercard')
      || values.some((row) => normalizeHeader(row[0]).startsWith('informacion de la tarjeta'));
    const source: RowSource = { account: isCard ? 'Bancolombia Mastercard' : 'Bancolombia Nómina', currency: 'COP', isCard };
    let period: StatementPeriod | null = null;
    let isPreviousPeriod = false;
    // Statements repeat the client block and the table header on every page.
    let columns: { date: number; description: number; amount: number; reference: number } | null = null;

    values.forEach((row, index) => {
      const headers = row.map(normalizeHeader);
      const first = headers[0] ?? '';
      const column = (aliases: string[]) => headers.findIndex((header) => aliases.includes(header));

      if (headers[0] === 'desde' && headers[1] === 'hasta') {
        const details = values[index + 1] || [];
        const from = parseExcelDate(details[0], XLSX);
        const to = parseExcelDate(details[1], XLSX);
        if (from && to) period = { from, to };
        const accountNumber = String(details[headers.indexOf('nro cuenta')] ?? '').replace(/\D/g, '');
        if (accountNumber.length >= 4) source.account = savingsAccountName(accountNumber);
        columns = null;
        return;
      }
      if (first.startsWith('informacion de la tarjeta')) {
        const lastDigits = String(row[1] ?? '').match(/(\d{4})\s*$/)?.[1];
        if (lastDigits) source.account = cardAccountName(lastDigits);
      }
      if (isCard && first.startsWith('moneda')) source.currency = headers[1]?.startsWith('dolar') ? 'USD' : 'COP';
      if (/^(informacion |resumen|movimientos)/.test(first) && !headers.slice(1).some(Boolean)) {
        if (first.startsWith('movimientos')) isPreviousPeriod = first.startsWith('movimientos antes');
        columns = null;
        return;
      }

      const date = column(bankHeaders.fecha);
      const description = column(bankHeaders.descripcion);
      const amount = column(bankHeaders.valor);
      if (date >= 0 && description >= 0 && amount >= 0) {
        columns = { date, description, amount, reference: column(bankHeaders.referencia) };
        foundTable = true;
        return;
      }
      if (!columns) return;

      const dateText = String(row[columns.date] ?? '').trim();
      const amountText = String(row[columns.amount] ?? '').trim();
      // Notes such as the original currency or the end-of-statement mark.
      if (!dateText && !amountText) return;
      const rowDate = parseExcelDate(row[columns.date], XLSX) || resolveDayMonth(dateText, period);
      const rowDescription = String(row[columns.description] ?? '').trim();
      const rowAmount = parseAmount(row[columns.amount]);
      if (!rowDate || !rowDescription || !amountText || !Number.isFinite(rowAmount) || rowAmount === 0) {
        errors.push(`${sheetName}, fila ${index + 1}: no se pudo reconocer fecha, descripción o valor.`);
        return;
      }
      if (isPreviousPeriod) {
        previousPeriodRows += 1;
        return;
      }
      const reference = columns.reference >= 0 ? String(row[columns.reference] ?? '').trim() : '';
      // Same spacing as the PDF, so both formats of a statement share fingerprints.
      const finalDescription = period ? rowDescription.replace(/\s+/g, ' ') : rowDescription;
      collector.add(source, rowDate, finalDescription, isCard ? -rowAmount : rowAmount, reference);
    });
  });

  if (!foundTable) return { rows: [], errors: ['No encontré una tabla con columnas Fecha, Descripción y Valor. Descarga el detalle de movimientos de Bancolombia en Excel.'] };
  if (!collector.rows.length && !errors.length && !previousPeriodRows) errors.push('El archivo no contiene movimientos para importar.');
  return { rows: collector.rows, errors, notices: previousPeriodRows ? [previousPeriodNotice(previousPeriodRows)] : [] };
}

interface PdfTextItem {
  str: string;
  transform: number[];
}

export interface PdfItem { page: number; x: number; y: number; text: string }

function groupPdfRows(items: PdfItem[]) {
  const groups: Array<{ page: number; y: number; items: PdfItem[] }> = [];
  items.forEach((item) => {
    let group = groups.find((entry) => entry.page === item.page && Math.abs(entry.y - item.y) < 1.4);
    if (!group) {
      group = { page: item.page, y: item.y, items: [] };
      groups.push(group);
    }
    group.items.push(item);
  });
  groups.forEach((group) => group.items.sort((a, b) => a.x - b.x));
  return groups.sort((a, b) => a.page - b.page || b.y - a.y);
}

const rowText = (items: PdfItem[]) => items.map((item) => item.text).join(' ').replace(/\s+/g, ' ').trim();

function parseCardPdf(groups: ReturnType<typeof groupPdfRows>): ParsedImport {
  const collector = createRowCollector();
  const errors: string[] = [];
  const source: RowSource = { account: 'Bancolombia Mastercard', currency: 'COP', isCard: true };
  let isPreviousPeriod = false;
  let previousPeriodRows = 0;

  groups.forEach((group) => {
    const text = rowText(group.items);
    const normalized = normalizeHeader(text);
    const lastDigits = text.match(/Tarjeta:\s*\*+(\d{4})/i)?.[1];
    if (lastDigits) source.account = cardAccountName(lastDigits);
    const currency = normalized.match(/(?:estado de cuenta en|moneda):\s*(dolar|peso)/)?.[1];
    if (currency) source.currency = currency === 'dolar' ? 'USD' : 'COP';
    if (normalized.startsWith('nuevos movimientos')) isPreviousPeriod = false;
    if (normalized.startsWith('movimientos antes')) isPreviousPeriod = true;

    const row = text.match(/^([A-Z]?\d+)\s+(\d{2})\/(\d{2})\/(\d{4})\s+(.+)$/i);
    if (!row) return;
    const [, reference, day, month, year, rest] = row;
    const detail = rest.match(/^(.+?)\s+\$\s*(-?[\d.]*,\d{2})(?:\s|$)/);
    const amount = detail ? parseAmount(detail[2]) : NaN;
    if (!detail || !Number.isFinite(amount) || amount === 0) {
      errors.push(`Página ${group.page}: se omitió una fila que no se pudo leer con claridad.`);
      return;
    }
    if (isPreviousPeriod) {
      previousPeriodRows += 1;
      return;
    }
    collector.add(source, `${year}-${month}-${day}`, detail[1], -amount, reference);
  });

  return { rows: collector.rows, errors, notices: previousPeriodRows ? [previousPeriodNotice(previousPeriodRows)] : [] };
}

function parseSavingsPdf(groups: ReturnType<typeof groupPdfRows>): ParsedImport {
  const collector = createRowCollector();
  const errors: string[] = [];
  const source: RowSource = { account: 'Bancolombia Nómina', currency: 'COP', isCard: false };
  let period: StatementPeriod | null = null;

  groups.forEach((group) => {
    const text = rowText(group.items);
    const dates = text.match(/DESDE\s*:?\s*(\d{4}\/\d{2}\/\d{2}).*HASTA\s*:?\s*(\d{4}\/\d{2}\/\d{2})/i);
    if (dates) period = { from: dates[1].replace(/\//g, '-'), to: dates[2].replace(/\//g, '-') };
    const accountNumber = text.match(/NÚMERO\s+(\d{8,})/i)?.[1];
    if (accountNumber) source.account = savingsAccountName(accountNumber);

    const dateItem = group.items.find((item) => item.x < 75 && /^\d{1,2}\/\d{1,2}$/.test(item.text));
    if (!dateItem) return;
    const description = rowText(group.items.filter((item) => item.x >= 75 && item.x < 265));
    // Amounts below one peso are printed without the leading zero (".35").
    const valueItems = group.items.filter((item) => item.x >= 430 && item.x < 530 && /^-?[\d,]*\.\d{2}$/.test(item.text));
    const amountText = valueItems.map((item) => item.text).find((value) => value.startsWith('-')) || valueItems.at(-1)?.text;
    const amount = amountText ? parseAmount(amountText) : NaN;
    if (!description || !Number.isFinite(amount) || amount === 0) {
      errors.push(`Página ${group.page}: se omitió una fila que no se pudo leer con claridad.`);
      return;
    }
    const date = resolveDayMonth(dateItem.text, period);
    if (!date) {
      errors.push(`Página ${group.page}: se omitió una fila cuya fecha no corresponde al periodo del extracto.`);
      return;
    }
    collector.add(source, date, description, amount, '');
  });

  return { rows: collector.rows, errors };
}

export function parsePdfItems(items: PdfItem[]): ParsedImport {
  const groups = groupPdfRows(items);
  const isCard = groups.some((group) => /Tarjeta:\s*\*+\d{4}/i.test(rowText(group.items)));
  const result = isCard ? parseCardPdf(groups) : parseSavingsPdf(groups);
  if (!result.rows.length && !result.errors.length && !result.notices?.length) {
    return { rows: [], errors: ['No pude reconocer la tabla de movimientos de este PDF. Si es un documento escaneado, usa el archivo Excel de Bancolombia.'] };
  }
  return result;
}

export async function parseBancolombiaPdf(buffer: ArrayBuffer): Promise<ParsedImport> {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(buffer) });
  const document = await loadingTask.promise;
  if (document.numPages > 50) {
    await loadingTask.destroy();
    return { rows: [], errors: ['El PDF supera el límite de 50 páginas. Exporta un periodo más corto desde Bancolombia.'] };
  }
  const items: PdfItem[] = [];
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();
    (content.items as PdfTextItem[]).forEach((item) => {
      const text = item.str?.trim();
      if (text) items.push({ page: pageNumber, x: item.transform[4], y: item.transform[5], text });
    });
  }
  await loadingTask.destroy();
  return parsePdfItems(items);
}

export async function parseBankFile(file: File): Promise<ParsedImport> {
  if (/\.csv$/i.test(file.name)) return parseBankCsv(await file.text());
  if (/\.pdf$/i.test(file.name)) return parseBancolombiaPdf(await file.arrayBuffer());
  if (/\.(xls|xlsx)$/i.test(file.name)) return parseBankSpreadsheet(await file.arrayBuffer(), file.name);
  return { rows: [], errors: ['Formato no compatible. Selecciona un archivo CSV, Excel (XLS/XLSX) o PDF de Bancolombia.'] };
}
