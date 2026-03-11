/**
 * routes/ia.js
 * Endpoints de Inteligencia Artificial usando Claude (Anthropic)
 *
 * Endpoints:
 *   POST /api/ia/consultar              - Chat libre con contexto del negocio
 *   GET  /api/ia/resumen-diario         - Resumen ejecutivo automatico del dia
 *   GET  /api/ia/recomendaciones-compra - Que reponer y cuanto segun rotacion y margen
 *   GET  /api/ia/analizar-producto/:sku - Analisis profundo de un SKU especifico
 */

const express = require('express');
const router = express.Router();
const Anthropic = require('@anthropic-ai/sdk');
const { getDB } = require('../db/schema');

// ─── Cliente Anthropic ────────────────────────────────────────────────────────
function getClient() {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('ANTHROPIC_API_KEY no esta configurada en .env');
  return new Anthropic({ apiKey: key });
}

const MODEL = 'claude-opus-4-5-20251101';

// ─── Helper: contexto base del negocio ───────────────────────────────────────
async function getContextoNegocio(db) {
  const resumen = await db.get(`
    SELECT
      COUNT(*)                          AS total_ventas,
      SUM(g.cantidad)                   AS total_unidades,
      ROUND(SUM(g.ingreso_neto), 0)    AS ingresos_brutos,
      ROUND(SUM(g.ganancia_neta), 0)    AS ganancia_neta,
      ROUND(AVG(g.margen_pct), 2)       AS margen_promedio
    FROM ganancias_ventas g
    WHERE g.fecha >= date('now', '-30 days')
  `);

  const topProductos = await db.all(`
    SELECT p.nombre, g.sku,
           SUM(g.cantidad)                AS unidades,
           ROUND(SUM(g.ganancia_neta), 0) AS ganancia,
           ROUND(AVG(g.margen_pct), 2)    AS margen
    FROM ganancias_ventas g
    JOIN productos p ON p.sku = g.sku
    WHERE g.fecha >= date('now', '-30 days')
    GROUP BY g.sku
    ORDER BY ganancia DESC
    LIMIT 5
  `);

  const stockCritico = await db.all(`
    SELECT p.sku, p.nombre, p.stock_base, p.stock_minimo,
           (p.stock_minimo - p.stock_base) AS faltantes
    FROM productos p
    WHERE p.stock_base <= p.stock_minimo
    ORDER BY faltantes DESC
    LIMIT 10
  `);

  return { resumenUltimos30Dias: resumen, topProductosPorGanancia: topProductos, stockCritico };
}

