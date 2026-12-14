import React, { useState } from 'react';
import { ArrowRightLeft, Trash2, X } from 'lucide-react';
import { useFinanceStore } from '../../store/useFinanceStore';
import { countsTowardAvailableBalance, formatCurrency, formatDate } from '../../lib/utils';
import { appliedSides, transferAccounts, transferBalanceChanges, transferKind, type TransferSide } from '../../lib/transfers';
import type { Movimiento } from '../../types';

export type TransferAction = { movimiento: Movimiento; mode: 'editar' | 'eliminar' };

const fieldClass = 'w-full px-3.5 py-2 text-xs rounded-xl bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700/80 text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500';
const labelClass = 'text-[11px] font-semibold text-zinc-500 dark:text-zinc-400';

/** Render it with the movement id as key: the fields start from the movement. */
export const TransferActionModal: React.FC<TransferAction & { onClose: () => void }> = ({ movimiento, mode, onClose }) => {
  const { cuentas, editarTransferencia, eliminarTransferencia } = useFinanceStore();
  const kind = transferKind(movimiento);
  const isReminder = kind === 'recordatorio';
  const ids = transferAccounts(movimiento);
  const accountName = (id?: string) => cuentas.find((cuenta) => cuenta.id === id)?.nombre;
  const automaticName = `Transferencia: ${accountName(ids.origen)} ➔ ${accountName(ids.destino)}`;
  const [initialApplied] = useState(() => appliedSides(movimiento, cuentas));
  const [sides, setSides] = useState<TransferSide[]>(initialApplied.sides);
  const [origenId, setOrigenId] = useState(movimiento.cuenta_id);
  const [destinoId, setDestinoId] = useState(ids.destino || '');
  const [monto, setMonto] = useState(String(movimiento.monto));
  const [fecha, setFecha] = useState(movimiento.fecha);
  const [descripcion, setDescripcion] = useState(movimiento.descripcion === automaticName ? '' : movimiento.descripcion);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');

  const isEditing = mode === 'editar';
  const isNotification = kind === 'notificacion';
  const origen = cuentas.find((cuenta) => cuenta.id === origenId);
  const moneda = origen?.moneda || movimiento.moneda;
  const originOptions = cuentas.filter((cuenta) => cuenta.id === origenId || (countsTowardAvailableBalance(cuenta)
    && (kind === 'manual' || cuenta.moneda === movimiento.moneda)));
  const destinationOptions = cuentas.filter((cuenta) => cuenta.id !== origenId && cuenta.moneda === moneda);
  const validDestination = kind !== 'manual' || destinationOptions.some((cuenta) => cuenta.id === destinoId);
  const amount = Number(monto);
  const { changes } = transferBalanceChanges(movimiento, cuentas, sides, isEditing
    ? { origenId, destinoId, monto: Number.isFinite(amount) ? amount : 0, fecha }
    : undefined);
  // Only movements saved before the app recorded it, or balances corrected by hand, need a choice.
  const sideOptions = movimiento.estado === 'completado' && !isNotification && !initialApplied.certain
    ? (['origen', 'destino'] as const).filter((side) => accountName(ids[side]))
    : [];

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isEditing && !validDestination) { setError('Selecciona una cuenta de destino en la misma moneda.'); return; }
    setIsSaving(true);
    setError('');
    try {
      if (isEditing) await editarTransferencia(movimiento.id, { origenId, destinoId, monto: amount, fecha, descripcion }, sides);
      else await eliminarTransferencia(movimiento.id, sides);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo guardar el cambio.');
      setIsSaving(false);
    }
  };

  const title = `${isEditing ? 'Editar' : 'Eliminar'} ${isReminder ? 'recordatorio' : kind === 'programada' ? 'pago de tarjeta' : 'transferencia'}`;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-3 sm:items-center sm:p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-150">
      <div role="dialog" aria-modal="true" aria-labelledby="transfer-action-title" className="my-auto max-h-[calc(100dvh-1.5rem)] w-full max-w-md overflow-y-auto overscroll-contain rounded-3xl border border-zinc-200 bg-white p-5 shadow-2xl relative dark:border-zinc-800 dark:bg-zinc-900 sm:max-h-[92vh] sm:p-6">
        <button type="button" onClick={onClose} disabled={isSaving} aria-label="Cerrar" className="absolute top-5 right-5 p-1.5 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer">
          <X className="w-4 h-4" />
        </button>
        <div className="flex items-center gap-2 mb-1 pr-8">
          <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${isEditing ? 'bg-indigo-500/10 text-indigo-500' : 'bg-rose-500/10 text-rose-500'}`}>
            {isEditing ? <ArrowRightLeft className="w-4 h-4" /> : <Trash2 className="w-4 h-4" />}
          </div>
          <h3 id="transfer-action-title" className="text-base font-bold text-zinc-900 dark:text-white tracking-tight">{title}</h3>
        </div>
        <p className="text-xs text-zinc-500 dark:text-zinc-400 mb-5 break-words">
          {movimiento.descripcion} · {formatDate(movimiento.fecha)} · {formatCurrency(movimiento.monto, movimiento.moneda)}
        </p>

        <form onSubmit={handleSubmit} className="space-y-4">
          {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">{error}</p>}

          {isEditing && <>
            {!isReminder && <div className="space-y-1">
              <label htmlFor="transfer-origin" className={labelClass}>Desde (Origen)</label>
              <select id="transfer-origin" value={origenId} onChange={(event) => setOrigenId(event.target.value)} className={fieldClass}>
                {originOptions.map((cuenta) => <option key={cuenta.id} value={cuenta.id}>{cuenta.nombre} ({cuenta.moneda})</option>)}
              </select>
            </div>}
            {kind === 'manual'
              ? <div className="space-y-1">
                <label htmlFor="transfer-destination" className={labelClass}>Hacia (Destino)</label>
                <select id="transfer-destination" value={validDestination ? destinoId : ''} onChange={(event) => setDestinoId(event.target.value)} className={fieldClass}>
                  {!validDestination && <option value="">Selecciona una cuenta</option>}
                  {destinationOptions.map((cuenta) => <option key={cuenta.id} value={cuenta.id}>{cuenta.nombre} ({cuenta.moneda})</option>)}
                </select>
              </div>
              : <p className="text-xs text-zinc-500 dark:text-zinc-400">Tarjeta: <strong>{accountName(isReminder ? movimiento.cuenta_id : ids.destino) || 'No encontrada'}</strong></p>}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="transfer-amount" className={labelClass}>Monto ({moneda})</label>
                <input id="transfer-amount" type="number" inputMode="decimal" min="0.01" step="0.01" required value={monto} onChange={(event) => setMonto(event.target.value)} className={fieldClass} />
              </div>
              <div className="space-y-1">
                <label htmlFor="transfer-date" className={labelClass}>Fecha</label>
                <input id="transfer-date" type="date" required value={fecha} onChange={(event) => setFecha(event.target.value)} className={fieldClass} />
              </div>
            </div>
            <div className="space-y-1">
              <label htmlFor="transfer-description" className={labelClass}>Concepto</label>
              <input id="transfer-description" type="text" maxLength={255} required={kind !== 'manual'} placeholder="Se usa el nombre de las cuentas" value={descripcion} onChange={(event) => setDescripcion(event.target.value)} className={fieldClass} />
            </div>
          </>}

          {sideOptions.length > 0 && <fieldset className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 dark:border-amber-900/50 dark:bg-amber-950/20">
            <legend className="sr-only">Saldos que incluyen esta transferencia</legend>
            <p className="text-[11px] leading-4 text-amber-900 dark:text-amber-200">No es seguro si estos saldos ya incluyen la transferencia. Marca los que sí, para ajustarlos:</p>
            {sideOptions.map((side) => <label key={side} className="mt-2 flex items-center gap-2 text-xs text-zinc-700 dark:text-zinc-200">
              <input type="checkbox" checked={sides.includes(side)} onChange={(event) => setSides((current) => event.target.checked ? [...current, side] : current.filter((item) => item !== side))} className="h-4 w-4 accent-indigo-600" />
              {accountName(ids[side])}
            </label>)}
          </fieldset>}

          <div className="rounded-xl bg-zinc-50 px-3 py-2.5 text-xs text-zinc-600 dark:bg-zinc-800/70 dark:text-zinc-300" aria-live="polite">
            {isNotification
              ? 'Los saldos que incluyen esta transferencia se revertirán automáticamente.'
              : changes.size === 0
                ? 'No cambia el saldo de ninguna cuenta.'
                : <>
                  <p className="font-semibold">Así quedarán los saldos:</p>
                  {[...changes].map(([id, delta]) => {
                    const cuenta = cuentas.find((item) => item.id === id)!;
                    return <p key={id} className="mt-1 flex flex-wrap justify-between gap-x-3"><span>{cuenta.nombre}</span><span>{formatCurrency(cuenta.saldo_actual, cuenta.moneda)} → <strong>{formatCurrency(cuenta.saldo_actual + delta, cuenta.moneda)}</strong></span></p>;
                  })}
                </>}
          </div>

          <div className="flex items-center justify-end gap-2.5 pt-1">
            <button type="button" onClick={onClose} disabled={isSaving} className="px-4 py-2 text-xs font-semibold text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-xl transition-colors cursor-pointer">Cancelar</button>
            <button type="submit" disabled={isSaving} className={`px-5 py-2 text-xs font-semibold text-white rounded-xl disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer ${isEditing ? 'bg-indigo-600 hover:bg-indigo-500' : 'bg-rose-600 hover:bg-rose-500'}`}>
              {isSaving ? 'Guardando…' : isEditing ? 'Guardar cambios' : 'Eliminar'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
