import {
  collection, doc, addDoc, updateDoc, getDocs, getDoc,
  query, where, serverTimestamp, runTransaction
} from 'firebase/firestore';
import { db } from '../firebase/config.js';
import { getCurrentUserData, filtrarPorRegion } from '../auth/authService.js';

const COL_PRODUCTOS = 'productos';
const COL_ENTRADAS = 'entradas';
const COL_SALIDAS = 'salidas';
const COL_AJUSTES = 'ajustes';
const COL_ALERTAS = 'alertas';
const COL_EVENTOS = 'eventos';
const STOCK_MINIMO_DEFAULT = 20;

// ===== CLIENTES =====
export const CLIENTES = [
  'CDMX HR MKT','CDMX CUSTOMER','CDMX PD MKT BRANDIES','CDMX PD MKT CHAMPAGNE',
  'CDMX PD MKT MEZCALES','CDMX MKT WHISKY','CDMX PD OP CE','CDMX PD OP VDM',
  'CDMX TRADE MKT','CDMX PD MKT GINEBRAS','CDMX PD MKT TELMONT','CDMX MKT TELMONT',
  'CDMX PREMIUM','CDMX GANA MAS','CDMX MARIO MINERO',
  'GDL HR ANT MKT','GDL CUSTOMER','GDL MKT ANTIGUO','GDL HR','GDL OP TEMPORAL','GDL HAPPENDRINK',
  'HAPPENDRINK','TEMPORALES','14 DIAS'
];

// ===== CATEGORÍAS =====
export const CATEGORIAS = ['Bebidas','Materiales','Mobiliario','Uniformes','Insumos'];

// ===== UNIDADES =====
export const UNIDADES = ['Pieza','Caja','Botella','Paquete','Kilogramo','Litro','Metro','Par','Juego','Otro'];

// ===== ESTATUS LOGÍSTICO =====
// Flujo: solicitado → listo → en_camino → en_evento → concluido
// pendiente_faltantes: bloqueo esperando resolución de Compras
export const ESTATUS_LOGISTICO = [
  { value: 'solicitado',          label: 'Solicitado',             color: 'chip-gray',    icon: 'fa-clock',           autoAsignado: true,  requiereNotas: false },
  { value: 'pendiente_faltantes', label: 'Pendiente por Faltantes',color: 'chip-danger',  icon: 'fa-exclamation-circle', autoAsignado: true, requiereNotas: false },
  { value: 'listo',               label: 'Listo en Almacén',       color: 'chip-primary', icon: 'fa-box-open',        autoAsignado: false, requiereNotas: true  },
  { value: 'en_camino',           label: 'En Camino',              color: 'chip-warning', icon: 'fa-truck',           autoAsignado: false, requiereNotas: false },
  { value: 'en_evento',           label: 'En Evento',              color: 'chip-success', icon: 'fa-calendar-check',  autoAsignado: false, requiereNotas: false },
  { value: 'concluido',           label: 'Evento Concluido',       color: 'chip-gray',    icon: 'fa-flag-checkered',  autoAsignado: false, requiereNotas: false }
];

// ===== HELPERS =====
function sortByFechaDesc(arr) {
  return arr.sort((a, b) => {
    const fa = a.fecha?.toDate ? a.fecha.toDate() : new Date(a.fecha || 0);
    const fb = b.fecha?.toDate ? b.fecha.toDate() : new Date(b.fecha || 0);
    return fb - fa;
  });
}

// ===== PRODUCTOS =====

export async function getProductos(filtros = {}) {
  const snap = await getDocs(collection(db, COL_PRODUCTOS));
  let r = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  if (filtros.categoria) r = r.filter(p => p.categoria === filtros.categoria);
  if (filtros.cliente)   r = r.filter(p => p.cliente   === filtros.cliente);
  if (filtros.activo !== undefined) r = r.filter(p => p.activo === filtros.activo);
  if (filtros.ubicacion) r = r.filter(p => (p.ubicacion||'').toLowerCase().includes(filtros.ubicacion.toLowerCase()));

  // Filtro de región del usuario (GDL solo ve GDL, CDMX solo ve CDMX, admin ve todo)
  r = filtrarPorRegion(r, 'cliente');

  // Ordenar por código en consecutivo natural (CDMX-CUSTOMER-0001, 0002, ...)
  r.sort((a, b) => {
    const ca = (a.codigo || '').toUpperCase();
    const cb = (b.codigo || '').toUpperCase();
    const mA = ca.match(/^(.*?)(\d+)$/);
    const mB = cb.match(/^(.*?)(\d+)$/);
    if (mA && mB && mA[1] === mB[1]) return parseInt(mA[2]) - parseInt(mB[2]);
    return ca.localeCompare(cb, 'es');
  });

  return r;
}

