import type { Movimiento } from '../types';
import { importMarker } from './bankCsv';

/**
 * Marks an imported movement that is NOT reflected in its account balance,
 * either because it predates the balance snapshot or because the user chose
 * not to update balances. Without it there is no way to know whether a later
 * reconciliation, edit or deletion must touch the balance.
 */
const UNAPPLIED_MARKER = '[saldo-no-aplicado]';
// The plan was paid by a debit in another currency: that debit is the only
// one that moves a balance, so this movement never does.
const PAID_ELSEWHERE_MARKER = '[pagado-en-otra-moneda]';
const RECONCILED_PLAN_MARKER = '[conciliado-import:';

type BalanceMovement = Pick<Movimiento, 'tipo' | 'monto' | 'estado' | 'fecha' | 'notas'>;

export const roundMoney = (value: number) => Math.round(value * 100) / 100;

export const isUnapplied = (notes?: string | null) => Boolean(notes?.includes(UNAPPLIED_MARKER));

export const withoutUnapplied = (notes?: string | null) =>
  (notes || '').replace(UNAPPLIED_MARKER, '').replace(PAID_ELSEWHERE_MARKER, '').replace(/\s{2,}/g, ' ').trim();

// Always appended: other markers are recognized by being at the start.
export const withUnapplied = (notes?: string | null) =>
  isUnapplied(notes) ? notes! : [notes, UNAPPLIED_MARKER].filter(Boolean).join(' ');

export const withPaidElsewhere = (notes?: string | null) =>
  withUnapplied([withoutUnapplied(notes), PAID_ELSEWHERE_MARKER].filter(Boolean).join(' '));

export function movementBalanceDelta(movement: BalanceMovement) {
  if (movement.estado !== 'completado' || movement.notas?.includes(PAID_ELSEWHERE_MARKER)) return 0;
  if (movement.tipo === 'ingreso') return Number(movement.monto);
  if (movement.tipo === 'gasto') return -Number(movement.monto);
  if (movement.notas?.includes('[flujo:salida]')) return -Number(movement.monto);
  if (movement.notas?.includes('[flujo:entrada]')) return Number(movement.monto);
  return 0;
}

/** Imported rows, plus the planned payments that replaced an imported row. */
export const comesFromImport = (notes?: string | null) =>
  Boolean(importMarker(notes || undefined)) || Boolean(notes?.includes(RECONCILED_PLAN_MARKER));

/**
 * Whether "Actualizar saldos" still has to apply this movement. Rows imported
 * before the marker existed were already applied by the database trigger when
 * they were income or expenses; only transfers were left out by it.
 */
export function needsBalanceUpdate(movement: BalanceMovement, balanceDate?: string | null) {
  if (!balanceDate || movement.fecha <= balanceDate || !movementBalanceDelta(movement)) return false;
  return isUnapplied(movement.notas)
    || (movement.tipo === 'transferencia' && Boolean(importMarker(movement.notas)));
}
