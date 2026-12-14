import { beforeEach, describe, expect, it, vi } from 'vitest';

const ANA = '00000000-0000-4000-8000-00000000000a';
const LUIS = '00000000-0000-4000-8000-00000000000b';
const KEY = 'fintech_data_v2';

const fake = vi.hoisted(() => {
  type Row = Record<string, any>;
  const tables: Record<string, Row[]> = {};
  const control: { userId: string | null; beforeMovements: null | (() => void); signOutError: Error | null; maxRows: number; failPage: number } = { userId: null, beforeMovements: null, signOutError: null, maxRows: 1000, failPage: 0 };
  const storage = new Map<string, string>();
  const query = (table: string) => {
    const filters: ((row: Row) => boolean)[] = [];
    let inserted: Row[] | null = null;
    let orderKey = '';
    let max = Infinity;
    const builder: any = {
      select: () => builder,
      order: (key: string) => { orderKey = key; return builder; },
      limit: (value: number) => { max = value; return builder; },
      gt: (key: string, value: string) => { filters.push((row) => row[key] > value); return builder; },
      eq: (key: string, value: unknown) => { filters.push((row) => row[key] === value); return builder; },
      insert: (rows: Row[]) => { inserted = rows; return builder; },
      then: (resolve: (value: unknown) => void) => {
        if (table === 'movimientos') control.beforeMovements?.();
        if (inserted) (tables[table] ||= []).push(...inserted);
        if (table === 'movimientos' && control.failPage && --control.failPage === 0) return resolve({ data: null, error: new Error('red'), count: null });
        const rows = (tables[table] || []).filter((row) => filters.every((filter) => filter(row)));
        if (orderKey) rows.sort((a, b) => a[orderKey] < b[orderKey] ? -1 : 1);
        // Like Supabase: silently cut to the server's maximum.
        resolve({ data: inserted || rows.slice(0, Math.min(max, control.maxRows)), error: null, count: rows.length });
      },
    };
    return builder;
  };
  const supabase = {
    from: query,
    auth: {
      getSession: async () => ({ data: { session: control.userId ? { user: { id: control.userId } } : null } }),
      signOut: async () => {
        if (!control.signOutError) control.userId = null;
        return { error: control.signOutError };
      },
    },
  };
  return { tables, control, storage, supabase };
});

vi.mock('../lib/supabase', () => ({ supabase: fake.supabase }));
vi.stubGlobal('localStorage', {
  getItem: (key: string) => fake.storage.get(key) ?? null,
  setItem: (key: string, value: string) => { fake.storage.set(key, value); },
  removeItem: (key: string) => { fake.storage.delete(key); },
});
const alert = vi.fn();
vi.stubGlobal('window', { alert });

const { useFinanceStore } = await import('./useFinanceStore');
const { useAuthStore } = await import('./useAuthStore');
const load = () => useFinanceStore.getState().cargarDatos();
const saved = () => JSON.parse(fake.storage.get(KEY) || 'null');
const goal = (user_id: string, nombre: string) => ({ id: nombre, user_id, nombre, monto_objetivo: 100, monto_actual: 10, moneda: 'COP' });

beforeEach(async () => {
  fake.control.userId = null;
  fake.control.beforeMovements = null;
  fake.control.signOutError = null;
  fake.control.maxRows = 1000;
  fake.control.failPage = 0;
  await load();
  fake.storage.clear();
  alert.mockClear();
  fake.tables.cuentas = [ANA, LUIS].map((user_id) => ({ id: `cuenta-${user_id}`, user_id, nombre: 'Banco', tipo: 'banco', moneda: 'COP', saldo_actual: 1 }));
  fake.tables.movimientos = [];
  fake.tables.metas_ahorro = [goal(ANA, 'Viaje de Ana')];
});

describe('datos guardados en el navegador', () => {
  it('se borran al cerrar sesión', async () => {
    fake.control.userId = ANA;
    await load();
    expect(saved().userId).toBe(ANA);
    await useAuthStore.getState().signOut();
    await load();
    expect(saved()).toBeNull();
    expect(useFinanceStore.getState().cuentas).toEqual([]);
  });

  it('otra cuenta no hereda las metas del usuario anterior, aunque este no cerrara sesión', async () => {
    // Snapshot saved by a previous version, without an explicit owner.
    fake.storage.set(KEY, JSON.stringify({ cuentas: fake.tables.cuentas.slice(0, 1), metasAhorro: [goal(ANA, 'Viaje de Ana')] }));
    fake.control.userId = LUIS;
    await load();
    expect(fake.tables.metas_ahorro.filter((item) => item.user_id === LUIS)).toEqual([]);
    expect(useFinanceStore.getState().metasAhorro).toEqual([]);
    expect(saved().userId).toBe(LUIS);
  });

  it('conserva, solo para su dueño, las metas que aún no estaban en la nube', async () => {
    fake.storage.set(KEY, JSON.stringify({ userId: ANA, cuentas: [{ user_id: ANA }], metasAhorro: [goal(ANA, 'Sin migrar')] }));
    await load();
    expect(Object.keys(saved())).toEqual(['userId', 'metasAhorro']);
    fake.control.userId = ANA;
    await load();
    expect(useFinanceStore.getState().metasAhorro.map((item) => item.nombre)).toEqual(['Viaje de Ana', 'Sin migrar']);
  });

  it('una carga en curso no vuelve a guardar los datos después de cerrar sesión', async () => {
    fake.control.userId = ANA;
    fake.control.beforeMovements = () => { fake.control.userId = null; };
    await load();
    expect(saved()).toBeNull();
    expect(useFinanceStore.getState().cuentas).toEqual([]);
  });

  it('si no se puede cerrar la sesión, lo avisa y no finge que se cerró', async () => {
    useAuthStore.setState({ user: { id: ANA } as any });
    fake.control.signOutError = new Error('sin conexión');
    await useAuthStore.getState().signOut();
    expect(alert).toHaveBeenCalledOnce();
    expect(useAuthStore.getState().user?.id).toBe(ANA);
  });
});

describe('más movimientos que el máximo por consulta', () => {
  const addMovements = (total: number) => {
    fake.tables.movimientos = Array.from({ length: total }, (_, index) => ({
      // Ids unrelated to the date order, as with random uuids.
      id: String((index * 7919) % 100003).padStart(6, '0'),
      user_id: ANA, cuenta_id: 'c', tipo: 'gasto', estado: 'completado', moneda: 'COP', monto: 1, descripcion: 'x', notas: '',
      fecha: new Date(Date.UTC(2020, 0, 1 + index)).toISOString().slice(0, 10),
    }));
    fake.tables.movimientos.push({ ...fake.tables.movimientos[0], id: 'ajeno', user_id: LUIS });
    fake.control.userId = ANA;
  };

  it.each([[0, 1000], [1000, 1000], [2350, 1000], [2350, 500]])('carga %i movimientos con máximo %i', async (total, maxRows) => {
    addMovements(total);
    fake.control.maxRows = maxRows;
    await load();
    const loaded = useFinanceStore.getState().movimientos;
    expect(new Set(loaded.map((item) => item.id)).size).toBe(total);
    expect(loaded).toHaveLength(total);
    const dates = loaded.map((item) => item.fecha);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it('si falla una página avisa y no muestra una lista incompleta', async () => {
    addMovements(2350);
    fake.control.failPage = 2;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await load();
    expect(useFinanceStore.getState().movimientos).toEqual([]);
    expect(useFinanceStore.getState().syncError).toBeTruthy();
  });
});
