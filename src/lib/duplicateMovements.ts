import type { Cuenta, Movimiento } from '../types';
import type { ImportRow } from './bankCsv';

const CARD_PAYMENT_TOLERANCE_DAYS = 3;

type Direction = 'entrada' | 'salida' | null;
interface AccountEntry { accountId: string; fecha: string; cents: number; direction: Direction }

const toCents = (amount: number) => Math.round(Number(amount) * 100);
const daysBetween = (first: string, second: string) => Math.abs(Date.parse(first) - Date.parse(second)) / 86400000;

function entriesFor(movement: Movimiento): AccountEntry[] {
  if (movement.estado !== 'completado') return [];
  const notes = movement.notas || '';
  // Rows replaced by a planned payment lose their direction marker: match any.
  const direction: Direction = movement.tipo === 'ingreso' ? 'entrada'
    : movement.tipo === 'gasto' ? 'salida'
      : notes.includes('[flujo:entrada]') ? 'entrada'
        : notes.includes('[flujo:salida]') ? 'salida' : null;
  const base = { fecha: movement.fecha, cents: toCents(movement.monto) };
  const entries: AccountEntry[] = [{ ...base, accountId: movement.cuenta_id, direction }];
  const counterpart = movement.tipo === 'transferencia' && notes.match(/\[(destino|origen):([^\]]+)\]/);
  if (counterpart) entries.push({ ...base, accountId: counterpart[2], direction: counterpart[1] === 'destino' ? 'entrada' : 'salida' });
  return entries;
}

/**
 * Finds rows already registered by another route (a different file format, by
 * hand or from a notification), where the import fingerprint cannot match.
 * Each existing movement covers one row, so genuine repeats are kept.
 * Card payments tolerate a few days: bank and card post them on different dates.
 */
export function findLikelyDuplicates(
  rows: ImportRow[],
  accountIdFor: (row: ImportRow) => string | undefined,
  movements: Movimiento[],
  accounts: Pick<Cuenta, 'id' | 'tipo'>[],
): Set<ImportRow> {
  const available = movements.flatMap(entriesFor);
  const cardIds = new Set(accounts.filter((account) => account.tipo === 'tarjeta_credito').map((account) => account.id));
  const duplicates = new Set<ImportRow>();
  const claim = (row: ImportRow, tolerance: number) => {
    const accountId = accountIdFor(row);
    if (!accountId) return;
    const index = available.findIndex((entry) => entry.accountId === accountId
      && entry.cents === toCents(row.monto)
      && (entry.direction === null || entry.direction === row.flujo)
      && daysBetween(entry.fecha, row.fecha) <= tolerance);
    if (index < 0) return;
    available.splice(index, 1);
    duplicates.add(row);
  };

  rows.forEach((row) => claim(row, 0));
  rows.forEach((row) => {
    const isCardPayment = row.tipo === 'transferencia' && row.flujo === 'entrada' && cardIds.has(accountIdFor(row) || '');
    if (isCardPayment && !duplicates.has(row)) claim(row, CARD_PAYMENT_TOLERANCE_DAYS);
  });
  return duplicates;
}
