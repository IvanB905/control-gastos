import { describe, expect, it } from 'vitest';
import { calculateMonthlyPlan, getOverduePayments } from './financialPlan';

const now = new Date(2026, 11, 14);
const accounts = [{ id: 'banco', nombre: 'Banco', tipo: 'banco', moneda: 'COP', saldo_actual: 1000 }] as any;
const categories = [{ id: 'reserva', nombre: 'Ahorro y reservas', tipo: 'gasto' }] as any;
const pending = (id: string, fecha: string, monto: number, extra = {}) =>
  ({ id, fecha, monto, tipo: 'gasto', estado: 'pendiente', moneda: 'COP', cuenta_id: 'banco', categoria_id: null, descripcion: id, ...extra }) as any;
const cardPayment = (id: string, fecha: string, card: string) =>
  pending(id, fecha, 70, { tipo: 'transferencia', notas: `[calendario-pago-tarjeta][destino:${card}]` });
const planFor = (movements: any[], month: number, year = 2026) => calculateMonthlyPlan(accounts, [], movements, categories, month, year, 'COP', now);
const overdueIds = (movements: any[], month = 12, year = 2026) => getOverduePayments(movements, categories, month, year, now).map((item) => item.id);

describe('pagos vencidos de meses anteriores', () => {
  it('se restan en el mes actual y se separan de los pendientes del mes', () => {
    const plan = planFor([pending('noviembre', '2026-11-20', 100), pending('diciembre', '2026-12-05', 30)], 12);
    expect(plan).toMatchObject({ overdueExpenses: 100, pendingExpenses: 30, variableMoney: 870 });
  });

  it('también cuentan en meses futuros, incluso al cambiar de año, pero no al consultar meses pasados', () => {
    const movements = [pending('noviembre', '2026-11-20', 100)];
    expect(planFor(movements, 1, 2027).overdueExpenses).toBe(100);
    expect(planFor(movements, 11)).toMatchObject({ overdueExpenses: 0, pendingExpenses: 100 });
  });

  it('ignora pagados, ingresos pendientes, reservas y otra moneda', () => {
    const plan = planFor([
      pending('pagado', '2026-11-01', 1, { estado: 'completado' }),
      pending('ingreso', '2026-11-01', 2, { tipo: 'ingreso' }),
      pending('reserva', '2026-11-01', 4, { categoria_id: 'reserva' }),
      pending('dolares', '2026-11-01', 8, { moneda: 'USD' }),
    ], 12);
    expect(plan.overdueExpenses).toBe(0);
  });

  it('un pago de tarjeta vencido deja de contar si hay uno posterior de la misma tarjeta', () => {
    expect(overdueIds([cardPayment('a-nov', '2026-11-18', 'a'), cardPayment('b-nov', '2026-11-18', 'b'), cardPayment('a-dic', '2026-12-18', 'a')])).toEqual(['b-nov']);
  });
});
