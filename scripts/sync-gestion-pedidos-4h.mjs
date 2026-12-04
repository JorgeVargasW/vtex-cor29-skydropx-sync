import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import '../server/loadEnv.js';
import { Database } from '../server/db.js';
import { ensureOrganizationsAndBackfill } from '../server/organizations.js';
import {
  getVtexCredentials,
  fetchVtexOrderDetail,
  fetchVtexConversationMessages,
  extractShippingFromConversationMessages,
  normalizeCarrierName,
  searchVtexOrderByQuery,
  mapMarketplacePayload,
  persistMappedOrder,
} from '../server/webhooks.js';
import {
  getCor29Config,
  extractVtexInvoiceInfo,
  findExistingRemoteInvoiceForOrder,
  applyRemoteInvoiceToLocal,
  applyVtexInvoiceToLocal,
  invoiceFromOrderData,
  handlePrepareOrder,
} from '../server/cor29.js';
import {
  getSkydropxConfig,
  fetchAllSkydropxShipments,
  matchShipmentToOrder,
} from '../server/skydropx.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CACHE_DIR = path.join(ROOT_DIR, 'server', 'data', 'sync-cache');

function getArgValue(argv, flag, fallback) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith('--')) {
    return path.resolve(ROOT_DIR, argv[idx + 1]);
  }
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) {
    return path.resolve(ROOT_DIR, eq.slice(flag.length + 1));
  }
  return fallback;
}

const ARGV = process.argv.slice(2);
const ARG_SET = new Set(ARGV);
const DRY_RUN = ARG_SET.has('--dry-run');
const NO_DRAFTS = ARG_SET.has('--no-drafts');

const SHEET_CSV_PATH = getArgValue(ARGV, '--sheet-csv', path.join(DEFAULT_CACHE_DIR, 'sheet-live.csv'));
const BATCH_OUT_PATH = getArgValue(ARGV, '--batch-out', path.join(DEFAULT_CACHE_DIR, 'gsheets-batch.json'));
const REPORT_OUT_PATH = getArgValue(ARGV, '--report-out', path.join(DEFAULT_CACHE_DIR, 'sync-last-report.json'));

function ensureDirForFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function parseCsvRows(text = '') {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }
  while (rows.length > 0 && !rows[rows.length - 1].some((c) => c !== '')) {
    rows.pop();
  }
  return rows;
}

async function mapConcurrent(items, concurrency, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let nextIdx = 0;
  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function formatCopCost(n) {
  const num = Math.round(Number(n) || 0);
  if (!num) return '';
  return `$${num.toLocaleString('es-CO')}`;
}

function sheetCellString(v = '') {
  const s = String(v || '').trim();
  return /^0\d+$/.test(s) ? `'${s}` : s;
}

function parseSheetInvoiceToken(raw = '') {
  const s = String(raw || '').trim();
  if (!s || /sin factura|borrador|cancelado|no encontrado/i.test(s)) {
    return { hasInvoiceText: false, raw: s, folio: '', vtexLike: '', numberOnly: '' };
  }
  const m = s.match(/([A-Za-z]+)-?\s*0*(\d+)/);
  if (m) {
    const cleanNum = m[2];
    const cleanPref = m[1].replace(/^(fe){2,}/i, 'FE').toUpperCase();
    return {
      hasInvoiceText: true,
      raw: s,
      folio: `${cleanPref}-${cleanNum}`,
      vtexLike: `${cleanPref}${cleanNum}`,
      numberOnly: cleanNum,
    };
  }
  return { hasInvoiceText: false, raw: s, folio: '', vtexLike: '', numberOnly: '' };
}

function isDeliveredStatus(status = '') {
  return /^entregado$/i.test(String(status || '').trim());
}

function isoDateDaysAgo(days) {
  const d = new Date(Date.now() - days * 86400000);
  return d.toISOString().slice(0, 10);
}

async function callCor29(config, toolName, args) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(config.apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${config.apiToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Math.floor(Math.random() * 100000),
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        }),
        signal: AbortSignal.timeout(25000),
      });
      const text = await res.text();
      if (res.status === 401 || res.status === 403) {
        return { _httpError: res.status, _errorBody: text.slice(0, 200) };
      }
      if (text.trim().startsWith('{')) {
        const rpc = JSON.parse(text);
        const inner = rpc?.result?.content?.map((c) => c.text).join('\n') || '{}';
        try {
          return JSON.parse(inner);
        } catch {
          return { raw: inner };
        }
      }
      const lines = text.split(/\r?\n/).filter((l) => l.startsWith('data:'));
      for (const line of lines.reverse()) {
        try {
          const rpc = JSON.parse(line.slice(5).trim());
          if (rpc?.result?.content) {
            const inner = rpc.result.content.map((c) => c.text).join('\n') || '{}';
            try {
              return JSON.parse(inner);
            } catch {
              return { raw: inner };
            }
          }
        } catch {}
      }
    } catch {
      if (attempt < 2) await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  return {};
}

