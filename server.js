require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const path = require('path');
const cron = require('node-cron');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Rutas existentes
app.use('/api/productos', require('./routes/productos'));
app.use('/api/ventas', require('./routes/ventas'));
app.use('/api/compras', require('./routes/compras'));
const { router: gananciasRouter } = require('./routes/ganancias');
app.use('/api/ganancias', gananciasRouter);
app.use('/api/ia', require('./routes/ia'));
app.use('/api', require('./routes/api'));

// Rutas MercadoLibre
const { router: mlRouter } = require('./routes/ml');
app.use('/api/ml', mlRouter);

// Renovación automática de token cada 5 horas
cron.schedule('0 */5 * * *', async () => {
  try {
    const ml = require('./routes/ml-client');
    const tokens = await ml.getTokens();
    if (tokens.conectado) {
      await ml.renovarToken();
      console.log('🔄 Token ML renovado automáticamente');
    }
  } catch (err) {
    console.error('Error renovando token ML:', err.message);
  }
});

// Sincronización automática de órdenes cada 15 minutos
cron.schedule('*/15 * * * *', async () => {
  try {
    const ml = require('./routes/ml-client');
    const tokens = await ml.getTokens();
    if (!tokens.conectado) return;

    const { procesarOrden } = require('./routes/ml');
    const { getDB } = require('./db/schema');
    const db = await getDB();

    const ordenes = await ml.getOrdenesRecientes(1); // último día
    for (const orden of ordenes) {
      await procesarOrden(orden.id, db);
    }
    if (ordenes.length > 0) console.log(`🔄 Sync automático: ${ordenes.length} órdenes revisadas`);
  } catch (err) {
    // Silencioso si no está conectado
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Aurenisa ML corriendo en http://0.0.0.0:${PORT}`);
});

module.exports = app;
