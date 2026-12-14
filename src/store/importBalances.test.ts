import { beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory Supabase that reproduces the balance trigger from database/schema.sql
// for rows without notification_id (transfers do not move balances there).
const fake = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db: Record<string, Row[]> = { cuentas: [], movimientos: [] };
  const control = { trigger: true, failAccountUpdates: 0, nextId: 0 };
  const applyTrigger = (row: Row, sign: number) => {
    if (!control.trigger || row.estado !== 'completado') return;
    const account = db.cuentas.find((item) => item.id === row.cuenta_id);
    if (!account) return;
    if (row.tipo === 'ingreso') account.saldo_actual += sign * row.monto;
    if (row.tipo === 'gasto') account.saldo_actual -= sign * row.monto;
  };
  class Query {
    filters: ((row: Row) => boolean)[] = [];
    operation = 'select';
    payload: any;
    one = false;
    constructor(public table: string) {}
    select() { return this; }
    insert(payload: any) { this.operation = 'insert'; this.payload = payload; return this; }
    update(payload: any) { this.operation = 'update'; this.payload = payload; return this; }
    delete() { this.operation = 'delete'; return this; }
    eq(key: string, value: unknown) { this.filters.push((row) => row[key] === value); return this; }
    in(key: string, values: unknown[]) { this.filters.push((row) => values.includes(row[key])); return this; }
    single() { this.one = true; return this; }
    maybeSingle() { return this.single(); }
    run() {
      const movements = this.table === 'movimientos';
      if (this.operation === 'update' && !movements && control.failAccountUpdates > 0) {
        control.failAccountUpdates -= 1;
        return { data: null, error: new Error('fallo de red') };
      }
      let rows: Row[];
      if (this.operation === 'insert') {
        rows = this.payload.map((row: Row) => ({ ...row, id: `m${++control.nextId}` }));
        db[this.table].push(...rows);
        if (movements) rows.forEach((row) => applyTrigger(row, 1));
      } else {
        rows = db[this.table].filter((row) => this.filters.every((filter) => filter(row)));
        if (this.operation === 'update') rows.forEach((row) => {
          if (movements) applyTrigger(row, -1);
          Object.assign(row, this.payload);
          if (movements) applyTrigger(row, 1);
        });
        if (this.operation === 'delete') {
          db[this.table] = db[this.table].filter((row) => !rows.includes(row));
          if (movements) rows.forEach((row) => applyTrigger(row, -1));
        }
      }
      const copy = rows.map((row) => ({ ...row }));
      return { data: this.one ? copy[0] ?? null : copy, error: null };
    }
    then(resolve: (value: unknown) => void) { resolve(this.run()); }
  }
  const supabase = {
    from: (table: string) => new Query(table),
    auth: { getSession: async () => ({ data: { session: { user: { id: 'u' } } } }) },
  };
  return { db, control, supabase };
});

vi.mock('../lib/supabase', () => ({ supabase: fake.supabase }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });

const { useFinanceStore } = await import('./useFinanceStore');
const store = () => useFinanceStore.getState();

const row = (fecha: string, marker: string, extra: Record<string, unknown> = {}) => ({
  user_id: 'u', cuenta_id: 'banco', categoria_id: null, tipo: 'gasto', monto: 100, moneda: 'COP', fecha,
  descripcion: 'Compra', estado: 'completado', es_recurrente: false, notas: `[import:${marker}]`, ...extra,
}) as any;

// What the user sees now and what they will see after reloading must agree.
const expectBalance = (expected: number, id = 'banco') => {
  expect(store().cuentas.find((item) => item.id === id)?.saldo_actual, 'pantalla').toBe(expected);
  expect(fake.db.cuentas.find((item) => item.id === id)?.saldo_actual, 'base de datos').toBe(expected);
};

const seed = (movements: any[] = []) => {
  const account = { id: 'banco', user_id: 'u', nombre: 'Banco', tipo: 'banco', saldo_actual: 1000, moneda: 'COP', saldo_fecha: '2026-11-30' };
  fake.db.cuentas = [{ ...account }];
  fake.db.movimientos = movements.map((item) => ({ ...item }));
  fake.control.failAccountUpdates = 0;
  useFinanceStore.setState({ cuentas: [{ ...account }] as any, movimientos: movements.map((item) => ({ ...item })), syncError: null });
};

