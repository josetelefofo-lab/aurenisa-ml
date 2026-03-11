/**
 * routes/ml.js
 * Endpoints para la integración con MercadoLibre:
 * - OAuth2 login/callback
 * - Webhook (notificaciones en tiempo real)
 * - Sincronización de órdenes, stock, publicaciones
 *
 * CHANGELOG:
 *  - BUGFIX: seller_sku no estaba definida en el UPDATE → ahora se define correctamente
 *  - BUGFIX: catRaizMap nunca se poblaba → ahora se llena en el mismo loop de categorías
 *  - BUGFIX: catComisionMap se construía pero no se usaba → ahora es la fuente principal de comisiones
 *  - MEJORA: lógica de comisiones simplificada y centralizada
 *  - MEJORA: tasas actualizadas y documentadas para ML Chile
 */

const express = require('express');
const router = express.Router();
const { getDB } = require('../db/schema');
const { calcularGanancia } = require('./ganancias');
const ml = require('./ml-client');

// ─── TABLAS DE COMISIONES ML CHILE ────────────────────────────────────────────
// Fuente: https://www.mercadolibre.cl/ayuda/costos-de-publicar_1338
// Las tasas se aplican directamente sobre el precio de venta (ML ya incluye IVA en su cargo)
// Cargo fijo: $700 (precio ≤ $9.990) | $1.000 (precio ≤ $19.990) | $0 (precio > $19.990)

const COMISIONES_POR_RAIZ = {
  // Electrónica: 11% Clásica / 15% Premium
  'Electrónica y Tecnología':    { clasica: 0.11, premium: 0.15 },
  'Electrodomésticos':           { clasica: 0.11, premium: 0.15 },
  'Celulares y Smartphones':     { clasica: 0.11, premium: 0.15 },
  'Computación':                 { clasica: 0.11, premium: 0.15 },
  'Cámaras y Accesorios':        { clasica: 0.11, premium: 0.15 },
  'Consolas y Videojuegos':      { clasica: 0.11, premium: 0.15 },
  'Electrónica, Audio y Video':  { clasica: 0.11, premium: 0.15 },
  'Celulares y Telefonía':        { clasica: 0.11, premium: 0.15 },

  // Hogar / Ropa / Deporte: 13% Clásica / 17% Premium
  'Hogar y Muebles':             { clasica: 0.13, premium: 0.17 },
  'Ropa y Accesorios':           { clasica: 0.13, premium: 0.17 },
  'Deportes y Fitness':          { clasica: 0.13, premium: 0.17 },
  'Juguetes y Bebés':            { clasica: 0.13, premium: 0.17 },
  'Belleza y Cuidado Personal':  { clasica: 0.13, premium: 0.17 },
  'Salud y Equipamiento Médico': { clasica: 0.13, premium: 0.17 },
  'Herramientas':                { clasica: 0.13, premium: 0.17 },
  'Agro':                        { clasica: 0.13, premium: 0.17 },
  'Alimentos y Bebidas':         { clasica: 0.13, premium: 0.17 },
  'Mascotas':                    { clasica: 0.13, premium: 0.17 },
  'Arte y Artesanías':           { clasica: 0.13, premium: 0.17 },
  'Antigüedades y Colecciones':  { clasica: 0.13, premium: 0.17 },

  // Industria / Oficina: 15% Clásica / 19% Premium
  'Industrias y Oficinas':       { clasica: 0.15, premium: 0.19 },
  'Oficina y Papelería':         { clasica: 0.15, premium: 0.19 },
  'Librería y Cotillón':         { clasica: 0.15, premium: 0.19 },
  'Arte, Librería y Cordonería': { clasica: 0.15, premium: 0.19 },
};

const COMISION_DEFAULT = { clasica: 0.14, premium: 0.19 };

/**
 * Calcula el cargo fijo de ML Chile según el precio de venta.
 * Solo aplica si hay comisión (publicación paga).
 */
function calcularCostoFijo(precioVenta, comisionPct) {
  if (comisionPct === 0) return 0;
  if (precioVenta <= 9990)  return 700;
  if (precioVenta <= 19990) return 1000;
  return 0; // Sin cargo fijo para precios altos
}

/**
 * Extrae el SKU base desde el seller_sku de ML.
 * Ejemplo: "MQ0381 - NEGRO" → "MQ0381"
 *          "MQ0381 - AZUL"  → "MQ0381"
 *          "2X 091228"      → null (producto solo, NO es variante)
 * Solo retorna base cuando hay patrón " - " (variante real).
 * Productos solos devuelven null para no crear grupos artificiales.
 */
function extraerSkuBase(sellerSku) {
  if (!sellerSku) return null;
  // CRÍTICO: solo extraer base si tiene patrón de variante " - "
  if (!sellerSku.includes(' - ')) return null;
  return sellerSku.split(' - ')[0].trim();
}

/**
 * Normaliza un título para comparación: mayúsculas, sin acentos, sin caracteres especiales.
 */
function normalizarTitulo(titulo) {
  if (!titulo) return '';
  return titulo.toUpperCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')  // quitar acentos
    .replace(/[^A-Z0-9\s]/g, ' ')                      // solo alfanumérico
    .replace(/\s+/g, ' ').trim();
}

// Palabras comunes en español que NO son significativas para comparar títulos
const STOP_WORDS = new Set([
  'DE','DEL','LA','EL','LOS','LAS','EN','CON','POR','PARA','UN','UNA','UNOS','UNAS',
  'Y','O','A','E','ES','SE','SU','AL','LO','QUE','MAS','SIN','X','V2','V3'
]);

/**
 * Extrae las palabras significativas (>2 chars, no stop words) de un título normalizado.
 */
function palabrasSignificativas(titulo) {
  return normalizarTitulo(titulo)
    .split(' ')
    .filter(w => w.length > 2 && !STOP_WORDS.has(w));
}

/**
 * Calcula overlap de palabras entre dos títulos (0.0 a 1.0).
 * Usa Jaccard similarity: intersección / unión.
 */
function calcularOverlap(palabrasA, palabrasB) {
  const setA = new Set(palabrasA);
  const setB = new Set(palabrasB);
  let interseccion = 0;
  for (const w of setA) { if (setB.has(w)) interseccion++; }
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : interseccion / union;
}

/**
 * Auto-vincula variantes huérfanas a sus productos base.
 * Usa 3 estrategias (en orden de confianza):
 *
 * 1. catalog_product_id — Si un huérfano y un producto base comparten catalog_product_id
 *    de ML, son definitivamente el mismo producto (catálogo ML).
 *
 * 2. Primeras 5 palabras iguales + precio similar (±20%) — Para variantes de color
 *    como "Archivador... Color Negro Azul" vs "Archivador... Color Negro"
 *
 * 3. Word overlap > 50% + precio idéntico (±5%) — Para catálogo ML donde el título
 *    es completamente diferente pero hay palabras clave compartidas y mismo precio.
 *    Ej: "Dispensador Agua Color Blanco..." vs "Dispensador De Agua Marinshop..."
 */
