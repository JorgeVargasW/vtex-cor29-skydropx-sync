import { fetchVtexOrderDetail, getVtexCredentials, normalizeCarrierName } from './webhooks.js';

const CARRIER_TRACKING_URLS = {
  coordinadora: 'https://coordinadora.com/rastreo/rastreo-de-guia/',
  envia: 'https://envia.co/',
  'inter rapidisimo': 'https://www.interrapidisimo.com/sigue-tu-envio/',
  tcc: 'https://tcc.com.co/rastrear/',
  servientrega: 'https://www.servientrega.com/',
  deprisa: 'https://www.deprisa.com/',
  'append logistics': 'https://logistics.append.com.co',
};

/**
 * Resolve a clean carrier tracking URL, keeping any valid existing URL.
 */
export function resolveCarrierTrackingUrl(carrier = '', existingUrl = '') {
  const existing = String(existingUrl || '').trim();
  if (/^https?:\/\//i.test(existing)) return existing;
  if (/^[a-z0-9.-]+\.[a-z]{2,}/i.test(existing)) return `https://${existing}`;

  const canonical = normalizeCarrierName(carrier) || String(carrier || '').trim();
  const key = canonical
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  return CARRIER_TRACKING_URLS[key] || '';
}

function normalizeIsoDate(rawDate = '') {
  const clean = String(rawDate || '').trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(clean)) return clean;
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    const today = new Date().toISOString().slice(0, 10);
    return clean === today ? new Date().toISOString() : `${clean}T12:00:00.000Z`;
  }
  return new Date().toISOString();
}

/**
 * Build the VTEX OMS payload for "Enviar una sola factura" (single Output invoice for the full order value).
 */
export function buildSingleVtexInvoicePayload({
  vtexDetail,
  invoiceNumber,
  issuanceDate = '',
  trackingNumber,
  carrier,
  trackingUrl = '',
  invoiceUrl = 'append.com.co',
}) {
  if (!vtexDetail?.orderId) {
    throw new Error('vtexDetail válido es requerido para construir la factura VTEX.');
  }
  const cleanInvoiceNumber = String(invoiceNumber || '')
    .trim()
    .replace(/^([A-Za-z]+)-?0*(\d+)$/, (_, p, n) => `${p.toUpperCase()}${n}`);
  if (!cleanInvoiceNumber) {
    throw new Error('invoiceNumber es requerido para facturar en VTEX.');
  }

  const totalCents = Math.round(Number(vtexDetail.value) || 0);
  if (totalCents <= 0) {
    throw new Error(`El pedido ${vtexDetail.orderId} tiene value=${vtexDetail.value} inválido en VTEX.`);
  }

  const cleanCourier = normalizeCarrierName(carrier, trackingUrl, trackingNumber) || String(carrier || '').trim();
  const cleanTracking = String(trackingNumber || '').trim();
  if (!cleanCourier || !cleanTracking) {
    throw new Error('trackingNumber y carrier son obligatorios para enviar la factura en VTEX.');
  }

  const items = Array.isArray(vtexDetail.items)
    ? vtexDetail.items.map((item) => ({
        id: String(item.id),
        quantity: Number(item.quantity) || 1,
        price: Number(item.sellingPrice ?? item.price ?? 0),
      }))
    : [];

  if (!items.length) {
    throw new Error(`El pedido ${vtexDetail.orderId} no tiene ítems en VTEX.`);
  }

  return {
    type: 'Output',
    invoiceNumber: cleanInvoiceNumber,
    invoiceValue: totalCents,
    issuanceDate: normalizeIsoDate(issuanceDate),
    invoiceUrl: String(invoiceUrl || 'append.com.co').trim(),
    invoiceKey: '',
    courier: cleanCourier,
    trackingNumber: cleanTracking,
    trackingUrl: resolveCarrierTrackingUrl(cleanCourier, trackingUrl),
    items,
  };
}

function vtexHeaders(creds) {
  return {
    'X-VTEX-API-AppKey': creds.appKey,
    'X-VTEX-API-AppToken': creds.appToken,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
}

async function pollVtexOrderUntil(accountName, orderId, predicate, { intervalMs = 1500, timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastDetail = null;
  while (Date.now() <= deadline) {
    lastDetail = await fetchVtexOrderDetail(accountName, orderId);
    if (lastDetail && predicate(lastDetail)) {
      return { matched: true, detail: lastDetail };
    }
    if (Date.now() + intervalMs > deadline) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return { matched: false, detail: lastDetail };
}

/**
 * Transition a VTEX order from ready-for-handling to handling via POST /start-handling.
 */
export async function startVtexOrderHandling(accountName, orderId) {
  const creds = getVtexCredentials(accountName);
  if (!creds.configured) {
    throw new Error(`Credenciales VTEX no configuradas para ${accountName}`);
  }
  const url = `https://${creds.account}.vtexcommercestable.com.br/api/oms/pvt/orders/${encodeURIComponent(orderId)}/start-handling`;
  const res = await fetch(url, {
    method: 'POST',
    headers: vtexHeaders(creds),
    signal: AbortSignal.timeout(15000),
  });
  const bodyText = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`VTEX start-handling HTTP ${res.status}: ${bodyText.slice(0, 300)}`);
  }

  const poll = await pollVtexOrderUntil(
    accountName,
    orderId,
    (d) => ['handling', 'invoiced'].includes(String(d.status || '').toLowerCase()),
    { intervalMs: 1500, timeoutMs: 15000 }
  );

  return {
    ok: true,
    httpStatus: res.status,
    confirmed: poll.matched,
    statusAfter: poll.detail?.status || null,
    detail: poll.detail,
  };
}

/**
 * Submit a single Output invoice notification to VTEX OMS and poll until invoiced.
 */
export async function submitSingleVtexInvoice(accountName, orderId, payload) {
  const creds = getVtexCredentials(accountName);
  if (!creds.configured) {
    throw new Error(`Credenciales VTEX no configuradas para ${accountName}`);
  }
  const url = `https://${creds.account}.vtexcommercestable.com.br/api/oms/pvt/orders/${encodeURIComponent(orderId)}/invoice`;
  const res = await fetch(url, {
    method: 'POST',
    headers: vtexHeaders(creds),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });
  const bodyText = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`VTEX invoice HTTP ${res.status}: ${bodyText.slice(0, 300)}`);
  }

  const poll = await pollVtexOrderUntil(
    accountName,
    orderId,
    (d) =>
      String(d.status || '').toLowerCase() === 'invoiced' &&
      Array.isArray(d.packageAttachment?.packages) &&
      d.packageAttachment.packages.length >= 1,
    { intervalMs: 2000, timeoutMs: 20000 }
  );

  return {
    ok: true,
    httpStatus: res.status,
    responseBody: bodyText,
    confirmedInvoiced: poll.matched,
    statusAfter: poll.detail?.status || null,
    packagesAfter: poll.detail?.packageAttachment?.packages || [],
    detail: poll.detail,
  };
}
