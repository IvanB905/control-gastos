import { create } from 'zustand';
import type { Cuenta, Categoria, Movimiento, Presupuesto, MetaAhorro, ResumenMensual, TipoMoneda } from '../types';
import { supabase } from '../lib/supabase';
import { countsTowardAvailableBalance } from '../lib/utils';
import { importMarker } from '../lib/bankCsv';
import { comesFromImport, isUnapplied, movementBalanceDelta, needsBalanceUpdate, roundMoney, withPaidElsewhere, withUnapplied, withoutUnapplied } from '../lib/importBalance';
import { appliedSides, isEditableTransfer, notesAfterSnapshot, transferBalanceChanges, transferKind, withAppliedSides, type TransferSide, type TransferValues } from '../lib/transfers';

const DEFAULT_CATEGORIAS: Categoria[] = [
  { id: 'cat1', user_id: 'user1', nombre: 'Mercado & Supermercado', tipo: 'gasto', icono: 'Utensils', color: '#EF4444' },
  { id: 'cat2', user_id: 'user1', nombre: 'Transporte & Gasolina', tipo: 'gasto', icono: 'Car', color: '#F97316' },
  { id: 'cat3', user_id: 'user1', nombre: 'Servicios Públicos (Luz/Agua)', tipo: 'gasto', icono: 'Home', color: '#8B5CF6' },
  { id: 'cat4', user_id: 'user1', nombre: 'Ocio, Cine & Suscripciones', tipo: 'gasto', icono: 'Tv', color: '#EC4899' },
  { id: 'cat5', user_id: 'user1', nombre: 'Salud & Medicamentos', tipo: 'gasto', icono: 'HeartPulse', color: '#06B6D4' },
  { id: 'cat6', user_id: 'user1', nombre: 'Salario / Quincena', tipo: 'ingreso', icono: 'Briefcase', color: '#10B981' },
  { id: 'cat7', user_id: 'user1', nombre: 'Freelance / Honorarios', tipo: 'ingreso', icono: 'Laptop', color: '#3B82F6' },
  { id: 'cat8', user_id: 'user1', nombre: 'Rendimientos / Inversiones', tipo: 'ingreso', icono: 'TrendingUp', color: '#84CC16' },
];

const DEFAULT_MOVIMIENTOS: Movimiento[] = [];

const DEFAULT_PRESUPUESTOS: Presupuesto[] = [];

const DEFAULT_METAS_AHORRO: MetaAhorro[] = [];

interface FinanceState {
  cuentas: Cuenta[];
  categorias: Categoria[];
  movimientos: Movimiento[];
  presupuestos: Presupuesto[];
  metasAhorro: MetaAhorro[];
  isLoading: boolean;
  syncError: string | null;
  resumenCOP: ResumenMensual;
  resumenUSD: ResumenMensual;
  
  cargarDatos: () => Promise<void>;
  agregarMovimiento: (movimiento: Omit<Movimiento, 'id' | 'created_at'>) => Promise<void>;
  programarPagoTarjeta: (datos: { origenId: string; destinoId: string; monto: number; fecha: string; descripcion: string }) => Promise<void>;
  programarRecordatorioTarjetaUSD: (datos: { cuentaId: string; monto: number; fecha: string; descripcion: string }) => Promise<void>;
  actualizarFechaRecordatorioTarjetaUSD: (id: string, fecha: string) => Promise<void>;
  marcarPagoPendiente: (id: string) => Promise<void>;
  marcarPagoYaDescontado: (id: string) => Promise<void>;
  marcarRecordatorioTarjetaUSD: (id: string) => Promise<void>;
  registrarMovimientoNotificacion: (movimiento: Omit<Movimiento, 'id' | 'created_at'>, notificationId: string, transfer?: { flow: 'entrada' | 'salida'; counterpartId?: string }) => Promise<void>;
  importarMovimientos: (movimientos: Omit<Movimiento, 'id' | 'created_at'>[], opciones?: { actualizarSaldos?: boolean }) => Promise<void>;
  reconciliarPagosImportados: () => Promise<{ pagosConciliados: number; abonoTarjeta: number; tarjetasPorConfirmar: number }>;
  reconciliarSaldosImportados: () => Promise<{ movimientosAplicados: number; cuentasActualizadas: number }>;
  editarMovimiento: (id: string, updated: Partial<Movimiento>) => Promise<void>;
  eliminarMovimiento: (id: string) => Promise<void>;
  /** ladosAplicados: balances that include the transfer today; by default, the recorded ones. */
  editarTransferencia: (id: string, valores: TransferValues, ladosAplicados?: TransferSide[]) => Promise<void>;
  eliminarTransferencia: (id: string, ladosAplicados?: TransferSide[]) => Promise<void>;
  agregarCuenta: (cuenta: Omit<Cuenta, 'id' | 'created_at' | 'saldo_actual' | 'user_id'>) => Promise<void>;
  actualizarSaldoCuenta: (id: string, saldoActual: number, saldoFecha: string, ingresoMensualEstimado?: number) => Promise<void>;
  eliminarCuenta: (id: string) => Promise<void>;
  consolidarCuentas: (origenId: string, destinoId: string) => Promise<number>;
  realizarTransferencia: (origenId: string, destinoId: string, monto: number, descripcion: string, fecha: string) => Promise<void>;
  agregarPresupuesto: (presupuesto: Omit<Presupuesto, 'id' | 'user_id'>) => Promise<void>;
  editarPresupuesto: (id: string, updated: Pick<Presupuesto, 'categoria_id' | 'monto_limite' | 'moneda'>) => Promise<void>;
  eliminarPresupuesto: (id: string) => Promise<void>;
  agregarMetaAhorro: (meta: Omit<MetaAhorro, 'id' | 'user_id'>) => Promise<void>;
  abonarAMetaAhorro: (id: string, monto: number) => Promise<void>;
  eliminarMetaAhorro: (id: string) => Promise<void>;
  agregarCategoria: (cat: Omit<Categoria, 'id' | 'user_id'>) => Promise<void>;
  eliminarCategoria: (id: string) => Promise<void>;
  calcularResumenes: () => void;
}

const LOCAL_STORAGE_KEY = 'fintech_data_v2';
const CARD_PAYMENT_MARKER = '[calendario-pago-tarjeta]';
const USD_CARD_REMINDER_MARKER = '[recordatorio-pago-tarjeta-usd]';
const budgetConflictMessage = 'Ya hay un presupuesto para esta categoría y este mes. Si está en otra moneda, falta aplicar en Supabase la actualización 20261214_budget_currency_and_security.sql.';
const reconciledImportMarker = (movementId: string) => `[conciliado-a-plan:${movementId}]`;
const reconciliationNote = (movementId: string) => `[conciliado-import:${movementId}]`;
const linkedPaidPlanMarker = (movementId: string) => `[pago-vinculado-plan:${movementId}]`;

function withoutTransferFlow(notes?: string | null) {
  return (notes || '').replace(/\[flujo:(?:entrada|salida)\]/g, '').trim();
}

// A plan that replaces an imported row takes over its effect on the balance.
const inheritUnapplied = (planNotes: string, importedNotes?: string | null) =>
  isUnapplied(importedNotes) ? withUnapplied(planNotes) : planNotes;

function getScheduledTransferDestination(notas?: string) {
  return notas?.match(/\[destino:([^\]]+)\]/)?.[1] || null;
}

const loadSavedData = () => {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return null;
};

// Rows saved before the snapshot had an owner still carry the Supabase user id.
const snapshotOwner = (snapshot: any): string | null => {
  if (typeof snapshot?.userId === 'string') return snapshot.userId;
  const rows = [snapshot?.cuentas, snapshot?.movimientos, snapshot?.categorias, snapshot?.metasAhorro].flatMap((list) => Array.isArray(list) ? list : []);
  return rows.map((row) => row?.user_id).find((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)) || null;
};

const savedLocalData = loadSavedData();
// Whose data is in memory and in this browser.
let dataOwnerId = snapshotOwner(savedLocalData);

/**
 * Removes the signed-out user's data from this browser. The cloud keeps
 * everything except goals never migrated to it: those stay, tagged with their
 * owner, so that no other account can read or inherit them.
 */
const clearLocalData = () => {
  try {
    const snapshot = loadSavedData();
    const owner = snapshotOwner(snapshot);
    if (!owner) return;
    const goals = Array.isArray(snapshot.metasAhorro) ? snapshot.metasAhorro : [];
    if (goals.length && localStorage.getItem(savingsGoalsMigrationKey(owner)) !== '1') {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify({ userId: owner, metasAhorro: goals }));
    } else localStorage.removeItem(LOCAL_STORAGE_KEY);
  } catch (e) {}
};

const persistLocally = (state: FinanceState) => {
  try {
    localStorage.setItem(
      LOCAL_STORAGE_KEY,
      JSON.stringify({
        userId: dataOwnerId,
        cuentas: state.cuentas,
        categorias: state.categorias,
        movimientos: state.movimientos,
        presupuestos: state.presupuestos,
        metasAhorro: state.metasAhorro,
      })
    );
  } catch (e) {}
};

const normalizeSyncKey = (value: unknown) => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLocaleLowerCase('es-CO');
const accountSyncKey = (account: Cuenta) => [normalizeSyncKey(account.nombre), account.tipo, account.moneda].join('|');
const savingsGoalSyncKey = (goal: Pick<MetaAhorro, 'nombre' | 'moneda'>) => `${normalizeSyncKey(goal.nombre)}|${goal.moneda}`;
const savingsGoalsMigrationKey = (userId: string) => `fintech_metas_ahorro_migradas_v1:${userId}`;
const savingsGoalsSchemaMessage = 'Falta crear la tabla de metas en Supabase. Ejecuta database/migrations/20261119_sync_savings_goals.sql y luego reintenta la sincronización.';
const normalizeSavingsGoal = (goal: MetaAhorro): MetaAhorro => ({
  ...goal,
  monto_objetivo: Number(goal.monto_objetivo),
  monto_actual: Number(goal.monto_actual),
});

const isMissingSavingsGoalsTable = (error: { code?: string; message?: string }) =>
  error.code === '42P01' || error.code === 'PGRST205'
  || /metas_ahorro.*(does not exist|schema cache|not find)/i.test(error.message || '');

async function loadAndMigrateSavingsGoals(userId: string, legacyGoals: MetaAhorro[]) {
  const cloudResult = await supabase.from('metas_ahorro').select('*').eq('user_id', userId);
  if (cloudResult.error) {
    if (isMissingSavingsGoalsTable(cloudResult.error)) return { metasAhorro: legacyGoals, schemaMissing: true };
    throw cloudResult.error;
  }

  const cloudGoals = ((cloudResult.data || []) as MetaAhorro[]).map(normalizeSavingsGoal);
  const migrationKey = savingsGoalsMigrationKey(userId);
  let alreadyMigrated = false;
  try { alreadyMigrated = localStorage.getItem(migrationKey) === '1'; } catch (error) {}

  if (!alreadyMigrated) {
    const knownGoals = new Set(cloudGoals.map(savingsGoalSyncKey));
    const goalsToMigrate = legacyGoals.filter((goal) => {
      const isValid = typeof goal.nombre === 'string' && goal.nombre.trim().length > 0
        && (goal.moneda === 'COP' || goal.moneda === 'USD')
        && Number.isFinite(Number(goal.monto_objetivo)) && Number(goal.monto_objetivo) > 0
        && Number.isFinite(Number(goal.monto_actual)) && Number(goal.monto_actual) >= 0;
      if (!isValid) return false;
      const key = savingsGoalSyncKey(goal);
      if (knownGoals.has(key)) return false;
      knownGoals.add(key);
      return true;
    }).map((goal) => ({
      user_id: userId,
      nombre: goal.nombre.trim(),
      monto_objetivo: Number(goal.monto_objetivo),
      monto_actual: Number(goal.monto_actual),
      moneda: goal.moneda,
      fecha_limite: goal.fecha_limite || null,
      color: goal.color || '#10B981',
      icono: goal.icono || 'Target',
    }));

    if (goalsToMigrate.length) {
      const insertResult = await supabase.from('metas_ahorro').insert(goalsToMigrate).select('*');
      if (insertResult.error) throw insertResult.error;
      cloudGoals.push(...((insertResult.data || []) as MetaAhorro[]).map(normalizeSavingsGoal));
    }
    try { localStorage.setItem(migrationKey, '1'); } catch (error) {}
  }

  return { metasAhorro: cloudGoals, schemaMissing: false };
}

const movementSyncKey = (movement: Movimiento, accountIdentity?: string) => {
  const importId = movement.notas?.match(/\[import:([a-z0-9-]+)\]/i)?.[1];
  if (importId) return 'import:' + importId;
  return [
    accountIdentity || movement.cuenta_id,
    movement.fecha,
    movement.tipo,
    Number(movement.monto).toFixed(2),
    normalizeSyncKey(movement.descripcion),
    movement.moneda,
  ].join('|');
};

const dedupeImportedMovements = (movements: Movimiento[]) => {
  const seenMarkers = new Set<string>();
  return movements.filter((movement) => {
    const importId = movement.notas?.match(/\[import:([a-z0-9-]+)\]/i)?.[1];
    if (!importId) return true;
    if (seenMarkers.has(importId)) return false;
    seenMarkers.add(importId);
    return true;
  });
};

