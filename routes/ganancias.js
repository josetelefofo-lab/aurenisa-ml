const express = require('express');
const router = express.Router();
const { getDB } = require('../db/schema');

const IVA_PCT = 0.19;

function calcularGanancia({ precio_unitario, cantidad, comision_pct, costo_fijo_ml, costo_envio, costo_producto }) {
  const precio = precio_unitario || 0;
  const qty = cantidad || 1;
  const com_pct = comision_pct || 0;
  const costo_fijo = costo_fijo_ml || 0;
  const envio = costo_envio || 0;
  const costo_prod = costo_producto || 0;

  const ingreso_bruto = precio * qty;
  const comision_ml = Math.round(ingreso_bruto * (com_pct / 100) * 100) / 100;
  const ingreso_neto_ml = ingreso_bruto - comision_ml - costo_fijo - envio;

  // IVA: precio en ML incluye IVA (precio bruto = precio neto * 1.19)
  const precio_neto_unit = precio / (1 + IVA_PCT);
  const iva_debito = Math.round((precio - precio_neto_unit) * qty * 100) / 100;
  const iva_credito = Math.round(costo_prod * IVA_PCT * qty * 100) / 100;
  const iva_neto = Math.max(0, iva_debito - iva_credito);

  const costo_total = (costo_prod * qty) + comision_ml + costo_fijo + envio + iva_neto;
  const ganancia_bruta = ingreso_bruto - comision_ml - costo_fijo - envio;
  const ganancia_neta = ingreso_bruto - costo_total;
  const margen_pct = ingreso_bruto > 0 ? Math.round((ganancia_neta / ingreso_bruto) * 10000) / 100 : 0;

  return {
    precio_venta: precio,
    cantidad: qty,
    ingreso_bruto,
    comision_ml,
    costo_fijo_ml: costo_fijo,
    costo_envio: envio,
    costo_producto: costo_prod * qty,
    iva_debito,
    iva_credito,
    iva_neto,
    ingreso_neto_ml,
    ganancia_bruta,
    ganancia_neta,
    margen_pct
  };
}