export async function getProducto(id) {
  const snap = await getDoc(doc(db, COL_PRODUCTOS, id));
  if (!snap.exists()) return null;
  return { id: snap.id, ...snap.data() };
}

export async function getProductoPorCodigo(codigo) {
  const snap = await getDocs(collection(db, COL_PRODUCTOS));
  const found = snap.docs.find(d => d.data().codigo === codigo || d.data().codigoBarras === codigo);
  if (!found) return null;
  return { id: found.id, ...found.data() };
}

export async function crearProducto(data) {
  const user = getCurrentUserData();
  const producto = {
    ...data,
    stockActual: Number(data.stockActual) || 0,
    stockMinimo: Number(data.stockMinimo) || STOCK_MINIMO_DEFAULT,
    activo: true,
    fotoUrl: data.fotoUrl || null,
    fechaCreacion: serverTimestamp(),
    creadoPor: user?.id || '',
    creadoPorNombre: user?.nombre || ''
  };
  const ref = await addDoc(collection(db, COL_PRODUCTOS), producto);
  await verificarAlertaStock({ id: ref.id, ...producto });
  return ref.id;
}

export async function actualizarProducto(id, data) {
  const user = getCurrentUserData();
  const prev = await getProducto(id);
  await updateDoc(doc(db, COL_PRODUCTOS, id), {
    ...data,
    stockMinimo: Number(data.stockMinimo) || STOCK_MINIMO_DEFAULT,
    fechaActualizacion: serverTimestamp(),
    actualizadoPor: user?.id || '',
    actualizadoPorNombre: user?.nombre || ''
  });
  if (prev && data.stockActual !== undefined && Number(data.stockActual) !== prev.stockActual) {
    await registrarAjuste({
      productoId: id, productoCodigo: prev.codigo, productoNombre: prev.nombre,
      stockAnterior: prev.stockActual, stockNuevo: Number(data.stockActual),
      diferencia: Number(data.stockActual) - prev.stockActual,
      motivo: data.motivoAjuste || 'Ajuste manual', observaciones: data.observaciones || ''
    });
  }
  const updated = await getProducto(id);
  await verificarAlertaStock(updated);
}

export async function eliminarProducto(id) {
  await updateDoc(doc(db, COL_PRODUCTOS, id), { activo: false, fechaEliminacion: serverTimestamp() });
}

// ===== ENTRADAS =====

export async function registrarEntrada(data) {
  const user = getCurrentUserData();
  return await runTransaction(db, async (tx) => {
    const prodRef = doc(db, COL_PRODUCTOS, data.productoId);
    const prodSnap = await tx.get(prodRef);
    if (!prodSnap.exists()) throw new Error('Producto no encontrado');
    const prod = prodSnap.data();
    const cantidad = Number(data.cantidad);
    const nuevoStock = (prod.stockActual || 0) + cantidad;
    const entrada = {
      productoId: data.productoId, productoCodigo: prod.codigo,
      productoNombre: prod.nombre, productoCategoria: prod.categoria,
      clientePropietario: prod.cliente || '', usuarioResponsable: prod.usuarioResponsable || '',
      cantidad, stockAnterior: prod.stockActual || 0, stockNuevo: nuevoStock,
      proveedor: data.proveedor || '', observaciones: data.observaciones || '',
      usuarioId: user?.id || '', usuarioNombre: user?.nombre || '',
      fecha: serverTimestamp(), tipo: 'entrada'
    };
    const ref = doc(collection(db, COL_ENTRADAS));
    tx.set(ref, entrada);
    tx.update(prodRef, { stockActual: nuevoStock, fechaUltimaEntrada: serverTimestamp() });
    return ref.id;
  }).then(async (id) => {
    // Notificación a Dirección (entradas)
    try {
      const { crearNotificacion } = await import('./notificacionesService.js');
      const prod = await getProducto(data.productoId);
      await crearNotificacion({
        tipo: 'entrada_registrada',
        titulo: 'Nueva entrada registrada',
        mensaje: `${user?.nombre || 'Almacén'} registró entrada de +${data.cantidad} ${prod?.unidad||'pzas'} de "${prod?.nombre||''}"`,
        rutaDestino: 'entradas',
        destinatarioRol: 'direccion'
      });
    } catch (_) {}
    return id;
  });
}