describe.each([['con trigger de saldos', true], ['sin trigger de saldos', false]])('importaciones %s', (_name, trigger) => {
  beforeEach(() => { fake.control.trigger = trigger; seed(); });

  it('aplica una sola vez los movimientos posteriores al corte', async () => {
    await store().importarMovimientos([
      row('2026-12-05', 'a-1'),
      row('2026-12-06', 'a-2', { tipo: 'ingreso', monto: 40.1 }),
      row('2026-12-07', 'a-3', { tipo: 'transferencia', monto: 50, notas: '[import:a-3] [flujo:salida]' }),
    ], { actualizarSaldos: true });
    expectBalance(890.1);
    expect(fake.db.cuentas[0].saldo_fecha).toBe('2026-12-07');
    expect((await store().reconciliarSaldosImportados()).movimientosAplicados).toBe(0);
  });

  it('no cambia el saldo con movimientos anteriores al corte', async () => {
    await store().importarMovimientos([row('2026-11-05', 'b-1')], { actualizarSaldos: true });
    expectBalance(1000);
    expect(fake.db.cuentas[0].saldo_fecha).toBe('2026-11-30');
  });

  it('sin actualizar saldos no los toca, y luego se aplican una sola vez', async () => {
    await store().importarMovimientos([row('2026-12-05', 'c-1')], { actualizarSaldos: false });
    expectBalance(1000);
    await store().reconciliarSaldosImportados();
    expectBalance(900);
    await store().reconciliarSaldosImportados();
    expectBalance(900);
  });

  it('eliminar o editar un movimiento que no cuenta en el saldo no lo altera', async () => {
    await store().importarMovimientos([row('2026-11-05', 'd-1'), row('2026-11-06', 'd-2')], { actualizarSaldos: true });
    const [first, second] = store().movimientos;
    await store().eliminarMovimiento(first.id);
    expectBalance(1000);
    await store().editarMovimiento(second.id, { monto: 300 });
    expectBalance(1000);
  });

  it('si falla el saldo, revierte la importación completa', async () => {
    fake.control.failAccountUpdates = 1;
    await expect(store().importarMovimientos([row('2026-12-05', 'e-1')], { actualizarSaldos: true })).rejects.toThrow('fallo de red');
    expectBalance(1000);
    expect(fake.db.movimientos).toHaveLength(0);
    expect(store().movimientos).toHaveLength(0);
  });

  it('al fijar un saldo anterior, los importados posteriores se pueden volver a aplicar', async () => {
    await store().importarMovimientos([row('2026-12-05', 'f-1')], { actualizarSaldos: true });
    await store().actualizarSaldoCuenta('banco', 2000, '2026-12-01');
    expectBalance(2000);
    await store().reconciliarSaldosImportados();
    expectBalance(1900);
  });

  it('conciliar la cuota del crédito conserva si el pago ya contaba en el saldo', async () => {
    const plan = row('2026-12-04', '', { id: 'plan', estado: 'pendiente', descripcion: 'Cuota crédito libre inversión', notas: '' });
    seed([plan]);
    await store().importarMovimientos([row('2026-12-05', 'a1-1', { descripcion: 'PAGO CREDITO SUC VIRTUAL' })], { actualizarSaldos: false });
    expect((await store().reconciliarPagosImportados()).pagosConciliados).toBe(1);
    expectBalance(1000);
    await store().reconciliarSaldosImportados();
    expectBalance(900);
  });
});

describe('datos importados antes de la corrección', () => {
  it('no vuelve a descontar un gasto que el trigger ya aplicó', async () => {
    fake.control.trigger = true;
    seed([row('2026-12-05', 'a2-1', { id: 'viejo' })]);
    expect((await store().reconciliarSaldosImportados()).movimientosAplicados).toBe(0);
    expectBalance(1000);
  });

  it('eliminar un gasto que sí contaba devuelve el dinero una vez', async () => {
    fake.control.trigger = true;
    seed();
    await store().importarMovimientos([row('2026-12-05', 'a3-1')], { actualizarSaldos: true });
    await store().eliminarMovimiento(store().movimientos[0].id);
    expectBalance(1000);
  });
});
