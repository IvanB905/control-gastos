import type { Cuenta, Movimiento } from '../types';
import { importMarker } from './bankCsv';
import { isUnapplied, needsBalanceUpdate, roundMoney, withoutUnapplied } from './importBalance';

const CARD_PAYMENT_MARKER = '[calendario-pago-tarjeta]';
const USD_CARD_REMINDER_MARKER = '[recordatorio-pago-tarjeta-usd]';
/** Which balances of a completed transfer currently include it. */
const APPLIED_MARKER = /\s*\[saldos:(origen\+destino|origen|destino|ninguno)\]/;

export type TransferSide = 'origen' | 'destino';
export type TransferValues = { origenId: string; destinoId: string; monto: number; fecha: string; descripcion: string };
type BalanceAccount = Pick<Cuenta, 'id' | 'saldo_fecha'>;

/**
 * manual: between two own accounts. programada / recordatorio: from the payment
 * calendar. conciliada, importada and notificacion come from the bank.
 */
export type TransferKind = 'manual' | 'programada' | 'recordatorio' | 'conciliada' | 'importada' | 'notificacion' | 'otra';

export function transferKind(movement: Movimiento): TransferKind {
  const notes = movement.notas || '';
  if (notes.includes('[conciliado-')) return 'conciliada';
  if (movement.notification_id) return 'notificacion';
  if (importMarker(notes)) return 'importada';
  if (notes.startsWith(USD_CARD_REMINDER_MARKER)) return 'recordatorio';
  if (notes.startsWith(CARD_PAYMENT_MARKER)) return 'programada';
  return notes.includes('[flujo:salida]') && notes.includes('[destino:') ? 'manual' : 'otra';
}

export const isEditableTransfer = (movement: Movimiento) =>
  ['manual', 'programada', 'recordatorio'].includes(transferKind(movement));

export function transferAccounts(movement: Movimiento): Partial<Record<TransferSide, string>> {
  const notes = movement.notas || '';
  if (notes.startsWith(USD_CARD_REMINDER_MARKER)) return {};
  const counterpart = notes.match(/\[(?:destino|origen):([^\]]+)\]/)?.[1];
  if (notes.includes('[flujo:entrada]')) return { origen: counterpart, destino: movement.cuenta_id };
  if (notes.includes('[flujo:salida]') || notes.startsWith(CARD_PAYMENT_MARKER)) return { origen: movement.cuenta_id, destino: counterpart };
  return {};
}

export const withAppliedSides = (notes: string | null | undefined, sides: TransferSide[]) =>
  `${withoutUnapplied(notes).replace(APPLIED_MARKER, '')} [saldos:${(['origen', 'destino'] as const).filter((side) => sides.includes(side)).join('+') || 'ninguno'}]`.trim();

const isAfterSnapshot = (date: string, account?: BalanceAccount) =>
  Boolean(account) && (!account!.saldo_fecha || date > account!.saldo_fecha);

/**
 * Sides whose balance includes the transfer. Transfers saved before the marker
 * existed are guessed from the balance date; certain is false when the guess
 * may be wrong, because an import also moves that date forward.
 */
export function appliedSides(movement: Movimiento, accounts: BalanceAccount[]): { sides: TransferSide[]; certain: boolean } {
  if (movement.estado !== 'completado') return { sides: [], certain: true };
  const ids = transferAccounts(movement);
  const find = (side: TransferSide) => accounts.find((account) => account.id === ids[side]);
  const present = (['origen', 'destino'] as const).filter((side) => find(side));
  const marker = movement.notas?.match(APPLIED_MARKER)?.[1];
  if (marker) return { sides: present.filter((side) => marker.split('+').includes(side)), certain: true };
  if (isUnapplied(movement.notas)) return { sides: [], certain: true };
  if (importMarker(movement.notas)) {
    const own = present.filter((side) => ids[side] === movement.cuenta_id);
    return { sides: own.filter((side) => !needsBalanceUpdate(movement, find(side)?.saldo_fecha)), certain: true };
  }
  const sides = present.filter((side) => isAfterSnapshot(movement.fecha, find(side)));
  return { sides, certain: sides.length === present.length };
}

/**
 * Notes after the user states the real balance of an account: from then on that
 * balance no longer depends on the transfer. Null when nothing changes.
 */
export function notesAfterSnapshot(movement: Movimiento, accountId: string): string | null {
  const marker = movement.tipo === 'transferencia' && movement.notas?.match(APPLIED_MARKER)?.[1];
  if (!marker) return null;
  const ids = transferAccounts(movement);
  const sides = marker.split('+').filter((side): side is TransferSide => side === 'origen' || side === 'destino');
  const remaining = sides.filter((side) => ids[side] !== accountId);
  return remaining.length === sides.length ? null : withAppliedSides(movement.notas, remaining);
}

/** Balance changes of removing the transfer and, when next is given, adding the edited one. */
export function transferBalanceChanges(
  movement: Movimiento,
  accounts: BalanceAccount[],
  sides: TransferSide[],
  next?: Pick<TransferValues, 'origenId' | 'destinoId' | 'monto' | 'fecha'>,
): { changes: Map<string, number>; nextSides: TransferSide[] } {
  const totals = new Map<string, number>();
  const ids = transferAccounts(movement);
  const add = (side: TransferSide, accountId: string | undefined, amount: number) => {
    if (accountId && accounts.some((account) => account.id === accountId)) {
      totals.set(accountId, (totals.get(accountId) || 0) + (side === 'origen' ? -amount : amount));
    }
  };
  if (movement.estado !== 'completado') return { changes: totals, nextSides: [] };
  sides.forEach((side) => add(side, ids[side], -Number(movement.monto)));

  const nextIds = next && { origen: next.origenId, destino: next.destinoId };
  const nextSides = !next || !nextIds || !ids.origen ? [] : (['origen', 'destino'] as const).filter((side) => {
    const account = accounts.find((item) => item.id === nextIds[side]);
    const isAfter = isAfterSnapshot(next.fecha, account);
    const previousSide = (['origen', 'destino'] as const).find((item) => ids[item] === nextIds[side]);
    // Same account and same side of its balance date: it keeps counting, or not, as before.
    return previousSide && isAfterSnapshot(movement.fecha, account) === isAfter ? sides.includes(previousSide) : isAfter;
  });
  nextSides.forEach((side) => add(side, nextIds![side], next!.monto));

  const changes = new Map([...totals].map(([id, value]) => [id, roundMoney(value)] as const).filter(([, value]) => value !== 0));
  return { changes, nextSides };
}
