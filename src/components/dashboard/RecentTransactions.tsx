import React, { useState } from 'react';
import { 
  ArrowDownLeft, 
  ArrowUpRight, 
  ArrowRightLeft,
  Trash2, 
  Clock, 
  Search
} from 'lucide-react';
import { useFinanceStore } from '../../store/useFinanceStore';
import { formatCurrency, formatDate } from '../../lib/utils';
import type { TipoMovimiento } from '../../types';
import { TransferActionModal, type TransferAction } from '../modals/TransferActionModal';

export const RecentTransactions: React.FC = () => {
  const { movimientos, categorias, cuentas, eliminarMovimiento } = useFinanceStore();
  const [searchTerm, setSearchTerm] = useState('');
  const [filterType, setFilterType] = useState<TipoMovimiento | 'todos'>('todos');
  const [transferAction, setTransferAction] = useState<TransferAction | null>(null);
  const [actionError, setActionError] = useState('');

  const now = new Date();
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const filteredMovimientos = movimientos.filter((m) => !m.notas?.includes('[conciliado-a-plan:')).filter((m) => {
    const matchesSearch = m.descripcion.toLowerCase().includes(searchTerm.toLowerCase());
    const matchesFilter = filterType === 'todos' || m.tipo === filterType;
    return matchesSearch && matchesFilter;
  }).sort((a, b) => Number(a.fecha > today) - Number(b.fecha > today)
    || b.fecha.localeCompare(a.fecha)
    || (b.created_at || '').localeCompare(a.created_at || '')
    || b.id.localeCompare(a.id));

  return (
    <div className="bg-white dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800/80 rounded-2xl p-6 shadow-xs">
      {/* Table Header and Filters */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 mb-5">
        <div>
          <h3 className="text-base font-bold text-zinc-900 dark:text-white tracking-tight">
            Movimientos Recientes
          </h3>
          <p className="text-xs text-zinc-400 dark:text-zinc-500">
            Registro en Pesos Colombianos (COP) y Dólares (USD)
          </p>
        </div>

        <div className="flex items-center gap-2.5 w-full sm:w-auto">
          {/* Search Input */}
          <div className="relative flex-1 sm:w-56">
            <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
            <input
              type="text"
              placeholder="Buscar movimiento..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-8 pr-3 py-1.5 text-xs rounded-xl bg-zinc-50 dark:bg-zinc-800/80 border border-zinc-200 dark:border-zinc-700/80 text-zinc-800 dark:text-zinc-200 placeholder:text-zinc-400 focus:outline-none focus:ring-1 focus:ring-emerald-500"
            />
          </div>

          {/* Filter Pills */}
          <div className="flex bg-zinc-100 dark:bg-zinc-800 p-0.5 rounded-xl border border-zinc-200/60 dark:border-zinc-700/60 text-xs">
            <button
              onClick={() => setFilterType('todos')}
              className={`px-2.5 py-1 rounded-lg font-medium transition-colors ${
                filterType === 'todos'
                  ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-white shadow-xs'
                  : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              Todos
            </button>
            <button
              onClick={() => setFilterType('ingreso')}
              className={`px-2.5 py-1 rounded-lg font-medium transition-colors ${
                filterType === 'ingreso'
                  ? 'bg-white dark:bg-zinc-900 text-emerald-600 dark:text-emerald-400 shadow-xs'
                  : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              Ingresos
            </button>
            <button
              onClick={() => setFilterType('gasto')}
              className={`px-2.5 py-1 rounded-lg font-medium transition-colors ${
                filterType === 'gasto'
                  ? 'bg-white dark:bg-zinc-900 text-rose-600 dark:text-rose-400 shadow-xs'
                  : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              Gastos
            </button>
          </div>
        </div>
      </div>

      {/* Transactions List */}
      {actionError && <p role="alert" className="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">{actionError}</p>}
      {filteredMovimientos.length === 0 ? (
        <div className="py-12 text-center text-zinc-400 dark:text-zinc-500 text-xs">
          No hay movimientos que coincidan con la búsqueda.
        </div>
      ) : (
        <div className="divide-y divide-zinc-100 dark:divide-zinc-800/60">
          {filteredMovimientos.map((m) => {
            const isGasto = m.tipo === 'gasto';
            const isTransfer = m.tipo === 'transferencia';
            const categoria = categorias.find((c) => c.id === m.categoria_id);
            const cuenta = cuentas.find((c) => c.id === m.cuenta_id);
            const monedaMovimiento = m.moneda || cuenta?.moneda || 'COP';
            const counterpartId = m.notas?.match(/\[(?:destino|origen):([0-9a-f-]{36})\]/i)?.[1];
            const counterpart = counterpartId ? cuentas.find((item) => item.id === counterpartId) : undefined;
            const isIncomingTransfer = m.notas?.includes('[flujo:entrada]');
            const accountLabel = !isTransfer
              ? cuenta?.nombre || 'Cuenta'
              : isIncomingTransfer
                ? `${counterpart?.nombre || 'Cuenta externa'} → ${cuenta?.nombre || 'Cuenta'}`
                : `${cuenta?.nombre || 'Cuenta'} → ${counterpart?.nombre || 'Cuenta externa'}`;

            return (
              <div
                key={m.id}
                className="group flex min-w-0 flex-col items-stretch gap-2.5 rounded-xl px-2 py-3.5 transition-colors hover:bg-zinc-50/50 dark:hover:bg-zinc-800/30 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
              >
                {/* Left: Icon & Details */}
                <div className="flex min-w-0 items-start gap-3.5 sm:items-center">
                  <div
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                      isTransfer
                        ? 'bg-indigo-50 text-indigo-600 dark:bg-indigo-950/40 dark:text-indigo-400'
                        : isGasto
                        ? 'bg-rose-50 text-rose-600 dark:bg-rose-950/40 dark:text-rose-400'
                        : 'bg-emerald-50 text-emerald-600 dark:bg-emerald-950/40 dark:text-emerald-400'
                    }`}
                  >
                    {isTransfer
                      ? <ArrowRightLeft className="w-5 h-5" />
                      : isGasto
                        ? <ArrowUpRight className="w-5 h-5" />
                        : <ArrowDownLeft className="w-5 h-5" />}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="min-w-0 break-words text-sm font-semibold text-zinc-900 dark:text-white">
                        {m.descripcion}
                      </span>
                      {m.estado === 'pendiente' && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20">
                          <Clock className="w-2.5 h-2.5" />
                          Pendiente
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-400 dark:text-zinc-500">
                      <span className="shrink-0">{formatDate(m.fecha)}</span>
                      <span>•</span>
                      <span>{isTransfer ? (isIncomingTransfer ? 'Transferencia entrante' : 'Transferencia saliente') : categoria?.nombre || 'General'}</span>
                      <span>•</span>
                      <span className="min-w-0 break-words font-medium text-zinc-500 dark:text-zinc-400">
                        {accountLabel}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Right: Amount & Actions */}
                <div className="flex min-w-0 w-full items-center justify-between gap-3 pl-[3.375rem] sm:w-auto sm:justify-end sm:pl-0">
                  <span
                    className={`min-w-0 break-words text-right text-sm font-bold tracking-tight sm:whitespace-nowrap ${
                      isTransfer
                        ? 'text-indigo-600 dark:text-indigo-400'
                        : isGasto
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-emerald-600 dark:text-emerald-400'
                    }`}
                  >
                    {isTransfer ? '' : isGasto ? '-' : '+'}{formatCurrency(m.monto, monedaMovimiento)}
                  </span>

                  <button
                    onClick={() => {
                      setActionError('');
                      if (isTransfer) { setTransferAction({ movimiento: m, mode: 'eliminar' }); return; }
                      void eliminarMovimiento(m.id).catch((error) => setActionError(error instanceof Error ? error.message : 'No se pudo eliminar el movimiento.'));
                    }}
                    className="p-1.5 text-zinc-300 dark:text-zinc-600 hover:text-red-500 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg transition-colors opacity-0 group-hover:opacity-100 cursor-pointer"
                    title="Eliminar movimiento"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {transferAction && <TransferActionModal key={transferAction.movimiento.id} {...transferAction} onClose={() => setTransferAction(null)} />}
    </div>
  );
};
