import type { Categoria, Cuenta, MetaAhorro, Movimiento, TipoMoneda } from '../types';
import { countsTowardAvailableBalance } from './utils';

export type MonthlyPlan = {
  estimatedIncome: number;
  recordedIncome: number;
  supplementalIncome: number;
  projectedIncome: number;
  remainingExpectedIncome: number;
  currentLiquidBalance: number;
  /** Today's balance, or the projected close of the previous month for future ones. */
  openingBalance: number;
  paidExpenses: number;
  pendingExpenses: number;
  /** Unpaid commitments from months before the current one. Future months already have them in openingBalance. */
  overdueExpenses: number;
  plannedReserves: number;
  fnaContribution: number;
  universityContribution: number;
  variableMoney: number;
};

export const normalizeFinanceText = (text: string) =>
  text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export function isPlannedSavingsReserve(movement: Movimiento, categories: Categoria[]) {
  if (movement.tipo !== 'gasto' || movement.estado !== 'pendiente') return false;
  const categoryName = categories.find((category) => category.id === movement.categoria_id)?.nombre || '';
  return /ahorro y reservas|imprevistos/.test(normalizeFinanceText(categoryName))
    || /imprevistos/.test(normalizeFinanceText(movement.descripcion));
}

export function getMonthMovements(movements: Movimiento[], month: number, year: number, currency: TipoMoneda) {
  return movements.filter((movement) => {
    const [movementYear, movementMonth] = movement.fecha.split('-').map(Number);
    return movementYear === year && movementMonth === month && movement.moneda === currency && movement.tipo !== 'transferencia';
  });
}

const CARD_PAYMENT_MARKER = '[calendario-pago-tarjeta]';
const USD_CARD_REMINDER_MARKER = '[recordatorio-pago-tarjeta-usd]';

const isScheduledCardPayment = (movement: Movimiento) => movement.tipo === 'transferencia'
  && Boolean(movement.notas?.startsWith(CARD_PAYMENT_MARKER) || movement.notas?.startsWith(USD_CARD_REMINDER_MARKER));
const cardDestination = (movement: Movimiento) => movement.notas?.match(/\[destino:([^\]]+)\]/)?.[1];

/**
 * Commitments left unpaid in months before the current one. They still have to
 * be paid, so they count for the current and future months, not for past ones.
 */
export function getOverduePayments(
  movements: Movimiento[],
  categories: Categoria[],
  month: number,
  year: number,
  now = new Date(),
): Movimiento[] {
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  if (`${year}-${String(month).padStart(2, '0')}` < currentMonth) return [];
  return movements.filter((movement) => {
    if (movement.estado !== 'pendiente' || movement.fecha.slice(0, 7) >= currentMonth) return false;
    if (movement.tipo === 'gasto') return !isPlannedSavingsReserve(movement, categories);
    if (!isScheduledCardPayment(movement)) return false;
    // A newer statement already includes what was left unpaid on that card.
    return !movements.some((other) => isScheduledCardPayment(other)
      && cardDestination(other) === cardDestination(movement)
      && other.fecha.slice(0, 7) > movement.fecha.slice(0, 7));
  }).sort((a, b) => a.fecha.localeCompare(b.fecha));
}

export function calculateMonthlyPlan(
  accounts: Cuenta[],
  goals: MetaAhorro[],
  movements: Movimiento[],
  categories: Categoria[],
  month: number,
  year: number,
  currency: TipoMoneda,
  now = new Date(),
): MonthlyPlan {
  // Months between now and the requested one; negative for past months.
  const monthsAhead = (year - now.getFullYear()) * 12 + month - (now.getMonth() + 1);
  let plan = calculateSingleMonth(accounts, goals, movements, categories, currency, now, Math.min(monthsAhead, 0));
  for (let offset = 1; offset <= monthsAhead; offset += 1) {
    plan = calculateSingleMonth(accounts, goals, movements, categories, currency, now, offset, plan.variableMoney);
  }
  return plan;
}

const UNIVERSITY_MONTHS = 6;