const insertRowsWithSchemaFallback = async (table: 'cuentas' | 'categorias' | 'movimientos' | 'presupuestos', rows: Record<string, unknown>[]) => {
  const payload = rows.map((row) => ({ ...row }));
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = await supabase.from(table).insert(payload).select();
    if (!result.error) return result;
    const missingColumn = result.error.code === 'PGRST204'
      ? result.error.message.match(/Could not find the '([^']+)' column/)?.[1]
      : undefined;
    if (!missingColumn || !payload.some((row) => missingColumn in row)) return result;
    payload.forEach((row) => { delete row[missingColumn]; });
  }
  throw new Error(`La tabla ${table} no acepta el formato de datos de esta app.`);
};

const updateRowWithSchemaFallback = async (table: 'cuentas', values: Record<string, unknown>, id: string, userId: string) => {
  const payload = { ...values };
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = await supabase.from(table).update(payload).eq('id', id).eq('user_id', userId).select('id');
    if (!result.error) return result;
    const missingColumn = result.error.code === 'PGRST204'
      ? result.error.message.match(/Could not find the '([^']+)' column/)?.[1]
      : undefined;
    if (!missingColumn || !(missingColumn in payload)) return result;
    delete payload[missingColumn];
  }
  throw new Error(`La tabla ${table} no acepta la actualización de saldo.`);
};

/**
 * Supabase returns at most 1,000 rows per request (less if the project says
 * so), without any warning. Reads page by page, following the id so that rows
 * added or deleted meanwhile cannot shift the pages.
 */
const fetchAllRows = async <T extends { id: string }>(table: 'movimientos' | 'presupuestos', userId: string): Promise<T[]> => {
  const rows: T[] = [];
  for (;;) {
    let query = supabase.from(table).select('*', { count: 'exact' }).eq('user_id', userId);
    if (rows.length) query = query.gt('id', rows[rows.length - 1].id);
    const { data, error, count } = await query.order('id').limit(1000);
    if (error) throw error;
    const page = (data || []) as T[];
    rows.push(...page);
    // count covers this page and everything after it.
    if (!page.length || (count !== null && page.length >= count)) return rows;
  }
};

const newestFirst = (a: Movimiento, b: Movimiento) =>
  b.fecha.localeCompare(a.fecha) || (b.created_at || '').localeCompare(a.created_at || '');

type AccountBalance = Pick<Cuenta, 'id' | 'saldo_actual' | 'saldo_fecha'>;

const readBalances = async (accountIds: string[], userId: string): Promise<AccountBalance[]> => {
  const { data, error } = await supabase.from('cuentas')
    .select('id, saldo_actual, saldo_fecha')
    .eq('user_id', userId)
    .in('id', accountIds);
  if (error) throw error;
  if (accountIds.some((id) => !data?.some((row) => row.id === id))) throw new Error('No se encontraron todas las cuentas en tu perfil. Recarga los datos e inténtalo de nuevo.');
  return (data as AccountBalance[]).map((row) => ({ ...row, saldo_actual: Number(row.saldo_actual) }));
};

// Writes absolute balances. The movements trigger adjusts saldo_actual on its
// own, so callers read the balance BEFORE touching movements and write the
// final value AFTER; adding a delta to a later read would count it twice.
const writeBalances = async (balances: AccountBalance[], userId: string) => {
  for (const balance of balances) {
    const { data, error } = await supabase.from('cuentas')
      .update({ saldo_actual: balance.saldo_actual, saldo_fecha: balance.saldo_fecha || null })
      .eq('id', balance.id)
      .eq('user_id', userId)
      .select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('No se pudo guardar el saldo de una cuenta.');
  }
};

// Transfers without notification_id are ignored by the balance trigger, so both
// balances are written here, together with the movement or not at all.
const changeBalancesAnd = async <T>(changes: Map<string, number>, userId: string, save: () => Promise<T>) => {
  const before = changes.size ? await readBalances([...changes.keys()], userId) : [];
  const after = before.map((balance) => ({ ...balance, saldo_actual: roundMoney(balance.saldo_actual + changes.get(balance.id)!) }));
  try {
    await writeBalances(after, userId);
    return { result: await save(), balances: after };
  } catch (error) {
    try { await writeBalances(before, userId); } catch {
      useFinanceStore.setState({ syncError: 'El cambio de la transferencia quedó incompleto. Recarga los datos y revisa el saldo de las dos cuentas.' });
    }
    throw error;
  }
};

const saveNotes = async (rows: { id: string; notas: string }[], userId: string) => {
  for (const row of rows) {
    const { data, error } = await supabase.from('movimientos')
      .update({ notas: row.notas })
      .eq('id', row.id)
      .eq('user_id', userId)
      .select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('Un movimiento cambió en otra sesión. Recarga los datos e inténtalo de nuevo.');
  }
};

// Merges this browser's saved finance data into the authenticated user's cloud data.
// Natural keys make repeated sign-ins safe and preserve existing cloud records.
const performLocalDataSync = async (userId: string, local: Pick<FinanceState, 'cuentas' | 'categorias' | 'movimientos' | 'presupuestos'>) => {
  const accountResult = await supabase.from('cuentas').select('*').eq('user_id', userId);
  if (accountResult.error) throw accountResult.error;
  const cloudAccounts = (accountResult.data || []) as Cuenta[];
  const accountIds = new Map<string, string>();
  const localAccountByCloudId = new Map<string, Cuenta>();
  const accountKey = accountSyncKey;

  for (const localAccount of local.cuentas) {
    const key = accountKey(localAccount);
    let cloudAccount = cloudAccounts.find((account) => accountKey(account) === key);
    if (!cloudAccount) {
      const { id: _id, created_at: _createdAt, ...payload } = localAccount;
      const result = await insertRowsWithSchemaFallback('cuentas', [{ ...payload, user_id: userId }]);
      if (result.error || !result.data) throw result.error || new Error('No se pudo sincronizar una cuenta.');
      cloudAccount = (result.data[0]) as Cuenta;
      cloudAccounts.push(cloudAccount);
    } else if ((localAccount.saldo_fecha || '') > (cloudAccount.saldo_fecha || '')) {
      const result = await updateRowWithSchemaFallback('cuentas', { saldo_actual: localAccount.saldo_actual, saldo_fecha: localAccount.saldo_fecha }, cloudAccount.id, userId);
      if (result.error) throw result.error;
      cloudAccount = { ...cloudAccount, saldo_actual: localAccount.saldo_actual, saldo_fecha: localAccount.saldo_fecha };
      cloudAccounts[cloudAccounts.findIndex((account) => accountKey(account) === key)] = cloudAccount;
    }
    accountIds.set(localAccount.id, cloudAccount.id);
    localAccountByCloudId.set(cloudAccount.id, localAccount);
  }

  const categoryResult = await supabase.from('categorias').select('*').eq('user_id', userId);
  if (categoryResult.error) throw categoryResult.error;
  const cloudCategories = (categoryResult.data || []) as Categoria[];
  const categoryIds = new Map<string, string>();
  const categoryKey = (category: Categoria) => `${normalizeSyncKey(category.nombre)}|${category.tipo}`;

  for (const localCategory of local.categorias) {
    const key = categoryKey(localCategory);
    let cloudCategory = cloudCategories.find((category) => categoryKey(category) === key);
    if (!cloudCategory) {
      const { id: _id, created_at: _createdAt, ...payload } = localCategory;
      const result = await insertRowsWithSchemaFallback('categorias', [{ ...payload, user_id: userId }]);
      if (result.error || !result.data) throw result.error || new Error('No se pudo sincronizar una categoría.');
      cloudCategory = result.data[0] as Categoria;
      cloudCategories.push(cloudCategory);
    }
    categoryIds.set(localCategory.id, cloudCategory.id);
  }

  const accountCurrencyById = new Map(cloudAccounts.map((account) => [account.id, account.moneda]));
  const cloudMovements = (await fetchAllRows<Movimiento>('movimientos', userId)).map((movement) => ({
    ...movement,
    moneda: movement.moneda || accountCurrencyById.get(movement.cuenta_id) || 'COP',
  }));
  const cloudAccountIdentityById = new Map(cloudAccounts.map((account) => [account.id, accountKey(account)]));
  const dedupedCloudMovements = dedupeImportedMovements(cloudMovements);
  const knownMovementKeys = new Set(dedupedCloudMovements.map((movement) =>
    movementSyncKey(movement, cloudAccountIdentityById.get(movement.cuenta_id))
  ));
  const missingMovements = local.movimientos.flatMap((movement) => {
    const mappedAccount = accountIds.get(movement.cuenta_id);
    if (!mappedAccount) return [];
    const synced = {
      ...movement,
      user_id: userId,
      cuenta_id: mappedAccount,
      categoria_id: movement.categoria_id ? categoryIds.get(movement.categoria_id) || null : null,
    };
    const key = movementSyncKey(synced, cloudAccountIdentityById.get(mappedAccount));
    if (knownMovementKeys.has(key)) return [];
    knownMovementKeys.add(key);
    const { id: _id, created_at: _createdAt, cuenta: _account, categoria: _category, ...payload } = synced;
    return [payload];
  });
  if (missingMovements.length) {
    const result = await insertRowsWithSchemaFallback('movimientos', missingMovements);
    if (result.error) throw result.error;
    dedupedCloudMovements.push(...((result.data || []) as Movimiento[]).map((movement) => ({
      ...movement,
      moneda: movement.moneda || accountCurrencyById.get(movement.cuenta_id) || 'COP',
    })));
  }

  const cloudBudgets = await fetchAllRows<Presupuesto>('presupuestos', userId);
  const budgetKey = (budget: Presupuesto) => [budget.categoria_id, budget.monto_limite, budget.moneda, budget.mes, budget.anio].join('|');
  const knownBudgetKeys = new Set(cloudBudgets.map(budgetKey));
  const missingBudgets = local.presupuestos.flatMap((budget) => {
    const mappedCategory = categoryIds.get(budget.categoria_id);
    if (!mappedCategory) return [];
    const synced = { ...budget, user_id: userId, categoria_id: mappedCategory };
    if (knownBudgetKeys.has(budgetKey(synced))) return [];
    knownBudgetKeys.add(budgetKey(synced));
    const { id: _id, categoria: _category, gasto_actual: _spent, ...payload } = synced;
    return [payload];
  });
  if (missingBudgets.length) {
    const result = await insertRowsWithSchemaFallback('presupuestos', missingBudgets);
    if (result.error) throw result.error;
    cloudBudgets.push(...((result.data || []) as Presupuesto[]));
  }

  // The database movement trigger recalculates balances while inserting history.
  // Restore each account's chosen snapshot after the historical rows are merged.
  for (const accountId of accountIds.values()) {
    const target = cloudAccounts.find((account) => account.id === accountId);
    if (!target) continue;
    const result = await updateRowWithSchemaFallback('cuentas', { saldo_actual: target.saldo_actual, saldo_fecha: target.saldo_fecha || null }, accountId, userId);
    if (result.error) throw result.error;
  }

  const accountsForState = cloudAccounts.map((account) => {
    const localAccount = localAccountByCloudId.get(account.id);
    return localAccount ? {
      ...account,
      ingreso_mensual_estimado: account.ingreso_mensual_estimado ?? localAccount.ingreso_mensual_estimado,
      aporte_mensual: account.aporte_mensual ?? localAccount.aporte_mensual,
      plazo_meses: account.plazo_meses ?? localAccount.plazo_meses,
      limite_credito: account.limite_credito ?? localAccount.limite_credito,
      saldo_fecha: account.saldo_fecha ?? localAccount.saldo_fecha,
    } : account;
  });
  const localBudgetByCloudKey = new Map(local.presupuestos.map((budget) => {
    const mappedCategory = categoryIds.get(budget.categoria_id) || budget.categoria_id;
    return [[mappedCategory, budget.mes, budget.anio].join('|'), budget];
  }));
  const budgetsForState = cloudBudgets.map((budget) => {
    const localBudget = localBudgetByCloudKey.get([budget.categoria_id, budget.mes, budget.anio].join('|'));
    return { ...budget, moneda: budget.moneda || localBudget?.moneda || 'COP' };
  });
  return { cuentas: accountsForState, categorias: cloudCategories, movimientos: dedupedCloudMovements, presupuestos: budgetsForState };
};

const localSyncsInFlight = new Map<string, ReturnType<typeof performLocalDataSync>>();
const syncLocalDataToCloud = (userId: string, local: Pick<FinanceState, 'cuentas' | 'categorias' | 'movimientos' | 'presupuestos'>) => {
  const ongoing = localSyncsInFlight.get(userId);
  if (ongoing) return ongoing;
  const sync = performLocalDataSync(userId, local);
  localSyncsInFlight.set(userId, sync);
  void sync.finally(() => localSyncsInFlight.delete(userId));
  return sync;
};