async function fetchCor29RecentPool(config) {
  const todayStr = new Date().toISOString().slice(0, 10);
  const startStr = isoDateDaysAgo(60);

  const slices = [];
  let cursor = new Date(`${startStr}T00:00:00Z`);
  const end = new Date(`${todayStr}T00:00:00Z`);
  while (cursor <= end) {
    const sliceEnd = new Date(cursor);
    sliceEnd.setUTCDate(sliceEnd.getUTCDate() + 14);
    const capped = sliceEnd > end ? end : sliceEnd;
    slices.push({
      desde: cursor.toISOString().slice(0, 10),
      hasta: capped.toISOString().slice(0, 10),
    });
    cursor = new Date(capped);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  const firstQuery = { estado: 'BORRADOR', limite: 100 };
  const firstRes = await callCor29(config, 'listar_facturas', firstQuery);
  if (firstRes?._httpError) {
    return {
      pool: [],
      ok: false,
      authError: `COR29 HTTP ${firstRes._httpError}: ${firstRes._errorBody || 'API key inválida'}`,
    };
  }

  const byId = new Map();
  for (const f of Array.isArray(firstRes?.facturas) ? firstRes.facturas : []) {
    if (f?.id && !byId.has(f.id)) byId.set(f.id, f);
  }

  const queries = [
    { estado: 'CON_DEV_PARCIAL', desde: startStr, hasta: todayStr, limite: 100 },
    { estado: 'DEVUELTA', desde: startStr, hasta: todayStr, limite: 100 },
    { estado: 'ANULADA', desde: startStr, hasta: todayStr, limite: 100 },
    ...slices.map((s) => ({ estado: 'ACEPTADA_DIAN', desde: s.desde, hasta: s.hasta, limite: 100 })),
  ];

  await mapConcurrent(queries, 4, async (q) => {
    const res = await callCor29(config, 'listar_facturas', q);
    const list = Array.isArray(res?.facturas) ? res.facturas : [];
    for (const f of list) {
      if (f?.id && !byId.has(f.id)) byId.set(f.id, f);
    }
  });
  return { pool: Array.from(byId.values()), ok: true, authError: '' };
}

async function listVtexOrdersByRange(accountName, statuses, startIso, endIso) {
  const creds = getVtexCredentials(accountName);
  if (!creds.appKey || !creds.appToken) {
    throw new Error(`Faltan credenciales VTEX para ${accountName}`);
  }
  const headers = {
    'X-VTEX-API-AppKey': creds.appKey,
    'X-VTEX-API-AppToken': creds.appToken,
    Accept: 'application/json',
  };
  const found = new Map();
  const dateFilter = `f_creationDate=creationDate:${encodeURIComponent(`[${startIso} TO ${endIso}]`)}`;

  for (const st of statuses) {
    let page = 1;
    let totalPages = 1;
    while (page <= totalPages) {
      const url = `https://${creds.account}.vtexcommercestable.com.br/api/oms/pvt/orders?f_status=${encodeURIComponent(st)}&${dateFilter}&per_page=100&page=${page}`;
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
      if (!res.ok) {
        throw new Error(`VTEX list failed status=${st} page=${page} http=${res.status}`);
      }
      const data = await res.json();
      totalPages = Number(data?.paging?.pages || 1);
      for (const item of data?.list || []) {
        if (item?.orderId) found.set(item.orderId, item);
      }
      page++;
    }
  }
  return found;
}

async function fetchVtexDetailWithRetry(accountName, orderId) {
  for (let i = 0; i < 3; i++) {
    const d = await fetchVtexOrderDetail(accountName, orderId);
    if (d) return d;
    await new Promise((r) => setTimeout(r, 400 * (i + 1)));
  }
  return null;
}

async function fetchConvWithRetry(accountName, orderId) {
  for (let i = 0; i < 2; i++) {
    const m = await fetchVtexConversationMessages(accountName, orderId);
    if (Array.isArray(m)) return m;
    await new Promise((r) => setTimeout(r, 300));
  }
  return [];
}

function matchCor29BySheet(cor29Pool, sheetInfo) {
  const sheetToken = parseSheetInvoiceToken(sheetInfo?.factura || '');
  if (!sheetToken.hasInvoiceText || !sheetToken.numberOnly) return null;
  const folioMatch = cor29Pool.find((f) => {
    const fNum = String(f.numero_factura || '').replace(/^0+/, '');
    const fPref = String(f.prefijo || '').toUpperCase();
    const fFull = `${fPref}-${fNum}`;
    return fFull === sheetToken.folio || fNum === sheetToken.numberOnly;
  });
  if (!folioMatch) return null;
  const est = String(folioMatch.estado || '').toUpperCase();
  return {
    match: folioMatch,
    isEmitted: est === 'ACEPTADA_DIAN' || est === 'ACEPTADA',
    matchedVia: 'sheet_folio',
  };
}

async function main() {
  ensureOrganizationsAndBackfill();
  ensureDirForFile(SHEET_CSV_PATH);
  ensureDirForFile(BATCH_OUT_PATH);
  ensureDirForFile(REPORT_OUT_PATH);

  if (!fs.existsSync(SHEET_CSV_PATH)) {
    throw new Error(
      `No existe el archivo CSV exportado de Google Sheets en ${SHEET_CSV_PATH}. Ejecuta primero: gsheets readonly export 14hUybqCjCL5gjuteMXXVoAw36eE0jU2SIh74k-lNsdo "${SHEET_CSV_PATH}" --format csv --sheet "Gestion Pedidos"`
    );
  }

  // 1) Parse Google Sheets CSV
  const csvRows = parseCsvRows(fs.readFileSync(SHEET_CSV_PATH, 'utf8'));
  const sheetMap = new Map();
  for (let i = 1; i < csvRows.length; i++) {
    const r = csvRows[i];
    const pedido = String(r[0] || '').trim();
    if (!pedido) continue;
    sheetMap.set(pedido, {
      rowNum: i + 1,
      pedido,
      guia: String(r[1] || '').trim(),
      plataforma: String(r[2] || '').trim(),
      transportadora: String(r[3] || '').trim(),
      costo: String(r[4] || '').trim(),
      factura: String(r[5] || '').trim(),
      estadoEnvio: String(r[6] || '').trim(),
      pagoAddi: String(r[7] || '').trim(),
    });
  }
  const sheetRowsBefore = sheetMap.size;

  // 2) Load COR29 recent pool (last 60 days + active drafts)
  const cor29Config = getCor29Config('org-undertop', 'undertop017');
  const { pool: cor29Pool, ok: cor29PoolOk, authError: cor29AuthError } = await fetchCor29RecentPool(cor29Config);
  const cor29IdSet = new Set(cor29Pool.map((f) => f.id));

  // 3) Discover incremental target VTEX orders
  const now = new Date();
  const yearStartIso = `${now.getUTCFullYear()}-01-01T00:00:00.000Z`;
  const yearEndIso = `${now.getUTCFullYear()}-12-31T23:59:59.999Z`;
  const recent45StartIso = new Date(Date.now() - 45 * 86400000).toISOString();
  const future1EndIso = new Date(Date.now() + 1 * 86400000).toISOString();

  const activeMap = await listVtexOrdersByRange(
    'undertop017',
    ['handling', 'ready-for-handling', 'payment-approved', 'window-to-cancel'],
    yearStartIso,
    yearEndIso
  );
  const invoicedRecentMap = await listVtexOrdersByRange(
    'undertop017',
    ['invoiced'],
    recent45StartIso,
    future1EndIso
  );

  const scopedDb = Database.forOrganization('org-undertop', 'UnderTop');
  const existingOrders = scopedDb.find('Order', {}, { limit: 5000 }).items || [];
  const localByExternalId = new Map();
  for (const o of existingOrders) {
    if (o?.external_id) localByExternalId.set(o.external_id, o);
  }

  const cutoff60Ms = Date.now() - 60 * 86400000;
  const targetOrderIds = new Set([...activeMap.keys(), ...invoicedRecentMap.keys()]);

  for (const [pedido, row] of sheetMap.entries()) {
    const pendingFactura = !row.factura || /sin factura|borrador/i.test(row.factura);
    if (pendingFactura) {
      targetOrderIds.add(pedido);
      continue;
    }
    const localOrd = localByExternalId.get(pedido);
    const createdMs = localOrd ? new Date(localOrd.created_date || localOrd.order_date || 0).getTime() : 0;
    const isClosedEnvio = /^(entregado|cancelado|despachado \(cuenta append\))$/i.test(row.estadoEnvio);
    if (localOrd && createdMs >= cutoff60Ms && !isClosedEnvio) {
      targetOrderIds.add(pedido);
    }
  }

  const targetIdList = Array.from(targetOrderIds);

  // Hydrate target VTEX orders + conversation emails
  const vtexHydratedRecords = await mapConcurrent(targetIdList, 6, async (oid) => {
    const detail = await fetchVtexDetailWithRetry('undertop017', oid);
    if (!detail) return { orderId: oid, detail: null, messages: [] };
    const messages = await fetchConvWithRetry('undertop017', oid);
    return { orderId: oid, detail, messages };
  });

  Database.setAutoSave(false);

  const touchedByOrderId = new Map();
  const skydropxByOrderId = new Map();
  const unmatchedShipments = [];
  let vtexHydratedCount = 0;
  let skydropxMatchedCount = 0;
  let skydropxCancelledSkipped = 0;
  let draftsCreated = 0;
  let draftsPendingAuth = 0;
  const errors = [];
  if (!cor29PoolOk && cor29AuthError) {
    errors.push({ orderId: 'COR29', step: 'auth', error: cor29AuthError });
  }

  try {
    for (const rec of vtexHydratedRecords) {
      const detail = rec.detail;
      if (!detail) continue;
      vtexHydratedCount++;

      const pkgs = Array.isArray(detail?.packageAttachment?.packages) ? detail.packageAttachment.packages : [];
      const pkg = pkgs.find((p) => p?.trackingNumber || p?.invoiceNumber) || pkgs[0] || null;
      const shippingInfo = extractShippingFromConversationMessages(rec.messages || [], pkg, detail.status);

      const mapped = mapMarketplacePayload('vtex', {
        ...detail,
        Domain: 'undertop017',
        _shipping_info: shippingInfo,
      });

      const sheetInfo = sheetMap.get(detail.orderId) || null;
      const finalGuia = shippingInfo.tracking_number || sheetInfo?.guia || '';
      const finalPlataforma = shippingInfo.platform || sheetInfo?.plataforma || '';
      const finalTransportadora =
        shippingInfo.carrier ||
        normalizeCarrierName(sheetInfo?.transportadora || '', '', finalGuia) ||
        sheetInfo?.transportadora ||
        '';

      if (finalGuia || finalTransportadora) {
        mapped.shipping_info = {
          ...shippingInfo,
          tracking_number: finalGuia,
          platform: finalPlataforma,
          carrier: finalTransportadora,
        };
        if (mapped.vtex_invoice) {
          mapped.vtex_invoice.tracking_number = mapped.vtex_invoice.tracking_number || finalGuia;
          if (!mapped.vtex_invoice.courier || /est[áa]ndar/i.test(mapped.vtex_invoice.courier)) {
            mapped.vtex_invoice.courier = finalTransportadora || mapped.vtex_invoice.courier;
          }
        }
      }

      const { savedOrder } = await persistMappedOrder(mapped, {
        sourceName: 'Sync 4h · VTEX + Gestion Pedidos',
        autoInvoice: false,
        cor29Sync: false,
        skipPostgres: true,
      });
      localByExternalId.set(savedOrder.external_id, savedOrder);

      touchedByOrderId.set(savedOrder.external_id, {
        savedOrder,
        vtexStatus: String(detail.status || '').toLowerCase(),
        shippingInfo,
        guia: finalGuia,
        plataforma: finalPlataforma,
        transportadora: finalTransportadora,
        estadoEnvio: shippingInfo.shipping_status || '',
        emailCount: shippingInfo.email_count || 0,
      });
    }

    // 4) Fetch live Skydropx shipments & match against all org-undertop orders
    const skydropxConfig = getSkydropxConfig('org-undertop');
    const allShipments = await fetchAllSkydropxShipments(skydropxConfig);
    const localOrdersList = Array.from(localByExternalId.values());

    // Sort oldest -> newest so latest active shipment wins per order
    const orderedShipments = [...allShipments].sort((a, b) =>
      String(a.created_at || '').localeCompare(String(b.created_at || ''))
    );

    for (const s of orderedShipments) {
      const isCancelled = s.workflow_status === 'cancelled' || s.tracking_status === 'canceled';
      if (isCancelled) {
        skydropxCancelledSkipped++;
        continue;
      }

      let matchRes = matchShipmentToOrder(s, localOrdersList);

      if (!matchRes.order && !matchRes.ambiguous) {
        const queries = [s.tracking_number, s.recipient_phone, s.recipient_name].filter(
          (q) => String(q || '').trim().length >= 4
        );
        for (const q of queries) {
          const hits = await searchVtexOrderByQuery('undertop017', q);
          if (hits.length === 1 && hits[0]?.orderId) {
            const detail = await fetchVtexDetailWithRetry('undertop017', hits[0].orderId);
            if (detail) {
              const msgs = await fetchConvWithRetry('undertop017', detail.orderId);
              const pkgs = Array.isArray(detail?.packageAttachment?.packages)
                ? detail.packageAttachment.packages
                : [];
              const ship = extractShippingFromConversationMessages(msgs, pkgs[0] || null, detail.status);
              const mapped = mapMarketplacePayload('vtex', {
                ...detail,
                Domain: 'undertop017',
                _shipping_info: ship,
              });
              const { savedOrder } = await persistMappedOrder(mapped, {
                sourceName: 'Sync 4h · Skydropx VTEX Search',
                autoInvoice: false,
                cor29Sync: false,
                skipPostgres: true,
              });
              localByExternalId.set(savedOrder.external_id, savedOrder);
              localOrdersList.push(savedOrder);
              matchRes = { order: savedOrder, matchedBy: `vtex_search:${q}`, ambiguous: false };
              if (!touchedByOrderId.has(savedOrder.external_id)) {
                touchedByOrderId.set(savedOrder.external_id, {
                  savedOrder,
                  vtexStatus: String(detail.status || '').toLowerCase(),
                  shippingInfo: ship,
                  guia: ship.tracking_number || '',
                  plataforma: ship.platform || '',
                  transportadora: ship.carrier || '',
                  estadoEnvio: ship.shipping_status || '',
                  emailCount: ship.email_count || 0,
                });
              }
              break;
            }
          } else if (hits.length > 1) {
            matchRes = {
              order: null,
              matchedBy: `ambiguous_vtex_search:${q}`,
              ambiguous: true,
            };
            break;
          }
        }
      }

      if (!matchRes.order) {
        unmatchedShipments.push({
          tracking_number: s.tracking_number || '',
          carrier: s.carrier || '',
          cost: s.cost,
          shipping_status: s.shipping_status,
          recipient_name: s.recipient_name,
          recipient_city: s.recipient_city,
          recipient_phone: s.recipient_phone,
          reason: matchRes.matchedBy,
        });
        continue;
      }

      skydropxMatchedCount++;
      const matchedOrder = matchRes.order;
      const prevShip = matchedOrder.shipping_info || {};
      const prevInv = matchedOrder.vtex_invoice || null;

      const nextShip = {
        ...prevShip,
        tracking_number: s.tracking_number || prevShip.tracking_number || '',
        platform: 'Skydropx',
        carrier: s.carrier || prevShip.carrier || '',
        shipping_status: s.shipping_status || prevShip.shipping_status || '',
        shipping_cost_real: s.cost != null ? s.cost : prevShip.shipping_cost_real,
        skydropx_shipment_id: s.id,
        skydropx_account: skydropxConfig.accountEmail,
        skydropx_workflow_status: s.workflow_status,
        skydropx_payment_status: s.payment_status,
        tracking_url: s.tracking_url || prevShip.tracking_url || '',
        label_url: s.label_url || prevShip.label_url || '',
        updated_at: s.updated_at || new Date().toISOString(),
      };

      const patch = { shipping_info: nextShip };
      if (prevInv || s.tracking_number) {
        patch.vtex_invoice = {
          ...(prevInv || {}),
          tracking_number: s.tracking_number || prevInv?.tracking_number || '',
          courier: s.carrier || prevInv?.courier || '',
          tracking_url: s.tracking_url || prevInv?.tracking_url || '',
        };
      }

      const updatedOrder = scopedDb.update('Order', matchedOrder.id, patch) || { ...matchedOrder, ...patch };
      localByExternalId.set(updatedOrder.external_id, updatedOrder);

      skydropxByOrderId.set(updatedOrder.external_id, s);
      const existingTouched = touchedByOrderId.get(updatedOrder.external_id);
      if (existingTouched) {
        existingTouched.savedOrder = updatedOrder;
      } else {
        touchedByOrderId.set(updatedOrder.external_id, {
          savedOrder: updatedOrder,
          vtexStatus: String(updatedOrder.original_status || '').toLowerCase(),
          shippingInfo: nextShip,
          guia: nextShip.tracking_number || '',
          plataforma: nextShip.platform || '',
          transportadora: nextShip.carrier || '',
          estadoEnvio: nextShip.shipping_status || '',
          emailCount: Number(prevShip.email_count || 0),
        });
      }
    }

    // 5) Anti-duplicate COR29 reconciliation (only BORRADOR, never emitir_factura)
    const batchOps = [];
    const newRows = [];
    const touchedEnvioByOrderId = new Map();

    const allInvsForAddi = scopedDb.find('Invoice', {}, { limit: 5000 }).items || [];
    const internalToExt = new Map();
    for (const o of localByExternalId.values()) {
      if (o?.internal_id && o?.external_id) internalToExt.set(o.internal_id, o.external_id);
    }
    const addiStatusByOrderId = new Map();
    for (const invRec of allInvsForAddi) {
      const s = invRec?.addi_settlement;
      if (!s) continue;
      const extId = internalToExt.get(invRec.order);
      if (!extId) continue;
      const payDate = String(s.payment_date || s.report_payment_date || 'Addi').trim();
      const isPaid =
        Number(s.gross_amount || 0) > 0 &&
        Number(s.cancel_amount || 0) === 0 &&
        !/cancel/i.test(String(s.tx_status || ''));
      addiStatusByOrderId.set(
        extId,
        isPaid ? `Sí - Pagado (${payDate})` : `${s.tx_status || 'Cancelación'} (${payDate})`
      );
    }

    const resolvePagoAddi = (orderId, prevPagoAddi = '', estadoEnvio = '') => {
      if (addiStatusByOrderId.has(orderId)) return addiStatusByOrderId.get(orderId);
      if (prevPagoAddi) return prevPagoAddi;
      if (/cuenta append/i.test(String(estadoEnvio || ''))) return 'N/A (Cuenta Append)';
      return 'No';
    };

    for (const [orderId, ctx] of touchedByOrderId.entries()) {
      const savedOrder = ctx.savedOrder;
      const sheetInfo = sheetMap.get(orderId) || null;
      const skyd = skydropxByOrderId.get(orderId) || null;

      let localInv =
        (scopedDb.find('Invoice', { order: savedOrder.internal_id }, { limit: 1 }).items || [])[0] || null;

      let remoteCheck = cor29PoolOk
        ? await findExistingRemoteInvoiceForOrder({
            order: savedOrder,
            invoice: localInv,
            config: cor29Config,
            scopedDb,
            cachedRemote: cor29Pool,
          })
        : { match: null, isEmitted: false };

      if (cor29PoolOk && !remoteCheck.match && sheetInfo && ctx.vtexStatus === 'invoiced') {
        const bySheet = matchCor29BySheet(cor29Pool, sheetInfo);
        if (bySheet) remoteCheck = bySheet;
      }

      // Live fallback if order is older than the 60-day pool window and not yet matched
      const orderCreatedMs = new Date(savedOrder.created_date || savedOrder.order_date || 0).getTime();
      if (cor29PoolOk && !remoteCheck.match && orderCreatedMs > 0 && orderCreatedMs < cutoff60Ms) {
        const liveCheck = await findExistingRemoteInvoiceForOrder({
          order: savedOrder,
          invoice: localInv,
          config: cor29Config,
          scopedDb,
        });
        if (liveCheck.match) remoteCheck = liveCheck;
      }

      const vtexInfo = extractVtexInvoiceInfo(savedOrder);
      const sheetToken = parseSheetInvoiceToken(sheetInfo?.factura || '');

      if (remoteCheck.match) {
        if (!localInv) {
          localInv = scopedDb.create('Invoice', {
            order: savedOrder.internal_id,
            company: savedOrder.company || cor29Config.organizationName,
            status: 'draft',
            draft_dirty: false,
            ...invoiceFromOrderData(savedOrder),
          });
        }
        localInv = applyRemoteInvoiceToLocal(localInv, remoteCheck.match, cor29Config);
        if (vtexInfo.isVtexInvoiced) {
          localInv = applyVtexInvoiceToLocal(localInv, savedOrder, cor29Config);
        }
      } else if (vtexInfo.isVtexInvoiced) {
        if (!localInv) {
          localInv = scopedDb.create('Invoice', {
            order: savedOrder.internal_id,
            company: savedOrder.company || cor29Config.organizationName,
            status: 'issued',
            draft_dirty: false,
            ...invoiceFromOrderData(savedOrder),
          });
        }
        localInv = applyVtexInvoiceToLocal(localInv, savedOrder, cor29Config);
      }

      if (
        cor29PoolOk &&
        localInv?.crumi_id &&
        !cor29IdSet.has(localInv.crumi_id) &&
        String(localInv.dian_status || '').toUpperCase() === 'BORRADOR' &&
        orderCreatedMs >= cutoff60Ms
      ) {
        localInv = scopedDb.update('Invoice', localInv.id, {
          crumi_id: '',
          draft_dirty: true,
          sync_error: '',
        });
      }

      const hasRemoteEmitted = Boolean(remoteCheck.isEmitted);
      const hasRemoteDraft = Boolean(remoteCheck.match && !remoteCheck.isEmitted);
      const hasLiveLocalDraft = Boolean(
        localInv?.crumi_id &&
          (!cor29PoolOk || cor29IdSet.has(localInv.crumi_id) || orderCreatedMs < cutoff60Ms) &&
          String(localInv.dian_status || '').toUpperCase() === 'BORRADOR'
      );
      const hasVtexInvoice = Boolean(vtexInfo.invoiceNumber);
      const hasSheetFolio = Boolean(sheetToken.hasInvoiceText);
      const isCovered = hasRemoteEmitted || hasRemoteDraft || hasLiveLocalDraft || hasVtexInvoice || hasSheetFolio;

      const rawSt = ctx.vtexStatus || String(savedOrder.original_status || '').toLowerCase();
      const isCanceled = rawSt === 'canceled' || rawSt === 'cancelled';
      const hasShippingEvidence = Boolean(
        skyd?.tracking_number || ctx.guia || ctx.shippingInfo?.tracking_number || ctx.emailCount > 0
      );
      const needsDraft =
        !isCovered &&
        !isCanceled &&
        (rawSt === 'handling' || (rawSt === 'ready-for-handling' && hasShippingEvidence));

      let draftResult = null;
      if (needsDraft && !DRY_RUN && !NO_DRAFTS) {
        if (!cor29PoolOk) {
          draftsPendingAuth++;
        } else {
          // Double check live before creating draft so nothing older than 60d or newly created duplicates
          const doubleCheck = await findExistingRemoteInvoiceForOrder({
            order: savedOrder,
            invoice: localInv,
            config: cor29Config,
            scopedDb,
          });
          if (doubleCheck.match) {
            if (!localInv) {
              localInv = scopedDb.create('Invoice', {
                order: savedOrder.internal_id,
                company: savedOrder.company || cor29Config.organizationName,
                status: 'draft',
                draft_dirty: false,
                ...invoiceFromOrderData(savedOrder),
              });
            }
            localInv = applyRemoteInvoiceToLocal(localInv, doubleCheck.match, cor29Config);
          } else {
            const prepRes = await handlePrepareOrder({
              orderId: savedOrder.internal_id,
              organizationId: 'org-undertop',
              autoIssue: false,
            });
            draftResult = prepRes?.body || null;
            if (draftResult?.invoice) localInv = draftResult.invoice;
            if (draftResult?.drafted) draftsCreated++;
            if (draftResult?.error) {
              errors.push({ orderId, step: 'prepare_draft', error: draftResult.error });
            }
            Database.flush();
          }
        }
      }

      // Compute final sheet columns safely (never downgrade)
      const prevGuia = sheetInfo?.guia || '';
      const prevPlat = sheetInfo?.plataforma || '';
      const prevCarrier = sheetInfo?.transportadora || '';
      const prevCost = sheetInfo?.costo || '';
      const prevFactura = sheetInfo?.factura || '';
      const prevEnvio = sheetInfo?.estadoEnvio || '';

      const skydActive = skyd && (skyd.workflow_status === 'success' || skyd.tracking_number);
      const nextGuia = (skydActive ? skyd.tracking_number : '') || ctx.guia || prevGuia;
      const nextPlat = skydActive ? 'Skydropx' : ctx.plataforma || prevPlat;
      const nextCarrier = (skydActive ? skyd.carrier : '') || ctx.transportadora || prevCarrier;
      const nextCost = prevCost || (skydActive ? formatCopCost(skyd.cost) : '');

      let nextFactura = prevFactura;
      const isPrevEmitted = /^emitida\s+/i.test(prevFactura) || sheetToken.hasInvoiceText;
      if (
        localInv?.folio &&
        ['ACEPTADA_DIAN', 'ACEPTADA', 'CON_DEV_PARCIAL'].includes(String(localInv.dian_status || '').toUpperCase())
      ) {
        nextFactura = `Emitida ${localInv.folio.replace(/-/g, '')}`;
      } else if (vtexInfo.invoiceNumber) {
        nextFactura = `Emitida ${vtexInfo.invoiceNumber}`;
      } else if (
        (localInv?.crumi_id && String(localInv.dian_status || '').toUpperCase() === 'BORRADOR') ||
        draftResult?.drafted ||
        draftResult?.already_drafted ||
        hasRemoteDraft
      ) {
        nextFactura = 'Borrador COR29';
      } else if (rawSt === 'invoiced' && isPrevEmitted) {
        nextFactura = prevFactura;
      } else if (!nextFactura || isCanceled) {
        nextFactura = isCanceled ? 'Cancelado en VTEX' : 'Sin factura aun';
      } else if (rawSt !== 'invoiced' && isPrevEmitted) {
        nextFactura = 'Sin factura aun';
      }

      let nextEnvio = (skydActive ? skyd.shipping_status : '') || ctx.estadoEnvio || prevEnvio;
      if (isDeliveredStatus(prevEnvio)) {
        nextEnvio = prevEnvio;
      }
      if (!nextEnvio && prevEnvio) {
        nextEnvio = prevEnvio;
      }

      if (sheetInfo) {
        touchedEnvioByOrderId.set(orderId, nextEnvio);
        const changedAD = nextGuia !== prevGuia || nextPlat !== prevPlat || nextCarrier !== prevCarrier;
        const changedE = !prevCost && Boolean(nextCost);
        const changedFG = nextFactura !== prevFactura || nextEnvio !== prevEnvio;

        if (changedAD) {
          batchOps.push({
            op: 'write',
            range: `'Gestion Pedidos'!A${sheetInfo.rowNum}:D${sheetInfo.rowNum}`,
            data: [[sheetInfo.pedido, sheetCellString(nextGuia), nextPlat, nextCarrier]],
          });
        }
        if (changedE) {
          batchOps.push({
            op: 'write',
            range: `'Gestion Pedidos'!E${sheetInfo.rowNum}:E${sheetInfo.rowNum}`,
            data: [[nextCost]],
          });
        }
        if (changedFG) {
          batchOps.push({
            op: 'write',
            range: `'Gestion Pedidos'!F${sheetInfo.rowNum}:G${sheetInfo.rowNum}`,
            data: [[nextFactura, nextEnvio]],
          });
        }
      } else if (!isCanceled) {
        newRows.push({
          orderId,
          row: [
            orderId,
            sheetCellString(nextGuia),
            nextPlat,
            nextCarrier,
            nextCost,
            nextFactura,
            nextEnvio,
            resolvePagoAddi(orderId, '', nextEnvio),
          ],
        });
      }
    }

    // Build column H (Pago de Addi) updates for all existing sheet rows
    const existingRowsOrdered = Array.from(sheetMap.values()).sort((a, b) => a.rowNum - b.rowNum);
    const rowByNum = new Map(existingRowsOrdered.map((r) => [r.rowNum, r]));
    const lastExistingRow = existingRowsOrdered.length
      ? existingRowsOrdered[existingRowsOrdered.length - 1].rowNum
      : 1;
    const colHValues = [];
    const changedColHRows = [];
    let addiPaidInSheet = 0;
    let addiCancelInSheet = 0;
    let addiPendingInSheet = 0;

    const countAddiState = (val) => {
      if (/^s[ií]\s*-/i.test(val)) addiPaidInSheet++;
      else if (/cancel/i.test(val)) addiCancelInSheet++;
      else if (/^no$/i.test(val)) addiPendingInSheet++;
    };

    for (let rNum = 2; rNum <= lastExistingRow; rNum++) {
      const row = rowByNum.get(rNum);
      if (!row) {
        colHValues.push('');
        continue;
      }
      const effectiveEnvio = touchedEnvioByOrderId.get(row.pedido) ?? row.estadoEnvio;
      const nextH = resolvePagoAddi(row.pedido, row.pagoAddi, effectiveEnvio);
      colHValues.push(nextH);
      countAddiState(nextH);
      if (nextH !== row.pagoAddi) {
        changedColHRows.push({ rowNum: row.rowNum, value: nextH });
      }
    }

    if (changedColHRows.length > 15 && existingRowsOrdered.length > 0) {
      batchOps.push({
        op: 'write',
        range: `'Gestion Pedidos'!H2:H${lastExistingRow}`,
        data: colHValues.map((v) => [v]),
      });
    } else {
      for (const ch of changedColHRows) {
        batchOps.push({
          op: 'write',
          range: `'Gestion Pedidos'!H${ch.rowNum}:H${ch.rowNum}`,
          data: [[ch.value]],
        });
      }
    }

    for (const nr of newRows) {
      countAddiState(nr.row[7]);
    }

    // 6) Append new non-canceled orders newest-first
    newRows.sort((a, b) => String(b.orderId).localeCompare(String(a.orderId)));
    const newRowsCount = newRows.length;
    if (newRowsCount > 0) {
      const startRow = csvRows.length + 1;
      const endRow = startRow + newRowsCount - 1;
      batchOps.push({
        op: 'write',
        range: `'Gestion Pedidos'!A${startRow}:H${endRow}`,
        data: newRows.map((x) => x.row),
      });
    }

    const finalRowCount = sheetRowsBefore + newRowsCount;
    const tableRange = `'Gestion Pedidos'!A1:H${Math.max(1, csvRows.length + newRowsCount)}`;

    fs.writeFileSync(BATCH_OUT_PATH, JSON.stringify(batchOps, null, 2), 'utf8');

    const report = {
      ok: true,
      timestamp: new Date().toISOString(),
      dryRun: DRY_RUN,
      noDrafts: NO_DRAFTS,
      sheetRowsBefore,
      newRowsCount,
      finalRowCount,
      tableRange,
      batchOpsCount: batchOps.length,
      vtexHydrated: vtexHydratedCount,
      skydropxTotal: allShipments.length,
      skydropxMatched: skydropxMatchedCount,
      skydropxCancelledSkipped,
      skydropxUnmatched: unmatchedShipments.length,
      cor29Ok: cor29PoolOk,
      cor29AuthError,
      draftsCreated,
      draftsPendingAuth,
      addiPaidInSheet,
      addiCancelInSheet,
      addiPendingInSheet,
      addiUpdatedRows: changedColHRows.length + newRowsCount,
      unmatchedShipments,
      errors,
    };

    fs.writeFileSync(REPORT_OUT_PATH, JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    Database.setAutoSave(true);
    if (!DRY_RUN) {
      Database.flush();
    }
  }
}

main().catch((err) => {
  console.error('[sync-gestion-pedidos-4h ERROR]', err?.stack || err?.message || err);
  process.exit(1);
});