export async function getEntradas(filtros = {}) {
  const snap = await getDocs(collection(db, COL_ENTRADAS));
  let r = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  if (filtros.productoId) r = r.filter(e => e.productoId === filtros.productoId);
  if (filtros.cliente) r = r.filter(e => e.clientePropietario === filtros.cliente);
  r = sortByFechaDesc(r);
  if (filtros.limite) r = r.slice(0, filtros.limite);
  return r;
}

// ===== SALIDAS / EVENTOS =====

export async function registrarSalida(data) {
  const user = getCurrentUserData();
  return await runTransaction(db, async (tx) => {
    const prodRef = doc(db, COL_PRODUCTOS, data.productoId);
    const prodSnap = await tx.get(prodRef);
    if (!prodSnap.exists()) throw new Error('Producto no encontrado');
    const prod = prodSnap.data();
    const cantidad = Number(data.cantidad);
    if ((prod.stockActual || 0) < cantidad) throw new Error(`Stock insuficiente. Disponible: ${prod.stockActual}`);
    const nuevoStock = (prod.stockActual || 0) - cantidad;
    const salida = {
      productoId: data.productoId, productoCodigo: prod.codigo,
      productoNombre: prod.nombre, productoCategoria: prod.categoria,
      clientePropietario: prod.cliente || data.clientePropietario || '',
      usuarioResponsable: prod.usuarioResponsable || data.usuarioResponsable || '',
      cantidad, stockAnterior: prod.stockActual || 0, stockNuevo: nuevoStock,
      motivo: data.motivo || '', nombreEvento: data.nombreEvento || '',
      estatusLogistico: data.motivo === 'Evento' ? (data.estatusLogistico || 'solicitado') : null,
      observaciones: data.observaciones || '',
      // Reporte de faltantes al preparar (almacén)
      hayFaltantes: data.hayFaltantes || false,
      notasFaltantes: data.notasFaltantes || '',
      // Folio de la orden de salida multi-producto
      folioOrden: data.folioOrden || null,
      // Datos de recepción con firma digital
      recepcion: data.recepcion || null,
      estatus_firma: data.estatus_firma || 'pendiente_firma',
      usuarioId: user?.id || '', usuarioNombre: user?.nombre || '',
      usuarioAutorizaId: data.usuarioAutorizaId || user?.id || '',
      usuarioAutorizaNombre: data.usuarioAutorizaNombre || user?.nombre || '',
      fecha: serverTimestamp(), tipo: 'salida'
    };
    const ref = doc(collection(db, COL_SALIDAS));
    tx.set(ref, salida);
    tx.update(prodRef, { stockActual: nuevoStock, fechaUltimaSalida: serverTimestamp() });
    return ref.id;
  });
}

export async function actualizarEstatusLogistico(salidaId, nuevoEstatus, notas) {
  await updateDoc(doc(db, COL_SALIDAS, salidaId), {
    estatusLogistico: nuevoEstatus,
    notasPreparacion: notas || '',
    [`historialEstatus.${nuevoEstatus}`]: serverTimestamp()
  });

  // Notificación: cuando almacén marca como "listo", crear alerta para rol Compras/Ventas
  if (nuevoEstatus === 'listo') {
    const salidaSnap = await getDoc(doc(db, COL_SALIDAS, salidaId));
    if (salidaSnap.exists()) {
      const salida = salidaSnap.data();
      await addDoc(collection(db, 'notificaciones'), {
        tipo: 'pedido_preparado',
        titulo: 'Pedido listo para entrega',
        mensaje: `El pedido de "${salida.productoNombre}" para el evento "${salida.nombreEvento || salida.motivo || '—'}" está listo en almacén y preparado para entrega.`,
        salidaId,
        productoNombre: salida.productoNombre || '',
        nombreEvento: salida.nombreEvento || '',
        clientePropietario: salida.clientePropietario || '',
        destinatarioRol: 'ventas',
        leida: false,
        fecha: serverTimestamp()
      });
    }
  }
}

export async function getSalidas(filtros = {}) {
  const snap = await getDocs(collection(db, COL_SALIDAS));
  let r = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  if (filtros.productoId) r = r.filter(s => s.productoId === filtros.productoId);
  if (filtros.cliente) r = r.filter(s => s.clientePropietario === filtros.cliente);
  if (filtros.estatusLogistico) r = r.filter(s => s.estatusLogistico === filtros.estatusLogistico);
  if (filtros.motivo) r = r.filter(s => s.motivo === filtros.motivo);
  r = sortByFechaDesc(r);
  if (filtros.limite) r = r.slice(0, filtros.limite);
  return r;
}

