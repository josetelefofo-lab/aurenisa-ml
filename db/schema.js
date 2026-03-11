const path = require('path');
const { open } = require('sqlite');
const sqlite3 = require('sqlite3');

const DB_PATH = path.join(__dirname, '../db/altokeepo.db');
let _db = null;

async function getDB() {
  if (_db) return _db;
  _db = await open({ filename: DB_PATH, driver: sqlite3.Database });
  await _db.exec('PRAGMA journal_mode = WAL');
  await _db.exec('PRAGMA foreign_keys = ON');
  await initDB(_db);
  return _db;
}

async function initDB(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS configuracion (clave TEXT PRIMARY KEY, valor TEXT NOT NULL);

    CREATE TABLE IF NOT EXISTS productos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT UNIQUE, nombre TEXT NOT NULL,
      categoria TEXT, proveedor TEXT,
      costo_proveedor REAL DEFAULT 0, precio_venta REAL DEFAULT 0,
      tipo_publicacion TEXT DEFAULT 'CLASICA',
      comision_pct REAL DEFAULT 0.14, costo_fijo_ml REAL DEFAULT 700,
      stock_base INTEGER DEFAULT 0, stock_minimo INTEGER DEFAULT 5,
      ml_item_id TEXT, ml_permalink TEXT, ml_imagen TEXT,
      activo INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS movimientos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fecha TEXT DEFAULT (date('now','localtime')),
      sku TEXT, nombre TEXT, tipo TEXT, cantidad INTEGER NOT NULL,
      notas TEXT, created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS ventas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fecha TEXT DEFAULT (date('now','localtime')),
      sku TEXT, nombre TEXT, cantidad INTEGER DEFAULT 1,
      precio_unitario REAL DEFAULT 0, comision_pct REAL DEFAULT 0.14,
      costo_fijo_ml REAL DEFAULT 700, costo_envio REAL DEFAULT 0,
      ml_order_id TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS gastos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mes INTEGER NOT NULL, anio INTEGER NOT NULL,
      categoria TEXT NOT NULL, descripcion TEXT,
      monto REAL DEFAULT 0, tipo TEXT DEFAULT 'FIJO',
      created_at TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE(mes, anio, categoria, descripcion)
    );

    CREATE TABLE IF NOT EXISTS ordenes_ml (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT UNIQUE NOT NULL,
      fecha TEXT, estado TEXT,
      comprador_id TEXT, comprador_nombre TEXT, comprador_email TEXT,
      total REAL DEFAULT 0, moneda TEXT DEFAULT 'CLP',
      ml_envio_id TEXT, notas TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS ordenes_ml_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT, ml_item_id TEXT,
      sku TEXT, nombre TEXT,
      cantidad INTEGER DEFAULT 1,
      precio_unitario REAL DEFAULT 0,
      UNIQUE(order_id, ml_item_id)
    );

    CREATE TABLE IF NOT EXISTS compradores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ml_user_id TEXT UNIQUE,
      nickname TEXT, email TEXT, nombre TEXT,
      rut TEXT, razon_social TEXT, direccion TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
  `);

  await db.exec(`
    -- ── NUEVAS TABLAS v2 ────────────────────────────────────────────────────

    CREATE TABLE IF NOT EXISTS proveedores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nombre TEXT NOT NULL,
      rut TEXT,
      contacto TEXT,
      email TEXT,
      telefono TEXT,
      condiciones_pago TEXT DEFAULT '30 dias',
      notas TEXT,
      activo INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS ordenes_compra (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      proveedor_id INTEGER,
      fecha TEXT DEFAULT (date('now','localtime')),
      fecha_entrega TEXT,
      estado TEXT DEFAULT 'borrador',
      total_neto REAL DEFAULT 0,
      iva REAL DEFAULT 0,
      total_bruto REAL DEFAULT 0,
      notas TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      updated_at TEXT DEFAULT (datetime('now','localtime')),
      FOREIGN KEY (proveedor_id) REFERENCES proveedores(id)
    );

    CREATE TABLE IF NOT EXISTS ordenes_compra_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      orden_id INTEGER NOT NULL,
      sku TEXT,
      nombre TEXT NOT NULL,
      cantidad INTEGER DEFAULT 1,
      precio_unitario_neto REAL DEFAULT 0,
      subtotal_neto REAL DEFAULT 0,
      FOREIGN KEY (orden_id) REFERENCES ordenes_compra(id)
    );

    CREATE TABLE IF NOT EXISTS recepciones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      orden_compra_id INTEGER NOT NULL,
      fecha TEXT DEFAULT (date('now','localtime')),
      notas TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      FOREIGN KEY (orden_compra_id) REFERENCES ordenes_compra(id)
    );

    CREATE TABLE IF NOT EXISTS recepciones_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recepcion_id INTEGER NOT NULL,
      sku TEXT NOT NULL,
      nombre TEXT,
      cantidad_recibida INTEGER DEFAULT 0,
      costo_unitario_neto REAL DEFAULT 0,
      FOREIGN KEY (recepcion_id) REFERENCES recepciones(id)
    );

    CREATE TABLE IF NOT EXISTS ganancias_ventas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ml_order_id TEXT UNIQUE,
      sku TEXT,
      nombre TEXT,
      fecha TEXT,
      cantidad INTEGER DEFAULT 1,
      precio_venta REAL DEFAULT 0,
      comision_ml REAL DEFAULT 0,
      costo_fijo_ml REAL DEFAULT 0,
      costo_envio REAL DEFAULT 0,
      costo_producto REAL DEFAULT 0,
      iva_debito REAL DEFAULT 0,
      iva_credito REAL DEFAULT 0,
      ingreso_neto REAL DEFAULT 0,
      ganancia_bruta REAL DEFAULT 0,
      ganancia_neta REAL DEFAULT 0,
      margen_pct REAL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS stock_alertas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT UNIQUE NOT NULL,
      stock_minimo INTEGER DEFAULT 5,
      activa INTEGER DEFAULT 1,
      notificado_at TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    
    CREATE TABLE IF NOT EXISTS ml_publicaciones (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        ml_item_id TEXT UNIQUE NOT NULL,
        sku        TEXT,
        titulo     TEXT,
        precio     REAL DEFAULT 0,
        es_pack    INTEGER DEFAULT 0,
        pack_cantidad INTEGER DEFAULT 1,
        sin_sku_ml INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now','localtime')),
        updated_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS pack_componentes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
              pack_sku TEXT NOT NULL,
                  componente_sku TEXT NOT NULL,
                      cantidad INTEGER DEFAULT 1,
                          UNIQUE(pack_sku, componente_sku)
                          );
  `);

  const configs = [
    ['iva_pct','0.19'],['costo_ml_hasta_9990','700'],
    ['costo_ml_hasta_19990','1000'],['costo_ml_sobre_19990','0'],
    ['dias_stock_objetivo','60'],['dias_alerta','15'],['periodo_analisis','30']
  ];
  for (const [k,v] of configs) await db.run('INSERT OR IGNORE INTO configuracion VALUES (?,?)',[k,v]);

  // ─── MIGRACIONES ───────────────────────────────────────────────────────────
  try { await db.run('ALTER TABLE productos ADD COLUMN ml_imagen TEXT'); } catch(e) {}
  try { await db.run('ALTER TABLE productos ADD COLUMN precio_original REAL DEFAULT 0'); } catch(e) {}
  try { await db.run('ALTER TABLE productos ADD COLUMN en_promocion INTEGER DEFAULT 0'); } catch(e) {}
  try { await db.run('ALTER TABLE productos ADD COLUMN ml_item_id TEXT'); } catch(e) {}
  try { await db.run('ALTER TABLE productos ADD COLUMN ml_permalink TEXT'); } catch(e) {}
  try { await db.run('ALTER TABLE ventas ADD COLUMN ml_order_id TEXT'); } catch(e) {}

  // NUEVA MIGRACIÓN: sku_base para inventario compartido entre variantes
  // Ejemplo: "MQ0381 - NEGRO", "MQ0381 - AZUL" → sku_base = "MQ0381"
  try { await db.run('ALTER TABLE productos ADD COLUMN sku_base TEXT'); } catch(e) {}

  // Campos para publicaciones de catálogo ML
  try { await db.run('ALTER TABLE productos ADD COLUMN catalog_product_id TEXT'); } catch(e) {}
  try { await db.run('ALTER TABLE productos ADD COLUMN es_catalogo INTEGER DEFAULT 0'); } catch(e) {}

  // Variation ID de ML para identificar variantes dentro de un mismo item
  try { await db.run('ALTER TABLE productos ADD COLUMN ml_variation_id TEXT'); } catch(e) {}

  // Poblar sku_base para productos existentes que aún no lo tienen
  // SOLO para variantes con patrón " - " (ej: "MQ0381 - NEGRO" → "MQ0381")
  // Los productos standalone (sin " - ") NO reciben sku_base automático
  // para evitar agrupamientos incorrectos
  try {
    await db.run(`
      UPDATE productos
      SET sku_base = TRIM(SUBSTR(sku, 1, INSTR(sku, ' - ') - 1))
      WHERE sku_base IS NULL
        AND sku LIKE '% - %'
    `);
  } catch(e) {}

  // Para productos con SKU que comparten el mismo SKU base con OTROS productos,
  // asignar sku_base. Esto cubre el caso de múltiples publicaciones del mismo producto.
  try {
    await db.run(`
      UPDATE productos
      SET sku_base = sku
      WHERE sku_base IS NULL
        AND sku IS NOT NULL
        AND sku NOT LIKE '% - %'
        AND (SELECT COUNT(*) FROM productos p2
             WHERE p2.sku = productos.sku AND p2.activo = 1) > 1
    `);
  } catch(e) {}

  // ─── CORRECCIÓN: resetear sku_base incorrecto de migración anterior ────────
  // La migración antigua puso sku_base = sku para TODOS los productos con sku.
  // Esto corrige ese error: solo deben tener sku_base los que tienen " - " en sku.
  try {
    // Reset sku_base para productos con sku que NO tienen " - " y sku_base = sku (incorrecto)
    await db.run(`
      UPDATE productos
      SET sku_base = NULL
      WHERE sku IS NOT NULL AND sku NOT LIKE '% - %' AND sku_base = sku
    `);
  } catch(e) {}

  try {
    // Asegurar sku_base correcto para todos los que SÍ tienen " - "
    await db.run(`
      UPDATE productos
      SET sku_base = TRIM(SUBSTR(sku, 1, INSTR(sku, ' - ') - 1))
      WHERE sku LIKE '% - %'
    `);
  } catch(e) {}

  try {
    // Desvincular huérfanos (sin sku) cuyo sku_base no corresponde a grupo real de variantes
    await db.run(`
      UPDATE productos
      SET sku_base = NULL
      WHERE sku IS NULL AND sku_base IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM productos p2
        WHERE p2.sku_base = productos.sku_base
          AND p2.sku LIKE '% - %'
          AND p2.activo = 1
      )
    `);
  } catch(e) {}

  // Corregir URLs http -> https
  try { await db.run("UPDATE productos SET ml_imagen = REPLACE(ml_imagen, 'http://', 'https://') WHERE ml_imagen LIKE 'http://%'"); } catch(e) {}


  // ── MIGRACIONES v2 ──────────────────────────────────────────────────────
  try { await db.run('ALTER TABLE ventas ADD COLUMN costo_producto REAL DEFAULT 0'); } catch(e) {}
  try { await db.run('ALTER TABLE ventas ADD COLUMN ganancia_neta REAL DEFAULT 0'); } catch(e) {}
  try { await db.run('ALTER TABLE productos ADD COLUMN proveedor_id INTEGER'); } catch(e) {}

  console.log('✅ Base de datos inicializada');
}

module.exports = { getDB };