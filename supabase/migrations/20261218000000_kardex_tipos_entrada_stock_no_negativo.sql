-- ==========================================================================
-- Kárdex: tipos de entrada y bloqueo de stock negativo en todo movimiento
-- --------------------------------------------------------------------------
-- 1. Nuevos tipos de movimiento de entrada (columna tipo_movimiento, texto):
--      'ENTRADA_COMPRA'     — Entrada por compra a proveedor
--      'ENTRADA_PRODUCCION' — Entrada por producción propia
--    Los movimientos existentes NO se modifican ni se borran: los 'ENTRADA'
--    anteriores (inventario inicial, reposición por anulación de venta y
--    ajustes) siguen siendo válidos y se muestran como "Entrada (ajuste)".
--    El motivo sigue siendo texto libre y opcional.
--
-- 2. ajustar_stock_atomico rechaza CUALQUIER movimiento que deje el stock en
--    menos de cero (ventas, salidas manuales y mermas), con el mismo bloqueo
--    de fila SELECT ... FOR UPDATE. El parámetro p_validar_negativo se
--    conserva solo para no romper a clientes ya desplegados, pero se ignora.
--
-- Instalar: ejecutar este archivo una sola vez en el SQL Editor de Supabase
-- (después de 20250201000000_ajustar_stock_atomico.sql).
-- ==========================================================================

-- Si la tabla tuviera un CHECK que limite los valores de tipo_movimiento,
-- se reemplaza por uno que incluya los nuevos tipos. NOT VALID: no revisa ni
-- toca las filas existentes, solo aplica a los movimientos nuevos.
-- Si no existe ningún CHECK sobre esa columna, no se hace nada.
do $$
declare
  v_constraint record;
  v_habia_check boolean := false;
begin
  for v_constraint in
    select c.conname
    from pg_constraint c
    join pg_attribute a
      on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.conrelid = 'public.movimientos_inventario'::regclass
      and c.contype = 'c'
      and a.attname = 'tipo_movimiento'
  loop
    execute format('alter table public.movimientos_inventario drop constraint %I', v_constraint.conname);
    v_habia_check := true;
  end loop;

  if v_habia_check then
    alter table public.movimientos_inventario
      add constraint movimientos_inventario_tipo_movimiento_check
      check (tipo_movimiento in (
        'ENTRADA', 'ENTRADA_COMPRA', 'ENTRADA_PRODUCCION',
        'SALIDA', 'SALIDA_MANUAL', 'VENTA_AUTOMATICA'
      )) not valid;
  end if;
end;
$$;

create or replace function public.ajustar_stock_atomico(
  p_producto_id uuid,
  p_tipo_movimiento text,
  p_cantidad numeric,
  p_motivo text,
  p_usuario_id uuid,
  p_validar_negativo boolean default true -- obsoleto: siempre se valida
)
returns numeric
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_actual numeric;
  v_descripcion text;
  v_nuevo_stock numeric;
begin
  if p_producto_id is null or p_cantidad is null or p_cantidad <= 0 then
    raise exception 'Datos inválidos para el movimiento de inventario.';
  end if;

  -- Bloquea la fila del producto para serializar las escrituras concurrentes
  -- sobre el mismo producto (ventas simultáneas, ajustes, mermas, etc.).
  select p.stock_actual, p.descripcion into v_actual, v_descripcion
  from public.productos p
  where p.id = p_producto_id
  for update;

  if not found then
    raise exception 'Producto no encontrado (ID: %)', p_producto_id;
  end if;

  v_actual := coalesce(v_actual, 0);

  if upper(p_tipo_movimiento) in ('ENTRADA', 'ENTRADA_COMPRA', 'ENTRADA_PRODUCCION') then
    v_nuevo_stock := v_actual + p_cantidad;
  else
    v_nuevo_stock := v_actual - p_cantidad;
    -- Ningún movimiento puede dejar el stock en negativo.
    if v_nuevo_stock < 0 then
      raise exception
        'La cantidad (%) supera el stock disponible (%) de "%".',
        p_cantidad, v_actual, coalesce(v_descripcion, p_producto_id::text)
        using hint = 'STOCK_INSUFICIENTE';
    end if;
  end if;

  update public.productos
  set stock_actual = v_nuevo_stock
  where id = p_producto_id;

  insert into public.movimientos_inventario (
    producto_id,
    tipo_movimiento,
    cantidad,
    motivo,
    usuario_id
  ) values (
    p_producto_id,
    p_tipo_movimiento,
    p_cantidad,
    p_motivo,
    p_usuario_id
  );

  return v_nuevo_stock;
end;
$$;

grant execute on function public.ajustar_stock_atomico(uuid, text, numeric, text, uuid, boolean)
  to anon, authenticated, service_role;
