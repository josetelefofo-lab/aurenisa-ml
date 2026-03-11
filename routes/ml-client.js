const axios = require('axios');
const { getDB } = require('../db/schema');

const ML_API = 'https://api.mercadolibre.com';
const APP_ID = process.env.ML_APP_ID || '4736578508694155';
const CLIENT_SECRET = process.env.ML_CLIENT_SECRET || 'afSqZz6LKMFxdrpX9XYNIROSkdAfMd4M';
const REDIRECT_URI = process.env.ML_REDIRECT_URI || 'https://altokeepo-ml.mgx7ml.easypanel.host/api/ml/callback';

async function guardarTokens(accessToken, refreshToken, expiresIn) {
  const db = await getDB();
  const expiraEn = new Date(Date.now() + (expiresIn - 300) * 1000).toISOString();
  await db.run('INSERT OR REPLACE INTO configuracion VALUES (?,?)', ['ml_access_token', accessToken]);
  await db.run('INSERT OR REPLACE INTO configuracion VALUES (?,?)', ['ml_refresh_token', refreshToken]);
  await db.run('INSERT OR REPLACE INTO configuracion VALUES (?,?)', ['ml_token_expira', expiraEn]);
  console.log('✅ Tokens ML guardados. Expiran:', expiraEn);
}

async function getTokens() {
  const db = await getDB();
  const rows = await db.all("SELECT clave, valor FROM configuracion WHERE clave LIKE 'ml_%'");
  const cfg = {};
  rows.forEach(r => cfg[r.clave] = r.valor);
  return {
    accessToken: cfg.ml_access_token,
    refreshToken: cfg.ml_refresh_token,
    expira: cfg.ml_token_expira,
    userId: cfg.ml_user_id,
    conectado: !!cfg.ml_access_token
  };
}

async function renovarToken() {
  const { refreshToken } = await getTokens();
  if (!refreshToken) throw new Error('No hay refresh token guardado');
  const resp = await axios.post('https://api.mercadolibre.com/oauth/token', {
    grant_type: 'refresh_token',
    client_id: APP_ID,
    client_secret: CLIENT_SECRET,
    refresh_token: refreshToken
  });
  await guardarTokens(resp.data.access_token, resp.data.refresh_token, resp.data.expires_in);
  return resp.data.access_token;
}

async function getAccessToken() {
  const tokens = await getTokens();
  if (!tokens.accessToken) throw new Error('No conectado a MercadoLibre');
  if (tokens.expira && new Date(tokens.expira) <= new Date()) {
    console.log('🔄 Token ML vencido, renovando...');
    return await renovarToken();
  }
  return tokens.accessToken;
}

async function mlGet(path, params = {}) {
  const token = await getAccessToken();
  const resp = await axios.get(`${ML_API}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    params
  });
  return resp.data;
}

async function mlPut(path, data) {
  const token = await getAccessToken();
  const resp = await axios.put(`${ML_API}${path}`, data, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  });
  return resp.data;
}

function getAuthURL() {
  return `https://auth.mercadolibre.cl/authorization?response_type=code&client_id=${APP_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}`;
}

async function intercambiarCodigo(code) {
  try {
    const resp = await axios.post('https://api.mercadolibre.com/oauth/token', {
      grant_type: 'authorization_code',
      client_id: APP_ID,
      client_secret: CLIENT_SECRET,
      code,
      redirect_uri: REDIRECT_URI
    });

    const { access_token, refresh_token, expires_in, user_id } = resp.data;
    await guardarTokens(access_token, refresh_token, expires_in);
    const db = await getDB();
    await db.run('INSERT OR REPLACE INTO configuracion VALUES (?,?)', ['ml_user_id', String(user_id)]);
    return resp.data;

  } catch (err) {
    console.error('❌ ML Error status:', err.response?.status);
    console.error('❌ ML Error data:', JSON.stringify(err.response?.data));
    throw new Error(JSON.stringify(err.response?.data) || err.message);
  }
}

async function getMiPerfil() {
  return await mlGet('/users/me');
}

async function getMisPublicaciones() {
  const { userId } = await getTokens();
  let todos = [];
  let offset = 0;
  const limit = 50;
  while (true) {
    const resp = await mlGet(`/users/${userId}/items/search`, { limit, offset });
    const ids = resp.results || [];
    if (ids.length === 0) break;
    for (let i = 0; i < ids.length; i += 20) {
      const grupo = ids.slice(i, i + 20).join(',');
      const items = await mlGet(`/items?ids=${grupo}&attributes=id,title,price,available_quantity,listing_type_id,category_id,thumbnail,pictures,seller_sku,seller_custom_field,sale_terms,attributes`);
      todos = todos.concat(items.map(item => item.body).filter(Boolean));
    }
    offset += limit;
    if (ids.length < limit) break;
    await new Promise(r => setTimeout(r, 300));
  }
  console.log(`✅ ${todos.length} publicaciones obtenidas de ML`);
  return todos;
}

async function getOrdenesRecientes(dias = 7) {
  const { userId } = await getTokens();
  const desde = new Date(Date.now() - dias * 24 * 60 * 60 * 1000).toISOString();
  const resp = await mlGet(`/orders/search`, {
    seller: userId,
    sort: 'date_desc',
    'order.date_created.from': desde,
    limit: 50
  });
  return resp.results || [];
}

async function getOrden(orderId) {
  return await mlGet(`/orders/${orderId}`);
}

async function actualizarStockML(itemId, cantidad) {
  return await mlPut(`/items/${itemId}`, { available_quantity: cantidad });
}

async function getEnvio(envioId) {
  return await mlGet(`/shipments/${envioId}`);
}

module.exports = {
  getAuthURL, intercambiarCodigo, getTokens, renovarToken,
  getMiPerfil, getMisPublicaciones, getOrdenesRecientes,
  getOrden, actualizarStockML, getEnvio, mlGet
};