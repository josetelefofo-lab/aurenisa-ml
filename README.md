# AltoKeepo ML — Sistema de Gestión MercadoLibre Chile

Sistema web completo para gestión de tienda MercadoLibre con Node.js + SQLite.

## Módulos incluidos

- 📊 **Dashboard** — KPIs en tiempo real, últimas ventas, gráfico mensual
- 📦 **Inventario** — CRUD completo de productos con cálculos automáticos de IVA, margen y stock
- 💰 **Ventas** — Registro de ventas con desglose automático (comisiones ML, IVA, ganancia)
- 🔄 **Movimientos** — Control de stock: entradas, salidas, ajustes, devoluciones
- 💸 **Gastos Operacionales** — Gastos fijos y variables por mes
- 🧾 **Control IVA/SII** — IVA débito vs crédito por mes, lo que debes pagar
- 📈 **Proyección de Compras** — Qué reponer según velocidad de venta
- 🧮 **Calculadora** — Precio sugerido, margen y desglose completo
- ⚙️ **Configuración** — IVA, costos fijos ML, parámetros de proyección

## Instalación rápida (local)

```bash
git clone <tu-repo>
cd altokeepo-ml
npm install
npm start
# Abrir http://localhost:3000
```

## Deployment en EasyPanel (VPS)

### Opción A — Con Docker Compose
```bash
# En tu VPS
mkdir altokeepo-ml && cd altokeepo-ml
# Sube todos los archivos del proyecto
docker-compose up -d --build
```

### Opción B — Directo en EasyPanel
1. En EasyPanel → Crear nuevo servicio → **Node.js**
2. Conecta tu repositorio Git o sube los archivos
3. Puerto: `3000`
4. Agrega un volumen: `/app/db` → para persistir la base de datos SQLite
5. Click en Deploy

### Variables de entorno opcionales
```
PORT=3000
NODE_ENV=production
```

## Estructura del proyecto

```
altokeepo-ml/
├── server.js              # Servidor Express principal
├── package.json
├── Dockerfile
├── docker-compose.yml
├── db/
│   └── schema.js          # Inicialización SQLite
├── routes/
│   ├── productos.js       # API inventario
│   ├── ventas.js          # API ventas
│   └── api.js             # API movimientos, gastos, IVA, dashboard, proyección
└── public/
    └── index.html         # Frontend completo (SPA)
```

## Datos que calcula automáticamente

- **Costo neto** = Costo proveedor / 1.19
- **IVA crédito** = Costo proveedor - Costo neto
- **IVA débito** = Precio venta / 1.19 × 0.19
- **Comisión ML** = Precio venta × % comisión
- **Ganancia neta** = Ingreso neto - Comisión - Costo fijo ML - Costo neto + IVA crédito
- **Stock actual** = Stock base + Entradas + Devoluciones - Salidas - Vendidos

## Actualizar / Migrar

La base de datos SQLite se guarda en `./db/altokeepo.db`.
Para migrar datos del Excel, puedes importar manualmente los productos desde el módulo Inventario.
