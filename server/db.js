import './loadEnv.js';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SEED_BACKUP_FILE = path.join(__dirname, '..', 'prisma', 'seed-data', 'backup.json');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

let db = {};
let autoSave = true;
let dbDirty = false;

function loadDb() {
  if (fs.existsSync(DB_FILE)) {
    try {
      const content = fs.readFileSync(DB_FILE, 'utf8');
      db = JSON.parse(content);
    } catch (e) {
      console.error('[DB] Error loading db.json, creating new database', e);
      db = {};
    }
  } else if (fs.existsSync(SEED_BACKUP_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(SEED_BACKUP_FILE, 'utf8'));
      db = raw?.data && typeof raw.data === 'object' ? raw.data : raw;
      saveDb();
    } catch (e) {
      console.error('[DB] Error loading seed backup, falling back to default seed', e);
      db = {};
      seedDefaultData();
      saveDb();
    }
  } else {
    db = {};
    seedDefaultData();
    saveDb();
  }
}

function saveDb(force = false) {
  if (!autoSave && !force) {
    dbDirty = true;
    return;
  }
  try {
    const tmpFile = `${DB_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(db, null, 2), 'utf8');
    fs.renameSync(tmpFile, DB_FILE);
    dbDirty = false;
  } catch (e) {
    try {
      fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
      dbDirty = false;
    } catch (e2) {
      console.error('[DB] Error saving db.json', e2);
    }
  }
}

function getCollection(entityName) {
  if (!db[entityName]) {
    db[entityName] = [];
  }
  return db[entityName];
}

function normalizeCompanyValue(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return '';
  if (v === 'append' || v.includes('append')) return 'append';
  if (v === 'jorge' || v.includes('undertop') || v.includes('vargas')) return 'jorge';
  return v;
}

function matchQuery(item, query = {}) {
  if (!query || Object.keys(query).length === 0) return true;

  for (const [key, expected] of Object.entries(query)) {
    if (key === '$or' && Array.isArray(expected)) {
      if (!expected.some((sub) => matchQuery(item, sub))) return false;
      continue;
    }

    const val = item[key];

    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      if ('$ne' in expected) {
        if (key === 'company') {
          if (normalizeCompanyValue(val) === normalizeCompanyValue(expected['$ne'])) return false;
        } else if (val === expected['$ne']) {
          return false;
        }
      }
      if ('$in' in expected) {
        if (key === 'company') {
          const normVal = normalizeCompanyValue(val);
          if (!expected['$in'].some((e) => normalizeCompanyValue(e) === normVal)) return false;
        } else if (!expected['$in'].includes(val)) {
          return false;
        }
      }
      if ('$nin' in expected && expected['$nin'].includes(val)) return false;
      if ('$regex' in expected) {
        try {
          const rx = new RegExp(expected['$regex'], expected['$options'] || '');
          if (!rx.test(String(val ?? ''))) return false;
        } catch {
          return false;
        }
      }
      if ('$gte' in expected) {
        const v = typeof val === 'string' && val.includes('T') ? new Date(val).getTime() : Number(val);
        const exp = typeof expected['$gte'] === 'string' && expected['$gte'].includes('T') ? new Date(expected['$gte']).getTime() : Number(expected['$gte']);
        if (v < exp) return false;
      }
      if ('$lte' in expected) {
        const v = typeof val === 'string' && val.includes('T') ? new Date(val).getTime() : Number(val);
        const exp = typeof expected['$lte'] === 'string' && expected['$lte'].includes('T') ? new Date(expected['$lte']).getTime() : Number(expected['$lte']);
        if (v > exp) return false;
      }
      if ('$gt' in expected && Number(val) <= Number(expected['$gt'])) return false;
      if ('$lt' in expected && Number(val) >= Number(expected['$lt'])) return false;
    } else if (key === 'company') {
      if (normalizeCompanyValue(val) !== normalizeCompanyValue(expected)) return false;
    } else {
      if (val !== expected) return false;
    }
  }

  return true;
}

function sortItems(items, sortField = '-created_date') {
  if (!sortField) return items;
  const desc = sortField.startsWith('-');
  const field = desc ? sortField.slice(1) : sortField;

  return [...items].sort((a, b) => {
    let valA = a[field];
    let valB = b[field];

    if (valA === undefined || valA === null) return 1;
    if (valB === undefined || valB === null) return -1;

    if (typeof valA === 'string' && valA.includes('T')) {
      valA = new Date(valA).getTime();
      valB = new Date(valB).getTime();
    }

    if (valA < valB) return desc ? 1 : -1;
    if (valA > valB) return desc ? -1 : 1;
    return 0;
  });
}

export const Database = {
  setAutoSave(enabled = true) {
    autoSave = Boolean(enabled);
    if (autoSave && dbDirty) saveDb(true);
  },

  flush() {
    saveDb(true);
  },

  find(entityName, query = {}, options = {}) {
    const col = getCollection(entityName);
    let filtered = col.filter((item) => matchQuery(item, query));

    const total = filtered.length;
    const sort = options.sort || '-created_date';
    filtered = sortItems(filtered, sort);

    const skip = Number(options.skip) || 0;
    const limit = Number(options.limit) || 100;
    const pageItems = filtered.slice(skip, skip + limit);

    return {
      items: pageItems,
      total,
      has_more: skip + limit < total,
      next_cursor: skip + limit < total ? String(skip + limit) : null,
    };
  },

  forOrganization(organizationId = 'org-append', organizationName = '') {
    const ORG_SCOPED = new Set([
      'Warehouse',
      'Product',
      'InventoryMovement',
      'StockTransfer',
      'Customer',
      'Order',
      'Invoice',
      'ShippingGuide',
      'MarketplaceTemplate',
      'ProviderConfig',
      'MarketplaceConfig',
      'AuditEvent',
      'ClientMessage',
      'PrivateNote',
      'ProductChannelAttribute',
      'AttributeTemplate',
      'StoreConfig',
    ]);

    const isScoped = (entityName) => ORG_SCOPED.has(entityName);
    const belongsToOrg = (entityName, item) => {
      if (!item) return false;
      if (!isScoped(entityName)) return true;
      if (entityName === 'MarketplaceTemplate' && item.is_preset) return true;
      return (item.organizationId || 'org-append') === organizationId;
    };

    const scopeQuery = (entityName, query = {}) => {
      const clean = { ...(query || {}) };
      if (!isScoped(entityName)) return clean;
      // Al operar bajo relación directa organizationId, retiramos filtros manuales dispersos por company string
      if ('company' in clean && !clean._keepCompanyFilter) {
        delete clean.company;
      }
      if ('company_id' in clean && !clean._keepCompanyFilter) {
        delete clean.company_id;
      }
      return clean;
    };

    const stampData = (entityName, data = {}) => {
      if (!isScoped(entityName)) return { ...data };
      const out = { ...data, organizationId };
      if (organizationName && !out.company) {
        out.company = organizationName;
      }
      return out;
    };

    return {
      organizationId,
      find(entityName, query = {}, options = {}) {
        const col = getCollection(entityName);
        const cleanQuery = scopeQuery(entityName, query);
        let filtered = col.filter((item) => {
          if (!belongsToOrg(entityName, item)) return false;
          return matchQuery(item, cleanQuery);
        });

        const total = filtered.length;
        const sort = options.sort || '-created_date';
        filtered = sortItems(filtered, sort);

        const skip = Number(options.skip) || 0;
        const limit = Number(options.limit) || 100;
        const pageItems = filtered.slice(skip, skip + limit);

        return {
          items: pageItems,
          total,
          has_more: skip + limit < total,
          next_cursor: skip + limit < total ? String(skip + limit) : null,
        };
      },

      get(entityName, id) {
        const item = Database.get(entityName, id);
        return belongsToOrg(entityName, item) ? item : null;
      },

      create(entityName, data = {}) {
        return Database.create(entityName, stampData(entityName, data));
      },

      update(entityName, id, patch = {}) {
        const existing = Database.get(entityName, id);
        if (existing && !belongsToOrg(entityName, existing)) {
          return null;
        }
        return Database.update(entityName, id, stampData(entityName, patch));
      },

      delete(entityName, id) {
        const existing = Database.get(entityName, id);
        if (existing && !belongsToOrg(entityName, existing)) {
          return null;
        }
        return Database.delete(entityName, id);
      },

      bulkCreate(entityName, items = []) {
        return items.map((item) => Database.create(entityName, stampData(entityName, item)));
      },

      bulkUpdate(entityName, items = []) {
        return items.map((item) => {
          if (!item?.id) return item;
          const existing = Database.get(entityName, item.id);
          if (existing && !belongsToOrg(entityName, existing)) return null;
          return Database.update(entityName, item.id, stampData(entityName, item));
        });
      },

      upsert(entityName, items = [], keyField = 'internal_id') {
        const col = getCollection(entityName);
        let created = 0;
        let updated = 0;
        const saved = [];
        const now = new Date().toISOString();

        for (const raw of items) {
          if (!raw || typeof raw !== 'object') continue;
          const incoming = stampData(entityName, raw);
          const keyVal = incoming[keyField];
          const index = keyVal
            ? col.findIndex((item) => belongsToOrg(entityName, item) && item[keyField] === keyVal)
            : incoming.id
              ? col.findIndex((item) => belongsToOrg(entityName, item) && item.id === incoming.id)
              : -1;

          if (index >= 0) {
            const merged = { ...col[index], ...incoming, updated_date: now };
            col[index] = merged;
            saved.push(merged);
            updated += 1;
          } else {
            const createdItem = {
              id: incoming.id || crypto.randomUUID(),
              ...incoming,
              created_date: incoming.created_date || now,
              updated_date: now,
            };
            col.unshift(createdItem);
            saved.push(createdItem);
            created += 1;
          }
        }
        saveDb();
        return { created, updated, items: saved };
      },

      count(entityName, query = {}) {
        const col = getCollection(entityName);
        const cleanQuery = scopeQuery(entityName, query);
        return col.filter((item) => belongsToOrg(entityName, item) && matchQuery(item, cleanQuery)).length;
      },

      aggregate(entityName, config = {}) {
        const { query = {}, groupBy, sum } = config;
        const cleanQuery = scopeQuery(entityName, query);
        const col = getCollection(entityName);
        const filtered = col.filter((item) => belongsToOrg(entityName, item) && matchQuery(item, cleanQuery));
        const sumFields = Array.isArray(sum) ? sum : sum ? [sum] : [];
        if (!groupBy) {
          const result = { count: filtered.length };
          sumFields.forEach((field) => {
            result[`sum_${field}`] = filtered.reduce((acc, curr) => acc + (Number(curr[field]) || 0), 0);
          });
          return { rows: [result] };
        }
        const groups = new Map();
        filtered.forEach((item) => {
          const key = item[groupBy] || 'sin_dato';
          if (!groups.has(key)) {
            const init = { [groupBy]: key, count: 0 };
            sumFields.forEach((f) => { init[`sum_${f}`] = 0; });
            groups.set(key, init);
          }
          const g = groups.get(key);
          g.count += 1;
          sumFields.forEach((f) => { g[`sum_${f}`] += Number(item[f]) || 0; });
        });
        return { rows: Array.from(groups.values()) };
      },
    };
  },

  get(entityName, id) {
    const col = getCollection(entityName);
    return col.find((item) => item.id === id || item._id === id) || null;
  },

  create(entityName, data = {}) {
    const col = getCollection(entityName);
    const now = new Date().toISOString();
    const item = {
      id: data.id || crypto.randomUUID(),
      ...data,
      created_date: data.created_date || now,
      updated_date: now,
    };
    col.unshift(item);
    saveDb();
    return item;
  },

  update(entityName, id, patch = {}) {
    const col = getCollection(entityName);
    const index = col.findIndex((item) => item.id === id || item._id === id);
    if (index === -1) {
      // If not found, create it with this id
      return this.create(entityName, { id, ...patch });
    }
    const updated = {
      ...col[index],
      ...patch,
      updated_date: new Date().toISOString(),
    };
    col[index] = updated;
    saveDb();
    return updated;
  },

  delete(entityName, id) {
    const col = getCollection(entityName);
    const index = col.findIndex((item) => item.id === id || item._id === id);
    if (index !== -1) {
      const removed = col.splice(index, 1)[0];
      saveDb();
      return removed;
    }
    return null;
  },

  bulkCreate(entityName, items = []) {
    return items.map((item) => this.create(entityName, item));
  },

  bulkUpdate(entityName, items = []) {
    return items.map((item) => {
      if (item.id) {
        return this.update(entityName, item.id, item);
      }
      return item;
    });
  },

  upsert(entityName, items = [], keyField = 'internal_id') {
    const col = getCollection(entityName);
    let created = 0;
    let updated = 0;
    const saved = [];
    const now = new Date().toISOString();

    for (const incoming of items) {
      if (!incoming || typeof incoming !== 'object') continue;
      const keyVal = incoming[keyField];
      const index = keyVal
        ? col.findIndex((item) => item[keyField] === keyVal)
        : incoming.id
          ? col.findIndex((item) => item.id === incoming.id)
          : -1;

      if (index >= 0) {
        const merged = {
          ...col[index],
          ...incoming,
          updated_date: now,
        };
        col[index] = merged;
        saved.push(merged);
        updated += 1;
      } else {
        const createdItem = {
          id: incoming.id || crypto.randomUUID(),
          ...incoming,
          created_date: incoming.created_date || now,
          updated_date: now,
        };
        col.unshift(createdItem);
        saved.push(createdItem);
        created += 1;
      }
    }

    saveDb();
    return { created, updated, items: saved };
  },

  count(entityName, query = {}) {
    const col = getCollection(entityName);
    return col.filter((item) => matchQuery(item, query)).length;
  },

  aggregate(entityName, config = {}) {
    const { query = {}, groupBy, sum } = config;
    const col = getCollection(entityName);
    const filtered = col.filter((item) => matchQuery(item, query));

    const sumFields = Array.isArray(sum) ? sum : sum ? [sum] : [];

    if (!groupBy) {
      const result = { count: filtered.length };
      sumFields.forEach((field) => {
        result[`sum_${field}`] = filtered.reduce((acc, curr) => acc + (Number(curr[field]) || 0), 0);
      });
      return { rows: [result] };
    }

    const groups = new Map();
    filtered.forEach((item) => {
      const key = item[groupBy] || 'sin_dato';
      if (!groups.has(key)) {
        const init = { [groupBy]: key, count: 0 };
        sumFields.forEach((f) => {
          init[`sum_${f}`] = 0;
        });
        groups.set(key, init);
      }
      const g = groups.get(key);
      g.count += 1;
      sumFields.forEach((f) => {
        g[`sum_${f}`] += Number(item[f]) || 0;
      });
    });

    return { rows: Array.from(groups.values()) };
  },

  reload() {
    loadDb();
    return this.exportAll();
  },

  exportAll() {
    const counts = {};
    for (const [entity, items] of Object.entries(db)) {
      counts[entity] = Array.isArray(items) ? items.length : 0;
    }
    return {
      version: '1.0',
      exported_at: new Date().toISOString(),
      project: 'Append Colombia S.A.S. / NubeSIM',
      counts,
      data: JSON.parse(JSON.stringify(db)),
    };
  },

  importAll(payload = {}, { merge = true } = {}) {
    const source = payload?.data && typeof payload.data === 'object' ? payload.data : payload;
    if (!source || typeof source !== 'object') {
      throw new Error('Formato de respaldo inválido');
    }

    if (!merge) {
      const nextDb = {};
      for (const [entity, items] of Object.entries(source)) {
        if (Array.isArray(items)) nextDb[entity] = JSON.parse(JSON.stringify(items));
      }
      db = nextDb;
    } else {
      for (const [entity, items] of Object.entries(source)) {
        if (!Array.isArray(items)) continue;
        const col = getCollection(entity);
        for (const incoming of items) {
          if (!incoming || typeof incoming !== 'object') continue;
          const idx = incoming.id ? col.findIndex((x) => x.id === incoming.id) : -1;
          if (idx >= 0) {
            col[idx] = { ...col[idx], ...JSON.parse(JSON.stringify(incoming)) };
          } else {
            col.push(JSON.parse(JSON.stringify(incoming)));
          }
        }
      }
    }

    saveDb();
    const counts = {};
    for (const [entity, items] of Object.entries(db)) {
      counts[entity] = Array.isArray(items) ? items.length : 0;
    }
    return { ok: true, merge, counts };
  },
};

function seedDefaultData() {
  const now = new Date().toISOString();
  const defaultAdminPassword = String(process.env.ADMIN_DEFAULT_PASSWORD || 'change-me-in-env').trim();
  const defaultAdminHash = crypto.createHash('sha256').update(defaultAdminPassword).digest('hex');

  // 1. Admin User (Administrador único por defecto: Jorge Vargas)
  db.User = [
    {
      id: 'admin-1',
      email: 'jvargas@append.com.co',
      name: 'Jorge Vargas',
      full_name: 'Jorge Vargas',
      role: 'admin',
      company: 'Append Colombia SAS',
      password_hash: defaultAdminHash,
      created_date: now,
      updated_date: now,
    },
  ];

  // 2. Company
  db.Company = [
    {
      id: 'append',
      company_id: 'append',
      name: 'Append',
      legal_name: 'Append S.A.S.',
      tax_id: '901234567-8',
      active: true,
      description: 'Tienda oficial y backoffice de Append',
      created_date: now,
      updated_date: now,
    },
  ];

  // 3. Warehouse
  db.Warehouse = [
    {
      id: 'wh-principal',
      name: 'Bodega Principal Bogotá',
      code: 'PRINCIPAL',
      type: 'fisica',
      feeds_store: true,
      is_default: true,
      company: 'Append Colombia SAS',
      address: {
        city: 'Bogotá',
        state: 'Cundinamarca',
        street: 'Calle 100 # 15-20',
      },
      active: true,
      created_date: now,
      updated_date: now,
    },
  ];

  // 4. StoreConfig
  db.StoreConfig = [
    {
      id: 'store-config-default',
      banner: {
        title: 'Diseño esencial,\nhechos para durar.',
        subtitle:
          'Prendas y tecnología seleccionadas. Envíos nacionales y pago en cuotas con Addi y Sistecrédito.',
        button_text: 'Ver colección',
        button_link: '#coleccion',
      },
      nubesim: {
        enabled: true,
        banner: {
          enabled: true,
          eyebrow: 'NubeSIM · Conectividad de viaje',
          title: 'Conéctate al llegar, sin roaming.',
          subtitle: 'Planes de eSIM digitales que se activan con un código QR. Sin envío físico.',
          button_text: 'Ver planes NubeSIM',
          button_link: '#coleccion',
          image: '',
        },
        cross_sell: {
          enabled: true,
          title: 'Añade tu eSIM de NubeSIM',
          text: 'Llévala con descuento y activa tus datos al llegar a destino.',
          discount_pct: 10,
        },
      },
      payments: { addi: true, sistecredito: true, mercadopago: true, bold: true },
      shipping: { skydropx: true, envioclick: true, envia: true, enviame: true },
      texts: {
        collection_title: 'Colección Append',
        payments_title: 'Medios de pago',
        shipping_title: 'Envíos',
        shipping_text:
          'Despachamos a toda Colombia con transportadoras aliadas. Al confirmar tu compra generamos la guía y te compartimos el número de rastreo.',
      },
      footer: {
        brand_text: 'Diseño y tecnología para el día a día.',
        contact_title: 'Atención',
        contact_text: 'WhatsApp y correo del equipo de ventas.',
        contact_note: 'Lunes a viernes, 8:00 a 18:00.',
        purchases_title: 'Compras',
        purchases_text: 'Envíos nacionales con transportadoras aliadas.',
      },
      created_date: now,
      updated_date: now,
    },
  ];

  // 5. Products
  db.Product = [
    {
      id: 'prod-1',
      name: 'Camiseta Essential Oversized',
      sku: 'APP-TSH-001',
      category: 'Prendas',
      regular_price: 110000,
      sale_price: 89000,
      promo_start: '',
      promo_end: '',
      price: 89000,
      stock: 35,
      description: 'Camiseta de algodón peinado 240g de corte relajado y durabilidad extrema.',
      photos: [
        'https://images.unsplash.com/photo-1521572267360-ee0c2909d518?w=800&auto=format&fit=crop&q=80',
        'https://images.unsplash.com/photo-1583743814966-8936f5b7be1a?w=800&auto=format&fit=crop&q=80',
      ],
      company: 'Append Colombia SAS',
      is_variant: false,
      variant_axes: ['Talla', 'Color'],
      variant_count: 3,
      stock_by_warehouse: { 'wh-principal': 35 },
      created_date: now,
      updated_date: now,
    },
    {
      id: 'prod-1-s-negro',
      name: 'Camiseta Essential Oversized S · Negro',
      sku: 'APP-TSH-001-S-NEGRO',
      category: 'Prendas',
      regular_price: 110000,
      sale_price: 0,
      promo_start: '',
      promo_end: '',
      price: 110000,
      stock: 15,
      company: 'Append Colombia SAS',
      is_variant: true,
      parent_id: 'prod-1',
      variant_attributes: { Talla: 'S', Color: 'Negro' },
      photos: [],
      description: '',
      stock_by_warehouse: { 'wh-principal': 15 },
      created_date: now,
      updated_date: now,
    },
    {
      id: 'prod-1-m-negro',
      name: 'Camiseta Essential Oversized M · Negro',
      sku: 'APP-TSH-001-M-NEGRO',
      category: 'Prendas',
      regular_price: 110000,
      sale_price: 0,
      promo_start: '',
      promo_end: '',
      price: 110000,
      stock: 20,
      company: 'Append Colombia SAS',
      is_variant: true,
      parent_id: 'prod-1',
      variant_attributes: { Talla: 'M', Color: 'Negro' },
      photos: [],
      description: '',
      stock_by_warehouse: { 'wh-principal': 20 },
      created_date: now,
      updated_date: now,
    },
    {
      id: 'prod-1-l-blanco',
      name: 'Camiseta Essential Oversized L · Blanco',
      sku: 'APP-TSH-001-L-BLANCO',
      category: 'Prendas',
      regular_price: 110000,
      sale_price: 0,
      promo_start: '',
      promo_end: '',
      price: 110000,
      stock: 0,
      company: 'Append Colombia SAS',
      is_variant: true,
      parent_id: 'prod-1',
      variant_attributes: { Talla: 'L', Color: 'Blanco' },
      photos: [],
      description: '',
      stock_by_warehouse: { 'wh-principal': 0 },
      created_date: now,
      updated_date: now,
    },
    {
      id: 'prod-2',
      name: 'Chaqueta Cortavientos Impermeable',
      sku: 'APP-JCK-002',
      category: 'Prendas',
      regular_price: 280000,
      sale_price: 245000,
      promo_start: '',
      promo_end: '',
      price: 245000,
      stock: 18,
      description: 'Chaqueta ligera con membrana transpirable repelente al agua y detalles reflectivos.',
      photos: [
        'https://images.unsplash.com/photo-1548883354-7622d03aca27?w=800&auto=format&fit=crop&q=80',
      ],
      company: 'Append Colombia SAS',
      is_variant: false,
      stock_by_warehouse: { 'wh-principal': 18 },
      created_date: now,
      updated_date: now,
    },
    {
      id: 'prod-3',
      name: 'NubeSIM Global - 10GB / 30 Días',
      sku: 'NSIM-GLB-10GB',
      category: 'Tecnología',
      regular_price: 135000,
      sale_price: 0,
      promo_start: '',
      promo_end: '',
      price: 135000,
      stock: 999,
      is_digital: true,
      description: 'eSIM internacional prepago para 140+ países. Activación inmediata vía código QR.',
      photos: [
        'https://images.unsplash.com/photo-1563770660941-20978e870e26?w=800&auto=format&fit=crop&q=80',
      ],
      company: 'Append Colombia SAS',
      is_variant: false,
      created_date: now,
      updated_date: now,
    },
    {
      id: 'prod-4',
      name: 'Mochila Minimalista Urban 20L',
      sku: 'APP-BAG-004',
      category: 'Accesorios',
      regular_price: 185000,
      sale_price: 0,
      promo_start: '',
      promo_end: '',
      price: 185000,
      stock: 12,
      description: 'Mochila resistente al agua con compartimento acolchado para laptop de hasta 16".',
      photos: [
        'https://images.unsplash.com/photo-1553062407-98eeb64c6a62?w=800&auto=format&fit=crop&q=80',
      ],
      company: 'Append Colombia SAS',
      is_variant: false,
      stock_by_warehouse: { 'wh-principal': 12 },
      created_date: now,
      updated_date: now,
    },
  ];

  // 6. Orders
  db.Order = [
    {
      id: 'ord-1001',
      internal_id: 'APP-1001',
      order_number: 'APP-1001',
      external_id: 'APP-1001',
      marketplace: 'web',
      channel: 'tienda_propia',
      marketplace_name: 'Tienda virtual',
      company: 'Append Colombia SAS',
      company_id: 'append',
      company_tax_id: 'NIT 901928649',
      customer_name: 'Santiago Morales',
      customer_email: 'santiago@ejemplo.com',
      customer_phone: '3001234567',
      status: 'pagado',
      payment_method: 'bold',
      total: 178000,
      subtotal: 178000,
      shipping_cost: 0,
      totals: { items: 178000, shipping: 0, discounts: 0, tax: 0 },
      items: [
        {
          product_id: 'prod-1-m-negro',
          refId: 'APP-TSH-001-M-NEGRO',
          name: 'Camiseta Essential Oversized',
          qty: 2,
          quantity: 2,
          price: 89000,
        },
      ],
      shipping_address: {
        city: 'Medellín',
        state: 'Antioquia',
        street: 'Carrera 43A # 1-50',
      },
      created_date: new Date(Date.now() - 3600000 * 2).toISOString(),
      updated_date: now,
    },
    {
      id: 'ord-1002',
      internal_id: 'APP-1002',
      order_number: 'APP-1002',
      external_id: 'APP-1002',
      marketplace: 'web',
      channel: 'tienda_propia',
      marketplace_name: 'Tienda virtual',
      company: 'Append Colombia SAS',
      company_id: 'append',
      company_tax_id: 'NIT 901928649',
      customer_name: 'Valeria Gómez',
      customer_email: 'valeria@ejemplo.com',
      customer_phone: '3159876543',
      status: 'en_preparacion',
      payment_method: 'addi',
      total: 245000,
      subtotal: 245000,
      shipping_cost: 0,
      totals: { items: 245000, shipping: 0, discounts: 0, tax: 0 },
      items: [
        {
          product_id: 'prod-2',
          refId: 'APP-JCK-002',
          name: 'Chaqueta Cortavientos Impermeable',
          qty: 1,
          quantity: 1,
          price: 245000,
        },
      ],
      shipping_address: {
        city: 'Bogotá',
        state: 'Cundinamarca',
        street: 'Calle 127 # 7-10',
      },
      created_date: new Date(Date.now() - 3600000 * 5).toISOString(),
      updated_date: now,
    },
  ];

  // 7. ShippingGuide
  db.ShippingGuide = [
    {
      id: 'sg-1',
      order: 'APP-1001',
      company: 'Append Colombia SAS',
      carrier: 'Coordinadora',
      tracking_number: '71002938192',
      status: 'en_transito',
      purchased_rate: 14500,
      created_date: now,
      updated_date: now,
    },
  ];
}

loadDb();
