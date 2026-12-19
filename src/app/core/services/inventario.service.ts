import { Injectable, inject } from '@angular/core';
import { SupabaseService } from './supabase.service';
import { AuthService } from './auth.service';
import { Productos, MovimientosInventario, PedidosItems } from '../models/app.models';

@Injectable({ providedIn: 'root' })
export class InventarioService {
  supabase = inject(SupabaseService).client;
  auth = inject(AuthService);

  /* Registra un movimiento manual (ajuste) y actualiza el stock actual del producto.
   */
  async registrarMovimientoManual(productoId: string, tipo: string, cantidad: number, motivo: string) {
    if (!productoId || cantidad <= 0) throw new Error("Datos inválidos para el movimiento.");

    // Validar sesión antes de cualquier escritura para no grabar usuario_id nulo
    const usuario = this.auth.currentUser();
    if (!usuario) {
      throw new Error('No se pudo identificar al usuario actual. Inicia sesión nuevamente.');
    }

    // Ajuste atómico vía RPC: el UPDATE de stock y el INSERT del movimiento
    // ocurren en una sola transacción con bloqueo de fila. La función rechaza
    // cualquier salida o merma que deje el stock en negativo.
    const { error } = await this.supabase.rpc('ajustar_stock_atomico', {
      p_producto_id: productoId,
      p_tipo_movimiento: tipo,
      p_cantidad: cantidad,
      p_motivo: motivo,
      p_usuario_id: usuario.id,
      p_validar_negativo: true
    });

    if (error) {
      if (InventarioService.esStockInsuficiente(error)) {
        throw new Error(error.message || 'La cantidad supera el stock disponible.');
      }
      throw error;
    }
  }

  /** Error que lanza ajustar_stock_atomico cuando el stock quedaría negativo. */
  static esStockInsuficiente(error: any): boolean {
    return error?.hint === 'STOCK_INSUFICIENTE'
      || /supera el stock disponible|stock insuficiente/i.test(error?.message || '');
  }

  /** Tipos de entrada: suman stock. El resto (salida, merma, venta) resta. */
  static esEntrada(tipo: string | null | undefined): boolean {
    return ['ENTRADA', 'ENTRADA_COMPRA', 'ENTRADA_PRODUCCION'].includes((tipo || '').toUpperCase());
  }

  /** Nombre legible del tipo de movimiento para el formulario y el historial. */
  static etiquetaTipo(tipo: string | null | undefined): string {
    switch ((tipo || '').toUpperCase()) {
      case 'ENTRADA_COMPRA': return 'Entrada por compra a proveedor';
      case 'ENTRADA_PRODUCCION': return 'Entrada por producción';
      case 'ENTRADA': return 'Entrada (ajuste)';
      case 'SALIDA_MANUAL': return 'Salida / Merma';
      case 'VENTA_AUTOMATICA': return 'Venta automática';
      default: return tipo || '';
    }
  }

  /*Descuenta automáticamente el inventario al aprobar una Orden de Venta
   */
  async descontarStockPorVenta(pedidoId: string, folioPedido: string) {
    // 1. Obtener los ítems de la venta que están ligados a un producto real del catálogo
    const { data: items, error: errItems } = await this.supabase
      .from('pedidos_items')
      .select('producto_id, cantidad, descripcion_manual')
      .eq('pedido_id', pedidoId)
      .not('producto_id', 'is', null);

    if (errItems) throw errItems;
    if (!items || items.length === 0) return; // Nada que descontar si eran manuales sin ID

    // Validar sesión antes de cualquier escritura para no grabar usuario_id nulo
    const usuario = this.auth.currentUser();
    if (!usuario) {
      throw new Error('No se pudo identificar al usuario actual. Inicia sesión nuevamente.');
    }

    // Procesar cada ítem con la función RPC atómica.
    // Antes se hacía SELECT → INSERT → UPDATE desde el cliente: entre el
    // SELECT y el UPDATE, otra venta aprobada al mismo tiempo sobre el mismo
    // producto leía el mismo stock y ambas sobrescribían stock_actual. Ahora
    // el descuento y el registro del movimiento se ejecutan en una sola
    // transacción con bloqueo de fila, y la validación de stock negativo es real.
    // Si un ítem falla (p. ej. stock insuficiente), se devuelven los ítems ya
    // descontados de esta misma venta para no dejar el inventario a medias.
    const descontados: { producto_id: string; cantidad: number }[] = [];
    for (const item of items) {
      const { error } = await this.supabase.rpc('ajustar_stock_atomico', {
        p_producto_id: item.producto_id,
        p_tipo_movimiento: 'VENTA_AUTOMATICA',
        p_cantidad: Number(item.cantidad),
        p_motivo: `Venta Aprobada: ${folioPedido}`,
        p_usuario_id: usuario.id,
        p_validar_negativo: true
      });

      if (error) {
        for (const hecho of descontados) {
          await this.supabase.rpc('ajustar_stock_atomico', {
            p_producto_id: hecho.producto_id,
            p_tipo_movimiento: 'ENTRADA',
            p_cantidad: hecho.cantidad,
            p_motivo: `Reversión de venta no completada: ${folioPedido}`,
            p_usuario_id: usuario.id,
            p_validar_negativo: false
          });
        }
        throw error;
      }
      descontados.push({ producto_id: item.producto_id, cantidad: Number(item.cantidad) });
    }
  }