export const useFinanceStore = create<FinanceState>((set, get) => ({
  cuentas: savedLocalData?.cuentas || [],
  categorias: savedLocalData?.categorias || DEFAULT_CATEGORIAS,
  movimientos: savedLocalData?.movimientos || DEFAULT_MOVIMIENTOS,
  presupuestos: savedLocalData?.presupuestos || DEFAULT_PRESUPUESTOS,
  metasAhorro: DEFAULT_METAS_AHORRO,
  isLoading: false,
  syncError: null,
  resumenCOP: {
    total_ingresos: 0,
    total_gastos: 0,
    balance: 0,
    gastos_pendientes: 0,
  },
  resumenUSD: {
    total_ingresos: 0,
    total_gastos: 0,
    balance: 0,
    gastos_pendientes: 0,
  },

  calcularResumenes: () => {
    const { movimientos, presupuestos } = get();
    
    let cop_ingresos = 0;
    let cop_gastos = 0;
    let cop_pendientes = 0;

    let usd_ingresos = 0;
    let usd_gastos = 0;
    let usd_pendientes = 0;

    movimientos.forEach((m) => {
      if (m.tipo === 'transferencia') return;

      const isCOP = m.moneda === 'COP';

      if (m.estado === 'completado') {
        if (m.tipo === 'ingreso') {
          if (isCOP) cop_ingresos += m.monto;
          else usd_ingresos += m.monto;
        }
        if (m.tipo === 'gasto') {
          if (isCOP) {
            cop_gastos += m.monto;
          } else {
            usd_gastos += m.monto;
          }
        }
      } else if (m.estado === 'pendiente' && m.tipo === 'gasto') {
        if (isCOP) cop_pendientes += m.monto;
        else usd_pendientes += m.monto;
      }
    });

    // Cada presupuesto suma solo los gastos del mes y año que le corresponden.
    const presupuestosActualizados = presupuestos.map((p) => {
      const gasto = movimientos.reduce((total, movimiento) => {
        const [year, month] = movimiento.fecha.split('-').map(Number);
        if (
          movimiento.tipo === 'gasto'
          && movimiento.estado === 'completado'
          && movimiento.categoria_id === p.categoria_id
          && movimiento.moneda === p.moneda
          && month === p.mes
          && year === p.anio
        ) return total + movimiento.monto;
        return total;
      }, 0);
      return { ...p, gasto_actual: gasto };
    });

    set({
      presupuestos: presupuestosActualizados,
      resumenCOP: {
        total_ingresos: cop_ingresos,
        total_gastos: cop_gastos,
        balance: cop_ingresos - cop_gastos,
        gastos_pendientes: cop_pendientes,
      },
      resumenUSD: {
        total_ingresos: usd_ingresos,
        total_gastos: usd_gastos,
        balance: usd_ingresos - usd_gastos,
        gastos_pendientes: usd_pendientes,
      },
    });
  },

  cargarDatos: async () => {
    set({ isLoading: true, syncError: null });
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        clearLocalData();
        dataOwnerId = null;
        set({ cuentas: [], categorias: [], movimientos: [], presupuestos: [], metasAhorro: [] });
        get().calcularResumenes();
        set({ isLoading: false });
        return;
      }

      const userId = session.user.id;
      if (dataOwnerId && dataOwnerId !== userId) {
        set({ cuentas: [], categorias: [], movimientos: [], presupuestos: [], metasAhorro: [] });
      }
      dataOwnerId = userId;
      // The session may close or change while the requests are in flight.
      const sessionChanged = async () => {
        const { data } = await supabase.auth.getSession();
        return data.session?.user.id !== userId;
      };

      const savedSnapshot = loadSavedData();
      const savedOwner = snapshotOwner(savedSnapshot);
      const localSnapshot = savedOwner && savedOwner !== userId ? null : savedSnapshot;
      const localGoals = Array.isArray(localSnapshot?.metasAhorro) ? localSnapshot.metasAhorro as MetaAhorro[] : [];
      const goalSync = await loadAndMigrateSavingsGoals(userId, localGoals);
      const localDataNeedsSync = Boolean(localSnapshot && (
        (Array.isArray(localSnapshot.movimientos) && localSnapshot.movimientos.length > 0)
        || (Array.isArray(localSnapshot.presupuestos) && localSnapshot.presupuestos.length > 0)
        || (Array.isArray(localSnapshot.cuentas) && localSnapshot.cuentas.length > 0)
        || (Array.isArray(localSnapshot.categorias) && localSnapshot.categorias.some((localCategory: Categoria) =>
          !DEFAULT_CATEGORIAS.some((defaultCategory) => normalizeSyncKey(defaultCategory.nombre) === normalizeSyncKey(localCategory.nombre)
            && defaultCategory.tipo === localCategory.tipo)))
      ));

      if (localDataNeedsSync) {
        // Only migrate browser-only data into a brand-new cloud profile. Re-running
        // this merge on every load can restore cloud rows the user already deleted.
        const [cloudAccounts, cloudCategories, cloudMovements, cloudBudgets] = await Promise.all([
          supabase.from('cuentas').select('id').eq('user_id', userId).limit(1),
          supabase.from('categorias').select('id').eq('user_id', userId).limit(1),
          supabase.from('movimientos').select('id').eq('user_id', userId).limit(1),
          supabase.from('presupuestos').select('id').eq('user_id', userId).limit(1),
        ]);
        const migrationCheckError = [cloudAccounts.error, cloudCategories.error, cloudMovements.error, cloudBudgets.error].find(Boolean);
        if (migrationCheckError) throw migrationCheckError;
        const cloudProfileHasData = [cloudAccounts.data, cloudCategories.data, cloudMovements.data, cloudBudgets.data]
          .some((rows) => (rows?.length || 0) > 0);

        if (!cloudProfileHasData) {
          const synced = await syncLocalDataToCloud(userId, {
            cuentas: localSnapshot.cuentas || [],
            categorias: localSnapshot.categorias || [],
            movimientos: localSnapshot.movimientos || [],
            presupuestos: localSnapshot.presupuestos || [],
          });
          if (await sessionChanged()) return;
          set({
            ...synced,
            metasAhorro: goalSync.metasAhorro,
            syncError: goalSync.schemaMissing ? savingsGoalsSchemaMessage : null,
          });
          get().calcularResumenes();
          persistLocally(get());
          set({ isLoading: false });
          return;
        }
      }

      const [resCuentas, resCategorias, movimientos, presupuestos] = await Promise.all([
        supabase.from('cuentas').select('*').eq('user_id', userId),
        supabase.from('categorias').select('*').eq('user_id', userId),
        fetchAllRows<Movimiento>('movimientos', userId),
        fetchAllRows<Presupuesto>('presupuestos', userId),
      ]);

      const queryError = [resCuentas.error, resCategorias.error].find(Boolean);
      if (queryError) throw queryError;
      if (await sessionChanged()) return;
      set({
        cuentas: resCuentas.data || [],
        categorias: resCategorias.data || [],
        movimientos: dedupeImportedMovements(movimientos.sort(newestFirst)),
        presupuestos,
        metasAhorro: goalSync.metasAhorro,
        syncError: goalSync.schemaMissing ? savingsGoalsSchemaMessage : null,
      });

      get().calcularResumenes();
      persistLocally(get());
    } catch (error) {
      const detail = error instanceof Error ? error.message : JSON.stringify(error);
      console.error('Error al cargar datos desde Supabase:', detail);
      set({ syncError: 'No se pudieron sincronizar tus datos con tu cuenta. Revisa la configuración de Supabase y vuelve a intentar.' });
    } finally {
      set({ isLoading: false });
    }
  },

  agregarMovimiento: async (nuevo) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para guardar el movimiento en tu cuenta.');
    const account = get().cuentas.find((item) => item.id === nuevo.cuenta_id);
    if (!account) throw new Error('Selecciona una cuenta válida.');
    if (account.moneda !== nuevo.moneda) throw new Error('La moneda del movimiento no coincide con la cuenta.');
    if (!Number.isFinite(nuevo.monto) || nuevo.monto <= 0) throw new Error('El monto debe ser mayor que cero.');

    const { data, error } = await supabase.from('movimientos')
      .insert([{ ...nuevo, user_id: session.user.id }])
      .select('*')
      .single();
    if (error || !data) {
      console.error('No se pudo guardar el movimiento en Supabase:', error?.message || 'sin fila devuelta');
      throw new Error('No se guardó el movimiento en la nube. Revisa tu conexión e inténtalo de nuevo.');
    }

    const movimientoCreado = data as Movimiento;
    const { data: refreshedAccount, error: balanceError } = await supabase.from('cuentas')
      .select('*')
      .eq('id', nuevo.cuenta_id)
      .eq('user_id', session.user.id)
      .maybeSingle();
    set((state) => ({
      movimientos: [movimientoCreado, ...state.movimientos],
      cuentas: state.cuentas.map((item) => item.id === nuevo.cuenta_id && refreshedAccount ? refreshedAccount as Cuenta : item),
      syncError: balanceError || !refreshedAccount
        ? 'El movimiento se guardó, pero no se pudo actualizar el saldo visible. Recarga los datos.'
        : null,
    }));
    get().calcularResumenes();
    persistLocally(get());
  },

  programarPagoTarjeta: async ({ origenId, destinoId, monto, fecha, descripcion }) => {
    const { cuentas, movimientos } = get();
    const origen = cuentas.find((cuenta) => cuenta.id === origenId);
    const destino = cuentas.find((cuenta) => cuenta.id === destinoId);
    if (!origen || !destino || origen.id === destino.id) throw new Error('Selecciona una cuenta bancaria y una tarjeta diferentes.');
    if (origen.moneda !== destino.moneda || origen.moneda !== 'COP') throw new Error('El pago programado debe usar la misma moneda de la cuenta bancaria y la tarjeta.');
    if (origen.tipo === 'tarjeta_credito' || destino.tipo !== 'tarjeta_credito') throw new Error('Selecciona una cuenta de origen y una tarjeta de crédito como destino.');
    if (!countsTowardAvailableBalance(origen)) throw new Error('El Fondo Nacional del Ahorro no puede usarse como cuenta de origen para este pago.');
    if (!Number.isFinite(monto) || monto <= 0) throw new Error('Ingresa un valor de extracto válido.');
    const yaExiste = movimientos.some((movimiento) =>
      movimiento.tipo === 'transferencia' &&
      (movimiento.notas?.startsWith(CARD_PAYMENT_MARKER) || movimiento.notas?.startsWith(USD_CARD_REMINDER_MARKER)) &&
      movimiento.notas.includes(`[destino:${destinoId}]`) &&
      movimiento.fecha.slice(0, 7) === fecha.slice(0, 7)
    );
    if (yaExiste) throw new Error('Ya existe un pago programado para esta tarjeta en este mes.');

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para programar el pago de la tarjeta.');

    const misplacedReminder = movimientos.find((movement) =>
      movement.estado === 'pendiente'
      && movement.tipo === 'gasto'
      && movement.descripcion.startsWith(`Pago mínimo tarjeta ${destino.nombre}`)
      && movement.monto === monto
      && movement.moneda === 'COP'
      && movement.fecha.slice(0, 7) === fecha.slice(0, 7)
    );
    const paymentFields = {
      cuenta_id: origenId,
      categoria_id: null,
      tipo: 'transferencia' as const,
      monto,
      moneda: origen.moneda,
      fecha,
      descripcion,
      estado: 'pendiente' as const,
      es_recurrente: false,
      notas: `${CARD_PAYMENT_MARKER}[destino:${destinoId}]`,
    };

    if (misplacedReminder) {
      const { data, error } = await supabase.from('movimientos')
        .update(paymentFields)
        .eq('id', misplacedReminder.id)
        .eq('user_id', session.user.id)
        .eq('estado', 'pendiente')
        .select('*')
        .single();
      if (error || !data) throw error || new Error('No se pudo corregir el recordatorio guardado.');
      set((state) => ({ movimientos: state.movimientos.map((item) => item.id === misplacedReminder.id ? data as Movimiento : item) }));
      persistLocally(get());
      get().calcularResumenes();
      return;
    }

    const nuevoPago = {
      user_id: session.user.id,
      ...paymentFields,
    };
    const { data, error } = await supabase.from('movimientos').insert([nuevoPago]).select('*').single();
    if (error || !data) throw error || new Error('No se pudo programar el pago de la tarjeta.');

    set((state) => ({ movimientos: [data as Movimiento, ...state.movimientos] }));
    persistLocally(get());
    get().calcularResumenes();
  },

  programarRecordatorioTarjetaUSD: async ({ cuentaId, monto, fecha, descripcion }) => {
    const { cuentas, movimientos } = get();
    const cuenta = cuentas.find((item) => item.id === cuentaId);
    if (!cuenta || cuenta.tipo !== 'tarjeta_credito' || cuenta.moneda !== 'USD') throw new Error('Selecciona la tarjeta de crédito en USD.');
    if (!Number.isFinite(monto) || monto <= 0) throw new Error('Ingresa un valor mínimo válido en USD.');
    const alreadyScheduled = movimientos.some((movement) =>
      movement.tipo === 'transferencia'
      && movement.notas?.startsWith(USD_CARD_REMINDER_MARKER)
      && movement.notas.includes(`[destino:${cuentaId}]`)
      && movement.fecha.slice(0, 7) === fecha.slice(0, 7)
    );
    if (alreadyScheduled) throw new Error('Ya existe un recordatorio para esta tarjeta en este mes.');

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para guardar el recordatorio.');
    const reminder = {
      user_id: session.user.id,
      cuenta_id: cuentaId,
      categoria_id: null,
      tipo: 'transferencia' as const,
      monto,
      moneda: 'USD' as const,
      fecha,
      descripcion,
      estado: 'pendiente' as const,
      es_recurrente: false,
      notas: `${USD_CARD_REMINDER_MARKER}[destino:${cuentaId}]`,
    };
    const { data, error } = await supabase.from('movimientos').insert([reminder]).select('*').single();
    if (error || !data) throw error || new Error('No se pudo guardar el recordatorio.');
    set((state) => ({ movimientos: [data as Movimiento, ...state.movimientos] }));
    persistLocally(get());
    get().calcularResumenes();
  },

  actualizarFechaRecordatorioTarjetaUSD: async (id, fecha) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para actualizar el recordatorio.');
    const movement = get().movimientos.find((item) => item.id === id);
    if (!movement || movement.estado !== 'pendiente' || !movement.notas?.startsWith(USD_CARD_REMINDER_MARKER)) {
      throw new Error('No se encontró un recordatorio USD pendiente para editar.');
    }
    const { data, error } = await supabase.from('movimientos')
      .update({ fecha })
      .eq('id', id)
      .eq('user_id', session.user.id)
      .eq('estado', 'pendiente')
      .select('*')
      .single();
    if (error || !data) throw error || new Error('No se pudo actualizar la fecha del recordatorio.');
    set((state) => ({ movimientos: state.movimientos.map((item) => item.id === id ? data as Movimiento : item) }));
    persistLocally(get());
    get().calcularResumenes();
  },

  marcarPagoPendiente: async (id) => {
    const { movimientos, cuentas } = get();
    const movimiento = movimientos.find((item) => item.id === id);
    if (!movimiento || movimiento.estado !== 'pendiente') throw new Error('Este pago ya no está pendiente. Actualiza la vista y vuelve a revisar.');

    const origen = cuentas.find((cuenta) => cuenta.id === movimiento.cuenta_id);
    if (!origen) throw new Error('No se encontró la cuenta asociada al pago.');

    const deltas = new Map<string, number>();
    if (movimiento.tipo === 'gasto') {
      deltas.set(origen.id, -movimiento.monto);
    } else if (movimiento.tipo === 'ingreso') {
      deltas.set(origen.id, movimiento.monto);
    } else {
      if (!movimiento.notas?.startsWith(CARD_PAYMENT_MARKER)) throw new Error('Este movimiento no es un pago de tarjeta programado desde el calendario.');
      const destinoId = getScheduledTransferDestination(movimiento.notas);
      const destino = destinoId ? cuentas.find((cuenta) => cuenta.id === destinoId) : undefined;
      if (!destino || destino.moneda !== origen.moneda) throw new Error('No se encontró la tarjeta vinculada a esta programación.');
      deltas.set(origen.id, -movimiento.monto);
      deltas.set(destino.id, movimiento.monto);
    }

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para confirmar este pago.');

    const accountUpdates = [...deltas.entries()].map(([accountId, delta]) => {
      const account = cuentas.find((item) => item.id === accountId)!;
      return { account, balance: account.saldo_actual + delta };
    });
    const notas = movimiento.tipo === 'transferencia' ? withAppliedSides(movimiento.notas, ['origen', 'destino']) : movimiento.notas;
    const { data: updatedMovement, error: movementError } = await supabase
      .from('movimientos')
      .update({ estado: 'completado', notas })
      .eq('id', id)
      .eq('user_id', session.user.id)
      .eq('estado', 'pendiente')
      .select('id');
    if (movementError) throw movementError;
    if (!updatedMovement?.length) throw new Error('El pago cambió en otra sesión. Actualiza los datos e inténtalo de nuevo.');

    const updatedAccounts: typeof accountUpdates = [];
    try {
      for (const update of accountUpdates) {
        const { error } = await supabase
          .from('cuentas')
          .update({ saldo_actual: update.balance })
          .eq('id', update.account.id)
          .eq('user_id', session.user.id);
        if (error) throw error;
        updatedAccounts.push(update);
      }
    } catch (error) {
      await Promise.all([
        supabase.from('movimientos').update({ estado: 'pendiente', notas: movimiento.notas }).eq('id', id).eq('user_id', session.user.id),
        ...updatedAccounts.map(({ account }) => supabase.from('cuentas').update({ saldo_actual: account.saldo_actual }).eq('id', account.id).eq('user_id', session.user.id)),
      ]);
      throw error;
    }

    set((state) => ({
      movimientos: state.movimientos.map((item) => item.id === id ? { ...item, estado: 'completado', notas } : item),
      cuentas: state.cuentas.map((account) => {
        const update = accountUpdates.find((candidate) => candidate.account.id === account.id);
        return update ? { ...account, saldo_actual: update.balance } : account;
      }),
    }));
    persistLocally(get());
    get().calcularResumenes();
  },

  // Completes a payment the account balance already reflects, without debiting it again.
  marcarPagoYaDescontado: async (id) => {
    const movement = get().movimientos.find((item) => item.id === id);
    if (!movement || movement.estado !== 'pendiente') throw new Error('Este pago ya no está pendiente. Actualiza la vista y vuelve a revisar.');
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para confirmar este pago.');

    const balances = await readBalances([movement.cuenta_id], session.user.id);
    const { data, error } = await supabase.from('movimientos')
      .update({ estado: 'completado', notas: withUnapplied(movement.notas) })
      .eq('id', id)
      .eq('user_id', session.user.id)
      .eq('estado', 'pendiente')
      .select('*')
      .maybeSingle();
    if (error) throw error;
    if (!data) throw new Error('El pago cambió en otra sesión. Actualiza los datos e inténtalo de nuevo.');

    let balanceError = false;
    try { await writeBalances(balances, session.user.id); } catch { balanceError = true; }
    set((state) => ({
      movimientos: state.movimientos.map((item) => item.id === id ? data as Movimiento : item),
      cuentas: state.cuentas.map((cuenta) => ({ ...cuenta, ...balances.find((item) => item.id === cuenta.id) })),
      syncError: balanceError ? 'El pago se confirmó, pero no se pudo verificar el saldo de la cuenta. Recarga los datos y revísalo.' : null,
    }));
    persistLocally(get());
    get().calcularResumenes();
  },

  marcarRecordatorioTarjetaUSD: async (id) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para actualizar el recordatorio.');
    const movement = get().movimientos.find((item) => item.id === id);
    if (!movement || movement.estado !== 'pendiente' || !movement.notas?.startsWith(USD_CARD_REMINDER_MARKER)) {
      throw new Error('Este recordatorio ya no está pendiente.');
    }
    const { data, error } = await supabase.from('movimientos')
      .update({ estado: 'completado' })
      .eq('id', id)
      .eq('user_id', session.user.id)
      .eq('estado', 'pendiente')
      .select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('El recordatorio cambió. Actualiza la vista e inténtalo de nuevo.');
    set((state) => ({ movimientos: state.movimientos.map((item) => item.id === id ? { ...item, estado: 'completado' } : item) }));
    persistLocally(get());
    get().calcularResumenes();
  },

  registrarMovimientoNotificacion: async (nuevo, notificationId, transfer) => {
    const { cuentas, categorias } = get();
    const cuenta = cuentas.find((item) => item.id === nuevo.cuenta_id);
    if (!cuenta || cuenta.moneda !== nuevo.moneda) throw new Error('La cuenta seleccionada no coincide con la moneda detectada.');
    if ((!countsTowardAvailableBalance(cuenta) && cuenta.tipo !== 'tarjeta_credito') || cuenta.tipo === 'credito_libre_inversion') throw new Error('Elige una cuenta transaccional; el FNA y los créditos no se usan como cuenta de movimientos.');
    if (nuevo.tipo === 'transferencia') {
      if (!transfer || !['entrada', 'salida'].includes(transfer.flow)) throw new Error('Indica si la transferencia entró o salió de la cuenta seleccionada.');
      if (transfer.counterpartId === nuevo.cuenta_id) throw new Error('La cuenta relacionada debe ser distinta de la cuenta del movimiento.');
      if (transfer.counterpartId) {
        const counterpart = cuentas.find((item) => item.id === transfer.counterpartId);
        if (!counterpart || counterpart.moneda !== nuevo.moneda || counterpart.tipo === 'credito_libre_inversion' || !countsTowardAvailableBalance(counterpart) && counterpart.tipo !== 'tarjeta_credito') throw new Error('Selecciona una cuenta relacionada válida y en la misma moneda.');
      }
    } else {
      if (nuevo.tipo !== 'ingreso' && nuevo.tipo !== 'gasto') throw new Error('El tipo de movimiento no es válido.');
      if (!categorias.some((category) => category.id === nuevo.categoria_id && category.tipo === nuevo.tipo)) throw new Error('Selecciona una categoría del mismo tipo del movimiento.');
    }
    const parsedDate = new Date(`${nuevo.fecha}T00:00:00.000Z`);
    if (!/^[0-9a-f-]{36}$/i.test(notificationId) || !Number.isFinite(nuevo.monto) || nuevo.monto <= 0 || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== nuevo.fecha || !nuevo.descripcion.trim() || nuevo.descripcion.length > 255) throw new Error('El identificador, monto, fecha o descripción del movimiento no son válidos.');

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para guardar el movimiento detectado en tu cuenta.');
    const { data, error } = await supabase.rpc('registrar_movimiento_notificacion', {
      p_notification_id: notificationId,
      p_cuenta_id: nuevo.cuenta_id,
      p_categoria_id: nuevo.categoria_id,
      p_tipo: nuevo.tipo,
      p_monto: nuevo.monto,
      p_moneda: nuevo.moneda,
      p_fecha: nuevo.fecha,
      p_descripcion: nuevo.descripcion,
      p_flujo: transfer?.flow ?? null,
      p_contraparte_id: transfer?.counterpartId || null,
    });
    if (error) throw error;
    const result = data as { movement?: Movimiento; account_balances?: Record<string, number>; applied?: boolean } | null;
    if (!result?.movement || !result.account_balances || !Object.keys(result.account_balances).length) throw new Error('Supabase no devolvió el movimiento registrado.');
    const savedMovement = result.movement;
    const serverBalances = result.account_balances;

    set((state) => ({
      movimientos: state.movimientos.some((item) => item.id === savedMovement.id)
        ? state.movimientos.map((item) => item.id === savedMovement.id ? savedMovement : item)
        : [savedMovement, ...state.movimientos],
      cuentas: state.cuentas.map((item) => Object.prototype.hasOwnProperty.call(serverBalances, item.id)
        ? { ...item, saldo_actual: Number(serverBalances[item.id]) }
        : item),
    }));
    persistLocally(get());
    get().calcularResumenes();
  },

  reconciliarSaldosImportados: async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para actualizar los saldos de tus cuentas.');

    const { cuentas, movimientos } = get();
    const fechaPorCuenta = new Map(cuentas.map((cuenta) => [cuenta.id, cuenta.saldo_fecha]));
    const pendientes = movimientos.filter((movimiento) => needsBalanceUpdate(movimiento, fechaPorCuenta.get(movimiento.cuenta_id)));
    if (pendientes.length === 0) return { movimientosAplicados: 0, cuentasActualizadas: 0 };

    const anteriores = await readBalances([...new Set(pendientes.map((movimiento) => movimiento.cuenta_id))], session.user.id);
    if (anteriores.some((cuenta) => (cuenta.saldo_fecha || '') !== (fechaPorCuenta.get(cuenta.id) || ''))) {
      throw new Error('El saldo cambió en otra sesión. Recarga los datos antes de actualizar los saldos.');
    }
    const nuevos = anteriores.map((cuenta) => {
      const propios = pendientes.filter((movimiento) => movimiento.cuenta_id === cuenta.id);
      return {
        id: cuenta.id,
        saldo_actual: roundMoney(propios.reduce((total, movimiento) => total + movementBalanceDelta(movimiento), cuenta.saldo_actual)),
        saldo_fecha: propios.reduce((latest, movimiento) => movimiento.fecha > latest ? movimiento.fecha : latest, cuenta.saldo_fecha || ''),
      };
    });

    const marcados = pendientes.filter((movimiento) => isUnapplied(movimiento.notas));
    const notas = new Map(marcados.map((movimiento) => [movimiento.id, withoutUnapplied(movimiento.notas)]));
    try {
      await saveNotes([...notas].map(([id, nota]) => ({ id, notas: nota })), session.user.id);
      await writeBalances(nuevos, session.user.id);
    } catch (error) {
      try {
        await saveNotes(marcados.map((movimiento) => ({ id: movimiento.id, notas: movimiento.notas || '' })), session.user.id);
        await writeBalances(anteriores, session.user.id);
      } catch {
        set({ syncError: 'La actualización de saldos quedó incompleta. Recarga los datos y confirma el saldo de tus cuentas.' });
      }
      throw error;
    }

    set((state) => ({
      movimientos: state.movimientos.map((item) => notas.has(item.id) ? { ...item, notas: notas.get(item.id) } : item),
      cuentas: state.cuentas.map((cuenta) => ({ ...cuenta, ...nuevos.find((item) => item.id === cuenta.id) })),
    }));
    get().calcularResumenes();
    persistLocally(get());
    return { movimientosAplicados: pendientes.length, cuentasActualizadas: nuevos.length };
  },

  importarMovimientos: async (nuevos, opciones) => {
    if (nuevos.length === 0) return;
    const actualizarSaldos = opciones?.actualizarSaldos ?? false;
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para importar movimientos en tu cuenta.');
    const userId = session.user.id;

    const anteriores = await readBalances([...new Set(nuevos.map((movimiento) => movimiento.cuenta_id))], userId);
    const fechaCorte = new Map(anteriores.map((cuenta) => [cuenta.id, cuenta.saldo_fecha || '']));
    const aplicaAlSaldo = (movimiento: Omit<Movimiento, 'id' | 'created_at'>) => actualizarSaldos
      && movementBalanceDelta(movimiento) !== 0
      && movimiento.fecha > (fechaCorte.get(movimiento.cuenta_id) || '');
    const saldos = anteriores.map((cuenta) => {
      const aplicados = nuevos.filter((movimiento) => movimiento.cuenta_id === cuenta.id && aplicaAlSaldo(movimiento));
      return {
        id: cuenta.id,
        saldo_actual: roundMoney(aplicados.reduce((total, movimiento) => total + movementBalanceDelta(movimiento), cuenta.saldo_actual)),
        saldo_fecha: aplicados.reduce((latest, movimiento) => movimiento.fecha > latest ? movimiento.fecha : latest, cuenta.saldo_fecha || '') || undefined,
      };
    });

    const { data, error } = await supabase
      .from('movimientos')
      .insert(nuevos.map((movimiento) => ({
        ...movimiento,
        notas: movementBalanceDelta(movimiento) !== 0 && !aplicaAlSaldo(movimiento) ? withUnapplied(movimiento.notas) : movimiento.notas,
        user_id: userId,
      })))
      .select();
    if (error || !data) throw error || new Error('No se pudo guardar la importación.');
    const importados = data as Movimiento[];

    try {
      await writeBalances(saldos, userId);
    } catch (balanceError) {
      // Undo the whole import so that retrying cannot duplicate the rows.
      try {
        const { error: deleteError } = await supabase.from('movimientos')
          .delete()
          .eq('user_id', userId)
          .in('id', importados.map((movimiento) => movimiento.id));
        if (deleteError) throw deleteError;
        await writeBalances(anteriores, userId);
      } catch {
        set({ syncError: 'La importación quedó incompleta. Recarga los datos y confirma el saldo de tus cuentas antes de volver a importar.' });
        throw new Error('La importación falló y no se pudo revertir por completo. Recarga los datos antes de volver a importar.');
      }
      throw balanceError;
    }

    set((state) => ({
      movimientos: [...importados, ...state.movimientos],
      cuentas: state.cuentas.map((cuenta) => ({ ...cuenta, ...saldos.find((item) => item.id === cuenta.id) })),
    }));
    get().calcularResumenes();
    persistLocally(get());
  },

  reconciliarPagosImportados: async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para conciliar los pagos importados.');

    const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es-CO');
    let pagosConciliados = 0;
    let abonoTarjeta = 0;
    let tarjetasPorConfirmar = 0;

    // A COP debit labelled for the USD Mastercard confirms that the due-date
    // reminder was attended, but it does not reveal the USD amount or FX rate.
    // Close only the matching reminder; never alter either card balance here.
    const importedDollarPayments = get().movimientos.filter((movement) =>
      movement.estado === 'completado' && movement.tipo === 'transferencia'
      && movement.moneda === 'COP'
      && Boolean(importMarker(movement.notas))
      && movement.notas?.includes('[flujo:salida]')
      && /pago (?:suc virt|autom) tc master dolar/.test(normalize(movement.descripcion))
    );
    for (const actual of importedDollarPayments) {
      const usdCards = get().cuentas.filter((account) => account.tipo === 'tarjeta_credito'
        && account.moneda === 'USD' && normalize(account.nombre).includes('mastercard'));
      if (usdCards.length !== 1) continue;
      const card = usdCards[0];
      const reminders = get().movimientos.filter((movement) =>
        movement.estado === 'pendiente' && movement.tipo === 'transferencia'
        && movement.notas?.startsWith(USD_CARD_REMINDER_MARKER)
        && getScheduledTransferDestination(movement.notas) === card.id
        && movement.fecha.slice(0, 7) === actual.fecha.slice(0, 7)
      );
      if (reminders.length !== 1) continue;
      const reminder = reminders[0];
      const { data, error } = await supabase.from('movimientos')
        .update({ estado: 'completado', notas: [reminder.notas, reconciliationNote(actual.id)].filter(Boolean).join(' ') })
        .eq('id', reminder.id)
        .eq('user_id', session.user.id)
        .eq('estado', 'pendiente')
        .select('*')
        .maybeSingle();
      if (error || !data) throw new Error('No se pudo cerrar el recordatorio USD que coincide con el pago importado.');
      set((state) => ({ movimientos: state.movimientos.map((movement) => movement.id === reminder.id ? data as Movimiento : movement) }));
      pagosConciliados += 1;
    }

    // Older imports paired a COP debit labelled "MASTER DOLAR" with the COP
    // card just because the bank debit itself was in COP. That creates a false
    // credit against the pesos card. Neutralize only the generated counterpart
    // with its exact import fingerprint; leave the real COP bank debit intact.
    // The current card snapshot may have been edited after import, so require
    // the user to confirm its balance from the card statement instead of
    // guessing whether the false credit is already reflected there.
    const importedDollarCardPayments = get().movimientos.filter((movement) =>
      movement.estado === 'completado' && movement.tipo === 'transferencia'
      && movement.moneda === 'COP'
      && Boolean(importMarker(movement.notas))
      && !movement.notas?.includes('[flujo:entrada]')
      && /pago (?:suc virt|autom) tc master dolar/.test(normalize(movement.descripcion))
    );
    for (const actual of importedDollarCardPayments) {
      const fingerprint = importMarker(actual.notas);
      if (!fingerprint) continue;
      const pairs = get().movimientos.filter((movement) =>
        movement.estado === 'completado' && movement.tipo === 'transferencia'
        && movement.moneda === 'COP'
        && movement.monto === actual.monto
        && importMarker(movement.notas) === `transfer-${fingerprint}`
        && movement.notas?.includes('[flujo:entrada]')
        && normalize(movement.descripcion).includes('master dolar')
        && get().cuentas.some((account) => account.id === movement.cuenta_id
          && account.tipo === 'tarjeta_credito' && account.moneda === 'COP')
      );
      if (pairs.length !== 1) continue;

      const incorrectPair = pairs[0];
      const card = get().cuentas.find((account) => account.id === incorrectPair.cuenta_id);
      if (!card) continue;
      const correctedNotes = [withoutUnapplied(withoutTransferFlow(incorrectPair.notas)), reconciledImportMarker(actual.id), '[abono-usd-no-convertido]'].filter(Boolean).join(' ');
      const { data: correctedMovement, error: pairError } = await supabase.from('movimientos')
        .update({ notas: correctedNotes })
        .eq('id', incorrectPair.id)
        .eq('user_id', session.user.id)
        .select('*')
        .maybeSingle();
      if (pairError || !correctedMovement) {
        throw new Error('No se pudo corregir la contraparte de tarjeta en pesos.');
      }
      set((state) => ({
        movimientos: state.movimientos.map((movement) => movement.id === incorrectPair.id ? correctedMovement as Movimiento : movement),
      }));
      pagosConciliados += 1;
      tarjetasPorConfirmar += 1;
    }

    // A completed loan payment replaces the matching planned expense. The
    // imported row is retained as an audit reference but becomes balance-neutral.
    const importedLoanPayments = get().movimientos.filter((movement) =>
      movement.estado === 'completado' && movement.tipo === 'gasto'
      && Boolean(importMarker(movement.notas))
      && !movement.notas?.includes('[conciliado-a-plan:')
      && normalize(movement.descripcion).includes('pago credito suc virtual')
    );
    for (const actual of importedLoanPayments) {
      const actualAccount = get().cuentas.find((account) => account.id === actual.cuenta_id);
      const month = actual.fecha.slice(0, 7);
      const plans = get().movimientos.filter((movement) =>
        movement.estado === 'pendiente' && movement.tipo === 'gasto'
        && movement.cuenta_id === actual.cuenta_id
        && movement.moneda === actual.moneda
        && movement.fecha.slice(0, 7) === month
        && Math.abs(movement.monto - actual.monto) <= 1
        && normalize(movement.descripcion).includes('cuota credito libre inversion')
      );
      if (!actualAccount || plans.length !== 1) continue;
      const plan = plans[0];
      const previousPlan = {
        monto: plan.monto,
        fecha: plan.fecha,
        descripcion: plan.descripcion,
        categoria_id: plan.categoria_id,
        notas: plan.notas,
        estado: plan.estado,
      };
      const planNotes = inheritUnapplied([plan.notas, reconciliationNote(actual.id)].filter(Boolean).join(' '), actual.notas);
      const { data: updatedPlan, error: planError } = await supabase.from('movimientos')
        .update({
          monto: actual.monto,
          fecha: actual.fecha,
          descripcion: `Pago crédito libre inversión · ${actual.descripcion}`,
          categoria_id: actual.categoria_id,
          notas: planNotes,
          estado: 'completado',
        })
        .eq('id', plan.id)
        .eq('user_id', session.user.id)
        .eq('estado', 'pendiente')
        .select('*')
        .maybeSingle();
      if (planError || !updatedPlan) {
        throw new Error('No se pudo actualizar la cuota del crédito; el movimiento importado no se modificó.');
      }

      const referenceNotes = [withoutUnapplied(withoutTransferFlow(actual.notas)), reconciledImportMarker(plan.id)].filter(Boolean).join(' ');
      const { data: updatedActual, error: actualError } = await supabase.from('movimientos')
        .update({ tipo: 'transferencia', categoria_id: null, notas: referenceNotes })
        .eq('id', actual.id)
        .eq('user_id', session.user.id)
        .eq('tipo', 'gasto')
        .select('*')
        .maybeSingle();
      if (actualError || !updatedActual) {
        const { data: rolledBackPlan, error: rollbackError } = await supabase.from('movimientos')
          .update(previousPlan)
          .eq('id', plan.id)
          .eq('user_id', session.user.id)
          .eq('estado', 'completado')
          .select('id');
        const rollbackFailed = Boolean(rollbackError) || !rolledBackPlan?.some((row) => row.id === plan.id);
        if (rollbackFailed) set({ syncError: 'La conciliación del crédito quedó incompleta. Recarga los datos y revisa ese pago.' });
        throw new Error(rollbackFailed
          ? 'No se pudo completar ni revertir la conciliación del crédito. Recarga los datos antes de continuar.'
          : 'No se pudo conciliar el pago del crédito; se revirtió el cambio del compromiso.');
      }
      set((state) => ({ movimientos: state.movimientos.map((movement) =>
        movement.id === plan.id ? updatedPlan as Movimiento
          : movement.id === actual.id ? updatedActual as Movimiento
            : movement
      ) }));
      pagosConciliados += 1;
    }

    // Match confirmed recurring services against the actual bank debit. WOM may
    // be prepaid at month end, so allow the debit up to seven days before the
    // planned date. OpenCode can vary with the COP/USD exchange rate, or the
    // plan may be recorded in USD while the bank debit is in COP.
    const importedServicePayments = get().movimientos.filter((movement) => {
      const description = normalize(movement.descripcion);
      return movement.estado === 'completado' && movement.tipo === 'gasto'
        && Boolean(importMarker(movement.notas))
        && !movement.notas?.includes('[conciliado-a-plan:')
        && !movement.notas?.includes('[pago-vinculado-plan:')
        && (description.includes('opencode') || description.includes('partners telecom'));
    });
    for (const actual of importedServicePayments) {
      const actualDescription = normalize(actual.descripcion);
      const isOpenCode = actualDescription.includes('opencode');
      const actualDay = new Date(`${actual.fecha}T00:00:00`).getTime();
      const plans = get().movimientos.filter((movement) => {
        const planDescription = normalize(movement.descripcion);
        if (movement.estado !== 'pendiente' || movement.tipo !== 'gasto') return false;
        if (isOpenCode) {
          if (!planDescription.includes('opencode') || movement.fecha.slice(0, 7) !== actual.fecha.slice(0, 7)) return false;
          if (movement.moneda !== actual.moneda) return true;
          return Math.abs(movement.monto - actual.monto) <= Math.max(1, movement.monto * 0.2);
        }
        const plannedDay = new Date(`${movement.fecha}T00:00:00`).getTime();
        return (planDescription.includes('wom') || /plan movil/.test(planDescription))
          && movement.cuenta_id === actual.cuenta_id
          && movement.moneda === actual.moneda
          && Math.abs(movement.monto - actual.monto) <= 1
          && Math.abs(plannedDay - actualDay) <= 7 * 86400000;
      });
      if (plans.length !== 1) continue;

      const plan = plans[0];
      const sameCurrency = plan.moneda === actual.moneda;
      const previousPlan = {
        cuenta_id: plan.cuenta_id,
        monto: plan.monto,
        fecha: plan.fecha,
        descripcion: plan.descripcion,
        categoria_id: plan.categoria_id,
        notas: plan.notas,
        estado: plan.estado,
      };
      const basePlanNotes = [plan.notas, reconciliationNote(actual.id)].filter(Boolean).join(' ');
      const planNotes = sameCurrency ? inheritUnapplied(basePlanNotes, actual.notas) : withPaidElsewhere(basePlanNotes);
      const planUpdate = sameCurrency
        ? {
            // The debit belongs to the account that actually paid.
            cuenta_id: actual.cuenta_id,
            monto: actual.monto,
            fecha: actual.fecha,
            descripcion: `${isOpenCode ? 'OpenCode' : 'Plan WOM'} · ${actual.descripcion}`,
            categoria_id: actual.categoria_id || plan.categoria_id,
            notas: planNotes,
            estado: 'completado' as const,
          }
        : {
            // Keep the planned USD amount/currency; the imported COP debit
            // remains the source of truth for the bank balance.
            notas: planNotes,
            estado: 'completado' as const,
          };
      const planBalances = sameCurrency ? [] : await readBalances([plan.cuenta_id], session.user.id);
      const { data: updatedPlan, error: planError } = await supabase.from('movimientos')
        .update(planUpdate)
        .eq('id', plan.id)
        .eq('user_id', session.user.id)
        .eq('estado', 'pendiente')
        .select('*')
        .maybeSingle();
      if (planError || !updatedPlan) throw new Error('No se pudo marcar como pagado el compromiso que coincide con el extracto.');

      if (sameCurrency) {
        const actualNotes = [withoutUnapplied(withoutTransferFlow(actual.notas)), reconciledImportMarker(plan.id)].filter(Boolean).join(' ');
        const { data: updatedActual, error: actualError } = await supabase.from('movimientos')
          .update({ tipo: 'transferencia', categoria_id: null, notas: actualNotes })
          .eq('id', actual.id)
          .eq('user_id', session.user.id)
          .eq('tipo', 'gasto')
          .select('*')
          .maybeSingle();
        if (actualError || !updatedActual) {
          const { error: rollbackError } = await supabase.from('movimientos')
            .update(previousPlan)
            .eq('id', plan.id)
            .eq('user_id', session.user.id)
            .eq('estado', 'completado');
          if (rollbackError) set({ syncError: 'La conciliación del pago quedó incompleta. Recarga los movimientos y revisa el compromiso.' });
          throw new Error(rollbackError
            ? 'No se pudo completar ni revertir la conciliación del pago. Recarga los movimientos.'
            : 'No se pudo vincular el débito importado; se revirtió el compromiso.');
        }
        set((state) => ({ movimientos: state.movimientos.map((movement) =>
          movement.id === plan.id ? updatedPlan as Movimiento
            : movement.id === actual.id ? updatedActual as Movimiento
              : movement
        ) }));
      } else {
        let updatedActual: Movimiento;
        try {
          await writeBalances(planBalances, session.user.id);
          const { data, error } = await supabase.from('movimientos')
            .update({ notas: [actual.notas, linkedPaidPlanMarker(plan.id)].filter(Boolean).join(' ') })
            .eq('id', actual.id)
            .eq('user_id', session.user.id)
            .select('*')
            .maybeSingle();
          if (error || !data) throw error || new Error('El débito importado cambió en otra sesión.');
          updatedActual = data as Movimiento;
        } catch {
          let rollbackFailed = false;
          try {
            const { error } = await supabase.from('movimientos')
              .update(previousPlan)
              .eq('id', plan.id)
              .eq('user_id', session.user.id)
              .eq('estado', 'completado');
            if (error) throw error;
            await writeBalances(planBalances, session.user.id);
          } catch { rollbackFailed = true; }
          if (rollbackFailed) set({ syncError: 'La conciliación de OpenCode quedó incompleta. Recarga los movimientos y revisa el compromiso.' });
          throw new Error(rollbackFailed
            ? 'No se pudo completar ni revertir el vínculo de OpenCode. Recarga los movimientos.'
            : 'No se pudo vincular el débito de OpenCode; se revirtió el compromiso.');
        }
        set((state) => ({ movimientos: state.movimientos.map((movement) =>
          movement.id === plan.id ? updatedPlan as Movimiento
            : movement.id === actual.id ? updatedActual
              : movement
        ) }));
      }
      pagosConciliados += 1;
    }

    // A card payment already reduced the bank balance when imported. Link that
    // same transfer to the card, complete the plan without a second bank debit,
    // and apply the credit to the liability only when it is newer than its snapshot.
    const importedCardPayments = get().movimientos.filter((movement) =>
      movement.estado === 'completado' && movement.tipo === 'transferencia'
      && Boolean(importMarker(movement.notas))
      && !movement.notas?.includes('[conciliado-a-plan:')
      && normalize(movement.descripcion).includes('pago suc virt tc master pesos')
      && movement.notas?.includes('[flujo:salida]')
    );
    for (const actual of importedCardPayments) {
      const month = actual.fecha.slice(0, 7);
      const plans = get().movimientos.filter((movement) =>
        movement.estado === 'pendiente' && movement.tipo === 'transferencia'
        && movement.notas?.startsWith(CARD_PAYMENT_MARKER)
        && movement.cuenta_id === actual.cuenta_id
        && movement.moneda === actual.moneda
        && movement.fecha.slice(0, 7) === month
        && movement.monto === actual.monto
      );
      if (plans.length !== 1) continue;
      const plan = plans[0];
      const cardId = getScheduledTransferDestination(plan.notas || undefined);
      const card = get().cuentas.find((account) => account.id === cardId);
      const source = get().cuentas.find((account) => account.id === actual.cuenta_id);
      if (!card || !source || card.tipo !== 'tarjeta_credito' || card.moneda !== actual.moneda) continue;

      const adjustCardBalance = !card.saldo_fecha || actual.fecha > card.saldo_fecha;
      const oldCardBalance = Number(card.saldo_actual);
      const newCardBalance = oldCardBalance + (adjustCardBalance ? actual.monto : 0);
      const newBalanceDate = adjustCardBalance ? actual.fecha : card.saldo_fecha;
      if (adjustCardBalance) {
        const { data, error } = await supabase.from('cuentas')
          .update({ saldo_actual: newCardBalance, saldo_fecha: newBalanceDate })
          .eq('id', card.id)
          .eq('user_id', session.user.id)
          .eq('saldo_actual', oldCardBalance)
          .select('id');
        if (error || !data?.some((row) => row.id === card.id)) {
          throw new Error('El saldo de la tarjeta cambió en otra sesión. Actualiza los datos y vuelve a conciliar.');
        }
      }

      const previousPlan = { monto: plan.monto, fecha: plan.fecha, descripcion: plan.descripcion, notas: plan.notas, estado: plan.estado };
      const planNotes = inheritUnapplied([plan.notas, '[flujo:salida]', reconciliationNote(actual.id)].filter(Boolean).join(' '), actual.notas);
      const { data: updatedPlan, error: planError } = await supabase.from('movimientos')
        .update({
          monto: actual.monto,
          fecha: actual.fecha,
          descripcion: `Pago tarjeta Mastercard · ${actual.descripcion}`,
          notas: planNotes,
          estado: 'completado',
        })
        .eq('id', plan.id)
        .eq('user_id', session.user.id)
        .eq('estado', 'pendiente')
        .select('*')
        .maybeSingle();
      if (planError || !updatedPlan) {
        let rollbackFailed = false;
        if (adjustCardBalance) {
          const { data, error } = await supabase.from('cuentas')
            .update({ saldo_actual: oldCardBalance, saldo_fecha: card.saldo_fecha || null })
            .eq('id', card.id)
            .eq('user_id', session.user.id)
            .eq('saldo_actual', newCardBalance)
            .eq('saldo_fecha', newBalanceDate)
            .select('id');
          rollbackFailed = Boolean(error) || !data?.some((row) => row.id === card.id);
        }
        if (rollbackFailed) set({ syncError: 'La conciliación de tarjeta quedó incompleta. Recarga los datos y revisa la deuda.' });
        throw new Error(rollbackFailed
          ? 'No se pudo completar ni revertir la conciliación de tarjeta. Recarga los datos antes de continuar.'
          : 'No se pudo completar el pago programado de tarjeta; el saldo se revirtió.');
      }

      const referenceNotes = [withoutUnapplied(withoutTransferFlow(actual.notas)), reconciledImportMarker(plan.id)].filter(Boolean).join(' ');
      const { data: updatedActual, error: actualError } = await supabase.from('movimientos')
        .update({ notas: referenceNotes })
        .eq('id', actual.id)
        .eq('user_id', session.user.id)
        .select('*')
        .maybeSingle();
      if (actualError || !updatedActual) {
        const { data: rolledBackPlan, error: rollbackPlanError } = await supabase.from('movimientos')
          .update(previousPlan)
          .eq('id', plan.id)
          .eq('user_id', session.user.id)
          .eq('estado', 'completado')
          .select('id');
        const planRollbackFailed = Boolean(rollbackPlanError) || !rolledBackPlan?.some((row) => row.id === plan.id);
        let rollbackBalanceError: unknown = null;
        if (adjustCardBalance) {
          const { data, error } = await supabase.from('cuentas')
            .update({ saldo_actual: oldCardBalance, saldo_fecha: card.saldo_fecha || null })
            .eq('id', card.id)
            .eq('user_id', session.user.id)
            .eq('saldo_actual', newCardBalance)
            .eq('saldo_fecha', newBalanceDate)
            .select('id');
          rollbackBalanceError = error || !data?.some((row) => row.id === card.id);
        }
        if (planRollbackFailed || rollbackBalanceError) set({ syncError: 'La conciliación de tarjeta quedó incompleta. Recarga los datos y revisa la deuda.' });
        throw new Error(planRollbackFailed || rollbackBalanceError
          ? 'No se pudo completar ni revertir la conciliación de tarjeta. Recarga los datos antes de continuar.'
          : 'No se pudo vincular el movimiento importado; se revirtió la conciliación.');
      }

      set((state) => ({
        movimientos: state.movimientos.map((movement) => movement.id === plan.id ? updatedPlan as Movimiento
          : movement.id === actual.id ? updatedActual as Movimiento : movement),
        cuentas: state.cuentas.map((account) => account.id === card.id && adjustCardBalance
          ? { ...account, saldo_actual: newCardBalance, saldo_fecha: newBalanceDate }
          : account),
      }));
      pagosConciliados += 1;
      if (adjustCardBalance) abonoTarjeta += actual.monto;
    }

    if (pagosConciliados) {
      set({ syncError: null });
      get().calcularResumenes();
      persistLocally(get());
    }
    return { pagosConciliados, abonoTarjeta, tarjetasPorConfirmar };
  },

  editarMovimiento: async (id, updated) => {
    const previous = get().movimientos.find((item) => item.id === id);
    if (!previous) throw new Error('No se encontró el movimiento. Actualiza la lista e inténtalo de nuevo.');
    if (previous.tipo === 'transferencia') throw new Error('Las transferencias no se pueden editar desde este formulario.');

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para editar el movimiento en tu cuenta.');
    const nextAccountId = updated.cuenta_id || previous.cuenta_id;
    const nextAccount = get().cuentas.find((item) => item.id === nextAccountId);
    if (!nextAccount) throw new Error('Selecciona una cuenta válida.');
    if ((updated.moneda || previous.moneda) !== nextAccount.moneda) throw new Error('La moneda del movimiento no coincide con la cuenta.');
    if (updated.monto !== undefined && (!Number.isFinite(updated.monto) || updated.monto <= 0)) throw new Error('El monto debe ser mayor que cero.');

    const unapplied = isUnapplied(previous.notas);
    const preservedBalances = unapplied
      ? await readBalances([...new Set([previous.cuenta_id, nextAccountId])], session.user.id)
      : [];
    const changes = unapplied && updated.estado === 'pendiente'
      ? { ...updated, notas: withoutUnapplied(previous.notas) }
      : updated;

    const { data, error } = await supabase.from('movimientos')
      .update(changes)
      .eq('id', id)
      .eq('user_id', session.user.id)
      .select('*')
      .single();
    if (error || !data) {
      console.error('No se pudo editar el movimiento en Supabase:', error?.message || 'sin fila devuelta');
      throw new Error('No se guardaron los cambios en la nube. Revisa tu conexión e inténtalo de nuevo.');
    }

    let preserveFailed = false;
    try { await writeBalances(preservedBalances, session.user.id); } catch { preserveFailed = true; }

    const updatedAccountIds = [...new Set([previous.cuenta_id, (data as Movimiento).cuenta_id])];
    const { data: refreshedAccounts, error: accountError } = await supabase.from('cuentas')
      .select('*')
      .eq('user_id', session.user.id)
      .in('id', updatedAccountIds);
    if (preserveFailed || accountError || updatedAccountIds.some((accountId) => !refreshedAccounts?.some((item) => item.id === accountId))) {
      set((state) => ({
        movimientos: state.movimientos.map((item) => item.id === id ? data as Movimiento : item),
        syncError: 'El movimiento se guardó, pero no se pudo confirmar el saldo de la cuenta. Recarga los datos y revísalo.',
      }));
      get().calcularResumenes();
      persistLocally(get());
      throw new Error('El movimiento sí se guardó, pero no se pudo confirmar el saldo de la cuenta. Recarga los datos y revísalo.');
    }

    set((state) => ({
      movimientos: state.movimientos.map((item) => item.id === id ? data as Movimiento : item),
      cuentas: state.cuentas.map((account) => refreshedAccounts?.find((item) => item.id === account.id) || account),
      syncError: null,
    }));
    get().calcularResumenes();
    persistLocally(get());
  },

  eliminarMovimiento: async (id) => {
    const deletedMovement = get().movimientos.find((movement) => movement.id === id);
    if (!deletedMovement) return;
    if (deletedMovement.tipo === 'transferencia' && !deletedMovement.notification_id) {
      return get().eliminarTransferencia(id);
    }
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para eliminar movimientos sincronizados.');
    const preservedBalances = isUnapplied(deletedMovement.notas)
      ? await readBalances([deletedMovement.cuenta_id], session.user.id)
      : [];
    {
      const { data: deletedRows, error: deleteError } = await supabase.from('movimientos')
        .delete()
        .eq('id', id)
        .eq('user_id', session.user.id)
        .select('id');
      if (deleteError) throw deleteError;

      // Local migrations can assign a different id to an existing cloud row.
      // Match the exact transaction before considering the deletion complete.
      if (!deletedRows?.length) {
        const { data: matches, error: matchError } = await supabase.from('movimientos')
          .select('id')
          .eq('user_id', session.user.id)
          .eq('cuenta_id', deletedMovement.cuenta_id)
          .eq('fecha', deletedMovement.fecha)
          .eq('tipo', deletedMovement.tipo)
          .eq('monto', deletedMovement.monto)
          .eq('moneda', deletedMovement.moneda)
          .eq('estado', deletedMovement.estado)
          .eq('descripcion', deletedMovement.descripcion)
          .limit(1);
        if (matchError) throw matchError;
        if (matches?.[0]) {
          const { data: fallbackDeleted, error: fallbackError } = await supabase.from('movimientos')
            .delete()
            .eq('id', matches[0].id)
            .eq('user_id', session.user.id)
            .select('id');
          if (fallbackError) throw fallbackError;
          if (!fallbackDeleted?.length) throw new Error('No se pudo confirmar la eliminación del movimiento en la nube.');
        } else throw new Error('No se encontró el movimiento en la nube; no se eliminó de la lista. Recarga los datos.');
      }
    }

    let preserveFailed = false;
    try { await writeBalances(preservedBalances, session.user.id); } catch { preserveFailed = true; }

    const relatedAccountId = deletedMovement.tipo === 'transferencia'
      ? deletedMovement.notas?.match(/\[(?:destino|origen):([0-9a-f-]{36})\]/i)?.[1]
      : undefined;
    const accountIds = [...new Set([deletedMovement.cuenta_id, relatedAccountId].filter((value): value is string => Boolean(value)))];
    const { data: refreshedAccounts, error: balanceError } = await supabase.from('cuentas')
      .select('*')
      .eq('user_id', session.user.id)
      .in('id', accountIds);
    set((state) => ({
      movimientos: state.movimientos.filter((m) => m.id !== id),
      cuentas: state.cuentas.map((account) => refreshedAccounts?.find((item) => item.id === account.id) as Cuenta || account),
      syncError: preserveFailed || balanceError || accountIds.some((accountId) => !refreshedAccounts?.some((account) => account.id === accountId))
        ? 'El movimiento se eliminó, pero no se pudo confirmar el saldo de la cuenta. Recarga los datos y revísalo.'
        : null,
    }));
    get().calcularResumenes();
    persistLocally(get());
  },

  editarTransferencia: async (id, valores, ladosAplicados) => {
    const { cuentas, movimientos } = get();
    const previous = movimientos.find((item) => item.id === id);
    if (!previous || previous.tipo !== 'transferencia') throw new Error('No se encontró la transferencia. Recarga los datos e inténtalo de nuevo.');
    if (!isEditableTransfer(previous)) throw new Error('Esta transferencia viene del banco y no se puede editar.');
    const { monto, fecha } = valores;
    if (!Number.isFinite(monto) || monto <= 0) throw new Error('El monto debe ser mayor que cero.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(new Date(`${fecha}T00:00:00`).getTime())) throw new Error('Selecciona una fecha válida.');

    const kind = transferKind(previous);
    const isReminder = kind === 'recordatorio';
    // The calendar schedules one payment per card: the card itself does not change.
    const destinoId = kind === 'manual' ? valores.destinoId : getScheduledTransferDestination(previous.notas) || '';
    const origenId = isReminder ? previous.cuenta_id : valores.origenId;
    const origen = cuentas.find((cuenta) => cuenta.id === origenId);
    const destino = cuentas.find((cuenta) => cuenta.id === destinoId);
    if (!origen || !destino) throw new Error('Selecciona dos cuentas válidas.');
    if (!isReminder) {
      if (origenId === destinoId) throw new Error('Selecciona dos cuentas diferentes.');
      if (origen.moneda !== destino.moneda) throw new Error('Las cuentas deben usar la misma moneda para transferir.');
      if (!countsTowardAvailableBalance(origen)) throw new Error('El FNA y las cuentas de crédito no se pueden usar como origen de una transferencia.');
    }
    if (kind !== 'manual' && movimientos.some((item) => item.id !== id && item.tipo === 'transferencia'
      && (item.notas?.startsWith(CARD_PAYMENT_MARKER) || item.notas?.startsWith(USD_CARD_REMINDER_MARKER))
      && getScheduledTransferDestination(item.notas) === destinoId
      && item.fecha.slice(0, 7) === fecha.slice(0, 7))) throw new Error('Ya existe un pago programado para esta tarjeta en ese mes.');

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para editar la transferencia.');
    const { changes, nextSides } = transferBalanceChanges(previous, cuentas, ladosAplicados ?? appliedSides(previous, cuentas).sides, { origenId, destinoId, monto, fecha });
    const origenDelta = changes.get(origenId) || 0;
    if (origenDelta < 0 && origen.saldo_actual + origenDelta < 0) throw new Error('El saldo de origen no alcanza para esta transferencia.');

    const notasDestino = (previous.notas || '').replace(/\[destino:[^\]]+\]/, `[destino:${destinoId}]`);
    const { result, balances } = await changeBalancesAnd(changes, session.user.id, async () => {
      const { data, error } = await supabase.from('movimientos')
        .update({
          cuenta_id: origenId,
          monto,
          moneda: origen.moneda,
          fecha,
          descripcion: valores.descripcion.trim() || `Transferencia: ${origen.nombre} ➔ ${destino.nombre}`,
          notas: previous.estado === 'completado' && !isReminder ? withAppliedSides(notasDestino, nextSides) : notasDestino,
        })
        .eq('id', id)
        .eq('user_id', session.user.id)
        .eq('estado', previous.estado)
        .eq('monto', previous.monto)
        .eq('fecha', previous.fecha)
        .select('*')
        .maybeSingle();
      if (error) throw new Error('No se guardaron los cambios en la nube. Revisa tu conexión e inténtalo de nuevo.');
      if (!data) throw new Error('La transferencia cambió en otra sesión. Recarga los datos e inténtalo de nuevo.');
      return data as Movimiento;
    });
    set((state) => ({
      movimientos: state.movimientos.map((item) => item.id === id ? result : item),
      cuentas: state.cuentas.map((cuenta) => ({ ...cuenta, ...balances.find((item) => item.id === cuenta.id) })),
      syncError: null,
    }));
    get().calcularResumenes();
    persistLocally(get());
  },

  eliminarTransferencia: async (id, ladosAplicados) => {
    const { cuentas, movimientos } = get();
    const previous = movimientos.find((item) => item.id === id);
    if (!previous || previous.tipo !== 'transferencia') throw new Error('No se encontró la transferencia. Recarga los datos e inténtalo de nuevo.');
    const kind = transferKind(previous);
    if (kind === 'conciliada') throw new Error('Este pago ya está conciliado con el extracto del banco y no se puede eliminar.');
    // The database trigger reverts these on its own.
    if (kind === 'notificacion') return get().eliminarMovimiento(id);

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para eliminar la transferencia.');
    const { changes } = transferBalanceChanges(previous, cuentas, ladosAplicados ?? appliedSides(previous, cuentas).sides);
    const { balances } = await changeBalancesAnd(changes, session.user.id, async () => {
      const { data, error } = await supabase.from('movimientos')
        .delete()
        .eq('id', id)
        .eq('user_id', session.user.id)
        .eq('estado', previous.estado)
        .eq('monto', previous.monto)
        .eq('fecha', previous.fecha)
        .select('id');
      if (error) throw new Error('No se pudo eliminar la transferencia en la nube. Revisa tu conexión e inténtalo de nuevo.');
      if (!data?.length) throw new Error('La transferencia cambió en otra sesión. Recarga los datos e inténtalo de nuevo.');
    });
    set((state) => ({
      movimientos: state.movimientos.filter((item) => item.id !== id),
      cuentas: state.cuentas.map((cuenta) => ({ ...cuenta, ...balances.find((item) => item.id === cuenta.id) })),
      syncError: null,
    }));
    get().calcularResumenes();
    persistLocally(get());
  },

  agregarCuenta: async (cuenta) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para guardar la cuenta en tu perfil.');
    const result = await insertRowsWithSchemaFallback('cuentas', [{
      ...cuenta,
      saldo_actual: cuenta.saldo_inicial,
      user_id: session.user.id,
    }]);
    if (result.error || !result.data?.[0]) throw new Error('No se pudo guardar la cuenta en Supabase. Revisa la sincronización e inténtalo de nuevo.');
    set((state) => ({ cuentas: [...state.cuentas, result.data[0] as Cuenta] }));
    persistLocally(get());
  },

  actualizarSaldoCuenta: async (id, saldoActual, saldoFecha, ingresoMensualEstimado) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para actualizar el saldo de la cuenta.');
    const updates = {
      saldo_actual: saldoActual,
      saldo_fecha: saldoFecha,
      ...(ingresoMensualEstimado === undefined ? {} : { ingreso_mensual_estimado: ingresoMensualEstimado }),
    };
    // The new snapshot replaces the old balance, so imported rows dated after
    // it are no longer reflected and "Actualizar saldos" must apply them.
    const posteriores = get().movimientos.filter((movement) => movement.cuenta_id === id
      && comesFromImport(movement.notas) && !isUnapplied(movement.notas)
      && movementBalanceDelta(movement) !== 0 && movement.fecha > saldoFecha);
    const notas = new Map(posteriores.map((movement) => [movement.id, withUnapplied(movement.notas)]));
    const modificados = [...posteriores];
    for (const movement of get().movimientos) {
      const sinEstaCuenta = notesAfterSnapshot(movement, id);
      if (sinEstaCuenta === null) continue;
      notas.set(movement.id, sinEstaCuenta);
      modificados.push(movement);
    }
    try {
      await saveNotes([...notas].map(([movementId, nota]) => ({ id: movementId, notas: nota })), session.user.id);
      const result = await updateRowWithSchemaFallback('cuentas', updates, id, session.user.id);
      if (result.error || !result.data?.some((row) => row.id === id)) throw new Error('No se pudo guardar el saldo en Supabase. Recarga la cuenta e inténtalo de nuevo.');
    } catch (error) {
      try {
        await saveNotes(modificados.map((movement) => ({ id: movement.id, notas: movement.notas || '' })), session.user.id);
      } catch {
        set({ syncError: 'El cambio de saldo quedó incompleto. Recarga los datos y vuelve a guardar el saldo.' });
      }
      throw error;
    }

    set((state) => ({
      movimientos: state.movimientos.map((movement) => notas.has(movement.id) ? { ...movement, notas: notas.get(movement.id) } : movement),
      cuentas: state.cuentas.map((cuenta) => cuenta.id === id
        ? {
          ...cuenta,
          saldo_actual: saldoActual,
          saldo_fecha: saldoFecha,
          ...(ingresoMensualEstimado === undefined ? {} : { ingreso_mensual_estimado: ingresoMensualEstimado }),
        }
        : cuenta),
    }));
    persistLocally(get());
  },

  eliminarCuenta: async (id) => {
    const { cuentas, movimientos } = get();
    if (movimientos.some((movimiento) => movimiento.cuenta_id === id)) {
      throw new Error('Esta cuenta tiene movimientos. Consolídala con otra cuenta antes de eliminarla.');
    }

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para eliminar una cuenta.');
    const { data: movimientosNube, error: lecturaError } = await supabase
      .from('movimientos')
      .select('id')
      .eq('user_id', session.user.id)
      .eq('cuenta_id', id);
    if (lecturaError) throw lecturaError;
    if (movimientosNube?.length) {
      throw new Error('Esta cuenta aún tiene movimientos en la nube. Consolídala antes de eliminarla.');
    }

    const { error } = await supabase
      .from('cuentas')
      .delete()
      .eq('id', id)
      .eq('user_id', session.user.id);
    if (error) throw error;

    set((state) => ({ cuentas: state.cuentas.filter((cuenta) => cuenta.id !== id) }));
    persistLocally(get());
  },

  consolidarCuentas: async (origenId, destinoId) => {
    if (origenId === destinoId) throw new Error('Selecciona dos cuentas diferentes.');

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para consolidar tus cuentas.');

    const { cuentas } = get();
    const origen = cuentas.find((cuenta) => cuenta.id === origenId);
    const destino = cuentas.find((cuenta) => cuenta.id === destinoId);
    if (!origen || !destino || accountSyncKey(origen) !== accountSyncKey(destino)) {
      throw new Error('Solo se pueden consolidar cuentas duplicadas del mismo tipo y moneda.');
    }

    const userId = session.user.id;
    const { data: filasOrigen, error: lecturaError } = await supabase
      .from('movimientos')
      .select('id')
      .eq('user_id', userId)
      .eq('cuenta_id', origenId);
    if (lecturaError) throw lecturaError;

    const movimientosPorReasignar = filasOrigen || [];
    if (movimientosPorReasignar.length > 0) {
      const { data: reasignados, error: reasignacionError } = await supabase
        .from('movimientos')
        .update({ cuenta_id: destinoId })
        .eq('user_id', userId)
        .eq('cuenta_id', origenId)
        .select('id');
      if (reasignacionError) throw reasignacionError;
      if ((reasignados || []).length !== movimientosPorReasignar.length) {
        throw new Error('La cantidad de movimientos cambió durante la consolidación. No se eliminó la cuenta duplicada; vuelve a cargar y reintenta.');
      }
    }

    // El trigger de movimientos recalcula saldos durante la reasignación.
    // Conserva el saldo de referencia de la cuenta que se mantiene.
    const { error: saldoError } = await supabase
      .from('cuentas')
      .update({ saldo_actual: destino.saldo_actual, saldo_fecha: destino.saldo_fecha || null })
      .eq('id', destinoId)
      .eq('user_id', userId);
    if (saldoError) throw new Error(`Los movimientos se reasignaron, pero no se pudo conservar el saldo: ${saldoError.message}`);

    const { data: eliminadas, error: eliminacionError } = await supabase
      .from('cuentas')
      .delete()
      .eq('id', origenId)
      .eq('user_id', userId)
      .select('id');
    if (eliminacionError) throw new Error(`Los movimientos se conservaron en la cuenta principal, pero no se pudo quitar el duplicado: ${eliminacionError.message}`);
    if (!eliminadas?.some((cuenta) => cuenta.id === origenId)) {
      throw new Error('Los movimientos se conservaron, pero no se encontró el duplicado para eliminarlo. Recarga la vista.');
    }

    set((state) => ({
      cuentas: state.cuentas.filter((cuenta) => cuenta.id !== origenId),
      movimientos: dedupeImportedMovements(state.movimientos.map((movimiento) => (
        movimiento.cuenta_id === origenId ? { ...movimiento, cuenta_id: destinoId } : movimiento
      ))),
      syncError: null,
    }));
    get().calcularResumenes();
    persistLocally(get());
    return movimientosPorReasignar.length;
  },

  realizarTransferencia: async (origenId, destinoId, monto, descripcion, fecha) => {
    if (origenId === destinoId) throw new Error('Selecciona dos cuentas diferentes.');
    if (!Number.isFinite(monto) || monto <= 0) throw new Error('El monto debe ser mayor que cero.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(new Date(`${fecha}T00:00:00`).getTime())) throw new Error('Selecciona una fecha válida.');

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para transferir entre tus cuentas.');

    const { data: accounts, error: accountError } = await supabase.from('cuentas')
      .select('*')
      .eq('user_id', session.user.id)
      .in('id', [origenId, destinoId]);
    if (accountError) throw new Error('No se pudieron verificar las cuentas. Actualiza los datos e inténtalo de nuevo.');
    const origen = accounts?.find((account) => account.id === origenId) as Cuenta | undefined;
    const destino = accounts?.find((account) => account.id === destinoId) as Cuenta | undefined;
    if (!origen || !destino) throw new Error('No se encontraron las dos cuentas en tu perfil. Actualiza los datos e inténtalo de nuevo.');
    if (origen.moneda !== destino.moneda) throw new Error('Las cuentas deben usar la misma moneda para transferir.');
    if (!countsTowardAvailableBalance(origen)) throw new Error('El FNA y las cuentas de crédito no se pueden usar como origen de una transferencia.');
    if (Number(origen.saldo_actual) < monto) throw new Error('El saldo de origen no alcanza para esta transferencia.');

    const aplicaOrigen = !origen.saldo_fecha || fecha > origen.saldo_fecha;
    const aplicaDestino = !destino.saldo_fecha || fecha > destino.saldo_fecha;
    const nombreMovimiento = descripcion.trim() || `Transferencia: ${origen.nombre} ➔ ${destino.nombre}`;
    const { data: movementData, error: movementError } = await supabase.from('movimientos')
      .insert([{
        user_id: session.user.id,
        cuenta_id: origenId,
        categoria_id: null,
        tipo: 'transferencia',
        monto,
        moneda: origen.moneda,
        fecha,
        descripcion: nombreMovimiento,
        estado: 'completado',
        es_recurrente: false,
        notas: withAppliedSides(`[flujo:salida][destino:${destinoId}]`, [...(aplicaOrigen ? ['origen' as const] : []), ...(aplicaDestino ? ['destino' as const] : [])]),
      }])
      .select('*')
      .single();
    if (movementError || !movementData) {
      console.error('No se pudo registrar la transferencia en Supabase:', movementError?.message || 'sin fila devuelta');
      throw new Error('No se registró la transferencia en la nube. No se modificaron los saldos.');
    }

    const persistedMovement = movementData as Movimiento;
    const origenSaldoAnterior = Number(origen.saldo_actual);
    const destinoSaldoAnterior = Number(destino.saldo_actual);
    const cambios = [
      ...(aplicaOrigen ? [{ cuenta: origen, anterior: origenSaldoAnterior, nuevo: origenSaldoAnterior - monto }] : []),
      ...(aplicaDestino ? [{ cuenta: destino, anterior: destinoSaldoAnterior, nuevo: destinoSaldoAnterior + monto }] : []),
    ];
    const aplicados: typeof cambios = [];

    try {
      for (const cambio of cambios) {
        const { data, error } = await supabase.from('cuentas')
          .update({ saldo_actual: cambio.nuevo })
          .eq('id', cambio.cuenta.id)
          .eq('user_id', session.user.id)
          .eq('saldo_actual', cambio.anterior)
          .select('id');
        if (error) throw error;
        if (!data?.some((row) => row.id === cambio.cuenta.id)) {
          throw new Error('El saldo cambió en otra sesión.');
        }
        aplicados.push(cambio);
      }
    } catch (error) {
      const rollbackOrder = [...aplicados].reverse();
      const rollbackResults = await Promise.all([
        ...rollbackOrder.map((cambio) => supabase.from('cuentas')
          .update({ saldo_actual: cambio.anterior })
          .eq('id', cambio.cuenta.id)
          .eq('user_id', session.user.id)
          .eq('saldo_actual', cambio.nuevo)
          .select('id')),
        supabase.from('movimientos').delete()
          .eq('id', persistedMovement.id)
          .eq('user_id', session.user.id)
          .select('id'),
      ]);
      const rollbackFailed = rollbackResults.some((result) => result.error)
        || rollbackResults.slice(0, rollbackOrder.length).some((result, index) => !result.data?.some((row) => row.id === rollbackOrder[index].cuenta.id))
        || !rollbackResults[rollbackResults.length - 1]?.data?.some((row) => row.id === persistedMovement.id);
      if (rollbackFailed) {
        set({ syncError: 'La transferencia necesita revisión: no se pudo confirmar que todas las partes volvieran a su estado anterior. Recarga las cuentas.' });
        throw new Error('La transferencia tuvo un fallo y la reversión no se pudo confirmar. Recarga las cuentas antes de volver a intentarlo.');
      }
      console.error('Se revirtió la transferencia incompleta:', error instanceof Error ? error.message : 'error de sincronización');
      throw new Error('No se completó la transferencia. La operación fue revertida; actualiza los saldos e inténtalo de nuevo.');
    }

    set((state) => ({
      cuentas: state.cuentas.map((account) => {
        const cambio = cambios.find((item) => item.cuenta.id === account.id);
        return cambio ? { ...account, saldo_actual: cambio.nuevo } : account;
      }),
      movimientos: [persistedMovement, ...state.movimientos],
      syncError: null,
    }));
    get().calcularResumenes();
    persistLocally(get());
  },

  agregarPresupuesto: async (p) => {
    if (!Number.isFinite(p.monto_limite) || p.monto_limite <= 0) throw new Error('El límite debe ser mayor que cero.');
    const duplicate = get().presupuestos.some((item) => item.categoria_id === p.categoria_id && item.moneda === p.moneda && item.mes === p.mes && item.anio === p.anio);
    if (duplicate) throw new Error('Ya existe un presupuesto para esta categoría y este mes.');
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para guardar el presupuesto en tu perfil.');
    const { data, error } = await supabase.from('presupuestos')
      .insert([{ ...p, user_id: session.user.id }])
      .select('*')
      .single();
    if (error || !data) {
      console.error('No se pudo crear el presupuesto en Supabase:', error?.message || 'sin fila devuelta');
      if (error?.code === '23505') throw new Error(budgetConflictMessage);
      throw new Error('No se guardó el presupuesto en la nube. Revisa tu conexión e inténtalo de nuevo.');
    }
    const nuevoPresupuesto = { ...data as Presupuesto, moneda: (data as Presupuesto).moneda || p.moneda };

    set((state) => ({ presupuestos: [...state.presupuestos, nuevoPresupuesto] }));
    get().calcularResumenes();
    persistLocally(get());
  },

  editarPresupuesto: async (id, updated) => {
    const previous = get().presupuestos.find((item) => item.id === id);
    if (!previous) throw new Error('No se encontró el presupuesto. Actualiza la lista e inténtalo de nuevo.');
    if (!Number.isFinite(updated.monto_limite) || updated.monto_limite <= 0) throw new Error('El límite debe ser mayor que cero.');
    const duplicate = get().presupuestos.some((item) => item.id !== id
      && item.categoria_id === updated.categoria_id
      && item.moneda === updated.moneda
      && item.mes === previous.mes
      && item.anio === previous.anio);
    if (duplicate) throw new Error('Ya existe otro presupuesto para esta categoría y este mes.');

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para editar el presupuesto.');
    const { data, error } = await supabase.from('presupuestos')
      .update(updated)
      .eq('id', id)
      .eq('user_id', session.user.id)
      .select('*')
      .single();
    if (error || !data) {
      console.error('No se pudo editar el presupuesto en Supabase:', error?.message || 'sin fila devuelta');
      if (error?.code === '23505') throw new Error(budgetConflictMessage);
      throw new Error('No se guardaron los cambios en la nube. Recarga los presupuestos e inténtalo de nuevo.');
    }
    const actualizado = { ...data as Presupuesto, moneda: (data as Presupuesto).moneda || updated.moneda };

    set((state) => ({ presupuestos: state.presupuestos.map((item) => item.id === id ? actualizado : item) }));
    get().calcularResumenes();
    persistLocally(get());
  },

  eliminarPresupuesto: async (id) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para eliminar el presupuesto.');
    const { data, error } = await supabase.from('presupuestos')
      .delete()
      .eq('id', id)
      .eq('user_id', session.user.id)
      .select('id');
    if (error || !data?.length) {
      console.error('No se pudo eliminar el presupuesto en Supabase:', error?.message || 'sin fila eliminada');
      throw new Error('No se eliminó el presupuesto en la nube. Actualiza la lista e inténtalo de nuevo.');
    }
    set((state) => ({ presupuestos: state.presupuestos.filter((p) => p.id !== id) }));
    persistLocally(get());
  },

  agregarMetaAhorro: async (meta) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para guardar la meta en tu cuenta.');
    if (!meta.nombre.trim() || !Number.isFinite(meta.monto_objetivo) || meta.monto_objetivo <= 0
      || !Number.isFinite(meta.monto_actual) || meta.monto_actual < 0) {
      throw new Error('Revisa el nombre y los valores de la meta.');
    }
    const { data, error } = await supabase.from('metas_ahorro')
      .insert([{ ...meta, nombre: meta.nombre.trim(), user_id: session.user.id }])
      .select('*')
      .single();
    if (error || !data) throw new Error(error && isMissingSavingsGoalsTable(error) ? savingsGoalsSchemaMessage : 'No se pudo guardar la meta en Supabase. Revisa la sincronización e inténtalo de nuevo.');
    set((state) => ({ metasAhorro: [...state.metasAhorro, normalizeSavingsGoal(data as MetaAhorro)] }));
    persistLocally(get());
  },

  abonarAMetaAhorro: async (id, monto) => {
    if (!Number.isFinite(monto) || monto <= 0) throw new Error('El abono debe ser mayor que cero.');
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para actualizar la meta.');
    const goal = get().metasAhorro.find((item) => item.id === id);
    if (!goal) throw new Error('No se encontró la meta. Recarga los datos e inténtalo de nuevo.');
    const { data, error } = await supabase.from('metas_ahorro')
      .update({ monto_actual: goal.monto_actual + monto })
      .eq('id', id)
      .eq('user_id', session.user.id)
      .eq('monto_actual', goal.monto_actual)
      .select('*')
      .single();
    if (error || !data) throw new Error(error && isMissingSavingsGoalsTable(error) ? savingsGoalsSchemaMessage : 'No se pudo guardar el abono en Supabase. Revisa la sincronización e inténtalo de nuevo.');
    set((state) => ({ metasAhorro: state.metasAhorro.map((item) => item.id === id ? normalizeSavingsGoal(data as MetaAhorro) : item) }));
    persistLocally(get());
  },

  eliminarMetaAhorro: async (id) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para eliminar la meta.');
    const { data, error } = await supabase.from('metas_ahorro')
      .delete()
      .eq('id', id)
      .eq('user_id', session.user.id)
      .select('id');
    if (error || !data?.length) throw new Error(error && isMissingSavingsGoalsTable(error) ? savingsGoalsSchemaMessage : 'No se pudo eliminar la meta de Supabase. Recarga los datos e inténtalo de nuevo.');
    set((state) => ({ metasAhorro: state.metasAhorro.filter((item) => item.id !== id) }));
    persistLocally(get());
  },

  agregarCategoria: async (cat) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para guardar la categoría en tu cuenta.');
    const { data, error } = await supabase.from('categorias')
      .insert([{ ...cat, user_id: session.user.id }])
      .select('*')
      .single();
    if (error || !data) throw new Error('No se pudo guardar la categoría en Supabase. Revisa la sincronización e inténtalo de nuevo.');
    set((state) => ({ categorias: [...state.categorias, data as Categoria] }));
    persistLocally(get());
  },

  eliminarCategoria: async (id) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Inicia sesión para eliminar la categoría.');
    const { data, error } = await supabase.from('categorias')
      .delete()
      .eq('id', id)
      .eq('user_id', session.user.id)
      .select('id');
    if (error || !data?.length) throw new Error('No se pudo eliminar la categoría de Supabase. Recarga los datos e inténtalo de nuevo.');
    set((state) => ({
      categorias: state.categorias.filter((category) => category.id !== id),
      presupuestos: state.presupuestos.filter((budget) => budget.categoria_id !== id),
      movimientos: state.movimientos.map((movement) => movement.categoria_id === id ? { ...movement, categoria_id: null } : movement),
    }));
    persistLocally(get());
  },
}));
