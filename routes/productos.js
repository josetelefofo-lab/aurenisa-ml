const express = require('express');
const router = express.Router();
const { getDB } = require('../db/schema');
const multer = require('multer');
const XLSX = require('xlsx');
const path = require('path');
const upload = multer({ storage: multer.memoryStorage() });

// GET /api/productos — lista todos los productos
router.get('/', async (req, res) => {
  try {
    const db = await getDB();
    const rows = await db.all(`
      SELECT p.*,
        COALESCE(p.sku_base, p.sku) as sku_base_calc,
        (SELECT COUNT(*) FROM pack_componentes WHERE pack_sku = p.sku) as es_pack
      FROM productos p
            WHERE p.activo = 1
      ORDER BY p.nombre
    `);
    res.json({ ok: true, data: rows });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// GET /api/productos/stock-critico
router.get('/stock-critico', async (req, res) => {
  try {
    const db = await getDB();
    const rows = await db.all(`
      SELECT sku, nombre, stock_base, stock_minimo, categoria
      FROM productos
      WHERE activo = 1 AND stock_base <= stock_minimo
      ORDER BY (stock_base - stock_minimo)
    `);
    res.json({ ok: true, productos: rows, total: rows.length });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// GET /api/productos/diagnostico
router.get('/diagnostico', async (req, res) => {
  try {
    const db = await getDB();
    const total = await db.get('SELECT COUNT(*) as n FROM productos WHERE activo=1');
    const conMlId = await db.get("SELECT COUNT(*) as n FROM productos WHERE ml_item_id IS NOT NULL AND ml_item_id != '' AND activo=1");
    const sinMlId = await db.get("SELECT COUNT(*) as n FROM productos WHERE (ml_item_id IS NULL OR ml_item_id = '') AND activo=1");
    const conSkuBase = await db.get("SELECT COUNT(*) as n FROM productos WHERE sku_base IS NOT NULL AND sku_base != sku AND activo=1");
    const packs = await db.get('SELECT COUNT(DISTINCT pack_sku) as n FROM pack_componentes');
    res.json({
      ok: true,
      total: total.n,
      con_ml_item_id: conMlId.n,
      sin_ml_item_id: sinMlId.n,
      con_sku_base_compartido: conSkuBase.n,
      packs_configurados: packs.n
    });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// GET /api/productos/packs
router.get('/packs', async (req, res) => {
  try {
    const db = await getDB();
    const packs = await db.all(`
      SELECT DISTINCT p.sku, p.nombre, p.stock_base
      FROM productos p
      INNER JOIN pack_componentes pc ON p.sku = pc.pack_sku
      WHERE p.activo = 1
      ORDER BY p.nombre
    `);
    for (const pack of packs) {
      pack.componentes = await db.all(`
        SELECT pc.id, pc.componente_sku, pc.cantidad, pr.nombre, pr.stock_base
        FROM pack_componentes pc
        LEFT JOIN productos pr ON pr.sku = pc.componente_sku
        WHERE pc.pack_sku = ?
      `, [pack.sku]);
    }
    res.json({ ok: true, packs });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// POST /api/productos — crear producto
router.post('/', async (req, res) => {
  try {
    const db = await getDB();
    const {
      sku, nombre, categoria, proveedor,
      costo_proveedor = 0, precio_venta = 0,
      tipo_publicacion = 'CLASICA',
      comision_pct = 0.14, costo_fijo_ml = 700,
      stock_base = 0, stock_minimo = 5,
      ml_item_id = '', ml_permalink = '', ml_imagen = '',
      sku_base = null
    } = req.body;
    if (!sku || !nombre) return res.json({ ok: false, error: 'SKU y nombre son requeridos' });
    await db.run(`
      INSERT INTO productos (sku, nombre, categoria, proveedor, costo_proveedor,
        precio_venta, tipo_publicacion, comision_pct, costo_fijo_ml,
        stock_base, stock_minimo, ml_item_id, ml_permalink, ml_imagen, sku_base)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `, [sku, nombre, categoria, proveedor, costo_proveedor,
        precio_venta, tipo_publicacion, comision_pct, costo_fijo_ml,
        stock_base, stock_minimo, ml_item_id, ml_permalink, ml_imagen,
        sku_base || null]);
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// PUT /api/productos/:id — actualizar producto
router.put('/:id', async (req, res) => {
  try {
    const db = await getDB();
    const {
      nombre, categoria, proveedor,
      costo_proveedor, precio_venta,
      tipo_publicacion, comision_pct, costo_fijo_ml,
      stock_base, stock_minimo,
      ml_item_id, ml_permalink, ml_imagen,
      sku_base, activo
    } = req.body;
    const params = [];
    let sets = [];
    if (nombre !== undefined) { sets.push('nombre=?'); params.push(nombre); }
    if (categoria !== undefined) { sets.push('categoria=?'); params.push(categoria); }
    if (proveedor !== undefined) { sets.push('proveedor=?'); params.push(proveedor); }
    if (costo_proveedor !== undefined) { sets.push('costo_proveedor=?'); params.push(costo_proveedor); }
    if (precio_venta !== undefined) { sets.push('precio_venta=?'); params.push(precio_venta); }
    if (tipo_publicacion !== undefined) { sets.push('tipo_publicacion=?'); params.push(tipo_publicacion); }
    if (comision_pct !== undefined) { sets.push('comision_pct=?'); params.push(comision_pct); }
    if (costo_fijo_ml !== undefined) { sets.push('costo_fijo_ml=?'); params.push(costo_fijo_ml); }
    if (stock_base !== undefined) { sets.push('stock_base=?'); params.push(stock_base); }
    if (stock_minimo !== undefined) { sets.push('stock_minimo=?'); params.push(stock_minimo); }
    if (ml_item_id !== undefined) { sets.push('ml_item_id=?'); params.push(ml_item_id); }
    if (ml_permalink !== undefined) { sets.push('ml_permalink=?'); params.push(ml_permalink); }
    if (ml_imagen !== undefined) { sets.push('ml_imagen=?'); params.push(ml_imagen); }
    if (sku_base !== undefined) { sets.push('sku_base=?'); params.push(sku_base || null); }
    if (activo !== undefined) { sets.push('activo=?'); params.push(activo); }
    sets.push("updated_at=datetime('now','localtime')");
    params.push(req.params.id);
    await db.run(`UPDATE productos SET ${sets.join(', ')} WHERE id=?`, params);
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// DELETE /api/productos/:id — eliminar (desactivar) producto
router.delete('/:id', async (req, res) => {
  try {
    const db = await getDB();
    await db.run("UPDATE productos SET activo=0, updated_at=datetime('now','localtime') WHERE id=?", [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// POST /api/productos/importar-excel-ml — importar desde Excel ML
router.post('/importar-excel-ml', upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.json({ ok: false, error: 'No se recibio archivo' });
    const db = await getDB();
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    let actualizados = 0, nuevos = 0, omitidos = 0;
    const detalle = [];
    for (const row of rows) {
      const sku = (row['SKU'] || row['sku'] || row['Sku'] || '').toString().trim();
      const nombre = (row['Nombre'] || row['nombre'] || row['NOMBRE'] || row['Titulo'] || row['titulo'] || '').toString().trim();
      const mlItemId = (row['ml_item_id'] || row['Item ID'] || row['item_id'] || '').toString().trim();
      const precio = parseFloat(row['Precio'] || row['precio'] || row['Precio de venta'] || 0) || 0;
      const stock = parseInt(row['Stock'] || row['stock'] || row['Disponibles'] || 0) || 0;
      const costo = parseFloat(row['Costo'] || row['costo'] || row['Costo proveedor'] || 0) || 0;
      if (!sku && !mlItemId) { omitidos++; continue; }
      const skuFull = sku || mlItemId;
      const exist = await db.get('SELECT id FROM productos WHERE sku=? OR (ml_item_id=? AND ml_item_id != "")', [skuFull, mlItemId]);
      if (exist) {
        await db.run(`UPDATE productos SET
          nombre=COALESCE(NULLIF(?,\'\'),nombre),
          ml_item_id=COALESCE(NULLIF(?,\'\'),ml_item_id),
          precio_venta=CASE WHEN ?>0 THEN ? ELSE precio_venta END,
          stock_base=CASE WHEN ?>0 THEN ? ELSE stock_base END,
          costo_proveedor=CASE WHEN ?>0 THEN ? ELSE costo_proveedor END,
          updated_at=datetime('now','localtime')
          WHERE id=?`,
          [nombre, mlItemId, precio, precio, stock, stock, costo, costo, exist.id]);
        actualizados++;
      } else {
        await db.run(`INSERT INTO productos (sku, nombre, ml_item_id, precio_venta, stock_base, costo_proveedor)
          VALUES (?,?,?,?,?,?)`, [skuFull, nombre || skuFull, mlItemId, precio, stock, costo]);
        nuevos++;
      }
      detalle.push({ sku: skuFull, accion: exist ? 'actualizado' : 'nuevo' });
    }
    res.json({ ok: true, actualizados, nuevos, omitidos, detalle: detalle.slice(0, 50) });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// POST /api/productos/importar-excel — importar Excel generico
router.post('/importar-excel', upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.json({ ok: false, error: 'No se recibio archivo' });
    const db = await getDB();
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    let actualizados = 0, nuevos = 0, omitidos = 0;
    for (const row of rows) {
      const sku = (row['SKU'] || row['sku'] || '').toString().trim();
      if (!sku) { omitidos++; continue; }
      const nombre = (row['Nombre'] || row['nombre'] || sku).toString().trim();
      const costo = parseFloat(row['Costo'] || row['costo'] || 0) || 0;
      const precio = parseFloat(row['Precio'] || row['precio'] || 0) || 0;
      const stock = parseInt(row['Stock'] || row['stock'] || 0) || 0;
      const stockMin = parseInt(row['Stock Minimo'] || row['stock_minimo'] || 5) || 5;
      const exist = await db.get('SELECT id FROM productos WHERE sku=?', [sku]);
      if (exist) {
        await db.run('UPDATE productos SET nombre=?, costo_proveedor=?, precio_venta=?, stock_base=?, updated_at=CURRENT_TIMESTAMP WHERE id=?', [nombre||sku, costo, precio, stock, exist.id]);
        actualizados++;
      } else {
        await db.run('INSERT INTO productos (sku, nombre, costo_proveedor, precio_venta, stock_base, sku_base) VALUES (?,?,?,?,?,?)', [sku, nombre||sku, costo, precio, stock, sku]);
        nuevos++;
      }
    }
    res.json({ ok: true, actualizados, nuevos, omitidos });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// PUT /api/productos/:id — actualizar producto
router.put('/:id', async (req, res) => {
  try {
    const db = await getDB();
    const {
      nombre, categoria, proveedor,
      costo_proveedor, precio_venta,
      tipo_publicacion, comision_pct, costo_fijo_ml,
      stock_base, stock_minimo,
      ml_item_id, ml_permalink, ml_imagen,
      sku_base, activo
    } = req.body;
    const params = [];
    let sets = [];
    if (nombre !== undefined) { sets.push('nombre=?'); params.push(nombre); }
    if (categoria !== undefined) { sets.push('categoria=?'); params.push(categoria); }
    if (proveedor !== undefined) { sets.push('proveedor=?'); params.push(proveedor); }
    if (costo_proveedor !== undefined) { sets.push('costo_proveedor=?'); params.push(costo_proveedor); }
    if (precio_venta !== undefined) { sets.push('precio_venta=?'); params.push(precio_venta); }
    if (tipo_publicacion !== undefined) { sets.push('tipo_publicacion=?'); params.push(tipo_publicacion); }
    if (comision_pct !== undefined) { sets.push('comision_pct=?'); params.push(comision_pct); }
    if (costo_fijo_ml !== undefined) { sets.push('costo_fijo_ml=?'); params.push(costo_fijo_ml); }
    if (stock_base !== undefined) { sets.push('stock_base=?'); params.push(stock_base); }
    if (stock_minimo !== undefined) { sets.push('stock_minimo=?'); params.push(stock_minimo); }
    if (ml_item_id !== undefined) { sets.push('ml_item_id=?'); params.push(ml_item_id); }
    if (ml_permalink !== undefined) { sets.push('ml_permalink=?'); params.push(ml_permalink); }
    if (ml_imagen !== undefined) { sets.push('ml_imagen=?'); params.push(ml_imagen); }
    if (sku_base !== undefined) { sets.push('sku_base=?'); params.push(sku_base || null); }
    if (activo !== undefined) { sets.push('activo=?'); params.push(activo); }
    sets.push("updated_at=datetime('now','localtime')");
    params.push(req.params.id);
    await db.run(`UPDATE productos SET ${sets.join(', ')} WHERE id=?`, params);
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// DELETE /api/productos/:id — eliminar (desactivar) producto
router.delete('/:id', async (req, res) => {
  try {
    const db = await getDB();
    await db.run("UPDATE productos SET activo=0, updated_at=datetime('now','localtime') WHERE id=?", [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// POST /api/productos/importar-excel-ml — importar desde Excel ML
router.post('/importar-excel-ml', upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.json({ ok: false, error: 'No se recibio archivo' });
    const db = await getDB();
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    let actualizados = 0, nuevos = 0, omitidos = 0;
    const detalle = [];
    for (const row of rows) {
      const sku = (row['SKU'] || row['sku'] || row['Sku'] || '').toString().trim();
      const nombre = (row['Nombre'] || row['nombre'] || row['NOMBRE'] || row['Titulo'] || row['titulo'] || '').toString().trim();
      const mlItemId = (row['ml_item_id'] || row['Item ID'] || row['item_id'] || '').toString().trim();
      const precio = parseFloat(row['Precio'] || row['precio'] || row['Precio de venta'] || 0) || 0;
      const stock = parseInt(row['Stock'] || row['stock'] || row['Disponibles'] || 0) || 0;
      const costo = parseFloat(row['Costo'] || row['costo'] || row['Costo proveedor'] || 0) || 0;
      if (!sku && !mlItemId) { omitidos++; continue; }
      const skuFull = sku || mlItemId;
      const exist = await db.get('SELECT id FROM productos WHERE sku=? OR (ml_item_id=? AND ml_item_id != "")', [skuFull, mlItemId]);
      if (exist) {
        await db.run(`UPDATE productos SET
          nombre=COALESCE(NULLIF(?,\'\'),nombre),
          ml_item_id=COALESCE(NULLIF(?,\'\'),ml_item_id),
          precio_venta=CASE WHEN ?>0 THEN ? ELSE precio_venta END,
          stock_base=CASE WHEN ?>0 THEN ? ELSE stock_base END,
          costo_proveedor=CASE WHEN ?>0 THEN ? ELSE costo_proveedor END,
          updated_at=datetime('now','localtime')
          WHERE id=?`,
          [nombre, mlItemId, precio, precio, stock, stock, costo, costo, exist.id]);
        actualizados++;
      } else {
        await db.run(`INSERT INTO productos (sku, nombre, ml_item_id, precio_venta, stock_base, costo_proveedor)
          VALUES (?,?,?,?,?,?)`, [skuFull, nombre || skuFull, mlItemId, precio, stock, costo]);
        nuevos++;
      }
      detalle.push({ sku: skuFull, accion: exist ? 'actualizado' : 'nuevo' });
    }
    res.json({ ok: true, actualizados, nuevos, omitidos, detalle: detalle.slice(0, 50) });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// POST /api/productos/importar-excel — importar Excel generico
router.post('/importar-excel', upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.json({ ok: false, error: 'No se recibio archivo' });
    const db = await getDB();
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    let actualizados = 0, nuevos = 0, omitidos = 0;
    for (const row of rows) {
      const sku = (row['SKU'] || row['sku'] || '').toString().trim();
      if (!sku) { omitidos++; continue; }
      const nombre = (row['Nombre'] || row['nombre'] || sku).toString().trim();
      const costo = parseFloat(row['Costo'] || row['costo'] || 0) || 0;
      const precio = parseFloat(row['Precio'] || row['precio'] || 0) || 0;
      const stock = parseInt(row['Stock'] || row['stock'] || 0) || 0;
      const categoria = (row['Categoria'] || row['categoria'] || '').toString().trim();
      const exist = await db.get('SELECT id FROM productos WHERE sku=?', [sku]);
      if (exist) {
        await db.run(`UPDATE productos SET nombre=?,costo_proveedor=?,precio_venta=?,stock_base=?,categoria=?,updated_at=datetime('now','localtime') WHERE id=?`,
          [nombre, costo, precio, stock, categoria, exist.id]);
        actualizados++;
      } else {
        await db.run(`INSERT INTO productos (sku,nombre,costo_proveedor,precio_venta,stock_base,categoria) VALUES (?,?,?,?,?,?)`,
          [sku, nombre, costo, precio, stock, categoria]);
        nuevos++;
      }
    }
    res.json({ ok: true, actualizados, nuevos, omitidos });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// POST /api/productos/poblar-skus — poblar sku_base automaticamente
router.post('/poblar-skus', async (req, res) => {
  try {
    const db = await getDB();
    // SKUs con " - " como
    await db.run(`UPDATE productos SET sku_base = TRIM(SUBSTR(sku, 1, INSTR(sku, ' - ') - 1))
      WHERE sku LIKE '% - %' AND (sku_base IS NULL OR sku_base = '')`);
    // SKUs sin separador: sku_base = sku
    await db.run(`UPDATE productos SET sku_base = sku
      WHERE (sku NOT LIKE '% - %') AND (sku_base IS NULL OR sku_base = '')`);
    const total = await db.get("SELECT COUNT(*) as n FROM productos WHERE sku_base IS NOT NULL AND sku_base != ''");
    res.json({ ok: true, actualizados: total.n });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// POST /api/productos/reset-sku-base — resetear todos los sku_base
router.post('/reset-sku-base', async (req, res) => {
  try {
    const db = await getDB();
    await db.run("UPDATE productos SET sku_base = NULL");
    await db.run(`UPDATE productos SET sku_base = TRIM(SUBSTR(sku, 1, INSTR(sku, ' - ') - 1))
      WHERE sku LIKE '% - %'`);
    await db.run(`UPDATE productos SET sku_base = sku WHERE sku NOT LIKE '% - %'`);
    res.json({ ok: true, mensaje: 'sku_base reseteado para todos los productos' });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// GET /api/productos/:sku/componentes
router.get('/:sku/componentes', async (req, res) => {
  try {
    const db = await getDB();
    const rows = await db.all(`
      SELECT pc.id, pc.componente_sku, pc.cantidad, pr.nombre, pr.stock_base
      FROM pack_componentes pc
      LEFT JOIN productos pr ON pr.sku = pc.componente_sku
      WHERE pc.pack_sku = ?
    `, [req.params.sku]);
    res.json({ ok: true, componentes: rows });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// POST /api/productos/:sku/componentes
router.post('/:sku/componentes', async (req, res) => {
  try {
    const db = await getDB();
    const { componente_sku, cantidad } = req.body;
    if (!componente_sku || !cantidad) return res.json({ ok: false, error: 'Faltan datos' });
    await db.run(`
      INSERT INTO pack_componentes (pack_sku, componente_sku, cantidad)
      VALUES (?, ?, ?)
      ON CONFLICT(pack_sku, componente_sku) DO UPDATE SET cantidad = excluded.cantidad
    `, [req.params.sku, componente_sku, cantidad]);
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// DELETE /api/productos/componentes/:id
router.delete('/componentes/:id', async (req, res) => {
  try {
    const db = await getDB();
    await db.run('DELETE FROM pack_componentes WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

module.exports = router;