async function vincularVariantesHuerfanas(db) {
  const huerfanos = await db.all(`
    SELECT id, nombre, ml_item_id, precio_venta, catalog_product_id
    FROM productos
    WHERE activo = 1
      AND sku IS NULL
      AND sku_base IS NULL
      AND ml_item_id IS NOT NULL
  `);

  if (!huerfanos.length) return { vinculados: 0, total: 0 };

  // Productos que ya tienen sku_base (uno por grupo)
  const grupos = await db.all(`
    SELECT DISTINCT sku_base,
      MIN(nombre) as nombre,
      AVG(precio_venta) as precio_promedio,
      GROUP_CONCAT(DISTINCT catalog_product_id) as catalog_ids
    FROM productos
    WHERE activo = 1 AND sku_base IS NOT NULL
    GROUP BY sku_base
  `);

  // Pre-calcular datos para matching
  const gruposNorm = grupos.map(g => ({
    ...g,
    palabras5:    normalizarTitulo(g.nombre).split(' ').slice(0, 5).join(' '),
    palabrasSig:  palabrasSignificativas(g.nombre),
    catalogIdSet: new Set((g.catalog_ids || '').split(',').filter(Boolean))
  }));

  let vinculados = 0;
  const detalle = [];

  for (const h of huerfanos) {
    const palabrasH   = normalizarTitulo(h.nombre).split(' ').slice(0, 5).join(' ');
    const palabrasSigH = palabrasSignificativas(h.nombre);
    const precioH     = h.precio_venta || 0;

    let match = null;
    let metodo = '';

    // ── Estrategia 1: catalog_product_id ──────────────────────────────────
    if (h.catalog_product_id) {
      match = gruposNorm.find(g => g.catalogIdSet.has(h.catalog_product_id));
      if (match) metodo = 'catalog_id';
    }

    // ── Estrategia 2: primeras 5 palabras + precio ±20% ──────────────────
    if (!match) {
      match = gruposNorm.find(g => {
        if (g.palabras5 !== palabrasH) return false;
        if (precioH === 0 || g.precio_promedio === 0) return true;
        return Math.abs(precioH - g.precio_promedio) / Math.max(precioH, g.precio_promedio) < 0.20;
      });
      if (match) metodo = 'titulo_5palabras';
    }

    // ── Estrategia 3: word overlap >50% + precio idéntico ±5% ────────────
    // Más restrictivo en precio porque los títulos son muy diferentes (catálogo)
    if (!match && precioH > 0) {
      let bestOverlap = 0;
      let bestMatch = null;
      for (const g of gruposNorm) {
        if (g.precio_promedio === 0) continue;
        const priceDiff = Math.abs(precioH - g.precio_promedio) / Math.max(precioH, g.precio_promedio);
        if (priceDiff > 0.05) continue; // precio debe ser casi idéntico
        const overlap = calcularOverlap(palabrasSigH, g.palabrasSig);
        if (overlap > 0.40 && overlap > bestOverlap) {
          bestOverlap = overlap;
          bestMatch = g;
        }
      }
      if (bestMatch) {
        match = bestMatch;
        metodo = `word_overlap_${(bestOverlap*100).toFixed(0)}%`;
      }
    }

    if (match) {
      // Generar un SKU sintético para el huérfano basado en sku_base + info de variante
      // Esto evita que el producto desaparezca de la lista (necesita SKU para ser visible como variante)
      let skuSintetico = null;
      const palabrasMatch = new Set(normalizarTitulo(match.nombre).split(' '));
      const extras = normalizarTitulo(h.nombre).split(' ')
        .filter(w => !palabrasMatch.has(w) && w.length > 2 && !STOP_WORDS.has(w))
        .slice(0, 3);
      if (extras.length > 0) {
        // Usar las palabras extra como nombre de variante: "MQ0381 - AZUL MARINO"
        skuSintetico = match.sku_base + ' - ' + extras.join(' ');
      } else {
        // Fallback: usar ml_item_id como sufijo
        skuSintetico = match.sku_base + ' - ' + (h.ml_item_id || `VAR${h.id}`);
      }

      // Verificar que el SKU sintético no exista ya
      const skuExiste = await db.get('SELECT id FROM productos WHERE sku=? AND id!=?', [skuSintetico, h.id]);
      if (skuExiste) {
        skuSintetico = match.sku_base + ' - ' + (h.ml_item_id || `VAR${h.id}`);
        const skuExiste2 = await db.get('SELECT id FROM productos WHERE sku=? AND id!=?', [skuSintetico, h.id]);
        if (skuExiste2) skuSintetico = null; // No podemos generar uno único, solo vincular por sku_base
      }

      const updates = ['sku_base=?', "updated_at=datetime('now','localtime')"];
      const params = [match.sku_base];

      if (skuSintetico) {
        updates.splice(1, 0, 'sku=?');
        params.push(skuSintetico);
      }
      params.push(h.id);

      await db.run(`UPDATE productos SET ${updates.join(', ')} WHERE id=?`, params);
      vinculados++;
      detalle.push({
        id: h.id,
        nombre: h.nombre?.substring(0, 45),
        sku_base: match.sku_base,
        sku_generado: skuSintetico,
        metodo
      });
      console.log(`🔗 Variante vinculada (${metodo}): "${h.nombre?.substring(0, 40)}" → sku_base="${match.sku_base}" sku="${skuSintetico}"`);
    }
  }

  return { vinculados, total: huerfanos.length, detalle };
}

/**
 * Convierte el listing_type_id de ML a etiqueta legible.
 */
function tipoPublicacionLegible(listingTypeId) {
  const mapa = {
    gold_pro:     'PREMIUM',
    gold_premium: 'PREMIUM',
    gold_special: 'CLASICA',
    gold:         'CLASICA',
    free:         'GRATUITA',
    bronze:       'GRATUITA',
  };
  return mapa[listingTypeId] || listingTypeId?.toUpperCase() || 'CLASICA';
}

// ─── ESTADO DE CONEXIÓN ────────────────────────────────────────────────────
router.get('/estado', async (req, res) => {
  try {
    const db = await getDB();
    const cfg = await db.all("SELECT clave,valor FROM configuracion WHERE clave LIKE 'ml_%'");
    const data = {};
    cfg.forEach(r => data[r.clave] = r.valor);

    const conectado = !!data.ml_access_token;
    res.json({
      ok: true,
      conectado,
      usuario: data.ml_nombre || data.ml_user_id || 'Conectado',
      userId: data.ml_user_id,
      expira: data.ml_token_expira,
      ultima_sync: data.ml_ultima_sync || null
    });
  } catch (err) {
    console.error('Error estado ML:', err.message);
    res.json({ ok: true, conectado: false, error: err.message });
  }
});

// ─── INICIAR LOGIN ML ──────────────────────────────────────────────────────
router.get('/login', (req, res) => {
  const url = ml.getAuthURL();
  res.redirect(url);
});