  /**
   * Comprueba, ANTES de guardar una venta, que haya stock para todos sus
   * productos. Si la venta ya había descontado stock (edición de una venta
   * aprobada), se suma lo que se va a reponer. Devuelve el mensaje de error
   * o null si alcanza. La validación definitiva sigue siendo la del servidor
   * (ajustar_stock_atomico), que bloquea la fila.
   */
  async verificarStockParaVenta(
    items: { producto_id?: string | null; cantidad: number | null }[],
    pedidoIdQueRepone?: string | null
  ): Promise<string | null> {
    const requerido = new Map<string, number>();
    for (const it of items) {
      if (!it.producto_id) continue;
      requerido.set(it.producto_id, (requerido.get(it.producto_id) || 0) + (Number(it.cantidad) || 0));
    }
    if (requerido.size === 0) return null;

    const ids = Array.from(requerido.keys());
    const { data: productos, error } = await this.supabase
      .from('productos')
      .select('id, descripcion, stock_actual')
      .in('id', ids);
    if (error) throw error;

    const repuesto = new Map<string, number>();
    if (pedidoIdQueRepone) {
      const { data: anteriores, error: errAnt } = await this.supabase
        .from('pedidos_items')
        .select('producto_id, cantidad')
        .eq('pedido_id', pedidoIdQueRepone)
        .not('producto_id', 'is', null);
      if (errAnt) throw errAnt;
      for (const a of anteriores || []) {
        repuesto.set(a.producto_id, (repuesto.get(a.producto_id) || 0) + (Number(a.cantidad) || 0));
      }
    }

    for (const prod of productos || []) {
      const disponible = (Number(prod.stock_actual) || 0) + (repuesto.get(prod.id) || 0);
      const necesita = requerido.get(prod.id) || 0;
      if (necesita > disponible + 1e-9) {
        return `La cantidad de "${prod.descripcion}" (${necesita}) supera el stock disponible (${disponible}).`;
      }
    }
    return null;
  }

  /** Repone automáticamente el inventario al anular o editar una Orden de Venta */
  async reponerStockPorVenta(pedidoId: string, folioPedido: string, prefijoMotivo: string = 'Anulación') {
    const { data: items, error: errItems } = await this.supabase
      .from('pedidos_items')
      .select('producto_id, cantidad')
      .eq('pedido_id', pedidoId)
      .not('producto_id', 'is', null);

    if (errItems) throw errItems;
    if (!items || items.length === 0) return;

    // Validar sesión antes de cualquier escritura para no grabar usuario_id nulo
    const usuario = this.auth.currentUser();
    if (!usuario) {
      throw new Error('No se pudo identificar al usuario actual. Inicia sesión nuevamente.');
    }

    // Reponer con la función RPC atómica (mismo criterio que el descuento):
    // UPDATE de stock + INSERT del movimiento en una sola transacción.
    for (const item of items) {
      const { error } = await this.supabase.rpc('ajustar_stock_atomico', {
        p_producto_id: item.producto_id,
        p_tipo_movimiento: 'ENTRADA',
        p_cantidad: Number(item.cantidad),
        p_motivo: `${prefijoMotivo} de Venta: ${folioPedido}`,
        p_usuario_id: usuario.id,
        p_validar_negativo: false
      });

      if (error) throw error;
    }
  }
}
