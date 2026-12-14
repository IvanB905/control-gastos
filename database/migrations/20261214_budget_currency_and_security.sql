-- Presupuestos en COP y USD, y ajustes de seguridad.
-- Supabase > SQL Editor > New query > pegar todo > Run. Antes, ejecuta ../revision_previa.sql.
--
-- No borra movimientos, cuentas ni presupuestos, y no cambia saldos.
-- Se aplica completo o no se aplica nada, y se puede ejecutar más de una vez.
BEGIN;

DO $$
BEGIN
  IF (SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'moneda'
        AND table_name IN ('cuentas', 'movimientos', 'presupuestos')) < 3 THEN
    RAISE EXCEPTION 'Faltan columnas de moneda. Ejecuta primero 20261021_sync_finance_fields.sql. No se cambió nada.';
  END IF;
END;
$$;

-- 1. Un presupuesto por categoría, mes y moneda. Antes la moneda no contaba.
DO $$
DECLARE
  regla RECORD;
BEGIN
  FOR regla IN
    SELECT c.conname FROM pg_constraint c
    WHERE c.conrelid = 'public.presupuestos'::regclass AND c.contype = 'u'
      AND (SELECT string_agg(a.attname, ',' ORDER BY a.attname) FROM pg_attribute a
           WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)) = 'anio,categoria_id,mes,user_id'
  LOOP
    EXECUTE format('ALTER TABLE public.presupuestos DROP CONSTRAINT %I', regla.conname);
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.presupuestos'::regclass AND conname = 'uq_presupuesto_categoria_moneda_periodo') THEN
    ALTER TABLE public.presupuestos ADD CONSTRAINT uq_presupuesto_categoria_moneda_periodo
      UNIQUE (user_id, categoria_id, moneda, mes, anio);
  END IF;
END;
$$;

-- 2. Devolvía los totales de cualquier usuario a quien conociera su id. La app no la usa.
DROP FUNCTION IF EXISTS public.obtener_resumen_mensual(UUID, INT, INT);

-- 3. Cambia saldos del usuario que se le indique: solo debe llamarla el trigger.
--    Supabase concede permiso a anon y authenticated por separado, así que quitarlo
--    solo a PUBLIC, como se hizo antes, no bastaba.
DO $$
DECLARE
  ajuste REGPROCEDURE := to_regprocedure('public.aplicar_transferencia_notificada(uuid, uuid, numeric, date, text, numeric)');
BEGIN
  IF ajuste IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc t JOIN pg_proc a ON a.oid = ajuste
                 WHERE t.oid = to_regprocedure('public.actualizar_saldo_cuenta()') AND t.prosecdef AND t.proowner = a.proowner) THEN
    RAISE EXCEPTION 'El trigger de saldos es distinto al esperado. Ejecuta primero 20261024_notification_capture.sql. No se cambió nada.';
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', ajuste);
END;
$$;

-- 4. El trigger ajusta la cuenta del movimiento sin mirar de quién es. Estas reglas se
--    suman a las existentes e impiden usar la cuenta de otro usuario.
DROP POLICY IF EXISTS "Cuenta propia al crear movimientos" ON public.movimientos;
CREATE POLICY "Cuenta propia al crear movimientos"
  ON public.movimientos AS RESTRICTIVE FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM public.cuentas c WHERE c.id = cuenta_id AND c.user_id = auth.uid()));

DROP POLICY IF EXISTS "Cuenta propia al editar movimientos" ON public.movimientos;
CREATE POLICY "Cuenta propia al editar movimientos"
  ON public.movimientos AS RESTRICTIVE FOR UPDATE
  USING (TRUE)
  WITH CHECK (EXISTS (SELECT 1 FROM public.cuentas c WHERE c.id = cuenta_id AND c.user_id = auth.uid()));

COMMIT;

NOTIFY pgrst, 'reload schema';
