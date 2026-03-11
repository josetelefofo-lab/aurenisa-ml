const express = require('express');
const router = express.Router();
const { getDB } = require('../db/schema');

router.get('/', async (req, res) => {
  try {
    const db = await getDB();
    const { mes, anio } = req.query;
    const cfg = await db.get("SELECT valor FROM configuracion WHERE clave='iva_pct'");
    const iva = parseFloat(cfg.valor);
    let query = 'SELECT * FROM ventas';
    const params = [];
    if (mes && anio) {
      query += ` WHERE strftime('%m',fecha)=? AND strftime('%Y',fecha)=?`;
      params.push(String(mes).padStart(2,'0'), String(anio));
    }
    query += ' ORDER BY fecha DESC, id DESC';
    const ventas = await db.all(query, params);

    const data = await Promise.all(ventas.map(async v => {
      const subtotal = v.precio_unitario * v.cantidad;
      const comision_total = Math.round(v.precio_unitario * v.comision_pct * v.cantidad);
      const iva_debito = Math.round(subtotal / (1 + iva) * iva);
      const prod = await db.get('SELECT costo_proveedor FROM productos WHERE sku=?', [v.sku]);
      const costo_producto = prod ? Math.round(prod.costo_proveedor / (1 + iva) * v.cantidad) : 0;
      const iva_credito = prod ? Math.round(prod.costo_proveedor / (1 + iva) * iva * v.cantidad) : 0;
      const costos_ml = comision_total + v.costo_fijo_ml * v.cantidad + (v.costo_envio || 0);
      const ingreso_neto = Math.round(subtotal / (1 + iva));
      const ganancia_neta = Math.round(ingreso_neto - costos_ml - costo_producto + iva_credito);
      const margen = subtotal > 0 ? ganancia_neta / subtotal : 0;
      return { ...v, subtotal: Math.round(subtotal), comision_total, iva_debito, costo_producto, iva_credito, costos_ml: Math.round(costos_ml), ingreso_neto, ganancia_neta, margen };
    }));

    res.json({ ok: true, data });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/', async (req, res) => {
  try {
    const db = await getDB();
    const { fecha, sku, cantidad, precio_unitario, comision_pct, costo_fijo_ml, costo_envio } = req.body;
    if (!sku || !precio_unitario) return res.status(400).json({ ok: false, error: 'SKU y precio son requeridos' });
    const prod = await db.get('SELECT nombre, comision_pct, costo_fijo_ml FROM productos WHERE sku=?', [sku]);
    const r = await db.run(
      'INSERT INTO ventas (fecha,sku,nombre,cantidad,precio_unitario,comision_pct,costo_fijo_ml,costo_envio) VALUES (?,?,?,?,?,?,?,?)',
      [fecha || new Date().toISOString().split('T')[0], sku, prod?.nombre||sku, parseInt(cantidad)||1,
       parseFloat(precio_unitario), parseFloat(comision_pct)||prod?.comision_pct||0.14,
       parseFloat(costo_fijo_ml)||prod?.costo_fijo_ml||700, parseFloat(costo_envio)||0]
    );
    res.json({ ok: true, id: r.lastID, message: 'Venta registrada' });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.delete('/:id', async (req, res) => {
  try {
    const db = await getDB();
    await db.run('DELETE FROM ventas WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.get('/resumen/mensual', async (req, res) => {
  try {
    const db = await getDB();
    const year = req.query.anio || new Date().getFullYear();
    const cfg = await db.get("SELECT valor FROM configuracion WHERE clave='iva_pct'");
    const iva = parseFloat(cfg.valor);
    const meses = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
    const rows = await db.all(
      `SELECT CAST(strftime('%m',fecha) AS INTEGER) as mes_num, COUNT(*) as num_ventas,
       SUM(cantidad) as unidades, SUM(precio_unitario*cantidad) as ingresos,
       SUM(precio_unitario*comision_pct*cantidad) as comisiones, SUM(costo_fijo_ml*cantidad) as costos_fijos
       FROM ventas WHERE strftime('%Y',fecha)=? GROUP BY mes_num ORDER BY mes_num`,
      [String(year)]
    );
    const data = meses.map((nombre, i) => {
      const m = rows.find(r => r.mes_num === i + 1);
      if (!m) return { mes: nombre, num_ventas:0, unidades:0, ingresos:0, comisiones:0, costos_fijos:0, ganancia_bruta:0, iva_debito:0 };
      const iva_debito = Math.round(m.ingresos / (1 + iva) * iva);
      return { mes: nombre, ...m, iva_debito, ganancia_bruta: Math.round(m.ingresos - m.comisiones - m.costos_fijos - iva_debito) };
    });
    res.json({ ok: true, data, anio: year });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

module.exports = router;