// POST /api/ganancias/recalcular
// Recalcula todas las ganancias desde ventas existentes
router.post('/recalcular', async (req, res) => {
  try {
    const db = await getDB();
    const ventas = await db.all(`
      SELECT v.*, p.costo_proveedor, p.comision_pct
      FROM ventas v
      LEFT JOIN productos p ON p.sku = v.sku
      ORDER BY v.fecha DESC
    `);

    let procesadas = 0;
    let errores = 0;

    for (const v of ventas) {
      try {
    const db = await getDB();
        const comision_pct = v.comision_pct || 11;
        const g = calcularGanancia({
          precio_unitario: v.precio_unitario || v.precio,
          cantidad: v.cantidad || 1,
          comision_pct,
          costo_fijo_ml: v.costo_fijo_ml || 0,
          costo_envio: v.costo_envio || 0,
          costo_producto: v.costo_proveedor || v.costo_producto || 0
        });

        await db.run(
          `INSERT INTO ganancias_ventas
            (ml_order_id, sku, nombre, fecha, cantidad, precio_venta,
             comision_ml, costo_fijo_ml, costo_envio, costo_producto,
             iva_debito, iva_credito, ingreso_neto, ganancia_bruta, ganancia_neta, margen_pct, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
           ON CONFLICT(ml_order_id) DO UPDATE SET
             ganancia_neta=excluded.ganancia_neta,
             margen_pct=excluded.margen_pct,
             iva_debito=excluded.iva_debito,
             iva_credito=excluded.iva_credito`,
          [v.ml_order_id || ('manual-' + v.id), v.sku, v.titulo || v.nombre || v.sku,
           v.fecha, g.cantidad, g.precio_venta,
           g.comision_ml, g.costo_fijo_ml, g.costo_envio, g.costo_producto,
           g.iva_debito, g.iva_credito, g.ingreso_neto_ml, g.ganancia_bruta,
           g.ganancia_neta, g.margen_pct]
        );
        procesadas++;
      } catch (e) {
        errores++;
      }
    }

    res.json({ ok: true, data: { total: ventas.length, procesadas, errores } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/ganancias/resumen?mes=2026-03
router.get('/resumen', async (req, res) => {
  try {
    const db = await getDB();
    const { mes, anio } = req.query;
    let where = '1=1';
    const params = [];

    if (mes) {
      where += ' AND strftime(\'%Y-%m\', fecha) = ?';
      params.push(mes);
    } else if (anio) {
      where += ' AND strftime(\'%Y\', fecha) = ?';
      params.push(anio);
    }

    const resumen = await db.get(`
      SELECT
        COUNT(*) AS total_ventas,
        SUM(cantidad) AS total_unidades,
        SUM(precio_venta * cantidad) AS ingresos_brutos,
        SUM(comision_ml) AS total_comisiones_ml,
        SUM(costo_fijo_ml) AS total_costo_fijo_ml,
        SUM(costo_envio) AS total_envios,
        SUM(costo_producto) AS total_costo_productos,
        SUM(iva_debito) AS total_iva_debito,
        SUM(iva_credito) AS total_iva_credito,
        SUM(iva_debito - iva_credito) AS iva_neto_total,
        SUM(ganancia_bruta) AS ganancia_bruta_total,
        SUM(ganancia_neta) AS ganancia_neta_total,
        AVG(margen_pct) AS margen_promedio
      FROM ganancias_ventas
      WHERE ${where}
    `, params);

    res.json({ ok: true, data: resumen });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/ganancias/por-producto?mes=2026-03&limit=10
router.get('/por-producto', async (req, res) => {
  try {
    const db = await getDB();
    const { mes, anio, limit } = req.query;
    let where = '1=1';
    const params = [];

    if (mes) {
      where += ' AND strftime(\'%Y-%m\', fecha) = ?';
      params.push(mes);
    } else if (anio) {
      where += ' AND strftime(\'%Y\', fecha) = ?';
      params.push(anio);
    }

    params.push(parseInt(limit) || 20);

    const productos = await db.all(`
      SELECT
        sku,
        nombre,
        SUM(cantidad) AS unidades_vendidas,
        SUM(precio_venta * cantidad) AS ingresos_brutos,
        SUM(ganancia_neta) AS ganancia_neta_total,
        AVG(margen_pct) AS margen_promedio,
        COUNT(*) AS num_ventas
      FROM ganancias_ventas
      WHERE ${where}
      GROUP BY sku
      ORDER BY ganancia_neta_total DESC
      LIMIT ?
    `, params);

    res.json({ ok: true, data: productos });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/ganancias/por-periodo?desde=2026-01-01&hasta=2026-03-31
router.get('/por-periodo', async (req, res) => {
  try {
    const db = await getDB();
    const { desde, hasta, agrupacion } = req.query;
    let fmt = agrupacion === 'dia' ? '%Y-%m-%d' : (agrupacion === 'anio' ? '%Y' : '%Y-%m');

    let where = '1=1';
    const params = [];
    if (desde) { where += ' AND fecha >= ?'; params.push(desde); }
    if (hasta) { where += ' AND fecha <= ?'; params.push(hasta); }

    const datos = await db.all(`
      SELECT
        strftime('${fmt}', fecha) AS periodo,
        COUNT(*) AS num_ventas,
        SUM(cantidad) AS unidades,
        SUM(precio_venta * cantidad) AS ingresos_brutos,
        SUM(ganancia_neta) AS ganancia_neta,
        AVG(margen_pct) AS margen_promedio
      FROM ganancias_ventas
      WHERE ${where}
      GROUP BY periodo
      ORDER BY periodo ASC
    `, params);

    res.json({ ok: true, data: datos });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/ganancias/pyl?mes=2026-03
// Estado de Resultados (P&L)
router.get('/pyl', async (req, res) => {
  try {
    const db = await getDB();
    const { mes, anio } = req.query;
    let where = '1=1';
    const params = [];
    if (mes) { where += ' AND strftime(\'%Y-%m\', fecha) = ?'; params.push(mes); }
    else if (anio) { where += ' AND strftime(\'%Y\', fecha) = ?'; params.push(anio); }

    const ventas = await db.get(`
      SELECT
        SUM(precio_venta * cantidad) AS ventas_brutas,
        SUM(comision_ml) AS comisiones_ml,
        SUM(costo_fijo_ml) AS costos_fijos_ml,
        SUM(costo_envio) AS costos_envio,
        SUM(costo_producto) AS cmv,
        SUM(iva_debito) AS iva_debito,
        SUM(iva_credito) AS iva_credito,
        SUM(ganancia_neta) AS utilidad_neta
      FROM ganancias_ventas
      WHERE ${where}
    `, params);

    // Gastos operacionales del periodo
    let whereGastos = '1=1';
    const paramsGastos = [];
    if (mes) { whereGastos += ' AND strftime(\'%Y-%m\', fecha) = ?'; paramsGastos.push(mes); }
    else if (anio) { whereGastos += ' AND strftime(\'%Y\', fecha) = ?'; paramsGastos.push(anio); }
    
    const gastos = await db.get(
      `SELECT COALESCE(SUM(monto), 0) AS total_gastos FROM gastos WHERE ${whereGastos}`,
      paramsGastos
    );

    const vb = ventas.ventas_brutas || 0;
    const com = ventas.comisiones_ml || 0;
    const cf = ventas.costos_fijos_ml || 0;
    const env = ventas.costos_envio || 0;
    const cmv = ventas.cmv || 0;
    const iva_neto = Math.max(0, (ventas.iva_debito || 0) - (ventas.iva_credito || 0));
    const gastos_op = gastos.total_gastos || 0;

    const ingresos_netos = vb - com - cf - env;
    const utilidad_bruta = ingresos_netos - cmv;
    const utilidad_neta = utilidad_bruta - iva_neto - gastos_op;
    const margen_neto = vb > 0 ? Math.round((utilidad_neta / vb) * 10000) / 100 : 0;

    res.json({
      ok: true,
      data: {
        periodo: mes || anio || 'total',
        ingresos: {
          ventas_brutas: vb,
          comisiones_ml: -com,
          costos_fijos_ml: -cf,
          costos_envio: -env,
          ingresos_netos
        },
        costos: {
          costo_mercaderia: -cmv,
          iva_neto: -iva_neto,
          gastos_operacionales: -gastos_op
        },
        resultado: {
          utilidad_bruta,
          utilidad_neta,
          margen_neto_pct: margen_neto
        }
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/ganancias/calcular (calcular ganancia de una venta al vuelo)
router.post('/calcular', async (req, res) => {
  try {
    const db = await getDB();
    const g = calcularGanancia(req.body);
    res.json({ ok: true, data: g });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = { router, calcularGanancia };
