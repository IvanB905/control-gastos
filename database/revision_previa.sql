-- Revisión de la base de datos. SOLO LEE: no cambia nada ni muestra datos personales.
-- Supabase > SQL Editor > New query > pegar todo > Run.
-- Ejecútala antes y después de migrations/20261214_budget_currency_and_security.sql.
WITH funciones AS (
  SELECT p.oid, p.proname, p.prosecdef, p.proowner, p.prosrc
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
), unicas AS (
  -- Reglas únicas de presupuestos, con sus columnas en orden alfabético.
  SELECT (SELECT string_agg(a.attname, ',' ORDER BY a.attname)
          FROM pg_attribute a WHERE a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)) AS columnas
  FROM pg_index i
  WHERE i.indrelid = to_regclass('public.presupuestos') AND i.indisunique AND NOT i.indisprimary
), tablas(tabla) AS (
  VALUES ('cuentas'), ('categorias'), ('movimientos'), ('presupuestos'), ('metas_ahorro')
)
SELECT * FROM (
  SELECT 1 AS n, 'Columnas de moneda' AS punto,
    CASE WHEN COUNT(*) = 3 THEN 'BIEN' ELSE 'FALTA' END AS estado,
    'En: ' || COALESCE(string_agg(table_name::text, ', ' ORDER BY table_name), 'ninguna tabla')
      || '. Si falta alguna, ejecuta antes 20261021_sync_finance_fields.sql' AS detalle
  FROM information_schema.columns
  WHERE table_schema = 'public' AND column_name = 'moneda' AND table_name IN ('cuentas', 'movimientos', 'presupuestos')

  UNION ALL
  SELECT 2, 'Presupuestos en COP y USD',
    CASE WHEN EXISTS (SELECT 1 FROM unicas WHERE columnas = 'anio,categoria_id,mes,user_id') THEN 'POR CORREGIR'
         WHEN EXISTS (SELECT 1 FROM unicas WHERE columnas = 'anio,categoria_id,mes,moneda,user_id') THEN 'BIEN'
         ELSE 'POR CORREGIR' END,
    'Reglas únicas: ' || COALESCE((SELECT string_agg(columnas, ' | ') FROM unicas), 'ninguna')

  UNION ALL
  SELECT 3, 'Presupuestos repetidos',
    CASE WHEN COUNT(*) = 0 THEN 'BIEN' ELSE 'REVISAR' END,
    COUNT(*) || ' repetidos. Si hay alguno, el script no se aplica hasta que lo elimines en la app'
  FROM (
    SELECT 1 FROM public.presupuestos p
    GROUP BY p.user_id, p.categoria_id, to_jsonb(p) ->> 'moneda', p.mes, p.anio HAVING COUNT(*) > 1
  ) repetidos

  UNION ALL
  SELECT 4, 'Función obtener_resumen_mensual',
    CASE WHEN COUNT(*) = 0 THEN 'BIEN' ELSE 'POR CORREGIR' END,
    CASE WHEN COUNT(*) = 0 THEN 'No existe' ELSE 'Existe y no comprueba quién la llama' END
  FROM funciones WHERE proname = 'obtener_resumen_mensual'

  UNION ALL
  SELECT 5, 'Función que ajusta saldos',
    CASE WHEN COUNT(*) = 0 THEN 'NO INSTALADA'
         WHEN bool_or(has_function_privilege('anon', oid, 'EXECUTE') OR has_function_privilege('authenticated', oid, 'EXECUTE')) THEN 'POR CORREGIR'
         ELSE 'BIEN' END,
    CASE WHEN COUNT(*) = 0 THEN 'Falta 20261024_notification_capture.sql (solo la usa Android)'
         WHEN bool_or(has_function_privilege('anon', oid, 'EXECUTE')) THEN 'Se puede llamar incluso sin iniciar sesión'
         WHEN bool_or(has_function_privilege('authenticated', oid, 'EXECUTE')) THEN 'La puede llamar cualquier usuario con sesión'
         ELSE 'Solo la usa la base de datos' END
  FROM funciones WHERE proname = 'aplicar_transferencia_notificada'

  UNION ALL
  SELECT 6, 'Movimientos solo en cuentas propias',
    CASE WHEN COUNT(*) = 2 THEN 'BIEN' ELSE 'POR CORREGIR' END,
    COUNT(*) || ' de 2 políticas instaladas'
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'movimientos' AND permissive = 'RESTRICTIVE'
    AND policyname IN ('Cuenta propia al crear movimientos', 'Cuenta propia al editar movimientos')

  UNION ALL
  SELECT 7, 'Movimientos en cuentas de otro usuario',
    CASE WHEN COUNT(*) = 0 THEN 'BIEN' ELSE 'REVISAR' END, COUNT(*) || ' encontrados'
  FROM public.movimientos m JOIN public.cuentas c ON c.id = m.cuenta_id
  WHERE c.user_id <> m.user_id

  UNION ALL
  SELECT 8, 'Aislamiento entre usuarios (RLS)',
    CASE WHEN bool_and(COALESCE(c.relrowsecurity, FALSE)
      AND EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t.tabla AND p.permissive = 'PERMISSIVE')) THEN 'BIEN' ELSE 'REVISAR' END,
    string_agg(t.tabla || ': ' || CASE WHEN c.oid IS NULL THEN 'no existe' WHEN c.relrowsecurity THEN 'activo' ELSE 'DESACTIVADO' END, ', ' ORDER BY t.tabla)
  FROM tablas t LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || t.tabla)

  UNION ALL
  SELECT 9, 'Trigger de saldos',
    CASE WHEN COUNT(*) = 1 AND bool_and(f.proname = 'actualizar_saldo_cuenta' AND f.prosecdef
      AND f.prosrc LIKE '%notification_id%' AND t.tgenabled <> 'D') THEN 'BIEN' ELSE 'REVISAR' END,
    COALESCE(string_agg(t.tgname || ' -> ' || f.proname
      || CASE WHEN f.prosrc LIKE '%notification_id%' THEN ' (versión actual)' ELSE ' (versión antigua)' END
      || CASE WHEN t.tgenabled = 'D' THEN ' DESACTIVADO' ELSE '' END, ', '), 'No hay ninguno')
  FROM pg_trigger t JOIN funciones f ON f.oid = t.tgfoid
  WHERE t.tgrelid = to_regclass('public.movimientos') AND NOT t.tgisinternal
) revision
ORDER BY n;