function calculateSingleMonth(
  accounts: Cuenta[],
  goals: MetaAhorro[],
  movements: Movimiento[],
  categories: Categoria[],
  currency: TipoMoneda,
  now: Date,
  monthsAhead: number,
  previousClose?: number,
): MonthlyPlan {
  const date = new Date(now.getFullYear(), now.getMonth() + monthsAhead, 1);
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const monthlyMovements = movements.filter((movement) => {
    const [movementYear, movementMonth] = movement.fecha.split('-').map(Number);
    return movementYear === year && movementMonth === month && movement.moneda === currency;
  });
  const items = monthlyMovements.filter((movement) => movement.tipo !== 'transferencia');
  const estimatedIncome = accounts
    .filter((account) => account.moneda === currency && account.tipo === 'banco')
    .reduce((sum, account) => sum + (account.ingreso_mensual_estimado || 0), 0);
  const payrollCategoryIds = new Set(categories
    .filter((category) => category.tipo === 'ingreso' && /nomina|salario|bono.*transporte|auxilio.*transporte/.test(normalizeFinanceText(category.nombre)))
    .map((category) => category.id));
  const eligibleIncomes = items
    .filter((movement) => movement.tipo === 'ingreso' && movement.estado === 'completado'
      && !/desembolso|prestamo|credito|avance/.test(normalizeFinanceText(movement.descripcion)));
  const recordedIncome = eligibleIncomes
    .reduce((sum, movement) => sum + movement.monto, 0);
  const expectedIncomeReceived = eligibleIncomes
    .filter((movement) => (movement.categoria_id && payrollCategoryIds.has(movement.categoria_id))
      || /nomina|salario|bono.*transporte|auxilio.*transporte/.test(normalizeFinanceText(movement.descripcion)))
    .reduce((sum, movement) => sum + movement.monto, 0);
  const supplementalIncome = eligibleIncomes
    .filter((movement) => !movement.categoria_id || !payrollCategoryIds.has(movement.categoria_id))
    .reduce((sum, movement) => sum + movement.monto, 0);
  const paidExpenses = items
    .filter((movement) => movement.tipo === 'gasto' && movement.estado === 'completado')
    .reduce((sum, movement) => sum + movement.monto, 0);
  const pendingExpenses = monthlyMovements
    .filter((movement) => movement.tipo === 'gasto' && movement.estado === 'pendiente' && !isPlannedSavingsReserve(movement, categories))
    .reduce((sum, movement) => sum + movement.monto, 0)
    + monthlyMovements
      .filter((movement) => movement.estado === 'pendiente' && isScheduledCardPayment(movement))
      .reduce((sum, movement) => sum + movement.monto, 0);
  const overdueExpenses = monthsAhead !== 0 ? 0 : getOverduePayments(movements, categories, month, year, now)
    .filter((movement) => movement.moneda === currency)
    .reduce((sum, movement) => sum + movement.monto, 0);
  const plannedReserves = monthlyMovements
    .filter((movement) => isPlannedSavingsReserve(movement, categories))
    .reduce((sum, movement) => sum + movement.monto, 0);

  const fnaAccounts = accounts.filter((account) => account.tipo === 'ahorro'
    && /fna|fondo nacional del ahorro/.test(normalizeFinanceText(account.nombre))
    && account.moneda === currency
    && (account.aporte_mensual || 0) > 0);
  const fnaContribution = fnaAccounts.reduce((sum, account) => {
    const contributionAlreadyPlannedAsExpense = items.some((movement) => {
      const mentionsAccount = movement.cuenta_id === account.id
        || /fna|fondo nacional del ahorro/.test(normalizeFinanceText(movement.descripcion));
      return mentionsAccount && movement.tipo === 'gasto' && movement.monto >= (account.aporte_mensual || 0) * 0.9;
    });
    return sum + (contributionAlreadyPlannedAsExpense ? 0 : account.aporte_mensual || 0);
  }, 0);

  // The goal is spread over six months: later ones have nothing left to save.
  const universityContribution = monthsAhead >= UNIVERSITY_MONTHS ? 0 : goals
    .filter((goal) => goal.moneda === currency && /universidad|semestre/i.test(goal.nombre))
    .reduce((sum, goal) => sum + Math.max(goal.monto_objetivo - goal.monto_actual, 0) / UNIVERSITY_MONTHS, 0);
  const projectedIncome = estimatedIncome + supplementalIncome;
  const remainingExpectedIncome = Math.max(estimatedIncome - expectedIncomeReceived, 0);
  const currentLiquidBalance = accounts
    .filter((account) => account.moneda === currency && countsTowardAvailableBalance(account))
    .reduce((sum, account) => sum + Number(account.saldo_actual || 0), 0);
  const openingBalance = previousClose ?? currentLiquidBalance;
  const monthlyBudgetRemainder = projectedIncome - paidExpenses - pendingExpenses - plannedReserves - fnaContribution - universityContribution;
  const variableMoney = monthsAhead >= 0
    ? openingBalance + remainingExpectedIncome - pendingExpenses - overdueExpenses - plannedReserves - fnaContribution - universityContribution
    : monthlyBudgetRemainder;

  return { estimatedIncome, recordedIncome, supplementalIncome, projectedIncome, remainingExpectedIncome, currentLiquidBalance, openingBalance, paidExpenses, pendingExpenses, overdueExpenses, plannedReserves, fnaContribution, universityContribution, variableMoney };
}
