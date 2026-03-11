const express = require('express');
const router = express.Router();
const { getDB } = require('../db/schema');

// ─── PROVEEDORES ───────────────────────────────────────────────

router.get('/proveedores', async (req, res) => {
  try {
    const db = await getDB();
    const proveedores = await db.all(`
      SELECT p.*,
        COUNT(DISTINCT oc.id) AS total_ordenes,
        COALESCE(SUM(oc.total_bruto), 0) AS total_comprado
      FROM proveedores p
      LEFT JOIN ordenes_compra oc ON oc.proveedor_id = p.id
      GROUP BY p.id
      ORDER BY p.nombre
    `);
    res.json({ ok: true, data: proveedores });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/proveedores/:id', async (req, res) => {
  try {
    const db = await getDB();
    const prov = await db.get('SELECT * FROM proveedores WHERE id = ?', [req.params.id]);
    if (!prov) return res.status(404).json({ ok: false, error: 'Proveedor no encontrado' });
    const ordenes = await db.all(
      'SELECT * FROM ordenes_compra WHERE proveedor_id = ? ORDER BY fecha DESC',
      [req.params.id]
    );
    res.json({ ok: true, data: { ...prov, ordenes } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/proveedores', async (req, res) => {
  try {
    const db = await getDB();
    const { nombre, rut, contacto, email, telefono, condiciones_pago, notas } = req.body;
    if (!nombre) return res.status(400).json({ ok: false, error: 'nombre es requerido' });
    const result = await db.run(
      `INSERT INTO proveedores (nombre, rut, contacto, email, telefono, condiciones_pago, notas, activo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))`,
      [nombre, rut||null, contacto||null, email||null, telefono||null, condiciones_pago||null, notas||null]
    );
    const prov = await db.get('SELECT * FROM proveedores WHERE id = ?', [result.lastID]);
    res.json({ ok: true, data: prov });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.put('/proveedores/:id', async (req, res) => {
  try {
    const db = await getDB();
    const { nombre, rut, contacto, email, telefono, condiciones_pago, notas, activo } = req.body;
    const prov = await db.get('SELECT id FROM proveedores WHERE id = ?', [req.params.id]);
    if (!prov) return res.status(404).json({ ok: false, error: 'Proveedor no encontrado' });
    await db.run(
      `UPDATE proveedores SET nombre=?, rut=?, contacto=?, email=?, telefono=?, condiciones_pago=?, notas=?, activo=?
       WHERE id=?`,
      [nombre, rut||null, contacto||null, email||null, telefono||null,
       condiciones_pago||null, notas||null, activo !== undefined ? activo : 1, req.params.id]
    );
    const updated = await db.get('SELECT * FROM proveedores WHERE id = ?', [req.params.id]);
    res.json({ ok: true, data: updated });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.delete('/proveedores/:id', async (req, res) => {
  try {
    const db = await getDB();
    await db.run('UPDATE proveedores SET activo=0 WHERE id=?', [req.params.id]);
    res.json({ ok: true, message: 'Proveedor desactivado' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── ÓRDENES DE COMPRA ─────────────────────────────────────────

router.get('/ordenes-compra', async (req, res) => {
  try {
    const db = await getDB();
    const { estado, proveedor_id } = req.query;
    let sql = `
      SELECT oc.*, p.nombre AS proveedor_nombre,
        COUNT(oci.id) AS total_items
      FROM ordenes_compra oc
      LEFT JOIN proveedores p ON p.id = oc.proveedor_id
      LEFT JOIN ordenes_compra_items oci ON oci.orden_id = oc.id
      WHERE 1=1
    `;
    const params = [];
    if (estado) { sql += ' AND oc.estado = ?'; params.push(estado); }
    if (proveedor_id) { sql += ' AND oc.proveedor_id = ?'; params.push(proveedor_id); }
    sql += ' GROUP BY oc.id ORDER BY oc.created_at DESC';
    const ordenes = await db.all(sql, params);
    res.json({ ok: true, data: ordenes });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/ordenes-compra/:id', async (req, res) => {
  try {
    const db = await getDB();
    const oc = await db.get(
      `SELECT oc.*, p.nombre AS proveedor_nombre
       FROM ordenes_compra oc
       LEFT JOIN proveedores p ON p.id = oc.proveedor_id
       WHERE oc.id = ?`,
      [req.params.id]
    );
    if (!oc) return res.status(404).json({ ok: false, error: 'Orden no encontrada' });
    const items = await db.all('SELECT * FROM ordenes_compra_items WHERE orden_id = ?', [req.params.id]);
    const recepciones = await db.all(
      `SELECT r.*, ri.sku, ri.nombre, ri.cantidad_recibida, ri.costo_unitario_neto
       FROM recepciones r
       LEFT JOIN recepciones_items ri ON ri.recepcion_id = r.id
       WHERE r.orden_compra_id = ?
       ORDER BY r.fecha DESC`,
      [req.params.id]
    );
    res.json({ ok: true, data: { ...oc, items, recepciones } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/ordenes-compra', async (req, res) => {
  try {
    const db = await getDB();
    const { proveedor_id, fecha, fecha_entrega, notas, items } = req.body;
    if (!proveedor_id) return res.status(400).json({ ok: false, error: 'proveedor_id es requerido' });
    if (!items || !items.length) return res.status(400).json({ ok: false, error: 'items requerido' });

    const total_neto = items.reduce((s, it) => s + (it.cantidad * it.precio_unitario_neto), 0);
    const iva = Math.round(total_neto * 0.19 * 100) / 100;
    const total_bruto = Math.round((total_neto + iva) * 100) / 100;

    const result = await db.run(
      `INSERT INTO ordenes_compra (proveedor_id, fecha, fecha_entrega, estado, total_neto, iva, total_bruto, notas, created_at, updated_at)
       VALUES (?, ?, ?, 'borrador', ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      [proveedor_id, fecha || new Date().toISOString().split('T')[0],
       fecha_entrega||null, total_neto, iva, total_bruto, notas||null]
    );
    const ordenId = result.lastID;
    for (const it of items) {
      await db.run(
        `INSERT INTO ordenes_compra_items (orden_id, sku, nombre, cantidad, precio_unitario_neto, subtotal_neto)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [ordenId, it.sku||null, it.nombre||'', it.cantidad, it.precio_unitario_neto,
         it.cantidad * it.precio_unitario_neto]
      );
    }
    const oc = await db.get('SELECT * FROM ordenes_compra WHERE id = ?', [ordenId]);
    const itemsDB = await db.all('SELECT * FROM ordenes_compra_items WHERE orden_id = ?', [ordenId]);
    res.json({ ok: true, data: { ...oc, items: itemsDB } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.put('/ordenes-compra/:id', async (req, res) => {
  try {
    const db = await getDB();
    const oc = await db.get('SELECT * FROM ordenes_compra WHERE id = ?', [req.params.id]);
    if (!oc) return res.status(404).json({ ok: false, error: 'Orden no encontrada' });
    if (!['borrador','enviada'].includes(oc.estado))
      return res.status(400).json({ ok: false, error: 'Solo se puede editar ordenes en borrador o enviadas' });

    const { proveedor_id, fecha, fecha_entrega, estado, notas, items } = req.body;
    if (items && items.length > 0) {
      await db.run('DELETE FROM ordenes_compra_items WHERE orden_id = ?', [req.params.id]);
      const total_neto = items.reduce((s, it) => s + (it.cantidad * it.precio_unitario_neto), 0);
      const iva = Math.round(total_neto * 0.19 * 100) / 100;
      const total_bruto = Math.round((total_neto + iva) * 100) / 100;
      for (const it of items) {
        await db.run(
          `INSERT INTO ordenes_compra_items (orden_id, sku, nombre, cantidad, precio_unitario_neto, subtotal_neto)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [req.params.id, it.sku||null, it.nombre||'', it.cantidad, it.precio_unitario_neto,
           it.cantidad * it.precio_unitario_neto]
        );
      }
      await db.run(
        `UPDATE ordenes_compra SET proveedor_id=?, fecha=?, fecha_entrega=?, estado=?, notas=?,
         total_neto=?, iva=?, total_bruto=?, updated_at=datetime('now') WHERE id=?`,
        [proveedor_id||oc.proveedor_id, fecha||oc.fecha, fecha_entrega||oc.fecha_entrega,
         estado||oc.estado, notas!==undefined ? notas : oc.notas, total_neto, iva, total_bruto, req.params.id]
      );
    } else {
      await db.run(
        `UPDATE ordenes_compra SET proveedor_id=?, fecha=?, fecha_entrega=?, estado=?, notas=?, updated_at=datetime('now') WHERE id=?`,
        [proveedor_id||oc.proveedor_id, fecha||oc.fecha, fecha_entrega||oc.fecha_entrega,
         estado||oc.estado, notas!==undefined ? notas : oc.notas, req.params.id]
      );
    }
    const updated = await db.get('SELECT * FROM ordenes_compra WHERE id = ?', [req.params.id]);
    const updatedItems = await db.all('SELECT * FROM ordenes_compra_items WHERE orden_id = ?', [req.params.id]);
    res.json({ ok: true, data: { ...updated, items: updatedItems } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/ordenes-compra/:id/recibir', async (req, res) => {
  try {
    const db = await getDB();
    const oc = await db.get('SELECT * FROM ordenes_compra WHERE id = ?_items WHERE orden_id = ?', [req.params.id]);
    res.json({ ok: true, data: { ...updated, items: updatedItems } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/ordenes-compra/:id/recibir', async (req, res) => {
  try {
    const db = await getDB();
    const oc = await db.get('SELECT * FROM ordenes_compra WHERE id = ?', [req.params.id]);
    if (!oc) return res.status(404).json({ ok: false, error: 'Orden no encontrada' });
    if (oc.estado === 'completa')
      return res.status(400).json({ ok: false, error: 'Orden ya completa' });

    const { items, notas } = req.body;
    if (!items || !items.length)
      return res.status(400).json({ ok: false, error: 'items es requerido' });

    const recResult = await db.run(
      `INSERT INTO recepciones (orden_compra_id, fecha, notas, created_at)
       VALUES (?, date('now'), ?, datetime('now'))`,
      [req.params.id, notas||null]
    );
    const recepcionId = recResult.lastID;
    const movimientos = [];

    for (const it of items) {
      if (!it.sku || !it.cantidad_recibida || it.cantidad_recibida <= 0) continue;
      await db.run(
        `INSERT INTO recepciones_items (recepcion_id, sku, nombre, cantidad_recibida, costo_unitario_neto)
         VALUES (?, ?, ?, ?, ?)`,
        [recepcionId, it.sku, it.nombre||it.sku, it.cantidad_recibida,
         it.costo_unitario_neto !== undefined ? it.costo_unitario_neto : null]
      );
      const prod = await db.get('SELECT id, stock_base, costo_proveedor FROM productos WHERE sku = ?', [it.sku]);
      if (prod) {
        const nuevoStock = (prod.stock_base || 0) + it.cantidad_recibida;
        const updates = ['stock_base = ?'];
        const vals = [nuevoStock];
        if (it.costo_unitario_neto !== undefined && it.costo_unitario_neto > 0) {
          updates.push('costo_proveedor = ?');
          vals.push(it.costo_unitario_neto);
        }
        vals.push(prod.id);
        await db.run('UPDATE productos SET ' + updates.join(', ') + ' WHERE id = ?', vals);
        await db.run(
          `INSERT INTO movimientos (tipo, sku, cantidad, descripcion, referencia, created_at)
           VALUES ('entrada', ?, ?, ?, ?, datetime('now'))`,
          [it.sku, it.cantidad_recibida, 'Recepcion OC #' + req.params.id, 'recepcion:' + recepcionId]
        );
        movimientos.push({ sku: it.sku, cantidad: it.cantidad_recibida });
      }
    }

    const itemsOC = await db.all('SELECT * FROM ordenes_compra_items WHERE orden_id = ?', [req.params.id]);
    const allRec = await db.all(
      `SELECT ri.sku, SUM(ri.cantidad_recibida) AS total
       FROM recepciones r
       JOIN recepciones_items ri ON ri.recepcion_id = r.id
       WHERE r.orden_compra_id = ?
       GROUP BY ri.sku`,
      [req.params.id]
    );
    const recMap = {};
    allRec.forEach(r => { recMap[r.sku] = r.total; });
    const completa = itemsOC.every(it => (recMap[it.sku] || 0) >= it.cantidad);
    const nuevoEstado = completa ? 'completa' : 'parcialmente_recibida';
    await db.run(
      `UPDATE ordenes_compra SET estado=?, updated_at=datetime('now') WHERE id=?`,
      [nuevoEstado, req.params.id]
    );
    res.json({ ok: true, data: { recepcion_id: recepcionId, estado_orden: nuevoEstado, movimientos } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── STOCK CRÍTICO ─────────────────────────────────────────────

router.get('/stock-critico', async (req, res) => {
  try {
    const db = await getDB();
    const productos = await db.all(`
      SELECT p.sku, p.nombre, p.stock_base, p.stock_minimo, p.costo_proveedor,
        COALESCE(sa.stock_minimo, p.stock_minimo, 0) AS umbral,
        (COALESCE(sa.stock_minimo, p.stock_minimo, 0) - p.stock_base) AS faltantes
      FROM productos p
      LEFT JOIN stock_alertas sa ON sa.sku = p.sku
      WHERE p.stock_base <= COALESCE(sa.stock_minimo, p.stock_minimo, 0) AND p.activo = 1
      ORDER BY faltantes DESC
    `);
    res.json({ ok: true, data: productos, total: productos.length });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/ordenes-compra/desde-stock-critico', async (req, res) => {
  try {
    const db = await getDB();
    const { proveedor_id, dias_cobertura } = req.body;
    if (!proveedor_id) return res.status(400).json({ ok: false, error: 'proveedor_id es requerido' });
    const dias = dias_cobertura || 30;
    const criticos = await db.all(`
      SELECT p.sku, p.nombre AS nombre, p.stock_base, p.costo_proveedor,
        COALESCE(sa.stock_minimo, p.stock_minimo, 0) AS umbral,
        COALESCE(
          (SELECT COUNT(*) FROM ventas v WHERE v.sku = p.sku AND v.fecha >= date('now', '-30 days')), 0
        ) AS ventas_30d
      FROM productos p
      LEFT JOIN stock_alertas sa ON sa.sku = p.sku
      WHERE p.stock_base <= COALESCE(sa.stock_minimo, p.stock_minimo, 0) AND p.activo = 1
    `);
    if (!criticos.length) return res.json({ ok: true, message: 'Sin stock critico', data: null });

    const items = criticos.map(p => {
      const velocidad = p.ventas_30d / 30;
      const cantidad = Math.max(p.umbral - p.stock_base, Math.ceil(velocidad * dias));
      return { sku: p.sku, nombre: p.nombre, cantidad, precio_unitario_neto: p.costo_proveedor || 0 };
    });
    const total_neto = items.reduce((s, it) => s + (it.cantidad * it.precio_unitario_neto), 0);
    const iva = Math.round(total_neto * 0.19 * 100) / 100;
    const total_bruto = Math.round((total_neto + iva) * 100) / 100;

    const result = await db.run(
      `INSERT INTO ordenes_compra (proveedor_id, fecha, estado, total_neto, iva, total_bruto, notas, created_at, updated_at)
       VALUES (?, date('now'), 'borrador', ?, ?, ?, 'Generada desde stock critico', datetime('now'), datetime('now'))`,
      [proveedor_id, total_neto, iva, total_bruto]
    );
    const ordenId = result.lastID;
    for (const it of items) {
      await db.run(
        `INSERT INTO ordenes_compra_items (orden_id, sku, nombre, cantidad, precio_unitario_neto, subtotal_neto)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [ordenId, it.sku, it.nombre, it.cantidad, it.precio_unitario_neto,
         it.cantidad * it.precio_unitario_neto]
      );
    }
    const oc = await db.get('SELECT * FROM ordenes_compra WHERE id = ?', [ordenId]);
    const itemsDB = await db.all('SELECT * FROM ordenes_compra_items WHERE orden_id = ?', [ordenId]);
    res.json({ ok: true, data: { ...oc, items: itemsDB } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── ALERTAS DE STOCK ──────────────────────────────────────────

router.get('/alertas', async (req, res) => {
  try {
    const db = await getDB();
    const alertas = await db.all(`
      SELECT sa.*, p.nombre, p.stock_base
      FROM stock_alertas sa
      LEFT JOIN productos p ON p.sku = sa.sku
      ORDER BY sa.sku
    `);
    res.json({ ok: true, data: alertas });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/alertas', async (req, res) => {
  try {
    const db = await getDB();
    const { sku, stock_minimo } = req.body;
    if (!sku) return res.status(400).json({ ok: false, error: 'sku es requerido' });
    await db.run(
      `INSERT INTO stock_alertas (sku, stock_minimo, activa, created_at)
       VALUES (?, ?, 1, datetime('now'))
       ON CONFLICT(sku) DO UPDATE SET stock_minimo = excluded.stock_minimo, activa = 1`,
      [sku, stock_minimo || 0]
    );
    const alerta = await db.get('SELECT * FROM stock_alertas WHERE sku = ?', [sku]);
    res.json({ ok: true, data: alerta });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;
