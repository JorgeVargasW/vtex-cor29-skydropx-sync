import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import '../server/loadEnv.js';
import { Database } from '../server/db.js';
import { ensureOrganizationsAndBackfill } from '../server/organizations.js';
import {
  fetchVtexConversationMessages,
  fetchVtexOrderDetail,
  extractShippingFromConversationMessages,
  mapMarketplacePayload,
  persistMappedOrder,
} from '../server/webhooks.js';
import {
  getCor29Config,
  findExistingRemoteInvoiceForOrder,
  applyRemoteInvoiceToLocal,
  applyVtexInvoiceToLocal,
  invoiceFromOrderData,
} from '../server/cor29.js';
import {
  buildSingleVtexInvoicePayload,
  startVtexOrderHandling,
  submitSingleVtexInvoice,
} from '../server/vtexInvoice.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CSV = path.join(ROOT_DIR, 'server', 'data', 'sync-cache', 'sheet-live.csv');

function getArg(argv, flag, fallback = '') {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith('--')) return argv[idx + 1];
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : fallback;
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
        } else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }
  while (rows.length > 0 && !rows[rows.length - 1].some((c) => c !== '')) rows.pop();
  return rows;
}

function parseEmittedFolio(raw = '') {
  const s = String(raw || '').trim();
  const m = s.match(/^Emitida\s+([A-Za-z]+)-?0*(\d+)$/i);
  if (!m) return null;
  const pref = m[1].toUpperCase();
  const num = m[2];
  return {
    raw: s,
    compact: `${pref}${num}`,
    hyphen: `${pref}-${num}`,
    num,
  };
}

