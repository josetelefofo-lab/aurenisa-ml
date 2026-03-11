const express = require('express');
const router = express.Router();
const { getDB } = require('../db/schema');

// Helper: SKU efectivo para queries de inventario (usa sku_base si existe)
// Esto permite que variantes (MQ0381-NEGRO, MQ0381-AZUL) compartan el mismo pool
const SKU_EFECTIVO = `COALESCE(p.sku_base, p.sku)`;

// ─── MOVIMIENTOS ───────────────────────────────
router.get('/movimientos', async (req, res) => {
  try {
    const db = await getDB();
    const data = await db.all('SELECT * FROM movimientos ORDER BY fecha DESC, id DESC LIMIT 500');
    res.json({ ok: true, data });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/movimientos', async (req, res) => {
  try {
    const db = await getDB();
    const { fecha, sku, tipo, cantidad, notas } = req.body;
    if (!sku || !tipo || !cantidad) return res.status(400).json({ ok: false, error: 'Faltan campos' });
    const prod = await db.get('SELECT nombre, sku_base FROM productos WHERE sku=?', [sku]);
    // Registrar movimiento en sku_base para que afecte el inventario consolidado
    const inventorySku = prod?.sku_base || sku;
    const r = await db.run(
      'INSERT INTO movimientos (fecha,sku,nombre,tipo,cantidad,notas) VALUES (?,?,?,?,?,?)',
      [fecha||new Date().toISOString().split('T')[0], inventorySku, prod?.nombre||sku, tipo, parseInt(cantidad), notas||'']
    );
    res.json({ ok: true, id: r.lastID });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.delete('/movimientos/:id', async (req, res) => {
  try {
    const db = await getDB();
    await db.run('DELETE FROM movimientos WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ─── GASTOS ────────────────────────────────────
router.get('/gastos', async (req, res) => {
  try {
    const db = await getDB();
    const m = req.query.mes || new Date().getMonth()+1;
    const a = req.query.anio || new Date().getFullYear();
    const data = await db.all('SELECT * FROM gastos WHERE mes=? AND anio=? ORDER BY tipo,categoria', [m,a]);
    const total = data.reduce((s,g) => s+g.monto, 0);
    res.json({ ok: true, data, total });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/gastos', async (req, res) => {
  try {
    const db = await getDB();
    const { mes,anio,categoria,descripcion,monto,tipo } = req.body;
    await db.run(
      `INSERT INTO gastos (mes,anio,categoria,descripcion,monto,tipo) VALUES (?,?,?,?,?,?)
       ON CONFLICT(mes,anio,categoria,descripcion) DO UPDATE SET monto=excluded.monto`,
      [mes,anio,categoria,descripcion||categoria,parseFloat(monto)||0,tipo||'FIJO']
    );
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.delete('/gastos/:id', async (req, res) => {
  try {
    const db = await getDB();
    await db.run('DELETE FROM gastos WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ─── CONFIGURACIÓN ─────────────────────────────
router.get('/config', async (req, res) => {
  try {
    const db = await getDB();
    const rows = await db.all('SELECT * FROM configuracion');
    const config = {};
    rows.forEach(r => config[r.clave] = r.valor);
    res.json({ ok: true, data: config });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.post('/config', async (req, res) => {
  try {
    const db = await getDB();
    for (const [k,v] of Object.entries(req.body)) {
      await db.run('INSERT OR REPLACE INTO configuracion (clave,valor) VALUES (?,?)', [k, String(v)]);
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ─── DASHBOARD ─────────────────────────────────
router.get('/dashboard', async (req, res) => {
  try {
    const db = await getDB();
    const cfg = await db.get("SELECT valor FROM configuracion WHERE clave='iva_pct'");
    const iva = parseFloat(cfg.valor);
    const hoy = new Date();
    const mesActual  = hoy.getMonth()+1;
    const anioActual = hoy.getFullYear();
    const mesStr     = String(mesActual).padStart(2,'0');

    const productos = await db.get(`
      SELECT COUNT(*) as total FROM productos
      WHERE activo=1
        AND (sku_base IS NULL OR id = (SELECT MIN(id) FROM productos WHERE sku_base = productos.sku_base AND activo = 1))
    `);

    // Valor de stock solo para productos representantes (evita doble conteo de variantes)
    const valorStock = await db.get(`
      SELECT COALESCE(SUM(p.costo_proveedor * (
        CASE
          WHEN p.sku_base IS NOT NULL THEN
            COALESCE((SELECT SUM(pp.stock_base) FROM productos pp
                      WHERE pp.sku_base = p.sku_base AND pp.activo = 1), p.stock_base)
          ELSE p.stock_base
        END
        + COALESCE((SELECT SUM(CASE WHEN tipo IN ('Entrada','Devolución') THEN cantidad ELSE -cantidad END)
                    FROM movimientos WHERE sku = ${SKU_EFECTIVO}), 0)
        - COALESCE((SELECT SUM(cantidad) FROM ventas WHERE sku = ${SKU_EFECTIVO}), 0)
      )), 0) as valor
      FROM productos p
      WHERE p.activo=1
        AND (p.sku_base IS NULL OR p.id = (SELECT MIN(id) FROM productos WHERE sku_base = p.sku_base AND activo = 1))
    `);

    const ventasMes = await db.get(
      `SELECT COUNT(*) as num, COALESCE(SUM(precio_unitario*cantidad),0) as ingresos,
       COALESCE(SUM(precio_unitario*comision_pct*cantidad),0) as comisiones
       FROM ventas WHERE strftime('%m',fecha)=? AND strftime('%Y',fecha)=?`,
      [mesStr, String(anioActual)]
    );
    const ivaDebito = Math.round(ventasMes.ingresos / (1+iva) * iva);
    const gastosMes = await db.get(
      'SELECT COALESCE(SUM(monto),0) as total FROM gastos WHERE mes=? AND anio=?',
      [mesActual, anioActual]
    );

    // Stock bajo: solo en productos representantes
    const stockBajo = await db.get(`
      SELECT COUNT(*) as total FROM productos p
      WHERE activo=1
        AND (p.sku_base IS NULL OR p.id = (SELECT MIN(id) FROM productos WHERE sku_base = p.sku_base AND activo = 1))
        AND (
          CASE
            WHEN p.sku_base IS NOT NULL THEN
              COALESCE((SELECT SUM(pp.stock_base) FROM productos pp
                        WHERE pp.sku_base = p.sku_base AND pp.activo = 1), p.stock_base)
            ELSE p.stock_base
          END
          + COALESCE((SELECT SUM(CASE WHEN tipo IN ('Entrada','Devolución') THEN cantidad ELSE -cantidad END)
                      FROM movimientos WHERE sku = ${SKU_EFECTIVO}), 0)
          - COALESCE((SELECT SUM(cantidad) FROM ventas WHERE sku = ${SKU_EFECTIVO}), 0)
        ) <= p.stock_minimo
    `);

    const ultimasVentas  = await db.all('SELECT * FROM ventas ORDER BY fecha DESC, id DESC LIMIT 5');
    const ventasPorMes   = await db.all(`
      SELECT strftime('%Y-%m',fecha) as periodo,
             COUNT(*) as num_ventas,
             SUM(precio_unitario*cantidad) as ingresos
      FROM ventas WHERE fecha >= date('now','-6 months')
      GROUP BY periodo ORDER BY periodo
    `);

    res.json({ ok: true, data: {
      inventario: {
        total_productos: productos.total,
        valor_stock:     Math.round(valorStock.valor),
        stock_bajo:      stockBajo.total
      },
      ventas_mes: {
        num_ventas:        ventasMes.num,
        ingresos:          Math.round(ventasMes.ingresos),
        comisiones:        Math.round(ventasMes.comisiones),
        iva_debito:        ivaDebito,
        ganancia_estimada: Math.round(ventasMes.ingresos - ventasMes.comisiones - ivaDebito - gastosMes.total)
      },
      gastos_mes:    Math.round(gastosMes.total),
      ultimas_ventas: ultimasVentas,
      ventas_por_mes: ventasPorMes,
      mes_actual:  mesActual,
      anio_actual: anioActual
    }});
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ─── CONTROL IVA ───────────────────────────────
router.get('/iva', async (req, res) => {
  try {
    const db = await getDB();
    const year = req.query.anio || new Date().getFullYear();
    const cfg  = await db.get("SELECT valor FROM configuracion WHERE clave='iva_pct'");
    const iva  = parseFloat(cfg.valor);
    const meses = ['Enero','Febrero','Marzo','Abril','Mayo','Junio',
                   'Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];

    const ventasPorMes = await db.all(
      `SELECT CAST(strftime('%m',fecha) AS INTEGER) as mes_num,
              SUM(precio_unitario*cantidad) as ventas_brutas
       FROM ventas WHERE strftime('%Y',fecha)=? GROUP BY mes_num`, [String(year)]
    );
    const costosPorMes = await db.all(
      `SELECT CAST(strftime('%m',v.fecha) AS INTEGER) as mes_num,
              SUM(COALESCE(p.costo_proveedor,0)*v.cantidad) as costo_total
       FROM ventas v
       LEFT JOIN productos p ON p.sku = v.sku OR p.sku_base = v.sku
       WHERE strftime('%Y',v.fecha)=? GROUP BY mes_num`, [String(year)]
    );

    const data = meses.map((nombre, i) => {
      const mn  = i+1;
      const v   = ventasPorMes.find(x => x.mes_num===mn);
      const co  = costosPorMes.find(x => x.mes_num===mn);
      const ventas      = v?.ventas_brutas||0;
      const costos_prod = co?.costo_total||0;
      const iva_debito  = Math.round(ventas/(1+iva)*iva);
      const iva_credito = Math.round(costos_prod/(1+iva)*iva);
      const iva_pagar   = Math.max(0, iva_debito-iva_credito);
      const ganancia_real = Math.round(ventas - iva_debito - costos_prod + iva_credito);
      return { mes:nombre, ventas:Math.round(ventas), iva_debito, compras:0, iva_credito, iva_pagar, ganancia_real };
    });
    res.json({ ok: true, data, anio: year });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

// ─── PROYECCIÓN ────────────────────────────────
router.get('/proyeccion', async (req, res) => {
  try {
    const db = await getDB();
    const rows = await db.all('SELECT * FROM configuracion');
    const config = {};
    rows.forEach(r => config[r.clave] = parseFloat(r.valor));
    const diasObj    = config.dias_stock_objetivo||60;
    const diasAlerta = config.dias_alerta||15;
    const periodo    = config.periodo_analisis||30;

    // Solo productos representantes para proyección de compras
    const productos = await db.all(`
      SELECT p.sku, p.sku_base, p.nombre, p.proveedor, p.costo_proveedor,
        CASE
          WHEN p.sku_base IS NOT NULL THEN
            COALESCE((SELECT SUM(pp.stock_base) FROM productos pp
                      WHERE pp.sku_base = p.sku_base AND pp.activo = 1), p.stock_base)
          ELSE p.stock_base
        END
          + COALESCE((SELECT SUM(CASE WHEN tipo IN ('Entrada','Devolución') THEN cantidad ELSE -cantidad END)
                      FROM movimientos WHERE sku = ${SKU_EFECTIVO}), 0)
          - COALESCE((SELECT SUM(cantidad) FROM ventas WHERE sku = ${SKU_EFECTIVO}), 0) as stock_actual,
        COALESCE((SELECT SUM(cantidad) FROM ventas
                  WHERE sku = ${SKU_EFECTIVO} AND fecha>=date('now','-${periodo} days')), 0) as vendidos_periodo
      FROM productos p
      WHERE p.activo=1
        AND (p.sku_base IS NULL OR p.id = (SELECT MIN(id) FROM productos WHERE sku_base = p.sku_base AND activo = 1))
    `);

    const proyeccion = productos.map(p => {
      const ventaDia      = p.vendidos_periodo / periodo;
      const diasRestantes = ventaDia > 0 ? Math.round(p.stock_actual/ventaDia) : Infinity;
      let estado, prioridad;
      if (p.stock_actual<=0)              { estado='🚨 SIN STOCK'; prioridad=1; }
      else if (diasRestantes<=diasAlerta) { estado='⚠️ URGENTE';   prioridad=2; }
      else if (diasRestantes<=diasObj)    { estado='📦 REPONER';   prioridad=3; }
      else if (p.vendidos_periodo===0)    { estado='✅ OK (sin ventas)'; prioridad=5; }
      else                                { estado='✅ OK';         prioridad=4; }
      const comprar = Math.max(0, Math.round(ventaDia*diasObj - p.stock_actual));
      return {
        ...p,
        venta_dia:      ventaDia.toFixed(2),
        dias_restantes: diasRestantes===Infinity?'∞':diasRestantes,
        estado, prioridad, comprar,
        inversion: Math.round(comprar*p.costo_proveedor)
      };
    }).sort((a,b) => a.prioridad-b.prioridad);

    const resumen = {
      total:          proyeccion.length,
      sin_stock:      proyeccion.filter(p=>p.prioridad===1).length,
      urgentes:       proyeccion.filter(p=>p.prioridad===2).length,
      reponer:        proyeccion.filter(p=>p.prioridad===3).length,
      ok:             proyeccion.filter(p=>p.prioridad>=4).length,
      inversion_total: proyeccion.reduce((s,p)=>s+p.inversion,0)
    };
    res.json({ ok: true, data: proyeccion, resumen, config: {diasObj,diasAlerta,periodo} });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

module.exports = router;