// ─── 1. POST /api/ia/consultar ────────────────────────────────────────────────
// Cuerpo: { "pregunta": "string" }
// Chat libre. Claude recibe contexto completo del negocio y responde en espanol.
router.post('/consultar', async (req, res) => {
  try {
    const { pregunta } = req.body;
    if (!pregunta) return res.json({ ok: false, error: 'Falta el campo "pregunta"' });

    const db = await getDB();
    const contexto = await getContextoNegocio(db);
    const client = getClient();

    const msg = await client.messages.create({
      model: MODEL,
      max_tokens: 1024,
      system: `Eres el asistente de negocio de Aurenisa, una tienda que vende en MercadoLibre Chile.
Tu objetivo es ayudar al dueno a tomar mejores decisiones de negocio.
Responde siempre en espanol, de forma concisa y practica.
Usa los datos reales del negocio para fundamentar tus respuestas.
Cuando menciones montos, usa pesos chilenos (CLP).

Cuando el usuario pida un reporte, listado o tabla en Excel o en formato descargable, SIEMPRE agrega al final de tu respuesta la etiqueta [EXCEL:tipo] (sin espacios, en una línea sola) donde tipo es uno de:
- ventas_mes (ventas del mes actual)
- ventas_historial (historial completo de ventas)
- inventario (todos los productos con stock)
- stock_bajo (productos con stock bajo mínimo)
- top_productos (productos más vendidos)
- ganancias_mes (ganancias por mes)
Elige el tipo más apropiado según lo que pida el usuario. No incluyas la etiqueta si NO piden archivo/reporte/Excel/descargar.`,
      messages: [{
        role: 'user',
        content: `Contexto actual del negocio (ultimos 30 dias):
${JSON.stringify(contexto, null, 2)}

Pregunta: ${pregunta}`
      }]
    });

    res.json({ ok: true, respuesta: msg.content[0].text });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// ─── 2. GET /api/ia/resumen-diario ────────────────────────────────────────────
// Genera un resumen ejecutivo del dia de hoy en lenguaje natural.
router.get('/resumen-diario', async (req, res) => {
  try {
    const db = await getDB();

    const hoy = await db.get(`
      SELECT
        COUNT(*)                          AS ventas_hoy,
        SUM(g.cantidad)                   AS unidades_hoy,
        ROUND(SUM(g.ingreso_neto), 0)    AS ingresos_hoy,
        ROUND(SUM(g.ganancia_neta), 0)    AS ganancia_hoy,
        ROUND(AVG(g.margen_pct), 2)       AS margen_hoy
      FROM ganancias_ventas g
      WHERE g.fecha = date('now')
    `);

    const ayer = await db.get(`
      SELECT
        COUNT(*)                          AS ventas_ayer,
        ROUND(SUM(g.ganancia_neta), 0)    AS ganancia_ayer
      FROM ganancias_ventas g
      WHERE g.fecha = date('now', '-1 day')
    `);

    const ventasHoy = await db.all(`
      SELECT p.nombre, g.sku, g.cantidad, g.precio_venta, ROUND(g.ganancia_neta, 0) AS ganancia
      FROM ganancias_ventas g
      JOIN productos p ON p.sku = g.sku
      WHERE g.fecha = date('now')
      ORDER BY g.ganancia_neta DESC
    `);

    const stockAlertas = await db.all(`
      SELECT p.nombre, p.stock_base, p.stock_minimo
      FROM productos p
      WHERE p.stock_base <= p.stock_minimo
      LIMIT 5
    `);

    const client = getClient();

    const msg = await client.messages.create({
      model: MODEL,
      max_tokens: 800,
      system: `Eres el asistente de Aurenisa. Genera resúmenes ejecutivos diarios claros y motivadores.
Escribe en espanol, en formato de parrafos cortos, sin usar listas con guiones.
Maximo 4 parrafos. Destaca lo mas importante del dia.`,
      messages: [{
        role: 'user',
        content: `Genera el resumen ejecutivo del dia para Aurenisa.

Datos de hoy: ${JSON.stringify(hoy)}
Datos de ayer: ${JSON.stringify(ayer)}
Ventas de hoy: ${JSON.stringify(ventasHoy)}
Alertas de stock: ${JSON.stringify(stockAlertas)}

Fecha: ${new Date().toLocaleDateString('es-CL', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}`
      }]
    });

    res.json({
      ok: true,
      fecha: new Date().toISOString().split('T')[0],
      datos: { hoy, ayer, ventasHoy, stockAlertas },
      resumen: msg.content[0].text
    });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// ─── 3. GET /api/ia/recomendaciones-compra ────────────────────────────────────
// Analiza stock critico + rotacion + margen y recomienda que reponer y cuanto.
router.get('/recomendaciones-compra', async (req, res) => {
  try {
    const db = await getDB();

    const productosCriticos = await db.all(`
      SELECT
        p.sku,
        p.nombre,
        p.stock_base,
        p.stock_minimo,
        p.costo_proveedor,
        (p.stock_minimo - p.stock_base)  AS faltantes,
        COUNT(g.id)                       AS ventas_30d,
        COALESCE(SUM(g.cantidad), 0)      AS unidades_vendidas_30d,
        ROUND(AVG(g.margen_pct), 2)       AS margen_promedio,
        ROUND(SUM(g.ganancia_neta), 0)    AS ganancia_30d
      FROM productos p
      LEFT JOIN ganancias_ventas g
             ON g.sku = p.sku AND g.fecha >= date('now', '-30 days')
      WHERE p.stock_base <= p.stock_minimo
      GROUP BY p.sku
      ORDER BY ganancia_30d DESC
    `);

    if (productosCriticos.length === 0) {
      return res.json({
        ok: true,
        recomendaciones: [],
        resumen: 'No hay productos con stock critico en este momento.'
      });
    }

    const client = getClient();

    const msg = await client.messages.create({
      model: MODEL,
      max_tokens: 1200,
      system: `Eres experto en gestion de inventario para tiendas de ecommerce en Chile.
Analiza los datos de stock critico y genera recomendaciones practicas de reposicion.
Prioriza por ganancia generada y margen. Sugiere cantidades especificas a reponer (minimo 30 dias de stock).
Responde en espanol. Sé directo y especifico con los numeros.`,
      messages: [{
        role: 'user',
        content: `Analiza estos productos con stock critico y recomienda cuales reponer primero y en que cantidad:

${JSON.stringify(productosCriticos, null, 2)}

Para cada producto importante indica: prioridad (Alta/Media/Baja), cantidad sugerida a comprar, y razon.`
      }]
    });

    res.json({
      ok: true,
      productosCriticos,
      recomendaciones: msg.content[0].text
    });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// ─── 4. GET /api/ia/analizar-producto/:sku ────────────────────────────────────
// Analisis profundo de un SKU: tendencia, rentabilidad, recomendaciones.
router.get('/analizar-producto/:sku', async (req, res) => {
  try {
    const { sku } = req.params;
    const db = await getDB();

    const producto = await db.get(`SELECT * FROM productos WHERE sku = ?`, [sku]);
    if (!producto) return res.json({ ok: false, error: `SKU ${sku} no encontrado` });

    const historial = await db.all(`
      SELECT
        strftime('%Y-%m', fecha)          AS mes,
        COUNT(*)                          AS ventas,
        SUM(cantidad)                     AS unidades,
        ROUND(SUM(ingreso_neto), 0)      AS ingresos,
        ROUND(SUM(ganancia_neta), 0)      AS ganancia,
        ROUND(AVG(margen_pct), 2)         AS margen,
        ROUND(AVG(precio_venta), 0)       AS precio_promedio
      FROM ganancias_ventas
      WHERE sku = ?
      GROUP BY mes
      ORDER BY mes DESC
      LIMIT 6
    `, [sku]);

    const totales = await db.get(`
      SELECT
        COUNT(*)                          AS total_ventas,
        SUM(cantidad)                     AS total_unidades,
        ROUND(SUM(ganancia_neta), 0)      AS ganancia_total,
        ROUND(AVG(margen_pct), 2)         AS margen_promedio,
        MIN(precio_venta)                 AS precio_min,
        MAX(precio_venta)                 AS precio_max
      FROM ganancias_ventas
      WHERE sku = ?
    `, [sku]);

    const client = getClient();

    const msg = await client.messages.create({
      model: MODEL,
      max_tokens: 1000,
      system: `Eres analista de negocio para Aurenisa, tienda en MercadoLibre Chile.
Analiza el desempeno de productos con datos reales. Identifica tendencias, fortalezas y riesgos.
Responde en espanol. Incluye: evaluacion del desempeno, tendencia de ventas y margen,
y 2-3 recomendaciones concretas y accionables.`,
      messages: [{
        role: 'user',
        content: `Analiza el desempeno de este producto:

Producto: ${JSON.stringify(producto)}
Historial mensual (ultimos 6 meses): ${JSON.stringify(historial)}
Totales historicos: ${JSON.stringify(totales)}`
      }]
    });

    res.json({
      ok: true,
      producto,
      historial,
      totales,
      analisis: msg.content[0].text
    });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});


// ═══ REPORTE EXCEL ═══
router.get('/reporte-excel/:tipo', async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const db = await getDB();
    const { tipo } = req.params;
    let rows = [], sheetName = 'Reporte', filename = 'reporte.xlsx';

    const hoy = new Date();
    const mesActual = hoy.toISOString().slice(0,7); // YYYY-MM

    if (tipo === 'ventas_mes') {
      rows = await db.all(`
        SELECT v.fecha, p.nombre as producto, p.sku, v.cantidad, v.precio_unitario,
               (v.cantidad * v.precio_unitario) as total
        FROM ventas v JOIN productos p ON v.sku = p.sku
        WHERE strftime('%Y-%m', v.fecha) = ?
        ORDER BY v.fecha DESC`, [mesActual]);
      sheetName = 'Ventas del Mes';
      filename = `ventas_${mesActual}.xlsx`;

    } else if (tipo === 'ventas_historial') {
      rows = await db.all(`
        SELECT v.fecha, p.nombre as producto, p.sku, v.cantidad, v.precio_unitario,
               (v.cantidad * v.precio_unitario) as total
        FROM ventas v JOIN productos p ON v.sku = p.sku
        ORDER BY v.fecha DESC LIMIT 500`);
      sheetName = 'Historial Ventas';
      filename = 'historial_ventas.xlsx';

    } else if (tipo === 'inventario') {
      rows = await db.all(`
        SELECT sku, nombre, stock_base as stock, stock_minimo, costo_proveedor as costo, precio_venta,
               (stock_base * costo_proveedor) as valor_stock
        FROM productos WHERE activo=1 ORDER BY nombre`);
      sheetName = 'Inventario';
      filename = 'inventario.xlsx';

    } else if (tipo === 'stock_bajo') {
      rows = await db.all(`
        SELECT sku, nombre, stock_base as stock, stock_minimo, costo_proveedor as costo, precio_venta
        FROM productos WHERE activo=1 AND stock_base <= stock_minimo ORDER BY stock_base ASC`);
      sheetName = 'Stock Bajo';
      filename = 'stock_bajo.xlsx';

    } else if (tipo === 'top_productos') {
      rows = await db.all(`
        SELECT p.sku, p.nombre, SUM(v.cantidad) as unidades_vendidas,
               SUM(v.cantidad * v.precio_unitario) as ingresos_total,
               p.stock_base as stock_actual
        FROM ventas v JOIN productos p ON v.sku = p.sku
        GROUP BY p.sku ORDER BY unidades_vendidas DESC LIMIT 50`);
      sheetName = 'Top Productos';
      filename = 'top_productos.xlsx';

    } else if (tipo === 'ganancias_mes') {
      rows = await db.all(`
        SELECT strftime('%Y-%m', fecha) as mes,
               SUM(precio_unitario * cantidad) as ingresos_brutos,
               SUM(precio_unitario * cantidad * comision_pct) as comisiones_ml,
               SUM(ganancia_neta) as ganancia_neta
        FROM ventas GROUP BY mes ORDER BY mes DESC LIMIT 12`);
      sheetName = 'Ganancias por Mes';
      filename = 'ganancias_mensuales.xlsx';

    } else {
      return res.status(400).json({ ok: false, error: 'Tipo de reporte desconocido' });
    }

    if (!rows || rows.length === 0) {
      return res.status(404).json({ ok: false, error: 'Sin datos para este reporte' });
    }

    // Generate XLSX
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows);
    // Auto column widths
    const cols = Object.keys(rows[0]).map(k => ({ wch: Math.max(k.length, 12) }));
    ws['!cols'] = cols;
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch(e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

module.exports = router;