// ===== AJUSTES =====

export async function registrarAjuste(data) {
  const user = getCurrentUserData();
  await addDoc(collection(db, COL_AJUSTES), {
    ...data, usuarioId: user?.id || '', usuarioNombre: user?.nombre || '',
    fecha: serverTimestamp(), tipo: 'ajuste'
  });
}

export async function getAjustes(filtros = {}) {
  const snap = await getDocs(collection(db, COL_AJUSTES));
  let r = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  r = sortByFechaDesc(r);
  if (filtros.limite) r = r.slice(0, filtros.limite);
  return r;
}

// ===== ALERTAS =====

export async function verificarAlertaStock(producto) {
  // Filtrar documentos con campos nulos o vacíos para evitar "undefined" en pantalla
  if (!producto || !producto.id || !producto.nombre || !producto.codigo) return;
  if (producto.stockActual === undefined || producto.stockActual === null) return;
  const stock = Number(producto.stockActual);
  const minimo = Number(producto.stockMinimo) || STOCK_MINIMO_DEFAULT;
  const snap = await getDocs(collection(db, COL_ALERTAS));
  const existing = snap.docs.filter(d => d.data().productoId === producto.id && !d.data().resuelta);
  if (stock <= minimo) {
    if (!existing.length) {
      await addDoc(collection(db, COL_ALERTAS), {
        productoId: producto.id, productoCodigo: producto.codigo,
        productoNombre: producto.nombre, clientePropietario: producto.cliente || '',
        stockActual: stock, stockMinimo: minimo,
        nivel: stock <= 0 ? 'critico' : 'bajo', resuelta: false, fecha: serverTimestamp()
      });
    } else {
      await updateDoc(existing[0].ref, { stockActual: stock, fecha: serverTimestamp() });
    }
  } else {
    for (const d of existing) {
      await updateDoc(d.ref, { resuelta: true, fechaResolucion: serverTimestamp() });
    }
  }
}

export async function getAlertas(soloActivas = true) {
  const snap = await getDocs(collection(db, COL_ALERTAS));
  let r = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  if (soloActivas) r = r.filter(a => !a.resuelta);
  return sortByFechaDesc(r);
}

// Marcar alerta de stock como resuelta (descartada por el usuario)
export async function resolverAlerta(alertaId) {
  const { updateDoc, doc: fDoc, serverTimestamp: sTs } = await import('firebase/firestore');
  await updateDoc(fDoc(db, COL_ALERTAS, alertaId), {
    resuelta: true,
    fechaResolucion: sTs()
  });
}

// ===== MOVIMIENTOS =====

export async function getMovimientos(filtros = {}) {
  const [entradas, salidas, ajustes, devs] = await Promise.all([
    getEntradas(filtros), getSalidas(filtros), getAjustes(filtros),
    import('./devolucionesService.js').then(m => m.getDevoluciones(filtros)).catch(() => [])
  ]);
  return sortByFechaDesc([...entradas, ...salidas, ...ajustes, ...devs]);
}

// ===== DASHBOARD =====

export async function getEstadisticasDashboard() {
  const [productos, entradas, salidas, alertas] = await Promise.all([
    getProductos(), getEntradas({ limite: 200 }), getSalidas({ limite: 200 }), getAlertas(true)
  ]);
  const activos = productos.filter(p => p.activo !== false);
  const hoy = new Date(); hoy.setHours(0,0,0,0);
  return {
    totalProductos: activos.length,
    stockBajo: activos.filter(p => p.stockActual <= (p.stockMinimo || STOCK_MINIMO_DEFAULT)).length,
    sinStock: activos.filter(p => p.stockActual <= 0).length,
    totalAlertas: alertas.length,
    entradasHoy: entradas.filter(e => { const f = e.fecha?.toDate ? e.fecha.toDate() : new Date(0); return f >= hoy; }).length,
    salidasHoy: salidas.filter(s => { const f = s.fecha?.toDate ? s.fecha.toDate() : new Date(0); return f >= hoy; }).length,
    eventosActivos: salidas.filter(s => s.estatusLogistico && s.estatusLogistico !== 'concluido').length,
    productos: activos, entradas, salidas, alertas
  };
}