async function main() {
  ensureOrganizationsAndBackfill();
  const argv = process.argv.slice(2);
  const orderId = String(getArg(argv, '--order', '')).trim();
  const sheetCsvPath = path.resolve(ROOT_DIR, getArg(argv, '--sheet-csv', DEFAULT_CSV));
  const executeMode = argv.includes('--execute');

  if (!orderId) {
    throw new Error('Uso requerido: node scripts/vtex-invoice-order.mjs --order MKT-... [--sheet-csv <ruta>] [--execute]');
  }
  if (!fs.existsSync(sheetCsvPath)) {
    throw new Error(`No existe CSV de la hoja en ${sheetCsvPath}. Exporta 'Gestion Pedidos' primero.`);
  }

  // 1) Check Excel ('Gestion Pedidos') row — MUST have Guia, Transportadora AND Emitida <folio>
  const csvRows = parseCsvRows(fs.readFileSync(sheetCsvPath, 'utf8'));
  let sheetRow = null;
  for (let i = 1; i < csvRows.length; i++) {
    const r = csvRows[i];
    if (String(r[0] || '').trim() === orderId) {
      sheetRow = {
        rowNum: i + 1,
        pedido: String(r[0] || '').trim(),
        guia: String(r[1] || '').trim(),
        plataforma: String(r[2] || '').trim(),
        transportadora: String(r[3] || '').trim(),
        costo: String(r[4] || '').trim(),
        factura: String(r[5] || '').trim(),
        estadoEnvio: String(r[6] || '').trim(),
        pagoAddi: String(r[7] || '').trim(),
      };
      break;
    }
  }
  if (!sheetRow) {
    throw new Error(`BLOQUEADO: El pedido ${orderId} no existe en la hoja Gestion Pedidos (${sheetCsvPath}).`);
  }
  if (!sheetRow.guia || !sheetRow.transportadora) {
    throw new Error(
      `BLOQUEADO: El pedido ${orderId} (fila ${sheetRow.rowNum}) no tiene guía (${sheetRow.guia || '-'}) o transportadora (${sheetRow.transportadora || '-'}) en el Excel.`
    );
  }
  const sheetFolio = parseEmittedFolio(sheetRow.factura);
  if (!sheetFolio) {
    throw new Error(
      `BLOQUEADO: El pedido ${orderId} (fila ${sheetRow.rowNum}) no tiene factura aceptada en Excel ("${sheetRow.factura}"). Solo se permiten filas en "Emitida FE...".`
    );
  }

  // 2) Live VTEX check
  const vtexDetail = await fetchVtexOrderDetail('undertop017', orderId);
  if (!vtexDetail) {
    throw new Error(`BLOQUEADO: No se encontró el pedido ${orderId} en VTEX (undertop017).`);
  }
  const vtexStatus = String(vtexDetail.status || '').toLowerCase();
  if (vtexStatus !== 'ready-for-handling' && vtexStatus !== 'handling') {
    throw new Error(
      `BLOQUEADO: El pedido ${orderId} está en estado VTEX "${vtexDetail.status}". Solo se permite ready-for-handling o handling.`
    );
  }
  const existingPackages = Array.isArray(vtexDetail?.packageAttachment?.packages)
    ? vtexDetail.packageAttachment.packages
    : [];
  const existingOutput = existingPackages.find(
    (p) => String(p?.type || 'Output').toLowerCase() === 'output' || p?.invoiceNumber
  );
  if (existingOutput) {
    throw new Error(
      `BLOQUEADO (Anti-duplicado): El pedido ${orderId} ya tiene factura/paquete en VTEX (${existingOutput.invoiceNumber || existingOutput.trackingNumber}).`
    );
  }

  // 3) Live COR29 check — confirm ACEPTADA_DIAN for the exact folio in Excel
  const scopedDb = Database.forOrganization('org-undertop', 'UnderTop');
  const localOrder = (scopedDb.find('Order', { external_id: orderId }, { limit: 1 }).items || [])[0] || null;
  let localInv = localOrder
    ? (scopedDb.find('Invoice', { order: localOrder.internal_id }, { limit: 1 }).items || [])[0] || null
    : null;
  const cor29Config = getCor29Config('org-undertop', 'undertop017');

  const syntheticOrderForLookup = {
    ...(localOrder || mapMarketplacePayload('vtex', { ...vtexDetail, Domain: 'undertop017' })),
    vtex_invoice: {
      ...(localOrder?.vtex_invoice || {}),
      invoice_number: sheetFolio.compact,
    },
  };

  const remoteCheck = await findExistingRemoteInvoiceForOrder({
    order: syntheticOrderForLookup,
    invoice: localInv,
    config: cor29Config,
    scopedDb,
    saleDate: String(vtexDetail.creationDate || '').slice(0, 10),
  });

  if (!remoteCheck.isEmitted || !remoteCheck.match) {
    throw new Error(
      `BLOQUEADO: No se confirmó factura ACEPTADA_DIAN en COR29 para ${orderId} / ${sheetFolio.hyphen}.`
    );
  }

  const remoteFolioCompact = `${String(remoteCheck.match.prefijo || 'FE').toUpperCase()}${String(
    remoteCheck.match.numero_factura || ''
  ).replace(/^0+/, '')}`;
  if (remoteFolioCompact !== sheetFolio.compact) {
    throw new Error(
      `BLOQUEADO: Desajuste de folio entre Excel (${sheetFolio.compact}) y COR29 (${remoteFolioCompact}).`
    );
  }

  const orderDocClean = String(vtexDetail.clientProfileData?.document || localOrder?.customer_doc || '').replace(/\D/g, '');
  const remoteDocClean = String(remoteCheck.match.cliente_nit || '').replace(/\D/g, '');
  if (orderDocClean.length >= 5 && remoteDocClean.length >= 5 && orderDocClean !== remoteDocClean) {
    throw new Error(
      `BLOQUEADO: La cédula/NIT del pedido VTEX (${orderDocClean}) no coincide con COR29 ${remoteFolioCompact} (${remoteDocClean}).`
    );
  }

  // 4) Build exact "Enviar una sola factura" payload
  const trackingUrl = localOrder?.shipping_info?.tracking_url || '';
  const payload = buildSingleVtexInvoicePayload({
    vtexDetail,
    invoiceNumber: remoteFolioCompact,
    issuanceDate: remoteCheck.match.fecha_emision || '',
    trackingNumber: sheetRow.guia,
    carrier: sheetRow.transportadora,
    trackingUrl,
    invoiceUrl: 'append.com.co',
  });

  const summary = {
    ok: true,
    mode: executeMode ? 'EXECUTE' : 'DRY_RUN',
    orderId,
    sheetRow: sheetRow.rowNum,
    vtexStatusBefore: vtexDetail.status,
    requiresStartHandling: vtexStatus === 'ready-for-handling',
    cor29Verified: {
      id: remoteCheck.match.id,
      folio: remoteFolioCompact,
      estado: remoteCheck.match.estado,
      fecha_emision: remoteCheck.match.fecha_emision,
      cliente_nit: remoteCheck.match.cliente_nit,
      total: remoteCheck.match.total,
    },
    checksPassed: true,
    payload,
  };

  if (!executeMode) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  // 5) Execute against VTEX and persist updated state in db.json
  let startHandlingResult = null;
  if (vtexStatus === 'ready-for-handling') {
    startHandlingResult = await startVtexOrderHandling('undertop017', orderId);
  }
  const invoiceResult = await submitSingleVtexInvoice('undertop017', orderId, payload);
  const freshDetail = invoiceResult.detail || (await fetchVtexOrderDetail('undertop017', orderId));
  const messages = await fetchVtexConversationMessages('undertop017', orderId);
  const pkgs = Array.isArray(freshDetail?.packageAttachment?.packages)
    ? freshDetail.packageAttachment.packages
    : [];
  const shippingInfo = extractShippingFromConversationMessages(messages, pkgs[0] || null, freshDetail?.status);

  const mapped = mapMarketplacePayload('vtex', {
    ...freshDetail,
    Domain: 'undertop017',
    _shipping_info: {
      ...localOrder?.shipping_info,
      ...shippingInfo,
      tracking_number: sheetRow.guia,
      carrier: sheetRow.transportadora,
      platform: sheetRow.plataforma || localOrder?.shipping_info?.platform || '',
      tracking_url: payload.trackingUrl || localOrder?.shipping_info?.tracking_url || '',
    },
  });

  const { savedOrder } = await persistMappedOrder(mapped, {
    sourceName: 'VTEX Single Invoice',
    autoInvoice: false,
    cor29Sync: false,
    skipPostgres: true,
  });

  if (!localInv) {
    localInv = scopedDb.create('Invoice', {
      order: savedOrder.internal_id,
      company: savedOrder.company || cor29Config.organizationName,
      status: 'issued',
      draft_dirty: false,
      ...invoiceFromOrderData(savedOrder),
    });
  }
  localInv = applyRemoteInvoiceToLocal(localInv, remoteCheck.match, cor29Config);
  applyVtexInvoiceToLocal(localInv, savedOrder, cor29Config);
  Database.flush();

  console.log(
    JSON.stringify(
      {
        ...summary,
        startHandlingResult: startHandlingResult
          ? { httpStatus: startHandlingResult.httpStatus, confirmed: startHandlingResult.confirmed, statusAfter: startHandlingResult.statusAfter }
          : null,
        invoiceResult: {
          httpStatus: invoiceResult.httpStatus,
          confirmedInvoiced: invoiceResult.confirmedInvoiced,
          statusAfter: invoiceResult.statusAfter,
          packagesCount: invoiceResult.packagesAfter.length,
        },
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('[vtex-invoice-order ERROR]', err?.message || err);
  process.exit(1);
});