// ─── CALLBACK OAUTH ────────────────────────────────────────────────────────
router.get('/callback', async (req, res) => {
  try {
    const { code, error } = req.query;
    if (error) return res.send(`<h2>Error: ${error}</h2>`);
    if (!code) return res.send('<h2>No se recibió código de autorización</h2>');

    await ml.intercambiarCodigo(code);

    const perfil = await ml.getMiPerfil();
    const db = await getDB();
    await db.run('INSERT OR REPLACE INTO configuracion VALUES (?,?)', ['ml_nombre', perfil.nickname || perfil.email]);
    await db.run('INSERT OR REPLACE INTO configuracion VALUES (?,?)', ['ml_email', perfil.email || '']);

    res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Conectado</title>
        <style>
          body { font-family: sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; background: #0a0b0d; color: #e8eaf2; flex-direction: column; gap: 20px; }
          .box { background: #10121a; border: 1px solid #252b3d; border-radius: 12px; padding: 40px; text-align: center; max-width: 400px; }
          h2 { color: #2dd4a0; margin: 0 0 10px; }
          p { color: #8892a8; margin: 0 0 20px; }
          a { background: #e8600a; color: white; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: bold; }
        </style>
      </head>
      <body>
        <div class="box">
          <h2>✅ ¡Conectado a MercadoLibre!</h2>
          <p>Tu cuenta <strong>${perfil.nickname}</strong> fue vinculada exitosamente.</p>
          <a href="/">Volver al sistema</a>
        </div>
        <script>setTimeout(() => window.location.href = '/#ml-connect', 3000);</script>
      </body>
      </html>
    `);
  } catch (err) {
    console.error('Error callback ML:', err.message);
    res.send(`<h2>Error al conectar: ${err.message}</h2><a href="/">Volver</a>`);
  }
});

// ─── WEBHOOK (notificaciones tiempo real de ML) ────────────────────────────
router.post('/webhook', async (req, res) => {
  res.sendStatus(200); // ML requiere respuesta 200 inmediata

  try {
    const { topic, resource } = req.body;
    console.log(`📨 Webhook ML: topic=${topic} resource=${resource}`);

    const db = await getDB();

    if (topic === 'orders_v2' || topic === 'orders') {
      const orderId = resource.replace('/orders/', '');
      await procesarOrden(orderId, db);
    }

    if (topic === 'items') {
      const itemId = resource.replace('/items/', '');
      console.log(`📦 Item actualizado en ML: ${itemId}`);
    }
  } catch (err) {
    console.error('Error procesando webhook:', err.message);
  }
});

// ─── PROCESAR UNA ORDEN ────────────────────────────────────────────────────
async function procesarOrden(orderId, db) {
  try {
    const existe = await db.get('SELECT id FROM ordenes_ml WHERE order_id=?', [orderId]);
    if (existe) return;

    const orden = await ml.getOrden(orderId);
    if (!orden || orden.status === 'cancelled') return;

    await db.run(`
      INSERT OR IGNORE INTO ordenes_ml
      (order_id, fecha, estado, comprador_id, comprador_nombre, comprador_email,
       total, moneda, ml_envio_id, notas)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `, [
      orden.id,
      orden.date_created?.split('T')[0] || new Date().toISOString().split('T')[0],
      orden.status,
      orden.buyer?.id,
      orden.buyer?.nickname || '',
      orden.buyer?.email || '',
      orden.total_amount,
      orden.currency_id || 'CLP',
      orden.shipping?.id || null,
      JSON.stringify(orden.tags || [])
    ]);

    for (const item of (orden.order_items || [])) {
      const sku = item.item?.seller_sku || item.item?.id;
      const nombre = item.item?.title || '';
      const cantidad = item.quantity || 1;
      const precio = item.unit_price || 0;

      const prod = await db.get(
        'SELECT * FROM productos WHERE sku=? OR ml_item_id=?',
        [sku, item.item?.id]
      );
        const pubMap = await db.get('SELECT sku FROM ml_publicaciones WHERE ml_item_id=? AND sku IS NOT NULL',[item.item?.id]);
        if (pubMap?.sku) prod = await db.get('SELECT * FROM productos WHERE sku=?',[pubMap.sku]);

      await db.run(`
        INSERT OR IGNORE INTO ordenes_ml_items
        (order_id, ml_item_id, sku, nombre, cantidad, precio_unitario)
        VALUES (?,?,?,?,?,?)
      `, [orden.id, item.item?.id, sku, nombre, cantidad, precio]);

      const comisionPct = prod?.comision_pct || 0.14;
      const costoFijo   = prod?.costo_fijo_ml || 700;

      // ── Usar sku_base para inventario compartido entre variantes ─────────
      // Ejemplo: venta de "MQ0381 - AZUL" descuenta del stock de "MQ0381"
      const inventorySku    = prod?.sku_base || prod?.sku || sku;
      const inventoryNombre = prod?.nombre   || nombre;

      await db.run(`
        INSERT OR IGNORE INTO ventas
        (fecha, sku, nombre, cantidad, precio_unitario, comision_pct, costo_fijo_ml, costo_producto, ml_order_id)
        VALUES (?,?,?,?,?,?,?,?,?)
      `, [
        orden.date_created?.split('T')[0] || new Date().toISOString().split('T')[0],
        inventorySku, inventoryNombre, cantidad, precio, comisionPct, costoFijo, prod?.costo_proveedor || 0, orden.id
      ]);

              // ── Registrar ganancia neta ─────────────────────────────
        try {
          const g = calcularGanancia({
            precio_unitario: precio,
            cantidad,
            comision_pct:    comisionPct,
            costo_fijo_ml:   costoFijo,
            costo_envio:     orden.shipping?.cost || 0,
            costo_producto:  prod?.costo_proveedor || 0
          });
          await db.run(`
            INSERT INTO ganancias_ventas
              (ml_order_id, sku, nombre, fecha, cantidad, precio_venta,
               comision_ml, costo_fijo_ml, costo_envio, costo_producto,
               iva_debito, iva_credito, ingreso_neto, ganancia_bruta, ganancia_neta, margen_pct)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(ml_order_id) DO NOTHING
          `, [
            orden.id, inventorySku, inventoryNombre,
            orden.date_created?.split('T')[0] || new Date().toISOString().split('T')[0],
            g.cantidad, g.precio_venta, g.comision_ml, g.costo_fijo_ml,
            g.costo_envio, g.costo_producto, g.iva_debito, g.iva_credito,
            g.ingreso_neto, g.ganancia_bruta, g.ganancia_neta, g.margen_pct
          ]);
        } catch(gErr) { console.error('Error registrando ganancia:', gErr.message); }

        console.log(`✅ Venta registrada: ${nombre} x${cantidad} → stock descontado de "${inventorySku}"`);

      if (prod) {
        await db.run(`
          INSERT INTO movimientos (fecha, sku, nombre, tipo, cantidad, notas)
          VALUES (?,?,?,?,?,?)
        `, [
          new Date().toISOString().split('T')[0],
          inventorySku, inventoryNombre, 'Salida', cantidad,
          `Venta ML #${orden.id}`
        ]);

          // — Decrementar stock interno en nuestra DB —————————————
            try {
                await db.run(
                        'UPDATE productos SET stock_base = MAX(0, stock_base - ?) WHERE sku = ?',
                              [cantidad, inventorySku]
                                  );
      // Auto-detectar pack NX BASE (ej: "2X 07342" -> 2 unidades de "07342")
      const _pm = inventorySku?.match(/^([0-9]+)[Xx]\s+(.+)$/);
      if (_pm) {
        const _pQty=parseInt(_pm[1]), _pBase=_pm[2].trim();
        const _bOk=await db.get('SELECT sku FROM productos WHERE sku=?',[_pBase]);
        if (_bOk) await db.run('INSERT OR IGNORE INTO pack_componentes (pack_sku,componente_sku,cantidad) VALUES (?,?,?)',[inventorySku,_pBase,_pQty]);
      }
                                            // Si es pack: decrementar también los componentes
                                          const componentes = await db.all(
                                                'SELECT componente_sku, cantidad FROM pack_componentes WHERE pack_sku = ?',
                                                      [inventorySku]
                                                          );
                                                              for (const comp of componentes) {
                                                                    await db.run(
                                                                            'UPDATE productos SET stock_base = MAX(0, stock_base - ?) WHERE sku = ?',
                                                                                    [comp.cantidad * cantidad, comp.componente_sku]
                                                                                          );
                                                                                              }
                                                                                                } catch(stockErr) { console.error('Error decrementando stock:', stockErr.message); }
      }
    }

    if (orden.buyer) {
      await db.run(`
        INSERT OR IGNORE INTO compradores
        (ml_user_id, nickname, email, nombre)
        VALUES (?,?,?,?)
      `, [orden.buyer.id, orden.buyer.nickname, orden.buyer.email || '', orden.buyer.first_name || '']);
    }

    await db.run('INSERT OR REPLACE INTO configuracion VALUES (?,?)',
      ['ml_ultima_sync', new Date().toISOString()]);

    console.log(`✅ Orden ML #${orderId} procesada`);
  } catch (err) {
    console.error(`Error procesando orden ${orderId}:`, err.message);
  }
}

// ─── LIMPIAR SKUs INCORRECTOS (MLC como SKU) ──────────────────────────────
// Detecta y corrige productos cuyo SKU quedó guardado como "MLC..." por error.
// Mueve el valor al campo ml_item_id (si no estaba) y deja sku en NULL.
router.post('/limpiar-skus-mlc', async (req, res) => {
  try {
    const db = await getDB();

    // Buscar productos con SKU que empieza con "MLC"
    const incorrectos = await db.all(`
      SELECT id, sku, nombre, ml_item_id
      FROM productos
      WHERE activo = 1 AND sku LIKE 'MLC%'
    `);

    if (!incorrectos.length) {
      return res.json({ ok: true, mensaje: 'No hay SKUs incorrectos con formato MLC', corregidos: 0 });
    }

    let corregidos = 0;
    const detalle  = [];

    for (const prod of incorrectos) {
      // Si ml_item_id ya tiene el valor correcto o está vacío, moverlo
      const mlItemIdCorrecto = prod.ml_item_id || prod.sku;

      await db.run(`
        UPDATE productos SET
          sku        = NULL,
          ml_item_id = ?,
          updated_at = datetime('now','localtime')
        WHERE id = ?
      `, [mlItemIdCorrecto, prod.id]);

      corregidos++;
      detalle.push({
        id:          prod.id,
        nombre:      prod.nombre?.substring(0, 35),
        sku_antes:   prod.sku,
        ml_item_id:  mlItemIdCorrecto
      });
    }

    console.log(`🧹 SKUs MLC corregidos: ${corregidos}`);
    res.json({
      ok: true,
      total: incorrectos.length,
      corregidos,
      detalle,
      message: `${corregidos} productos corregidos — SKU limpiado, ml_item_id preservado`
    });

  } catch (err) {
    console.error('Error limpiando SKUs MLC:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── RESET SKU_BASE INCORRECTO ────────────────────────────────────────────
// La migración antigua puso sku_base = sku para TODOS los productos.
// Esto limpia el sku_base y lo recalcula correctamente sin reiniciar el servidor.
router.post('/reset-sku-base', async (req, res) => {
  try {
    const db = await getDB();
    const antes = await db.get('SELECT COUNT(*) as c FROM productos WHERE sku_base IS NOT NULL');

    // 1. Resetear sku_base para productos donde sku NO tiene " - " y sku_base = sku (incorrecto)
    const r1 = await db.run(`
      UPDATE productos
      SET sku_base = NULL
      WHERE sku IS NOT NULL AND sku NOT LIKE '% - %' AND sku_base = sku
    `);

    // 2. Asegurar sku_base correcto para productos CON " - " en sku
    const r2 = await db.run(`
      UPDATE productos
      SET sku_base = TRIM(SUBSTR(sku, 1, INSTR(sku, ' - ') - 1))
      WHERE sku LIKE '% - %'
    `);

    // 3. Desvincular huérfanos (sin sku) cuyo sku_base no corresponde a ningún grupo real de variantes
    const r3 = await db.run(`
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

    const despues = await db.get('SELECT COUNT(*) as c FROM productos WHERE sku_base IS NOT NULL');
    const visibles = await db.get(`
      SELECT COUNT(*) as c FROM productos WHERE activo=1 AND (
        sku_base IS NULL OR
        id = (SELECT MIN(id) FROM productos p2 WHERE p2.sku_base = productos.sku_base AND p2.activo=1)
      )
    `);

    console.log(`🔧 Reset sku_base: ${r1.changes} solos limpiados, ${r2.changes} variantes corregidas, ${r3.changes} huérfanos desvinculados`);
    res.json({
      ok: true,
      antes: antes.c,
      despues: despues.c,
      solos_limpiados: r1.changes,
      variantes_corregidas: r2.changes,
      huerfanos_desvinculados: r3.changes,
      visibles_ahora: visibles.c,
      message: `sku_base recalculado. Ahora ${visibles.c} productos visibles.`
    });
  } catch (err) {
    console.error('Error reseteando sku_base:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── BUSCAR Y VINCULAR PRODUCTOS POR SKU ──────────────────────────────────
// Para cada producto con SKU en la DB, busca en ML la publicación correspondiente
// usando seller_sku, vincula el ml_item_id y opcionalmente sincroniza comisiones.
router.post('/sync/por-sku', async (req, res) => {
  try {
    const db = await getDB();
    const tokens = await ml.getTokens();
    if (!tokens.conectado) return res.status(401).json({ ok: false, error: 'No conectado a ML' });

    // Traer productos con SKU pero que pueden o no tener ml_item_id
    const productos = await db.all(`
      SELECT id, sku, nombre, ml_item_id, precio_venta
      FROM productos
      WHERE activo = 1 AND sku IS NOT NULL AND sku != ''
      ORDER BY nombre
    `);

    if (!productos.length) {
      return res.json({ ok: true, mensaje: 'No hay productos con SKU registrado', encontrados: 0 });
    }

    let vinculados   = 0;  // SKU encontrado en ML y ml_item_id actualizado
    let yaVinculados = 0;  // Ya tenían ml_item_id correcto
    let noEncontrados = 0; // SKU no encontrado en ML
    let errores      = 0;
    const detalle    = [];

    for (const prod of productos) {
      try {
        // Buscar en ML por seller_sku
        const resultado = await ml.mlGet(
          `/users/${tokens.userId}/items/search`,
          { seller_sku: prod.sku, limit: 5 }
        );

        const ids = resultado.results || [];

        if (ids.length === 0) {
          noEncontrados++;
          detalle.push({ sku: prod.sku, nombre: prod.nombre?.substring(0, 35), estado: '❌ No encontrado en ML' });
          continue;
        }

        // Tomar el primer resultado (o el que ya coincide con ml_item_id guardado)
        const mlItemId = ids.find(id => id === prod.ml_item_id) || ids[0];

        if (prod.ml_item_id === mlItemId) {
          yaVinculados++;
          detalle.push({ sku: prod.sku, ml_item_id: mlItemId, nombre: prod.nombre?.substring(0, 35), estado: '✅ Ya vinculado' });
          continue;
        }

        // Obtener datos básicos del item encontrado
        const itemData = await ml.mlGet(`/items/${mlItemId}?attributes=id,title,price,available_quantity,listing_type_id,permalink`);

        // Actualizar ml_item_id y datos básicos en la DB
        await db.run(`
          UPDATE productos SET
            ml_item_id   = ?,
            ml_permalink = ?,
            precio_venta = CASE WHEN ? > 0 THEN ? ELSE precio_venta END,
            updated_at   = datetime('now','localtime')
          WHERE id = ?
        `, [
          mlItemId,
          itemData.permalink || '',
          itemData.price || 0, itemData.price || 0,
          prod.id
        ]);

        vinculados++;
        detalle.push({
          sku:        prod.sku,
          ml_item_id: mlItemId,
          nombre:     itemData.title?.substring(0, 35) || prod.nombre?.substring(0, 35),
          precio:     itemData.price,
          estado:     '🔗 Vinculado'
        });

        // Pausa para no saturar ML API
        await new Promise(r => setTimeout(r, 250));

      } catch (e) {
        errores++;
        console.error(`Error buscando SKU ${prod.sku}:`, e.message);
        detalle.push({ sku: prod.sku, error: e.message, estado: '⚠️ Error' });
      }
    }

    console.log(`✅ Sync por SKU: ${vinculados} vinculados, ${yaVinculados} ya OK, ${noEncontrados} no encontrados, ${errores} errores`);
    res.json({
      ok: true,
      total:         productos.length,
      vinculados,
      ya_vinculados: yaVinculados,
      no_encontrados: noEncontrados,
      errores,
      detalle,
      message: `${vinculados} productos vinculados por SKU. ${noEncontrados} no encontrados en ML.`
    });

  } catch (err) {
    console.error('Error sync por SKU:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── SINCRONIZAR COMISIONES REALES DESDE ML API ───────────────────────────
// Estrategia correcta para ML Chile:
// 1. Obtiene listing_type_id + category_id + price de cada item vía /items/{id}
// 2. Obtiene la raíz de la categoría vía /categories/{id}
// 3. Aplica la tabla COMISIONES_POR_RAIZ para calcular el % real
// (El endpoint /items/{id}/fees no existe en ML Chile — retorna 404)
router.post('/sync/comisiones', async (req, res) => {
  try {
    const db = await getDB();

    // Traer solo productos con publicación en ML (uno por ml_item_id para no duplicar consultas)
    const productos = await db.all(`
      SELECT id, sku, nombre, ml_item_id, precio_venta, tipo_publicacion, categoria
      FROM productos
      WHERE activo = 1 AND ml_item_id IS NOT NULL AND ml_item_id != ''
      GROUP BY ml_item_id
    `);

    if (!productos.length) {
      return res.json({ ok: true, mensaje: 'No hay productos con ml_item_id registrado', actualizados: 0 });
    }

    let actualizados = 0;
    let errores      = 0;
    const detalle    = [];

    // Cache de comisiones por category_id para no repetir llamadas
    const catComisionCache = {};

    for (const prod of productos) {
      try {
        // ── Paso 1: obtener datos frescos del item desde ML ───────────────────
        const itemData = await ml.mlGet(
          `/items/${prod.ml_item_id}?attributes=id,listing_type_id,price,category_id,available_quantity`
        );

        const listingType = itemData.listing_type_id || 'gold_special';
        const precio      = itemData.price || prod.precio_venta || 0;
        const categoryId  = itemData.category_id || prod.categoria || null;
        const stockML     = itemData.available_quantity;

        const esPremium  = ['gold_pro', 'gold_premium'].includes(listingType);
        const esGratuita = ['free', 'bronze'].includes(listingType);

        // ── Paso 2: obtener comisión según categoría ──────────────────────────
        let comisiones = COMISION_DEFAULT;

        if (categoryId) {
          if (catComisionCache[categoryId]) {
            comisiones = catComisionCache[categoryId];
          } else {
            try {
              const cat = await ml.mlGet(`/categories/${categoryId}`);
              const raiz = (cat.path_from_root?.[0]?.name || '').trim();
              comisiones = COMISIONES_POR_RAIZ[raiz] || COMISION_DEFAULT;
              catComisionCache[categoryId] = comisiones;
              console.log(`📂 Categoría "${raiz}" (${categoryId}) → ${JSON.stringify(comisiones)}`);
            } catch (catErr) {
              console.log(`⚠️ No se pudo obtener categoría ${categoryId}:`, catErr.message);
            }
          }
        }

        const comisionPct = esGratuita ? 0 : (esPremium ? comisiones.premium : comisiones.clasica);
        const costoFijo   = calcularCostoFijo(precio, comisionPct);
        const tipoPub     = tipoPublicacionLegible(listingType);

        // ── Paso 3: actualizar TODOS los productos con ese ml_item_id ─────────
        const updates = [`
          UPDATE productos SET
            comision_pct     = ?,
            costo_fijo_ml    = ?,
            tipo_publicacion = ?,
            precio_venta     = CASE WHEN ? > 0 THEN ? ELSE precio_venta END,
            updated_at       = datetime('now','localtime')
          WHERE ml_item_id = ? AND activo = 1
        `];

        await db.run(updates[0], [
          comisionPct, costoFijo, tipoPub,
          precio, precio,
          prod.ml_item_id
        ]);

        // También actualizar stock si lo obtuvimos de ML
        if (stockML !== undefined && stockML !== null) {
          await db.run(
            `UPDATE productos SET stock_base = ? WHERE ml_item_id = ? AND activo = 1`,
            [stockML, prod.ml_item_id]
          );
        }

        actualizados++;
        detalle.push({
          ml_item_id:   prod.ml_item_id,
          sku:          prod.sku,
          nombre:       prod.nombre?.substring(0, 35),
          listing_type: listingType,
          comision_pct: `${(comisionPct * 100).toFixed(1)}%`,
          costo_fijo:   costoFijo,
          precio,
          ok: true
        });
        console.log(`✅ Comisión: ${prod.ml_item_id} → ${(comisionPct*100).toFixed(1)}% (${tipoPub}) | precio: $${precio}`);

        // Pausa entre llamadas para no saturar la API de ML
        await new Promise(r => setTimeout(r, 300));

      } catch (e) {
        errores++;
        console.error(`Error comisión ${prod.ml_item_id}:`, e.message);
        detalle.push({ ml_item_id: prod.ml_item_id, sku: prod.sku, error: e.message, ok: false });
      }
    }

    console.log(`✅ Sync comisiones: ${actualizados} actualizados, ${errores} errores`);
    res.json({
      ok: true,
      total:       productos.length,
      actualizados,
      errores,
      detalle,
      message: `${actualizados} comisiones actualizadas correctamente`
    });

  } catch (err) {
    console.error('Error sync comisiones:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── BUSCAR Y ASIGNAR SKUs FALTANTES DESDE ML ─────────────────────────────
// Para productos sin SKU que tienen ml_item_id, consulta el item en ML
// para intentar obtener seller_sku desde item o sus variantes.
// También actualiza stock directo desde ML.
router.post('/sync/skus-faltantes', async (req, res) => {
  try {
    const db = await getDB();
    const tokens = await ml.getTokens();
    if (!tokens.conectado) return res.status(401).json({ ok: false, error: 'No conectado a ML' });

    // Productos sin SKU pero con ml_item_id
    const sinSku = await db.all(`
      SELECT id, nombre, ml_item_id
      FROM productos
      WHERE activo = 1 AND (sku IS NULL OR sku = '') AND ml_item_id IS NOT NULL
      ORDER BY nombre
    `);

    if (!sinSku.length) {
      return res.json({ ok: true, message: 'No hay productos sin SKU con ml_item_id', asignados: 0 });
    }

    let asignados = 0;
    let sinSkuEnML = 0;
    const detalle = [];

    // Procesar por ml_item_id único
    const porItemId = new Map();
    sinSku.forEach(p => {
      if (!porItemId.has(p.ml_item_id)) porItemId.set(p.ml_item_id, []);
      porItemId.get(p.ml_item_id).push(p);
    });

    for (const [mlItemId, prods] of porItemId) {
      try {
        // Obtener datos completos del item (incluyendo variantes)
        const item = await ml.mlGet(
          `/items/${mlItemId}?attributes=id,seller_sku,seller_custom_field,variations,available_quantity,title,attributes`
        );

        const variations = item.variations || [];

        // Intentar obtener SKU del item
        let skuEncontrado = item.seller_sku || item.seller_custom_field || null;
        
        // Fallback: buscar SELLER_SKU en el array de attributes del item
        if (!skuEncontrado && Array.isArray(item.attributes)) {
          const skuAttr = item.attributes.find(a => a.id === 'SELLER_SKU');
          if (skuAttr && skuAttr.value_name) {
            skuEncontrado = skuAttr.value_name;
            console.log(`  SKU encontrado en attributes: ${skuAttr.value_name}`);
          }
        }
        // Fix3: catalogo MLC (sin SKU) -> buscar via attributes API
        if (!skuEncontrado) {
          try {
            const _attrs = await ml.mlGet(`/items/${mlItemId}`).then(r => r.attributes || []);
            if (Array.isArray(_attrs)) {
              const _skuAttr = _attrs.find(a => a.id === 'SELLER_SKU');
              if (_skuAttr && _skuAttr.values && _skuAttr.values[0]) {
                skuEncontrado = _skuAttr.values[0].name || _skuAttr.values[0].id || null;
              }
            }
          } catch(_e) {}
        }


        // Si no hay SKU a nivel item, buscar en variantes
        if (!skuEncontrado && variations.length > 0) {
          const skusVariantes = [...new Set(
            variations.map(v => v.seller_custom_field).filter(Boolean)
          )];
          if (skusVariantes.length === 1) {
            skuEncontrado = skusVariantes[0]; // Todos tienen el mismo SKU
          } else if (skusVariantes.length > 1) {
            // Variantes con SKUs distintos — asignar cada uno a su producto
            for (const v of variations) {
              const vSku = v.seller_custom_field;
              if (!vSku) continue;
              const sku_base = extraerSkuBase(vSku);
              // Buscar el producto que corresponde a esta variante
              const prodMatch = prods.find(p => p.id === v.seller_custom_field) || prods[0];
              if (prodMatch) {
                const skuExiste = await db.get('SELECT id FROM productos WHERE sku=? AND id!=?', [vSku, prodMatch.id]);
                if (!skuExiste) {
                  await db.run(
                    `UPDATE productos SET sku=?, sku_base=?, updated_at=datetime('now','localtime') WHERE id=?`,
                    [vSku, sku_base, prodMatch.id]
                  );
                  asignados++;
                }
              }
            }
            detalle.push({ ml_item_id: mlItemId, resultado: `${skusVariantes.length} variantes con SKU distinto procesadas` });
            await new Promise(r => setTimeout(r, 300));
            continue;
          }
        }

        // Fix4: Registrar TODOS los items en ml_publicaciones
        const _packPatSyn = skuEncontrado?.match(/^([0-9]+)[Xx]\s+(.+)$/);
        await db.run(
          `INSERT INTO ml_publicaciones (ml_item_id,sku,titulo,precio,es_pack,pack_cantidad,sin_sku_ml) VALUES (?,?,?,?,?,?,?) ON CONFLICT(ml_item_id) DO UPDATE SET sku=excluded.sku,titulo=excluded.titulo,precio=excluded.precio,es_pack=excluded.es_pack,pack_cantidad=excluded.pack_cantidad,sin_sku_ml=excluded.sin_sku_ml,updated_at=datetime('now','localtime')`,
          [mlItemId, skuEncontrado||null, item.title, item.price||0, _packPatSyn?1:0, _packPatSyn?parseInt(_packPatSyn[1]):1, skuEncontrado?0:1]
        );
        if (skuEncontrado) {
          const sku_base = extraerSkuBase(skuEncontrado);
          for (const prod of prods) {
            const skuExiste = await db.get('SELECT id FROM productos WHERE sku=? AND id!=?', [skuEncontrado, prod.id]);
            if (!skuExiste) {
              await db.run(
                `UPDATE productos SET sku=?, sku_base=?, updated_at=datetime('now','localtime') WHERE id=?`,
                [skuEncontrado, sku_base, prod.id]
              );
              asignados++;
              detalle.push({ ml_item_id: mlItemId, sku: skuEncontrado, nombre: prod.nombre?.substring(0,35), ok: true });
              console.log(`🏷️ SKU asignado: ${mlItemId} → "${skuEncontrado}"`);
            }
          }
        } else {
          sinSkuEnML++;
          detalle.push({ ml_item_id: mlItemId, nombre: item.title?.substring(0,35), resultado: 'Sin seller_sku en ML', ok: false });
          console.log(`⚠️ Sin seller_sku en ML para: ${mlItemId} (${item.title?.substring(0,35)})`);
        }

        await new Promise(r => setTimeout(r, 300));
      } catch (e) {
        console.error(`Error buscando SKU para ${mlItemId}:`, e.message);
        detalle.push({ ml_item_id: mlItemId, error: e.message, ok: false });
      }
    }

    res.json({
      ok: true,
      total: porItemId.size,
      asignados,
      sin_sku_en_ml: sinSkuEnML,
      detalle,
      message: `${asignados} SKUs asignados desde ML. ${sinSkuEnML} items sin seller_sku en ML (hay que asignarlos manualmente).`
    });

  } catch (err) {
    console.error('Error sync skus-faltantes:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── SINCRONIZACIÓN MANUAL DE ÓRDENES ─────────────────────────────────────
router.post('/sync/ordenes', async (req, res) => {
  try {
    const dias = parseInt(req.body.dias) || 7;
    const ordenes = await ml.getOrdenesRecientes(dias);
    const db = await getDB();

    let procesadas = 0;
    let errores = 0;

    for (const orden of ordenes) {
      try {
        await procesarOrden(orden.id, db);
        procesadas++;
      } catch (e) {
        errores++;
        console.error(`Error orden ${orden.id}:`, e.message);
      }
    }

    res.json({ ok: true, total: ordenes.length, procesadas, errores });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── SINCRONIZAR PUBLICACIONES ─────────────────────────────────────────────
router.post('/sync/publicaciones', async (req, res) => {
  try {
    const items = await ml.getMisPublicaciones();
    const db = await getDB();
    let nuevos = 0;
    let actualizados = 0;

    // ── Paso 1: construir mapa de comisiones por category_id ──────────────
    // Consultamos ML una sola vez por categoría única para saber su raíz
    const catIds = [...new Set(items.map(i => i.category_id).filter(Boolean))];
    const catComisionMap = {}; // { category_id: { clasica, premium } }
    const catRaizMap     = {}; // { category_id: string } — para logging

    for (const catId of catIds) {
      try {
        const cat = await ml.mlGet(`/categories/${catId}`);
        const raiz = (cat.path_from_root?.[0]?.name || '').trim();
        catRaizMap[catId]     = raiz;
        catComisionMap[catId] = COMISIONES_POR_RAIZ[raiz] || COMISION_DEFAULT;
      } catch (e) {
        catRaizMap[catId]     = '';
        catComisionMap[catId] = COMISION_DEFAULT;
      }
    }
    console.log(`📂 Comisiones cargadas para ${Object.keys(catComisionMap).length} categorías`);

    // ── Paso 2: procesar cada publicación ─────────────────────────────────
    // MEJORADO: maneja items con múltiples variantes (distintos SKUs por color/talla)
    for (const item of items) {
          try {
      if (!item.title) {
        console.log('⚠️ Item sin título ignorado:', item.id);
        continue;
      }

      // Info de catálogo ML
      const catalogProductId = item.catalog_product_id || null;
      const esCatalogo       = item.catalog_listing ? 1 : 0;

      // Tipo de publicación y comisión
      const listingType     = item.listing_type_id || 'gold_special';
      const esPremium       = ['gold_pro', 'gold_premium'].includes(listingType);
      const esGratuita      = ['free', 'bronze'].includes(listingType);
      const tipoPublicacion = tipoPublicacionLegible(listingType);
      const comisiones      = catComisionMap[item.category_id] || COMISION_DEFAULT;
      const comisionPct     = esGratuita ? 0 : (esPremium ? comisiones.premium : comisiones.clasica);
      const precioVenta     = item.price || 0;
      const costoFijo       = calcularCostoFijo(precioVenta, comisionPct);

      // Imagen segura
      const imagen = item.pictures?.[0]?.secure_url ||
                     (item.thumbnail ? item.thumbnail.replace('http://', 'https://') : null);

      // ── Determinar variantes a crear ──────────────────────────────────────
      // Cada entrada de variantEntries se convertirá en un producto en la DB
      const variations = item.variations || [];
      const variantEntries = []; // { sku, sku_base, stock, variation_id, attr_name }

      if (variations.length > 1) {
        // Agrupar variantes por SKU único
        const skuGroups = new Map();
        for (const v of variations) {
          const vSku = v.seller_custom_field || null;
          const key = vSku || '__no_sku__';
          if (!skuGroups.has(key)) {
            skuGroups.set(key, { stock: 0, variation_id: String(v.id || ''), attrs: [] });
          }
          const g = skuGroups.get(key);
          g.stock += v.available_quantity || 0;
          if (v.attribute_combinations?.length) {
            g.attrs.push(v.attribute_combinations.map(a => a.value_name).join(' '));
          }
        }

        const uniqueSkus = [...skuGroups.keys()].filter(k => k !== '__no_sku__');

        if (uniqueSkus.length > 1) {
          // MULTI-VARIANTE: crear un producto por cada SKU distinto
          for (const [key, data] of skuGroups) {
            if (key === '__no_sku__') continue;
            variantEntries.push({
              sku: key,
              sku_base: extraerSkuBase(key),
              stock: data.stock,
              variation_id: data.variation_id,
              attr_name: data.attrs[0] || ''
            });
          }
          console.log(`📦 Item ${item.id} tiene ${variantEntries.length} variantes con SKU distinto`);
        } else if (uniqueSkus.length === 1) {
          // Todas las variantes comparten el mismo SKU → un solo producto
          const sku = uniqueSkus[0];
          const totalStock = [...skuGroups.values()].reduce((s, g) => s + g.stock, 0);
          variantEntries.push({
            sku, sku_base: extraerSkuBase(sku),
            stock: totalStock, variation_id: null, attr_name: ''
          });
        } else {
            // Variantes sin SKU - intentar fallback con SELLER_SKU del item
            let _fallbackSku = item.seller_sku || item.seller_custom_field || null;
            if (!_fallbackSku && Array.isArray(item.attributes)) {
              const _attr = item.attributes.find(a => a.id === 'SELLER_SKU');
              if (_attr && _attr.value_name) _fallbackSku = _attr.value_name;
            }
            const totalStock = [...skuGroups.values()].reduce((s, g) => s + g.stock, 0);

            variantEntries.push({
              sku: _fallbackSku || null, sku_base: _fallbackSku ? extraerSkuBase(_fallbackSku) : null,
              stock: totalStock, variation_id: null, attr_name: ''
            });
        }
      }

      // Si no hay variant entries (item sin variaciones), usar datos a nivel de item
      if (variantEntries.length === 0) {
        let seller_sku = item.seller_sku
                        || item.seller_custom_field
                        || (variations.length === 1 ? variations[0].seller_custom_field : null);
        // Fallback: buscar SELLER_SKU en el array de attributes
        if (!seller_sku && Array.isArray(item.attributes)) {
          const _skuAttr = item.attributes.find(a => a.id === 'SELLER_SKU');
          if (_skuAttr && _skuAttr.value_name) {
            seller_sku = _skuAttr.value_name;
          }
        }
        seller_sku = seller_sku
                        || null;
        variantEntries.push({
          sku: seller_sku,
          sku_base: extraerSkuBase(seller_sku),
          stock: item.available_quantity || 0,
          variation_id: variations.length === 1 ? String(variations[0].id || '') : null,
          attr_name: ''
        });
      }

      // ── Crear/actualizar producto para cada variant entry ─────────────────
      for (const ve of variantEntries) {
        // Buscar producto existente (de más específico a menos específico)
        let existe = null;

        // 1. Por ml_item_id + ml_variation_id (más preciso para multi-variante)
        if (ve.variation_id) {
          existe = await db.get(
            'SELECT id FROM productos WHERE ml_item_id=? AND ml_variation_id=?',
            [item.id, ve.variation_id]
          );
        }

        // 2. Por ml_item_id + sku
        if (!existe && ve.sku) {
          existe = await db.get(
            'SELECT id FROM productos WHERE ml_item_id=? AND sku=?',
            [item.id, ve.sku]
          );
        }

        // 3. Por ml_item_id solo (items sin variantes o primera sync)
        if (!existe && variantEntries.length === 1) {
          existe = await db.get(
            'SELECT id FROM productos WHERE ml_item_id=?',
            [item.id]
          );
        }

        // 4. Por SKU directo
        if (!existe && ve.sku) {
          existe = await db.get(
            'SELECT id FROM productos WHERE sku=? AND activo=1',
            [ve.sku]
          );
        }

        // 5. Por catalog_product_id
        if (!existe && catalogProductId) {
          existe = await db.get(
            'SELECT id FROM productos WHERE catalog_product_id=? AND activo=1',
            [catalogProductId]
          );
        }

        if (!existe) {
          await db.run(`
            INSERT INTO productos
            (sku, sku_base, nombre, categoria, precio_venta, precio_original, en_promocion, stock_base,
             ml_item_id, ml_variation_id, ml_permalink, ml_imagen, tipo_publicacion, comision_pct, costo_fijo_ml,
             catalog_product_id, es_catalogo, activo)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)
          `, [
            ve.sku, ve.sku_base, item.title, item.category_id || '', precioVenta, precioVenta, 0,
            ve.stock, item.id, ve.variation_id || null,
            item.permalink || '', imagen,
            tipoPublicacion, comisionPct, costoFijo,
            catalogProductId, esCatalogo
          ]);
          nuevos++;
          if (ve.sku) console.log(`🆕 Nuevo: ${item.id} SKU="${ve.sku}" (base: "${ve.sku_base}")`);
        } else {
          await db.run(`
            UPDATE productos SET
              ml_imagen        = ?,
              precio_venta     = ?,
              stock_base       = ?,
              ml_permalink     = ?,
              ml_item_id       = ?,
              ml_variation_id  = CASE WHEN ? IS NOT NULL THEN ? ELSE ml_variation_id END,
              nombre           = CASE WHEN ? = 0 THEN ? ELSE nombre END,
              tipo_publicacion = ?,
              comision_pct     = ?,
              costo_fijo_ml    = ?,
              sku              = CASE WHEN ? IS NOT NULL THEN ? ELSE sku END,
              sku_base         = ?,
              catalog_product_id = CASE WHEN ? IS NOT NULL THEN ? ELSE catalog_product_id END,
              es_catalogo      = CASE WHEN ? = 1 THEN 1 ELSE es_catalogo END,
              updated_at       = datetime('now','localtime')
            WHERE id = ?
          `, [
            imagen, precioVenta, ve.stock,
            item.permalink || '', item.id,
            ve.variation_id, ve.variation_id,
            esCatalogo, item.title,
            tipoPublicacion, comisionPct, costoFijo,
            ve.sku, ve.sku,
            ve.sku_base,
            catalogProductId, catalogProductId,
            esCatalogo,
            existe.id
          ]);

          if (ve.sku) {
            console.log(`✅ Actualizado: ${item.id} SKU="${ve.sku}" (base: "${ve.sku_base}") | comisión: ${(comisionPct*100).toFixed(0)}%`);
          }
          actualizados++;
        }
        // Fix 4: Registrar en ml_publicaciones
        await db.run(`
          INSERT INTO ml_publicaciones (ml_item_id, sku, titulo, sin_sku_ml, updated_at)
          VALUES (?, ?, ?, ?, datetime('now','localtime'))
          ON CONFLICT(ml_item_id) DO UPDATE SET
            sku = COALESCE(excluded.sku, ml_publicaciones.sku),
            titulo = excluded.titulo,
            sin_sku_ml = CASE WHEN COALESCE(excluded.sku, ml_publicaciones.sku) IS NULL THEN 1 ELSE 0 END,
            updated_at = excluded.updated_at
        `, [item.id, ve.sku || null, item.title, ve.sku ? 0 : 1]);
      }
          } catch (itemErr) {
            console.error(`Error procesando item ${item.id}:`, itemErr.message);
            continue;
          }
    }

    // ── Paso 3: auto-vincular variantes huérfanas por similitud de título ──
    // Productos sin SKU creados por ML sync que son variantes de otro producto
    const vinculacion = await vincularVariantesHuerfanas(db);

    console.log(`✅ Sync publicaciones: ${nuevos} nuevos, ${actualizados} actualizados, ${vinculacion.vinculados} variantes vinculadas`);
    res.json({
      ok: true,
      total: items.length,
      nuevos,
      actualizados,
      variantes_vinculadas: vinculacion.vinculados,
      message: `${nuevos} nuevos, ${actualizados} actualizados, ${vinculacion.vinculados} variantes auto-vinculadas`
    });
  } catch (err) {
    console.error('Error sync publicaciones:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── VINCULAR VARIANTES HUÉRFANAS ─────────────────────────────────────────
// Endpoint manual para vincular variantes sin SKU a sus productos base.
// Útil si sync/publicaciones no logró vincularlas automáticamente.
router.post('/vincular-variantes', async (req, res) => {
  try {
    const db = await getDB();
    const resultado = await vincularVariantesHuerfanas(db);
    res.json({
      ok: true,
      ...resultado,
      message: resultado.vinculados > 0
        ? `${resultado.vinculados} de ${resultado.total} variantes huérfanas vinculadas`
        : `No se encontraron variantes para vincular (${resultado.total} huérfanas sin match)`
    });
  } catch (err) {
    console.error('Error vinculando variantes:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── OBTENER ÓRDENES ML ────────────────────────────────────────────────────
router.get('/ordenes', async (req, res) => {
  try {
    const db = await getDB();
    const { limite = 50 } = req.query;
    const ordenes = await db.all(`
      SELECT o.*,
        GROUP_CONCAT(i.nombre || ' x' || i.cantidad, ' | ') as items_resumen
      FROM ordenes_ml o
      LEFT JOIN ordenes_ml_items i ON i.order_id = o.order_id
      GROUP BY o.id
      ORDER BY o.fecha DESC, o.id DESC
      LIMIT ?
    `, [parseInt(limite)]);
    res.json({ ok: true, data: ordenes });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── OBTENER COMPRADORES ───────────────────────────────────────────────────
router.get('/compradores', async (req, res) => {
  try {
    const db = await getDB();
    const data = await db.all(`
      SELECT c.*, COUNT(o.id) as total_ordenes, SUM(o.total) as total_comprado
      FROM compradores c
      LEFT JOIN ordenes_ml o ON o.comprador_id = c.ml_user_id
      GROUP BY c.id ORDER BY total_comprado DESC
    `);
    res.json({ ok: true, data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── DESCONECTAR ───────────────────────────────────────────────────────────
router.post('/desconectar', async (req, res) => {
  try {
    const db = await getDB();
    await db.run("DELETE FROM configuracion WHERE clave LIKE 'ml_%'");
    res.json({ ok: true, message: 'Cuenta desconectada' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});


// ── VINCULACION ML ──────────────────────────────────────────────────────────

router.get('/publicaciones-lista', async (req, res) => {
  try {
    const db = await getDB();
    const rows = await db.all(`
      SELECT p.id, p.ml_item_id, p.sku, p.titulo, p.precio,
             p.es_pack, p.pack_cantidad, p.sin_sku_ml, p.updated_at,
             pr.nombre as producto_nombre, pr.stock_base as stock
      FROM ml_publicaciones p
      LEFT JOIN productos pr ON pr.sku = p.sku
      ORDER BY p.sin_sku_ml DESC, p.updated_at DESC
    `);
    res.json({ ok: true, items: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/publicaciones-sin-sku', async (req, res) => {
  try {
    const db = await getDB();
    const rows = await db.all(`
      SELECT ml_item_id, titulo, precio, updated_at
      FROM ml_publicaciones WHERE sku IS NULL
      ORDER BY updated_at DESC
    `);
    res.json({ ok: true, items: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/vincular-publicacion', async (req, res) => {
    try {
        const { ml_item_id, sku } = req.body;
        if (!ml_item_id || !sku) {
            return res.status(400).json({ ok: false, error: 'ml_item_id y sku son requeridos' });
        }
        const db = await getDB();
        const trimSku = sku.trim();
        // 1. Actualizar ml_publicaciones
        await db.run(
            `UPDATE ml_publicaciones SET sku=?, sin_sku_ml=0, updated_at=datetime('now','localtime') WHERE ml_item_id=?`,
            [trimSku, ml_item_id]
        );
        // 2. Vincular producto si existe con ese SKU
        const producto = await db.get('SELECT id FROM productos WHERE sku=?', [trimSku]);
        if (producto) {
            await db.run(
                `UPDATE productos SET ml_item_id=?, updated_at=datetime('now','localtime') WHERE sku=?`,
                [ml_item_id, trimSku]
            );
        }
        res.json({ ok: true, ml_item_id, sku: trimSku, producto_encontrado: !!producto });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/pack-componentes-lista', async (req, res) => {
  try {
    const db = await getDB();
    const rows = await db.all(`
      SELECT pc.id, pc.pack_sku, pc.componente_sku, pc.cantidad,
             p1.nombre as pack_nombre, p2.nombre as comp_nombre,
             p2.stock_base as comp_stock
      FROM pack_componentes pc
      LEFT JOIN productos p1 ON p1.sku = pc.pack_sku
      LEFT JOIN productos p2 ON p2.sku = pc.componente_sku
      ORDER BY pc.pack_sku
    `);
    res.json({ ok: true, items: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/pack-componentes-add', async (req, res) => {
  try {
    const db = await getDB();
    const { pack_sku, componente_sku, cantidad } = req.body;
    if (!pack_sku || !componente_sku || !cantidad)
      return res.status(400).json({ ok: false, error: 'pack_sku, componente_sku y cantidad requeridos' });
    await db.run(
      `INSERT INTO pack_componentes (pack_sku,componente_sku,cantidad) VALUES (?,?,?)
       ON CONFLICT(pack_sku,componente_sku) DO UPDATE SET cantidad=excluded.cantidad`,
      [pack_sku, componente_sku, parseInt(cantidad)]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.delete('/pack-componentes/:id', async (req, res) => {
  try {
    const db = await getDB();
    await db.run('DELETE FROM pack_componentes WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/resync-sin-sku', async (req, res) => {
  try {
    const db = await getDB();
    const sinSku = await db.all('SELECT ml_item_id FROM ml_publicaciones WHERE sku IS NULL LIMIT 50');
    let actualizados = 0;
    for (const row of sinSku) {
      try {
        const db = await getDB();
        const attrs = await ml.mlGet(`/items/${row.ml_item_id}`).then(r => r.attributes || []);
        if (Array.isArray(attrs)) {
          const skuAttr = attrs.find(a => a.id === 'SELLER_SKU');
          if (skuAttr && skuAttr.values && skuAttr.values[0]) {
            const skuVal = skuAttr.values[0].name || skuAttr.values[0].id;
            if (skuVal) {
              await db.run(
                `UPDATE ml_publicaciones SET sku=?,sin_sku_ml=0,updated_at=datetime('now','localtime') WHERE ml_item_id=?`,
                [skuVal, row.ml_item_id]
              );
              actualizados++;
            }
          }
        }
        await new Promise(r => setTimeout(r, 200));
      } catch (_e2) {}
    }
    res.json({ ok: true, revisados: sinSku.length, actualizados });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});




// ==================== SINCRONIZAR STOCK HACIA ML ====================
router.post('/sync-stock-ml', async (req, res) => {
    try {
        const db = await getDB();
        const tokens = await ml.getTokens();
        if (!tokens) return res.status(401).json({ ok: false, error: 'No hay tokens ML configurados' });

        const resultados = [];
        const errores = [];
        const packRegex = /^([0-9]+)[Xx]\s+(.+)$/;

        // 1. Obtener todas las publicaciones con SKU vinculado
        const publicaciones = await db.all(
            `SELECT mp.ml_item_id, mp.sku, mp.titulo
             FROM ml_publicaciones mp
             WHERE mp.sku IS NOT NULL AND mp.sku != '' AND mp.ml_item_id IS NOT NULL`
        );

        // 2. Agrupar publicaciones por SKU base
        const gruposPorSku = {};
        for (const pub of publicaciones) {
            const match = pub.sku.match(packRegex);
            let baseSku = pub.sku;
            let cantidadPack = 1;
            if (match) {
                cantidadPack = parseInt(match[1]);
                baseSku = match[2].trim();
            }
            if (!gruposPorSku[baseSku]) gruposPorSku[baseSku] = [];
            gruposPorSku[baseSku].push({ ...pub, baseSku, cantidadPack });
        }

        // 3. Para cada grupo de SKU base, redistribuir stock
        for (const [baseSku, pubs] of Object.entries(gruposPorSku)) {
            // Buscar stock_base del producto
            const producto = await db.get(
                'SELECT stock_base FROM productos WHERE sku = ?',
                [baseSku]
            );

            let stockBase = 0;
            let usaComponentes = false;

            if (producto) {
                stockBase = producto.stock_base;
            } else {
                // Intentar con pack_componentes (componentes manuales)
                // Solo aplica si hay UNA publicacion con ese SKU exacto en pack_componentes
                // Para componentes manuales, calcular stock como minimo de componentes
                const firstPub = pubs[0];
                const componentes = await db.all(
                    'SELECT componente_sku, cantidad FROM pack_componentes WHERE pack_sku = ?',
                    [firstPub.sku]
                );
                if (componentes.length > 0) {
                    usaComponentes = true;
                    let minStock = Infinity;
                    for (const comp of componentes) {
                        const compProd = await db.get(
                            'SELECT stock_base FROM productos WHERE sku = ?',
                            [comp.componente_sku]
                        );
                        if (compProd) {
                            const disponible = Math.floor(compProd.stock_base / comp.cantidad);
                            minStock = Math.min(minStock, disponible);
                        } else {
                            minStock = 0;
                            break;
                        }
                    }
                    stockBase = minStock === Infinity ? 0 : minStock;
                } else {
                    // No encontramos producto ni componentes
                    for (const pub of pubs) {
                        errores.push({
                            ml_item_id: pub.ml_item_id,
                            sku: pub.sku,
                            error: `Producto base "${baseSku}" no encontrado en DB`
                        });
                    }
                    continue;
                }
            }

            // 4. Redistribuir stock entre las publicaciones del grupo
            // Calcular unidades totales que consumirian todas las publicaciones
            // si cada una vendiera 1 unidad (en ML)
            // Ej: individual=1 unidad, pack 3X=3 unidades por venta
            const totalConsumoUnitario = pubs.reduce((sum, p) => sum + p.cantidadPack, 0);

            for (const pub of pubs) {
                try {
                    let stockDisponible;

                    if (usaComponentes) {
                        // Para componentes manuales, el stockBase ya es el minimo calculado
                        // Dividir entre publicaciones del grupo
                        stockDisponible = Math.floor(stockBase / pubs.length);
                    } else if (pubs.length === 1) {
                        // Una sola publicacion con este SKU base: stock completo / cantidadPack
                        stockDisponible = Math.floor(stockBase / pub.cantidadPack);
                    } else {
                         // REDISTRIBUCION: Multiples publicaciones comparten este SKU base
                        // Cada pub recibe floor(stockBase / totalConsumoUnitario) ventas ML
                        // Esto garantiza que si TODAS venden todo:
                        //   sum(stockDisponible * cantidadPack) <= stockBase
                        // Ej: stock=100, Pub A (1X), Pub B (3X) -> totalConsumo=4
                        //   Pub A: floor(100/4)=25 unidades ML (consume 25)
                        //   Pub B: floor(100/4)=25 packs ML (consume 75)
                        //   Total: 25+75=100 <= 100 OK
                        stockDisponible = Math.floor(stockBase / totalConsumoUnitario);
                    }

                    // Actualizar en MercadoLibre
                    await ml.actualizarStockML(pub.ml_item_id, stockDisponible);

                    resultados.push({
                        ml_item_id: pub.ml_item_id,
                        sku: pub.sku,
                        base_sku: baseSku,
                        es_pack: pub.cantidadPack > 1,
                        cantidad_pack: pub.cantidadPack,
                        stock_base_total: stockBase,
                        pubs_compartiendo_sku: pubs.length,
                        stock_enviado: stockDisponible
                    });

                    // Pequena pausa para no saturar la API de ML (rate limit)
                    await new Promise(r => setTimeout(r, 200));

                } catch (itemErr) {
                    errores.push({
                        ml_item_id: pub.ml_item_id,
                        sku: pub.sku,
                        error: itemErr.message
                    });
                }
            }
        }

        res.json({
            ok: true,
            total_publicaciones: publicaciones.length,
            grupos_sku: Object.keys(gruposPorSku).length,
            sincronizadas: resultados.length,
            errores: errores.length,
            detalle: resultados,
            errores_detalle: errores
        });

    } catch (e) {
        console.error('Error sync-stock-ml:', e.message);
        res.status(500).json({ ok: false, error: e.message });
    }
});

module.exports = { router, procesarOrden };