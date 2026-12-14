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

describe.each([['con trigger de saldos', true], ['sin trigger de saldos', false]])('pagos vencidos %s', (_name, trigger) => {
  beforeEach(() => {
    fake.control.trigger = trigger;
    seed([row('2026-10-15', '', { id: 'vencido', estado: 'pendiente', notas: '' })]);
  });

  it('"Ya descontado" lo completa sin tocar el saldo, ni al eliminarlo después', async () => {
    await store().marcarPagoYaDescontado('vencido');
    expect(store().movimientos[0].estado).toBe('completado');
    expectBalance(1000);
    await store().eliminarMovimiento('vencido');
    expectBalance(1000);
  });

  it('"Marcar pagado" lo descuenta una vez', async () => {
    await store().marcarPagoPendiente('vencido');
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

describe.each([['con trigger de saldos', true], ['sin trigger de saldos', false]])('servicio en otra cuenta o moneda %s', (_name, trigger) => {
  const charge = () => row('2026-12-05', 'b1-1', { descripcion: 'COMPRA INTL OPENCODE', monto: 100 });
  const withSecondAccount = (moneda: string, plan: Record<string, unknown>) => {
    fake.control.trigger = trigger;
    seed([row('2026-12-04', '', { id: 'plan', estado: 'pendiente', descripcion: 'OpenCode', notas: '', cuenta_id: 'otra', moneda, ...plan })]);
    const other = { id: 'otra', user_id: 'u', nombre: 'Otra', tipo: 'banco', saldo_actual: 50, moneda, saldo_fecha: '2026-11-30' };
    fake.db.cuentas.push({ ...other });
    useFinanceStore.setState({ cuentas: [...store().cuentas, { ...other }] as any });
  };

  it('un plan en USD pagado en COP no toca la cuenta en USD', async () => {
    withSecondAccount('USD', { monto: 10 });
    await store().importarMovimientos([charge()], { actualizarSaldos: true });
    expect((await store().reconciliarPagosImportados()).pagosConciliados).toBe(1);
    expectBalance(900);
    expectBalance(50, 'otra');
    expect((await store().reconciliarSaldosImportados()).movimientosAplicados).toBe(0);
    await store().actualizarSaldoCuenta('otra', 60, '2026-12-01');
    expect((await store().reconciliarSaldosImportados()).movimientosAplicados).toBe(0);
    await store().eliminarMovimiento('plan');
    expectBalance(60, 'otra');
  });

  it('un plan en la misma moneda pero otra cuenta descuenta solo la que pagó', async () => {
    withSecondAccount('COP', { monto: 100 });
    await store().importarMovimientos([charge()], { actualizarSaldos: true });
    expect((await store().reconciliarPagosImportados()).pagosConciliados).toBe(1);
    expectBalance(900);
    expectBalance(50, 'otra');
  });

  it('si falla la vinculación en USD, el compromiso vuelve a quedar pendiente y el saldo igual', async () => {
    withSecondAccount('USD', { monto: 10 });
    await store().importarMovimientos([charge()], { actualizarSaldos: true });
    fake.control.failAccountUpdates = 1;
    await expect(store().reconciliarPagosImportados()).rejects.toThrow();
    expect(fake.db.movimientos.find((item) => item.id === 'plan')?.estado).toBe('pendiente');
    expectBalance(50, 'otra');
  });
});

describe.each([['con trigger de saldos', true], ['sin trigger de saldos', false]])('editar y eliminar transferencias %s', (_name, trigger) => {
  const extraAccounts = [
    { id: 'nequi', user_id: 'u', nombre: 'Nequi', tipo: 'billetera_digital', saldo_actual: 50, moneda: 'COP', saldo_fecha: '2026-11-30' },
    { id: 'tarjeta', user_id: 'u', nombre: 'Visa', tipo: 'tarjeta_credito', saldo_actual: -500, moneda: 'COP', saldo_fecha: '2026-11-30' },
  ];
  const start = (movements: any[] = []) => {
    fake.control.trigger = trigger;
    seed(movements);
    fake.db.cuentas.push(...extraAccounts.map((item) => ({ ...item })));
    useFinanceStore.setState({ cuentas: fake.db.cuentas.map((item) => ({ ...item })) as any });
  };
  const only = () => store().movimientos[0];
  const values = (extra = {}) => ({ origenId: 'banco', destinoId: 'nequi', monto: 100, fecha: '2026-12-05', descripcion: '', ...extra });
  const transfer = async (fecha = '2026-12-05') => {
    await store().realizarTransferencia('banco', 'nequi', 100, '', fecha);
    return only();
  };
  const balances = (banco: number, nequi: number, tarjeta = -500) => {
    expectBalance(banco); expectBalance(nequi, 'nequi'); expectBalance(tarjeta, 'tarjeta');
  };
  beforeEach(() => start());

  it('eliminar devuelve el dinero a las dos cuentas, aunque una importación haya movido la fecha del saldo', async () => {
    const { id } = await transfer();
    balances(900, 150);
    await store().importarMovimientos([row('2026-12-10', 'z-1', { monto: 10 })], { actualizarSaldos: true });
    await store().eliminarMovimiento(id);
    balances(990, 50);
    expect(store().movimientos.some((item) => item.id === id)).toBe(false);
  });

  it('eliminar no toca una cuenta cuyo saldo se fijó después', async () => {
    const { id } = await transfer();
    await store().actualizarSaldoCuenta('banco', 700, '2026-12-08');
    await store().eliminarTransferencia(id);
    balances(700, 50);
  });

  it('una transferencia anterior al corte no cambia saldos ni al crearla ni al eliminarla', async () => {
    const { id } = await transfer('2026-11-15');
    balances(1000, 50);
    await store().eliminarTransferencia(id);
    balances(1000, 50);
  });

  it('editar monto, cuentas y fecha ajusta cada saldo una sola vez', async () => {
    const { id } = await transfer();
    await store().editarTransferencia(id, values({ monto: 250 }));
    balances(750, 300);
    await store().editarTransferencia(id, values({ monto: 250, destinoId: 'tarjeta' }));
    balances(750, 50, -250);
    expect(only().descripcion).toBe('Transferencia: Banco ➔ Visa');
    await store().editarTransferencia(id, values({ monto: 250, destinoId: 'tarjeta', fecha: '2026-11-10' }));
    balances(1000, 50, -500);
    await store().editarTransferencia(id, values({ fecha: '2026-12-06' }));
    balances(900, 150);
    await store().eliminarTransferencia(id);
    balances(1000, 50);
  });

  it('puede invertir el sentido de la transferencia', async () => {
    start([row('2026-12-05', '', { id: 't', tipo: 'transferencia', monto: 20, notas: '[flujo:salida][destino:nequi]' })]);
    await store().editarTransferencia('t', values({ origenId: 'nequi', destinoId: 'banco', monto: 20 }));
    balances(1040, 10);
  });

  it('rechaza un monto que el origen no cubre y datos inválidos sin cambiar nada', async () => {
    const { id } = await transfer();
    await expect(store().editarTransferencia(id, values({ monto: 5000 }))).rejects.toThrow('no alcanza');
    await expect(store().editarTransferencia(id, values({ destinoId: 'banco' }))).rejects.toThrow('diferentes');
    await expect(store().editarTransferencia(id, values({ monto: 0 }))).rejects.toThrow('mayor que cero');
    balances(900, 150);
  });

  it('si falla un saldo, no cambia ni la transferencia ni los saldos', async () => {
    const { id } = await transfer();
    fake.control.failAccountUpdates = 1;
    await expect(store().eliminarTransferencia(id)).rejects.toThrow('fallo de red');
    fake.control.failAccountUpdates = 1;
    await expect(store().editarTransferencia(id, values({ monto: 30 }))).rejects.toThrow('fallo de red');
    balances(900, 150);
    expect(fake.db.movimientos[0].monto).toBe(100);
  });

  it('si la transferencia cambió en otra sesión, restaura los saldos', async () => {
    const { id } = await transfer();
    fake.db.movimientos[0].monto = 120;
    await expect(store().eliminarTransferencia(id)).rejects.toThrow('otra sesión');
    balances(900, 150);
  });

  it('las antiguas respetan los saldos que indique el usuario', async () => {
    start([row('2026-11-20', '', { id: 't', tipo: 'transferencia', notas: '[flujo:salida][destino:nequi]' })]);
    await store().eliminarTransferencia('t', ['origen']);
    balances(1100, 50);
  });

  it('un pago de tarjeta programado se edita y elimina sin mover saldos, y pagado se revierte completo', async () => {
    const scheduled = row('2026-12-18', '', { id: 'p', tipo: 'transferencia', estado: 'pendiente', descripcion: 'Pago Visa', notas: '[calendario-pago-tarjeta][destino:tarjeta]' });
    start([scheduled, { ...scheduled, id: 'enero', fecha: '2027-01-18' }]);
    const edited = values({ destinoId: 'nequi', monto: 200, fecha: '2026-12-20', descripcion: 'Pago Visa' });
    await store().editarTransferencia('p', edited);
    expect(only()).toMatchObject({ monto: 200, fecha: '2026-12-20', estado: 'pendiente', notas: '[calendario-pago-tarjeta][destino:tarjeta]' });
    await expect(store().editarTransferencia('p', { ...edited, fecha: '2027-01-05' })).rejects.toThrow('Ya existe');
    balances(1000, 50);
    await store().marcarPagoPendiente('p');
    balances(800, 50, -300);
    await store().eliminarTransferencia('p');
    balances(1000, 50);
    await store().eliminarTransferencia('enero');
    balances(1000, 50);
    expect(store().movimientos).toHaveLength(0);
  });

  it('un recordatorio en USD nunca mueve saldos', async () => {
    start([row('2026-12-18', '', { id: 'r', cuenta_id: 'tarjeta', tipo: 'transferencia', notas: '[recordatorio-pago-tarjeta-usd][destino:tarjeta]' })]);
    await store().editarTransferencia('r', values({ monto: 30, descripcion: 'Mínimo' }));
    expect(only()).toMatchObject({ monto: 30, cuenta_id: 'tarjeta' });
    await store().eliminarTransferencia('r');
    balances(1000, 50);
  });

  it('una importada revierte solo su cuenta y no se edita; una conciliada no se elimina', async () => {
    await store().importarMovimientos([row('2026-12-05', 'y-1', { tipo: 'transferencia', notas: '[import:y-1] [flujo:salida]' })], { actualizarSaldos: true });
    balances(900, 50);
    await expect(store().editarTransferencia(only().id, values())).rejects.toThrow('viene del banco');
    await store().eliminarMovimiento(only().id);
    balances(1000, 50);
    start([row('2026-12-05', '', { id: 'c', tipo: 'transferencia', notas: '[calendario-pago-tarjeta][destino:tarjeta] [flujo:salida] [conciliado-import:x]' })]);
    await expect(store().eliminarTransferencia('c')).rejects.toThrow('conciliado');
  });
});
