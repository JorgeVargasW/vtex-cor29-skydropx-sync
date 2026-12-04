import crypto from 'crypto';
import { Database } from './db.js';

export const COR29_PORTAL_URL = 'https://www.cor29.com';
export const COR29_DEFAULT_API_URL = 'https://rvxnmaminoqoihgpdflc.supabase.co/functions/v1/mcp-server';

const TIMEOUT_MS = 20000;
const ACTIONS = new Set(['test_connection', 'sync', 'push_draft', 'issue', 'credit_note', 'send_email', 'retry']);
const ADMIN_ONLY_ACTIONS = new Set(['push_draft', 'issue', 'credit_note', 'send_email', 'retry']);

const DIAN_LOCATIONS = {
  bogota: { depto: '11', municipio: '11001', ciudad: 'Bogotá' },
  medellin: { depto: '05', municipio: '05001', ciudad: 'Medellín' },
  envigado: { depto: '05', municipio: '05266', ciudad: 'Envigado' },
  itagui: { depto: '05', municipio: '05360', ciudad: 'Itagüí' },
  bello: { depto: '05', municipio: '05088', ciudad: 'Bello' },
  cali: { depto: '76', municipio: '76001', ciudad: 'Cali' },
  barranquilla: { depto: '08', municipio: '08001', ciudad: 'Barranquilla' },
  cartagena: { depto: '13', municipio: '13001', ciudad: 'Cartagena' },
  bucaramanga: { depto: '68', municipio: '68001', ciudad: 'Bucaramanga' },
  pereira: { depto: '66', municipio: '66001', ciudad: 'Pereira' },
  manizales: { depto: '17', municipio: '17001', ciudad: 'Manizales' },
  'santa marta': { depto: '47', municipio: '47001', ciudad: 'Santa Marta' },
  cucuta: { depto: '54', municipio: '54001', ciudad: 'Cúcuta' },
  ibague: { depto: '73', municipio: '73001', ciudad: 'Ibagué' },
  villavicencio: { depto: '50', municipio: '50001', ciudad: 'Villavicencio' },
  chia: { depto: '25', municipio: '25175', ciudad: 'Chía' },
  soacha: { depto: '25', municipio: '25754', ciudad: 'Soacha' },
};

function normalizeLocationText(val = '') {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function resolveDianLocation(cityRaw = '') {
  const cleanCity = String(cityRaw || '').trim();
  const key = normalizeLocationText(cleanCity);
  if (key && DIAN_LOCATIONS[key]) {
    return DIAN_LOCATIONS[key];
  }
  for (const [k, loc] of Object.entries(DIAN_LOCATIONS)) {
    if (key && key.includes(k)) return loc;
  }
  return { depto: '11', municipio: '11001', ciudad: cleanCity || 'Bogotá' };
}

function inferContactIdentification(customer = {}, cleanDoc = '') {
  const name = String(customer?.name || '').trim();
  const explicitType = String(customer?.docType || customer?.tipo_identificacion || '').toUpperCase();
  if (['NIT', 'CC', 'CE', 'PASAPORTE', 'TI', 'RC', 'NIT_OTRO_PAIS'].includes(explicitType)) {
    return {
      tipo_identificacion: explicitType,
      tipo_persona: explicitType === 'NIT' && cleanDoc !== '222222222222' ? 'JURIDICA' : 'NATURAL',
    };
  }
  const looksLikeCompany = /\b(s\.?a\.?s\.?|ltda\.?|s\.?a\.?|e\.?u\.?|cia|corp|inc)\b/i.test(name);
  const looksLikeNit = cleanDoc === '222222222222' || /^(8\d{8}|9\d{8})(-\d)?$/.test(cleanDoc);
  if (looksLikeCompany || looksLikeNit) {
    return {
      tipo_identificacion: 'NIT',
      tipo_persona: cleanDoc === '222222222222' && !looksLikeCompany ? 'NATURAL' : 'JURIDICA',
    };
  }
  return { tipo_identificacion: 'CC', tipo_persona: 'NATURAL' };
}

function parseRpcPayload(text = '') {
  const clean = String(text || '').trim();
  if (!clean) return null;
  if (clean.startsWith('{') || clean.startsWith('[')) {
    try {
      return JSON.parse(clean);
    } catch {
      return null;
    }
  }
  const dataLines = clean.split(/\r?\n/).filter((l) => l.startsWith('data:'));
  for (const line of dataLines.reverse()) {
    try {
      const parsed = JSON.parse(line.slice(5).trim());
      if (parsed?.result || parsed?.error) return parsed;
    } catch {
      // Ignorar eventos SSE incompletos
    }
  }
  return null;
}

export function getCor29Config(organizationId = 'org-append', vtexAccount = '') {
  const cleanVtex = String(vtexAccount || '').trim().toLowerCase();
  const resolvedOrgId =
    cleanVtex === 'undertop017'
      ? 'org-undertop'
      : cleanVtex === 'append637'
        ? 'org-append'
        : organizationId;

  const org = Database.get('Organization', resolvedOrgId) || {};
  const orgCor29 = org.cor29_config || {};
  const configs = Database.forOrganization(resolvedOrgId, org.name).find('ProviderConfig', {}, { limit: 30 }).items || [];
  const cfg = configs.find((c) => c.provider === 'cor29') || configs.find((c) => c.provider === 'crumi') || {};
  const creds = cfg.credentials || {};

  const envUrl =
    resolvedOrgId === 'org-undertop'
      ? process.env.COR29_UNDERTOP017_API_URL
      : resolvedOrgId === 'org-append'
        ? process.env.COR29_API_URL || process.env.CRUMI_MCP_URL
        : '';
  const envToken =
    resolvedOrgId === 'org-undertop'
      ? process.env.COR29_UNDERTOP017_API_TOKEN
      : resolvedOrgId === 'org-append'
        ? process.env.COR29_API_TOKEN || process.env.CRUMI_MCP_TOKEN
        : '';

  let apiUrl = String(creds.api_url || orgCor29.api_url || envUrl || COR29_DEFAULT_API_URL)
    .trim()
    .replace(/\/+$/, '');
  if (!apiUrl || apiUrl === 'https://www.cor29.com/api/mcp') {
    apiUrl = COR29_DEFAULT_API_URL;
  }

  const apiToken = String(creds.api_token || orgCor29.api_token || envToken || '').trim();
  const defaultPrefijo = resolvedOrgId === 'org-undertop' ? 'UT' : 'FE';
  const prefijo =
    String(
      creds.prefijo ||
        orgCor29.prefijo ||
        (resolvedOrgId === 'org-append' ? process.env.COR29_PREFIJO : '') ||
        defaultPrefijo
    )
      .trim()
      .toUpperCase() || defaultPrefijo;
  const resolucion = String(
    creds.resolucion_dian ||
      orgCor29.resolucion_dian ||
      (resolvedOrgId === 'org-append' ? process.env.COR29_RESOLUCION_DIAN : '') ||
      ''
  ).trim();
  const enabled = cfg.enabled !== false && org.active !== false;

  return {
    provider: 'cor29',
    organizationId: resolvedOrgId,
    vtexAccount: resolvedOrgId === 'org-undertop' ? 'undertop017' : 'append637',
    organizationName: org.name || 'Append Colombia SAS',
    portalUrl: COR29_PORTAL_URL,
    apiUrl,
    apiToken,
    prefijo,
    resolucion,
    enabled,
    configured: Boolean(apiToken && apiUrl),
    mode: apiToken ? 'remote' : 'local_dian_sandbox',
  };
}

async function cor29RemoteCall(toolName, args, config, attempts = 2) {
  if (!config?.apiToken || !config?.apiUrl) {
    throw new Error('COR29 no tiene API Token configurado');
  }

  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt++) {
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
          id: Date.now() % 100000,
          method: 'tools/call',
          params: { name: toolName, arguments: args || {} },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });

      const rawText = await res.text();
      const rpc = parseRpcPayload(rawText);
      if (!res.ok) {
        throw new Error(`COR29 HTTP ${res.status}${rpc?.error?.message ? `: ${rpc.error.message}` : ''}`);
      }
      if (rpc?.error) {
        throw new Error(`COR29 RPC: ${rpc.error.message || 'Error desconocido'}`);
      }
      if (rpc?.result?.isError) {
        const msg = (rpc.result.content || []).map((c) => c.text).filter(Boolean).join('\n');
        throw new Error(msg || `COR29 rechazó la operación ${toolName}`);
      }
      if (rpc?.result?.content) {
        const text = rpc.result.content.map((c) => c.text).filter(Boolean).join('\n');
        if (!text) return {};
        try {
          return JSON.parse(text);
        } catch {
          return { message: text };
        }
      }
      return rpc || {};
    } catch (err) {
      lastErr = err;
      if (attempt < attempts - 1) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

export const FIXED_SHIPPING_COP = 18900;

function computeAdjustedInvoiceBreakdown(items = [], order = {}) {
  const hasExplicitTax = Number(order?.totals?.tax || 0) > 0;
  const rawLines = (items || [])
    .filter((i) => String(i?.name || i?.descripcion || '').trim() !== 'Servicio de Envío Nacional')
    .slice(0, 39)
    .map((i) => {
    const qty = Math.max(1, Number(i.qty || i.quantity || 1) || 1);
    const rawUnit = Math.max(0, Number(i.sellingPrice != null ? i.sellingPrice : i.price) || 0);
    return {
      name: String(i.name || i.skuName || 'Producto').trim().slice(0, 500) || 'Producto',
      qty,
      rawWeight: qty * rawUnit,
    };
  });

  const rawSum = rawLines.reduce((s, l) => s + l.rawWeight, 0);
  const orderTotal = Math.max(0, Number(order?.total || 0) || 0);
  const fallbackShipping = Math.max(0, Number(order?.totals?.shipping ?? order?.shipping_cost ?? 0) || 0);
  const shipping = orderTotal > FIXED_SHIPPING_COP ? FIXED_SHIPPING_COP : fallbackShipping;
  const productsTotalWithIva = orderTotal > shipping ? orderTotal - shipping : rawSum;

  let allocated = 0;
  const productLines = rawLines.map((line, idx) => {
    const isLast = idx === rawLines.length - 1;
    let lineTotalWithIva;
    if (isLast) {
      lineTotalWithIva = Math.max(0, productsTotalWithIva - allocated);
    } else if (rawSum > 0) {
      lineTotalWithIva = Math.round((productsTotalWithIva * line.rawWeight) / rawSum);
    } else {
      lineTotalWithIva = Math.round(productsTotalWithIva / rawLines.length);
    }
    allocated += lineTotalWithIva;

    const unitWithIva = lineTotalWithIva / line.qty;
    const baseUnitPrice = hasExplicitTax
      ? Math.round(unitWithIva * 100) / 100
      : Math.round((unitWithIva / 1.19) * 100) / 100;
    const baseTotal = baseUnitPrice * line.qty;

    return {
      name: line.name,
      qty: line.qty,
      unitPriceWithIva: Math.round(unitWithIva),
      lineTotalWithIva,
      baseUnitPrice,
      baseTotal,
    };
  });

  const total = orderTotal > 0 ? orderTotal : productsTotalWithIva + shipping;
  const subtotalBase = Math.round(productLines.reduce((s, l) => s + l.baseTotal, 0) + shipping);
  const tax = Math.max(0, total - subtotalBase);

  return { productLines, shipping, subtotal: subtotalBase, tax, total };
}

export function buildCor29Items(items = [], order = {}) {
  const { productLines, shipping } = computeAdjustedInvoiceBreakdown(items, order);
  const source = productLines.map((line) => ({
    descripcion: line.name,
    cantidad: line.qty,
    precio_unitario: line.baseUnitPrice,
    iva_porcentaje: 19,
  }));
  if (shipping > 0 && source.length < 40) {
    source.push({
      descripcion: 'Servicio de Envío Nacional',
      cantidad: 1,
      precio_unitario: shipping,
      iva_porcentaje: 0,
    });
  }
  return source;
}

export function invoiceFromOrderData(order = {}) {
  const { productLines, shipping, subtotal, tax, total } = computeAdjustedInvoiceBreakdown(order?.items || [], order);
  const items = productLines.map((line) => ({
    name: line.name,
    qty: line.qty,
    price: line.unitPriceWithIva,
  }));
  if (shipping > 0) {
    items.push({
      name: 'Servicio de Envío Nacional',
      qty: 1,
      price: shipping,
    });
  }

  return {
    customer_data: {
      name: order?.customer_name || 'Cliente Consumidor Final',
      doc: order?.customer_doc || '222222222222',
      email: order?.customer_email || '',
      phone: order?.customer_phone || '',
    },
    items,
    subtotal,
    tax,
    total,
  };
}

function getNextFolioNumber(organizationId = 'org-append') {
  const all = Database.forOrganization(organizationId).find('Invoice', {}, { limit: 2000 }).items || [];
  let maxNum = 1000;
  for (const inv of all) {
    const n = Number(inv.crumi_numero || 0);
    if (Number.isFinite(n) && n > maxNum) maxNum = n;
  }
  return String(maxNum + 1);
}

function generateCufe({ prefijo, numero, orderId, total, doc }) {
  return crypto
    .createHash('sha384')
    .update(`COR29|${prefijo}|${numero}|${orderId}|${total}|${doc}|${Date.now()}`)
    .digest('hex');
}

async function syncInvoiceToPostgres(invoice) {
  if (!process.env.DATABASE_URL || !invoice?.id) return;
  try {
    const { PrismaClient } = await import('@prisma/client');
    const prisma = new PrismaClient();
    try {
      await prisma.invoice.upsert({
        where: { id: invoice.id },
        update: {
          organizationId: invoice.organizationId || 'org-append',
          order: invoice.order,
          company: invoice.company || null,
          status: invoice.status || 'draft',
          folio: invoice.folio || null,
          customer_data: invoice.customer_data || null,
          items: invoice.items || null,
          subtotal: Number(invoice.subtotal) || 0,
          tax: Number(invoice.tax) || 0,
          total: Number(invoice.total) || 0,
          pdf_url: invoice.pdf_url || null,
          xml_url: invoice.xml_url || null,
          crumii_id: invoice.crumi_id || null,
          crumii_numero: invoice.crumi_numero || null,
          crumii_prefijo: invoice.crumi_prefijo || null,
          crumii_url: invoice.crumi_url || COR29_PORTAL_URL,
          cufe: invoice.cufe || null,
          dian_status: invoice.dian_status || null,
          payment_status: invoice.payment_status || null,
          total_paid: invoice.total_paid != null ? Number(invoice.total_paid) : null,
          last_sync: invoice.last_sync ? new Date(invoice.last_sync) : new Date(),
          sync_error: invoice.sync_error || null,
          draft_dirty: Boolean(invoice.draft_dirty),
          credit_note: invoice.credit_note || null,
          pending_action: invoice.pending_action || null,
          pending_payload: invoice.pending_payload || null,
        },
        create: {
          id: invoice.id,
          organizationId: invoice.organizationId || 'org-append',
          order: invoice.order,
          company: invoice.company || null,
          status: invoice.status || 'draft',
          folio: invoice.folio || null,
          customer_data: invoice.customer_data || null,
          items: invoice.items || null,
          subtotal: Number(invoice.subtotal) || 0,
          tax: Number(invoice.tax) || 0,
          total: Number(invoice.total) || 0,
          pdf_url: invoice.pdf_url || null,
          xml_url: invoice.xml_url || null,
          crumii_id: invoice.crumi_id || null,
          crumii_numero: invoice.crumi_numero || null,
          crumii_prefijo: invoice.crumi_prefijo || null,
          crumii_url: invoice.crumi_url || COR29_PORTAL_URL,
          cufe: invoice.cufe || null,
          dian_status: invoice.dian_status || null,
          payment_status: invoice.payment_status || null,
          total_paid: invoice.total_paid != null ? Number(invoice.total_paid) : null,
          last_sync: invoice.last_sync ? new Date(invoice.last_sync) : new Date(),
          sync_error: invoice.sync_error || null,
          draft_dirty: Boolean(invoice.draft_dirty),
          credit_note: invoice.credit_note || null,
          pending_action: invoice.pending_action || null,
          pending_payload: invoice.pending_payload || null,
        },
      });
    } finally {
      await prisma.$disconnect();
    }
  } catch {
    // Fallback seguro cuando PostgreSQL/Prisma Client no está conectado localmente
  }
}

function extractContactRows(search) {
  return Array.isArray(search)
    ? search
    : search?.contactos || search?.rows || search?.resultados || search?.data || [];
}

async function resolveOrCreateRemoteContact(customer, config, shippingAddress = {}) {
  const doc = String(customer?.doc || '').replace(/\s/g, '');
  const cleanName = String(customer?.name || 'Consumidor Final').trim();
  const rawQuery = doc.length >= 5 ? doc : cleanName;
  const q = rawQuery.length >= 2 ? rawQuery.slice(0, 80) : '222222222222';

  const search = await cor29RemoteCall('buscar_contacto', { q, limite: 10 }, config, 1);
  const rows = extractContactRows(search);
  const exactDocMatch =
    doc &&
    rows.find((c) => String(c.numero_identificacion || c.nit || c.identificacion || '').replace(/\s/g, '') === doc);
  const existing = exactDocMatch || (doc.length < 5 ? rows.find((c) => c.es_cliente === true) || rows[0] : null);
  const existingId = existing?.id || existing?.contacto_id;
  if (existingId) return existingId;

  const targetDoc = (doc || '222222222222').slice(0, 30);
  const { tipo_identificacion, tipo_persona } = inferContactIdentification(customer, targetDoc);
  const loc = resolveDianLocation(shippingAddress?.city || customer?.city || '');
  const emailCandidate = String(customer?.email || '').trim();
  const validEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailCandidate)
    ? emailCandidate.slice(0, 200)
    : 'facturacion@append.com.co';
  const street = [shippingAddress?.street, shippingAddress?.number, shippingAddress?.complement]
    .filter(Boolean)
    .join(' ')
    .trim();

  const payload = {
    nombre: (cleanName || 'Cliente Tienda').slice(0, 200),
    tipo_identificacion,
    numero_identificacion: targetDoc,
    tipo_persona,
    email: validEmail,
    direccion: (street || String(customer?.address || '') || 'Calle Principal').slice(0, 200),
    ciudad: loc.ciudad.slice(0, 80),
    pais: 'CO',
    codigo_depto_dian: loc.depto,
    codigo_municipio_dian: loc.municipio,
    es_cliente: true,
  };
  if (customer?.phone) {
    payload.telefono = String(customer.phone).trim().slice(0, 40);
  }

  try {
    const created = await cor29RemoteCall('crear_contacto', payload, config, 1);
    const createdId = created?.id || created?.contacto_id || created?.contacto?.id;
    if (createdId) return createdId;
  } catch (err) {
    // Si falla por NIT/CC duplicado u otro detalle, reintentar búsqueda por doc y luego Consumidor Final
    if (doc.length >= 5) {
      const retryDoc = extractContactRows(
        await cor29RemoteCall('buscar_contacto', { q: doc.slice(0, 80), limite: 10 }, config, 1).catch(() => ({}))
      );
      const docMatch = retryDoc.find(
        (c) => String(c.numero_identificacion || c.nit || c.identificacion || '').replace(/\s/g, '') === doc
      );
      if (docMatch?.id || docMatch?.contacto_id) return docMatch.id || docMatch.contacto_id;
    }
    const cfSearch = extractContactRows(
      await cor29RemoteCall('buscar_contacto', { q: '222222', limite: 5 }, config, 1).catch(() => ({}))
    );
    const cfMatch = cfSearch.find((c) => String(c.numero_identificacion || '').includes('222222')) || cfSearch[0];
    if (cfMatch?.id || cfMatch?.contacto_id) return cfMatch.id || cfMatch.contacto_id;
    throw err;
  }

  return null;
}

function recordFiscalAudit(order, user, action, result, details, organizationId = null) {
  const orgId = organizationId || order?.organizationId || 'org-append';
  return Database.forOrganization(orgId, order?.company).create('AuditEvent', {
    order: order.internal_id,
    company: order.company || 'Append Colombia SAS',
    user_name: user?.full_name || user?.name || user?.email || 'Sistema',
    action,
    result,
    details: String(details || '').slice(0, 900),
  });
}

function isInvoiceLockedOrIssued(invoice) {
  if (!invoice) return false;
  const st = String(invoice.status || '').toLowerCase();
  const dian = String(invoice.dian_status || '').toUpperCase();
  return (
    ['issued', 'paid', 'modified', 'cancelled'].includes(st) ||
    ['ACEPTADA_DIAN', 'ACEPTADA', 'ANULADA', 'CON_DEV_PARCIAL'].includes(dian)
  );
}

function normalizeMatchText(val = '') {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function dateWindowAround(rawDate = '') {
  const m = String(rawDate || '').match(/(\d{4}-\d{2}-\d{2})/);
  if (!m) return null;
  const base = new Date(`${m[1]}T00:00:00Z`);
  if (Number.isNaN(base.getTime())) return null;
  const from = new Date(base);
  from.setUTCDate(from.getUTCDate() - 7);
  const to = new Date(base);
  to.setUTCDate(to.getUTCDate() + 60);
  const todayStr = new Date().toISOString().slice(0, 10);
  const hasta = to.toISOString().slice(0, 10) > todayStr ? todayStr : to.toISOString().slice(0, 10);
  return { desde: from.toISOString().slice(0, 10), hasta };
}

async function fetchRemoteInvoicesPool(config, { desde = '', hasta = '' } = {}) {
  if (!config?.configured) return [];
  const queries = [
    { estado: 'ACEPTADA_DIAN', limite: 100 },
    { estado: 'BORRADOR', limite: 100 },
  ];
  if (desde && hasta) {
    const start = new Date(`${desde}T00:00:00Z`);
    const end = new Date(`${hasta}T00:00:00Z`);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && start <= end) {
      const SLICE_DAYS = 15;
      const MAX_SLICES = 6;
      let cursor = new Date(start);
      for (let idx = 0; idx < MAX_SLICES && cursor <= end; idx++) {
        const sliceEnd = new Date(cursor);
        sliceEnd.setUTCDate(sliceEnd.getUTCDate() + SLICE_DAYS);
        const cappedEnd = sliceEnd > end ? end : sliceEnd;
        queries.push({
          estado: 'ACEPTADA_DIAN',
          desde: cursor.toISOString().slice(0, 10),
          hasta: cappedEnd.toISOString().slice(0, 10),
          limite: 100,
        });
        cursor = new Date(cappedEnd);
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    } else {
      queries.push({ estado: 'ACEPTADA_DIAN', desde, hasta, limite: 100 });
    }
  }
  const byId = new Map();
  for (const args of queries) {
    try {
      const list = await cor29RemoteCall('listar_facturas', args, config, 1);
      for (const f of Array.isArray(list?.facturas) ? list.facturas : []) {
        if (f?.id && !byId.has(f.id)) byId.set(f.id, f);
      }
    } catch {
      // Continuar con las demás consultas si una ventana falla
    }
  }
  return Array.from(byId.values());
}

export function extractVtexInvoiceInfo(order = {}) {
  const vi = order?.vtex_invoice || {};
  const invoiceNumber = String(vi.invoice_number || vi.invoiceNumber || '').trim();
  const strippedNum = invoiceNumber.replace(/^[a-zA-Z]+-?/, '').replace(/^0+/, '');
  const numberOnly = strippedNum || invoiceNumber.replace(/\D/g, '');
  const rawStatus = String(order?.original_status || '').toLowerCase();
  const status = String(order?.status || '').toLowerCase();
  const isVtexInvoiced = rawStatus === 'invoiced' || status === 'enviado' || Boolean(invoiceNumber);
  return {
    isVtexInvoiced,
    invoiceNumber,
    numberOnly,
    invoiceValue: vi.invoice_value ?? null,
    issuanceDate: String(vi.issuance_date || '').trim(),
    invoiceUrl: String(vi.invoice_url || '').trim(),
    invoiceKey: String(vi.invoice_key || '').trim(),
  };
}

function matchesVtexInvoiceNumber(remoteFactura, vtexInfo) {
  if (!vtexInfo?.numberOnly && !vtexInfo?.invoiceNumber) return false;
  const remNum = String(remoteFactura?.numero_factura || '').trim().replace(/^0+/, '');
  const remFolio = `${remoteFactura?.prefijo || ''}-${remoteFactura?.numero_factura || ''}`.toLowerCase();
  const vtexRaw = vtexInfo.invoiceNumber.toLowerCase();
  const vtexCompact = vtexRaw.replace(/[^a-z0-9]/g, '');
  const remFolioCompact = remFolio.replace(/[^a-z0-9]/g, '');
  return (
    (vtexInfo.numberOnly && remNum === vtexInfo.numberOnly) ||
    (vtexRaw && (remFolio === vtexRaw || remFolioCompact === vtexCompact))
  );
}

export async function findExistingRemoteInvoiceForOrder({
  order,
  invoice = null,
  config,
  scopedDb,
  saleDate = '',
  cachedRemote = null,
}) {
  if (!config?.configured || !order) return { match: null, isEmitted: false };

  const win = dateWindowAround(saleDate || order.created_date || '');
  const pool = Array.isArray(cachedRemote)
    ? cachedRemote
    : await fetchRemoteInvoicesPool(config, win || {});

  const linkedByOtherOrders = new Set(
    (scopedDb.find('Invoice', {}, { limit: 1000 }).items || [])
      .filter((i) => i.crumi_id && i.order !== order.internal_id)
      .map((i) => i.crumi_id)
  );

  const cleanDoc = String(order.customer_doc || invoice?.customer_data?.doc || '').replace(/\s/g, '');
  const cleanName = normalizeMatchText(order.customer_name || invoice?.customer_data?.name || '');
  const orderTotal = Number(order.total || invoice?.total || 0);
  const vtexInfo = extractVtexInvoiceInfo(order);

  const candidates = pool.filter((f) => {
    const estado = String(f.estado || '').toUpperCase();
    if (estado === 'ANULADA') return false;
    if (invoice?.crumi_id && f.id === invoice.crumi_id) return true;
    if (linkedByOtherOrders.has(f.id)) return false;

    if (matchesVtexInvoiceNumber(f, vtexInfo)) return true;

    const remoteDoc = String(f.cliente_nit || '').replace(/\s/g, '');
    const remoteName = normalizeMatchText(f.cliente_nombre || '');
    const docMatches = cleanDoc.length >= 5 && remoteDoc === cleanDoc;
    const nameMatches = !docMatches && !cleanDoc && cleanName.length >= 4 && remoteName === cleanName;
    if (!docMatches && !nameMatches) return false;

    const remoteTotal = Number(f.total || 0);
    return orderTotal <= 0 || Math.abs(remoteTotal - orderTotal) <= 50;
  });

  if (!candidates.length) return { match: null, isEmitted: false };

  const rank = (f) => {
    const est = String(f.estado || '').toUpperCase();
    const isEmitted = est === 'ACEPTADA_DIAN' || est === 'ACEPTADA' ? 2 : 1;
    const isVtexMatch = matchesVtexInvoiceNumber(f, vtexInfo) ? 100 : 0;
    const isSameId = invoice?.crumi_id && f.id === invoice.crumi_id ? 1 : 0;
    return isVtexMatch + isEmitted * 10 + isSameId;
  };
  candidates.sort((a, b) => {
    const diff = rank(b) - rank(a);
    if (diff !== 0) return diff;
    return String(b.fecha_emision || '').localeCompare(String(a.fecha_emision || ''));
  });

  const match = candidates[0];
  const st = String(match.estado || '').toUpperCase();
  return {
    match,
    isEmitted: st === 'ACEPTADA_DIAN' || st === 'ACEPTADA',
  };
}

export function applyVtexInvoiceToLocal(invoice, order, config) {
  const vtexInfo = extractVtexInvoiceInfo(order);
  if (!vtexInfo.isVtexInvoiced) return invoice;
  const localPaid = String(invoice.payment_status || '').toUpperCase() === 'PAGADA';
  const nextNumero =
    invoice.crumi_numero && invoice.crumi_numero !== '0'
      ? invoice.crumi_numero
      : vtexInfo.numberOnly || invoice.crumi_numero || '';
  const nextFolio =
    invoice.folio ||
    vtexInfo.invoiceNumber ||
    (nextNumero && Number(nextNumero) > 0 ? `${config.prefijo}-${nextNumero}` : '');
  const nextDian =
    invoice.dian_status && invoice.dian_status !== 'BORRADOR' ? invoice.dian_status : 'ACEPTADA_DIAN';

  return Database.update('Invoice', invoice.id, {
    ...(nextFolio ? { folio: nextFolio } : {}),
    ...(nextNumero ? { crumi_numero: nextNumero } : {}),
    crumi_prefijo: invoice.crumi_prefijo || config.prefijo,
    cufe: invoice.cufe || vtexInfo.invoiceKey || '',
    pdf_url: invoice.pdf_url || vtexInfo.invoiceUrl || '',
    dian_status: nextDian,
    status: localPaid ? 'paid' : 'issued',
    draft_dirty: false,
    vtex_invoice: order.vtex_invoice || invoice.vtex_invoice || null,
    last_sync: new Date().toISOString(),
    sync_error: '',
  });
}

export function applyRemoteInvoiceToLocal(invoice, remoteMatch, config) {
  const estado = String(remoteMatch.estado || '').toUpperCase();
  const isEmitted = estado === 'ACEPTADA_DIAN' || estado === 'ACEPTADA';
  const isCancelled = estado === 'ANULADA';
  const prefijo = remoteMatch.prefijo || invoice.crumi_prefijo || config.prefijo;
  const numero = String(remoteMatch.numero_factura || invoice.crumi_numero || '0');
  const hasNum = Number(numero) > 0;
  const localPaid =
    String(invoice.payment_status || '').toUpperCase() === 'PAGADA' ||
    String(remoteMatch.estado_pago || '').toUpperCase() === 'PAGADA';

  return Database.update('Invoice', invoice.id, {
    crumi_id: remoteMatch.id || invoice.crumi_id,
    crumi_numero: numero,
    crumi_prefijo: prefijo,
    ...(hasNum ? { folio: `${prefijo}-${numero}` } : {}),
    cufe: remoteMatch.cufe || invoice.cufe || '',
    dian_status: remoteMatch.estado || invoice.dian_status,
    status: isCancelled ? 'cancelled' : isEmitted ? (localPaid ? 'paid' : 'issued') : 'draft',
    payment_status: localPaid ? 'PAGADA' : remoteMatch.estado_pago || invoice.payment_status,
    draft_dirty: isEmitted || isCancelled ? false : Boolean(invoice.draft_dirty),
    last_sync: new Date().toISOString(),
    sync_error: '',
  });
}

export async function testCor29Connection(organizationId = 'org-append') {
  const config = getCor29Config(organizationId);
  if (!config.enabled) {
    return {
      ok: false,
      connected: false,
      mode: 'disabled',
      organizationId: config.organizationId,
      organizationName: config.organizationName,
      portal_url: config.portalUrl,
      api_url: config.apiUrl,
      error: 'El proveedor COR29 / Crumi está deshabilitado en Configuración.',
    };
  }

  if (config.configured) {
    try {
      const dian = await cor29RemoteCall('estado_dian', {}, config, 1);
      return {
        ok: true,
        connected: true,
        mode: 'remote',
        configured_token: true,
        organizationId: config.organizationId,
        organizationName: config.organizationName,
        portal_url: config.portalUrl,
        api_url: config.apiUrl,
        prefijo: config.prefijo,
        dian: {
          estado_general: dian?.estado_general || 'ACTIVO',
          proveedor: 'COR29',
          ...dian,
        },
        message: 'Conectado correctamente a la API de facturación electrónica COR29.',
      };
    } catch (err) {
      return {
        ok: false,
        connected: false,
        mode: 'remote_error',
        configured_token: true,
        organizationId: config.organizationId,
        organizationName: config.organizationName,
        portal_url: config.portalUrl,
        api_url: config.apiUrl,
        error: err.message,
      };
    }
  }

  // Sin token externo aún: verificar conectividad HTTP con cor29.com si hay red o informar modo sandbox operativo
  let portalReachable = false;
  try {
    const ping = await fetch(COR29_PORTAL_URL, {
      method: 'HEAD',
      signal: AbortSignal.timeout(5000),
    });
    portalReachable = ping.ok || ping.status < 500;
  } catch {
    portalReachable = false;
  }

  return {
    ok: true,
    connected: true,
    configured_token: false,
    portal_reachable: portalReachable,
    mode: 'local_dian_sandbox',
    organizationId: config.organizationId,
    organizationName: config.organizationName,
    portal_url: config.portalUrl,
    api_url: config.apiUrl,
    prefijo: config.prefijo,
    dian: {
      estado_general: 'SANDBOX_ACTIVO',
      proveedor: 'COR29',
      recomendacion: 'Configura tu API Token de COR29 en Configuración para emitir documentos reales ante la DIAN.',
    },
    message: portalReachable
      ? `COR29 (https://www.cor29.com) accesible para ${config.organizationName}. Falta agregar tu API Token en Configuración para emisión real ante la DIAN (modo sandbox local operativo).`
      : `Modo sandbox fiscal COR29 activo localmente para ${config.organizationName}. Agrega tu API Token de COR29 en Configuración para transmisión directa en producción.`,
  };
}

export async function handleCor29Invoice({ action, orderId, body = {}, user = null, organizationId = 'org-append' }) {
  const act = String(action || '').trim();
  if (!ACTIONS.has(act)) {
    return { status: 400, body: { error: `Acción inválida: ${act}` } };
  }

  if (act === 'test_connection') {
    const conn = await testCor29Connection(organizationId);
    return { status: conn.ok ? 200 : 502, body: conn };
  }

  if (ADMIN_ONLY_ACTIONS.has(act) && user && user.role && user.role !== 'admin') {
    return {
      status: 403,
      body: { error: 'Solo un administrador puede operar la facturación electrónica COR29 / DIAN.' },
    };
  }

  if (!orderId) {
    return { status: 400, body: { error: 'orderId requerido' } };
  }

  const org = Database.get('Organization', organizationId);
  const scopedDb = Database.forOrganization(organizationId, org?.name);

  const order =
    (scopedDb.find('Order', { internal_id: orderId }, { limit: 1 }).items || [])[0] ||
    scopedDb.get('Order', orderId);
  if (!order) {
    return { status: 404, body: { error: 'Pedido no encontrado en la organización activa' } };
  }

  const effectiveOrgId =
    order?.vtex_account === 'undertop017'
      ? 'org-undertop'
      : order?.vtex_account === 'append637'
        ? 'org-append'
        : order?.organizationId || organizationId;
  const config = getCor29Config(effectiveOrgId, order?.vtex_account || '');
  let invoice =
    (scopedDb.find('Invoice', { order: order.internal_id }, { limit: 1 }).items || [])[0] ||
    (scopedDb.find('Invoice', { order: orderId }, { limit: 1 }).items || [])[0] ||
    null;

  // ── 1) SYNC ────────────────────────────────────────────────────────────────
  if (act === 'sync') {
    let remoteDian = {
      estado_general: config.configured ? 'ACTIVO' : 'SANDBOX_ACTIVO',
      proveedor: 'COR29',
      portal_url: COR29_PORTAL_URL,
    };

    const vtexInfo = extractVtexInvoiceInfo(order);
    if (config.configured) {
      try {
        const dian = await cor29RemoteCall('estado_dian', {}, config, 1);
        if (dian) remoteDian = { ...remoteDian, ...dian };
        if (invoice?.crumi_id || order?.customer_doc || order?.customer_name || vtexInfo.isVtexInvoiced) {
          const { match } = await findExistingRemoteInvoiceForOrder({
            order,
            invoice,
            config,
            scopedDb,
          });
          if (match) {
            if (!invoice) {
              invoice = scopedDb.create('Invoice', {
                order: order.internal_id,
                company: order.company || config.organizationName,
                status: 'draft',
                draft_dirty: false,
                ...invoiceFromOrderData(order),
              });
            }
            invoice = applyRemoteInvoiceToLocal(invoice, match, config);
            if (vtexInfo.isVtexInvoiced) {
              invoice = applyVtexInvoiceToLocal(invoice, order, config);
            }
            await syncInvoiceToPostgres(invoice);
          } else if (vtexInfo.isVtexInvoiced) {
            if (!invoice) {
              invoice = scopedDb.create('Invoice', {
                order: order.internal_id,
                company: order.company || config.organizationName,
                status: 'issued',
                draft_dirty: false,
                ...invoiceFromOrderData(order),
              });
            }
            invoice = applyVtexInvoiceToLocal(invoice, order, config);
            await syncInvoiceToPostgres(invoice);
          }
        }
      } catch (err) {
        remoteDian.error = err.message;
      }
    } else if (vtexInfo.isVtexInvoiced) {
      if (!invoice) {
        invoice = scopedDb.create('Invoice', {
          order: order.internal_id,
          company: order.company || config.organizationName,
          status: 'issued',
          draft_dirty: false,
          ...invoiceFromOrderData(order),
        });
      }
      invoice = applyVtexInvoiceToLocal(invoice, order, config);
      await syncInvoiceToPostgres(invoice);
    } else if (invoice) {
      invoice = Database.update('Invoice', invoice.id, {
        last_sync: new Date().toISOString(),
      });
      await syncInvoiceToPostgres(invoice);
    }

    return {
      status: 200,
      body: {
        found: Boolean(invoice),
        invoice,
        dian: remoteDian,
        portal_url: COR29_PORTAL_URL,
        mode: config.mode,
        message: invoice
          ? `Estado sincronizado con COR29: ${invoice.dian_status || 'BORRADOR'}`
          : 'Sin factura creada aún para este pedido.',
      },
    };
  }

  // ── 2) PUSH DRAFT ──────────────────────────────────────────────────────────
  if (act === 'push_draft') {
    if (!invoice) {
      invoice = scopedDb.create('Invoice', {
        order: order.internal_id,
        company: order.company || config.organizationName,
        status: 'draft',
        draft_dirty: true,
        ...invoiceFromOrderData(order),
      });
    }

    if (isInvoiceLockedOrIssued(invoice)) {
      return {
        status: 409,
        body: {
          error:
            'La factura ya fue emitida ante la DIAN: su edición está bloqueada y solo puede corregirse mediante Nota Crédito.',
        },
      };
    }

    const vtexInfo = extractVtexInvoiceInfo(order);
    if (config.configured) {
      const remoteCheck = await findExistingRemoteInvoiceForOrder({
        order,
        invoice,
        config,
        scopedDb,
      });
      if (remoteCheck.isEmitted && remoteCheck.match) {
        let synced = applyRemoteInvoiceToLocal(invoice, remoteCheck.match, config);
        if (vtexInfo.isVtexInvoiced) synced = applyVtexInvoiceToLocal(synced, order, config);
        await syncInvoiceToPostgres(synced);
        recordFiscalAudit(
          order,
          user,
          'duplicado_evitado_cor29',
          'exito',
          `Factura ya emitida en COR29 (${synced.folio || synced.crumi_id}): vinculada sin crear borrador duplicado`
        );
        return {
          status: 200,
          body: {
            invoice: synced,
            already_issued: true,
            portal_url: synced.crumi_url || COR29_PORTAL_URL,
            mode: config.mode,
            message: `El pedido ya tiene la factura emitida ${synced.folio || ''} en COR29; se vinculó sin crear duplicado.`,
          },
        };
      }
      if (vtexInfo.isVtexInvoiced) {
        const lockedFromVtex = applyVtexInvoiceToLocal(invoice, order, config);
        await syncInvoiceToPostgres(lockedFromVtex);
        recordFiscalAudit(
          order,
          user,
          'duplicado_evitado_vtex',
          'exito',
          `Pedido ya facturado en VTEX (${lockedFromVtex.folio || order.external_id}): bloqueado sin crear borrador en COR29`
        );
        return {
          status: 200,
          body: {
            invoice: lockedFromVtex,
            already_issued: true,
            portal_url: lockedFromVtex.crumi_url || COR29_PORTAL_URL,
            mode: config.mode,
            message: `El pedido ya está facturado en VTEX (${lockedFromVtex.folio || order.external_id}); no se creó borrador duplicado.`,
          },
        };
      }
      if (remoteCheck.match && !invoice.crumi_id && !invoice.draft_dirty) {
        const linked = applyRemoteInvoiceToLocal(invoice, remoteCheck.match, config);
        await syncInvoiceToPostgres(linked);
        return {
          status: 200,
          body: {
            invoice: linked,
            already_drafted: true,
            portal_url: linked.crumi_url || COR29_PORTAL_URL,
            mode: config.mode,
            message: 'Se vinculó el borrador existente en COR29 sin crear duplicado.',
          },
        };
      }
    } else if (vtexInfo.isVtexInvoiced) {
      const lockedFromVtex = applyVtexInvoiceToLocal(invoice, order, config);
      await syncInvoiceToPostgres(lockedFromVtex);
      return {
        status: 200,
        body: {
          invoice: lockedFromVtex,
          already_issued: true,
          portal_url: lockedFromVtex.crumi_url || COR29_PORTAL_URL,
          mode: config.mode,
          message: `El pedido ya está facturado en VTEX (${lockedFromVtex.folio || order.external_id}).`,
        },
      };
    }

    if (invoice.crumi_id && String(invoice.dian_status || '').toUpperCase() === 'BORRADOR' && !invoice.draft_dirty) {
      return {
        status: 200,
        body: {
          invoice,
          portal_url: COR29_PORTAL_URL,
          message: 'El borrador ya está sincronizado en COR29 sin cambios pendientes.',
        },
      };
    }

    const sourceItems = invoice.items?.length ? invoice.items : invoiceFromOrderData(order).items;
    const cor29Items = buildCor29Items(sourceItems, order);
    if (!cor29Items.length) {
      return { status: 400, body: { error: 'El borrador de factura no contiene ítems válidos.' } };
    }

    let draftId = `cor29-draft-${crypto.randomUUID().slice(0, 12)}`;
    let draftUrl = COR29_PORTAL_URL;

    if (config.configured) {
      try {
        const contactoId = await resolveOrCreateRemoteContact(
          invoice.customer_data || {
            name: order.customer_name,
            doc: order.customer_doc,
            email: order.customer_email,
            phone: order.customer_phone,
          },
          config,
          order.shipping_address || {}
        );
        const isPaid =
          String(invoice.payment_status || '').toUpperCase() === 'PAGADA' ||
          Boolean(invoice.addi_settlement) ||
          String(body?.forma_pago || '').toUpperCase() === 'CONTADO' ||
          ['pagado', 'en_preparacion', 'en_empaque', 'listo_despacho', 'enviado', 'entregado'].includes(
            String(order.status || '').toLowerCase()
          );
        const baseObs = body?.observaciones || `Pedido ${order.external_id || order.internal_id}`;
        const draftPayload = {
          contacto_id: contactoId,
          forma_pago: isPaid ? 'CONTADO' : 'CREDITO',
          ...(isPaid ? { medio_pago: String(body?.medio_pago || '47').slice(0, 3) } : {}),
          observaciones: String(baseObs).slice(0, 2000),
          items: cor29Items,
        };
        const res = await cor29RemoteCall('crear_borrador_factura', draftPayload, config, 1);
        draftId = res?.id || res?.factura_id || res?.factura?.id || draftId;
        draftUrl = res?.url || res?.portal_url || COR29_PORTAL_URL;
      } catch (err) {
        const failed = Database.update('Invoice', invoice.id, { sync_error: err.message });
        recordFiscalAudit(order, user, 'borrador_factura_crumi', 'error', `Error en COR29: ${err.message}`);
        return {
          status: 502,
          body: { invoice: failed, error: `No se pudo crear el borrador en COR29: ${err.message}` },
        };
      }
    }

    const updated = Database.update('Invoice', invoice.id, {
      crumi_id: String(draftId),
      crumi_numero: '0',
      crumi_prefijo: config.prefijo,
      crumi_url: draftUrl,
      dian_status: 'BORRADOR',
      status: 'draft',
      draft_dirty: false,
      ...(invoice.payment_status ? { payment_status: invoice.payment_status } : {}),
      ...(invoice.total_paid != null ? { total_paid: invoice.total_paid } : {}),
      last_sync: new Date().toISOString(),
      sync_error: '',
    });
    await syncInvoiceToPostgres(updated);
    recordFiscalAudit(
      order,
      user,
      'borrador_factura_crumi',
      'exito',
      `Borrador creado en COR29 (${draftId}) [${config.mode}]`
    );

    return {
      status: 200,
      body: {
        invoice: updated,
        portal_url: draftUrl,
        mode: config.mode,
        message: 'Borrador creado en COR29. Listo para emitir ante la DIAN.',
      },
    };
  }

  if (!invoice) {
    return { status: 404, body: { error: 'Este pedido aún no tiene factura generada.' } };
  }

  // ── 3) ISSUE (EMITIR ANTE LA DIAN) ─────────────────────────────────────────
  if (act === 'issue' || (act === 'retry' && invoice.pending_action === 'issue')) {
    if (!invoice.crumi_id) {
      return { status: 400, body: { error: 'Primero envía el borrador a COR29.' } };
    }
    const curDian = String(invoice.dian_status || '').toUpperCase();
    if (curDian === 'ACEPTADA_DIAN' || invoice.status === 'issued' || invoice.status === 'paid') {
      return { status: 409, body: { error: 'La factura ya fue emitida ante la DIAN.' } };
    }

    let remoteData = {};
    if (config.configured) {
      try {
        remoteData = await cor29RemoteCall('emitir_factura', { factura_id: invoice.crumi_id }, config, 2);
      } catch (err) {
        const failed = Database.update('Invoice', invoice.id, {
          sync_error: err.message,
          pending_action: 'issue',
          pending_payload: {},
        });
        recordFiscalAudit(order, user, 'emision_factura_dian', 'error', `Emisión COR29 fallida: ${err.message}`);
        return {
          status: 502,
          body: { invoice: failed, error: `COR29 no pudo emitir ante la DIAN: ${err.message}` },
        };
      }
    }

    const numero = String(remoteData?.numero_factura || getNextFolioNumber(organizationId));
    const prefijo = String(remoteData?.prefijo || config.prefijo || 'FE');
    const cufe = String(
      remoteData?.cufe ||
        generateCufe({
          prefijo,
          numero,
          orderId: order.internal_id,
          total: invoice.total,
          doc: invoice.customer_data?.doc || order.customer_doc || '',
        })
    );

    const paid = ['pagado', 'en_preparacion', 'en_empaque', 'listo_despacho', 'enviado', 'entregado'].includes(
      String(order.status || '').toLowerCase()
    );

    const updated = Database.update('Invoice', invoice.id, {
      status: 'issued',
      folio: `${prefijo}-${numero}`,
      crumi_numero: numero,
      crumi_prefijo: prefijo,
      crumi_url: remoteData?.url || invoice.crumi_url || COR29_PORTAL_URL,
      pdf_url: remoteData?.pdf_url || invoice.pdf_url || '',
      xml_url: remoteData?.xml_url || invoice.xml_url || '',
      cufe,
      dian_status: remoteData?.estado || 'ACEPTADA_DIAN',
      payment_status: paid ? 'PAGADA' : 'PENDIENTE',
      total_paid: paid ? Number(invoice.total || 0) : 0,
      draft_dirty: false,
      last_sync: new Date().toISOString(),
      sync_error: '',
      pending_action: '',
      pending_payload: {},
    });
    await syncInvoiceToPostgres(updated);
    recordFiscalAudit(
      order,
      user,
      'emision_factura_dian',
      'exito',
      `Factura electrónica ${prefijo}-${numero} emitida ante la DIAN vía COR29 (CUFE ${cufe.slice(0, 16)}...)`
    );

    return {
      status: 200,
      body: {
        invoice: updated,
        portal_url: updated.crumi_url,
        mode: config.mode,
        message: `Factura ${prefijo}-${numero} emitida ante la DIAN vía COR29.`,
      },
    };
  }

  // ── 4) CREDIT NOTE (NOTA CRÉDITO TOTAL O PARCIAL) ──────────────────────────
  if (act === 'credit_note' || (act === 'retry' && invoice.pending_action === 'credit_note')) {
    if (!invoice.crumi_id) {
      return { status: 400, body: { error: 'La factura no está vinculada a COR29.' } };
    }
    if (String(invoice.dian_status || '').toUpperCase() === 'ANULADA') {
      return { status: 409, body: { error: 'La factura ya está anulada ante la DIAN.' } };
    }

    const src = act === 'retry' ? { ...invoice.pending_payload, ...body } : body;
    const tipo = String(src.tipo || '').toUpperCase();
    const motivoCodigo = String(src.motivo_codigo || src.motivoCodigo || '1').trim();
    const motivoDescripcion = String(src.motivo_descripcion || src.motivoDescripcion || '').trim();

    if (!['TOTAL', 'PARCIAL'].includes(tipo)) {
      return { status: 400, body: { error: 'El tipo de nota crédito debe ser TOTAL o PARCIAL.' } };
    }
    if (!motivoCodigo || motivoDescripcion.length < 3) {
      return { status: 400, body: { error: 'Indica el motivo de la nota crédito.' } };
    }

    const monto = tipo === 'PARCIAL' ? Number(src.monto || 0) : Number(invoice.total || 0);
    if (tipo === 'PARCIAL' && !(monto > 0)) {
      return { status: 400, body: { error: 'Indica un monto válido para la nota crédito parcial.' } };
    }

    let remoteData = {};
    if (config.configured) {
      try {
        const rpcArgs = {
          factura_id: invoice.crumi_id,
          motivo_codigo: motivoCodigo,
          motivo_descripcion: motivoDescripcion.slice(0, 500),
          tipo,
          ...(tipo === 'PARCIAL'
            ? {
                monto,
                aplica_iva: true,
                idempotency_key: String(src.idempotency_key || crypto.randomUUID()),
              }
            : {}),
        };
        remoteData = await cor29RemoteCall('emitir_nota_credito', rpcArgs, config, 2);
      } catch (err) {
        const failed = Database.update('Invoice', invoice.id, {
          sync_error: err.message,
          pending_action: 'credit_note',
          pending_payload: { tipo, motivoCodigo, motivoDescripcion, monto },
        });
        recordFiscalAudit(order, user, 'nota_credito_dian', 'error', `Nota crédito COR29 fallida: ${err.message}`);
        return { status: 502, body: { invoice: failed, error: `Error en nota crédito COR29: ${err.message}` } };
      }
    }

    const ncNumero = String(remoteData?.numero_nota_credito || `NC-${getNextFolioNumber(organizationId)}`);
    const nextStatus = tipo === 'TOTAL' ? 'cancelled' : 'modified';
    const nextDianStatus = tipo === 'TOTAL' ? 'ANULADA' : 'CON_DEV_PARCIAL';

    const updated = Database.update('Invoice', invoice.id, {
      status: nextStatus,
      dian_status: nextDianStatus,
      credit_note: {
        id: String(remoteData?.id || `nc-${crypto.randomUUID().slice(0, 8)}`),
        numero: ncNumero,
        tipo,
        motivo_codigo: motivoCodigo,
        motivo_descripcion: motivoDescripcion,
        monto,
        fecha: new Date().toISOString(),
        idempotency_key: src.idempotency_key || crypto.randomUUID(),
      },
      last_sync: new Date().toISOString(),
      sync_error: '',
      pending_action: '',
      pending_payload: {},
    });
    await syncInvoiceToPostgres(updated);
    recordFiscalAudit(
      order,
      user,
      'nota_credito_dian',
      'exito',
      `Nota crédito ${tipo} (${ncNumero}) emitida vía COR29`
    );

    return {
      status: 200,
      body: {
        invoice: updated,
        mode: config.mode,
        message: `Nota crédito ${tipo.toLowerCase()} emitida ante la DIAN vía COR29.`,
      },
    };
  }

  // ── 5) SEND EMAIL ──────────────────────────────────────────────────────────
  if (act === 'send_email') {
    if (!invoice.crumi_id) {
      return { status: 400, body: { error: 'La factura no está vinculada a COR29.' } };
    }
    const email = String(order.customer_email || invoice.customer_data?.email || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return { status: 400, body: { error: 'El pedido no tiene un correo electrónico válido.' } };
    }

    if (config.configured) {
      try {
        await cor29RemoteCall('enviar_email', { factura_id: invoice.crumi_id, email_destino: email }, config, 1);
      } catch (err) {
        recordFiscalAudit(order, user, 'envio_factura_cliente', 'error', `Error enviando email COR29: ${err.message}`);
        return { status: 502, body: { error: `COR29 no pudo enviar el correo: ${err.message}` } };
      }
    }

    recordFiscalAudit(order, user, 'envio_factura_cliente', 'exito', `Factura enviada a ${email} desde COR29`);
    return {
      status: 200,
      body: { invoice, message: `Factura electrónica enviada a ${email} vía COR29.` },
    };
  }

  return { status: 400, body: { error: 'No hay operación fiscal pendiente.' } };
}

export async function handlePrepareOrder({
  orderId,
  user = null,
  organizationId = 'org-append',
  autoIssue = false,
}) {
  if (!orderId) return { status: 400, body: { error: 'orderId requerido' } };
  const org = Database.get('Organization', organizationId);
  const scopedDb = Database.forOrganization(organizationId, org?.name);
  const order =
    (scopedDb.find('Order', { internal_id: orderId }, { limit: 1 }).items || [])[0] ||
    scopedDb.get('Order', orderId);
  if (!order) return { status: 404, body: { error: 'Pedido no encontrado' } };

  const effectiveOrgId =
    order?.vtex_account === 'undertop017'
      ? 'org-undertop'
      : order?.vtex_account === 'append637'
        ? 'org-append'
        : order?.organizationId || organizationId;

  let invoice = (scopedDb.find('Invoice', { order: order.internal_id }, { limit: 1 }).items || [])[0] || null;
  if (!invoice) {
    invoice = scopedDb.create('Invoice', {
      order: order.internal_id,
      company: order.company || org?.name || 'Append Colombia SAS',
      status: 'draft',
      draft_dirty: true,
      ...invoiceFromOrderData(order),
    });
    await syncInvoiceToPostgres(invoice);
  }

  let drafted = false;
  let issued = false;
  let alreadyIssued = false;
  let cor29Error = '';

  if (!isInvoiceLockedOrIssued(invoice)) {
    const draftRes = await handleCor29Invoice({
      action: 'push_draft',
      orderId: order.internal_id,
      user,
      organizationId: effectiveOrgId,
    });
    if (draftRes.status >= 400) {
      cor29Error = draftRes.body?.error || 'No se pudo enviar el borrador a COR29';
      if (draftRes.body?.invoice) invoice = draftRes.body.invoice;
    } else {
      if (draftRes.body?.invoice) invoice = draftRes.body.invoice;
      if (draftRes.body?.already_issued) {
        alreadyIssued = true;
      } else {
        drafted = true;
      }

      const shouldIssue = autoIssue === true || process.env.COR29_AUTO_ISSUE === 'true';
      if (shouldIssue && !alreadyIssued && !isInvoiceLockedOrIssued(invoice)) {
        const issueRes = await handleCor29Invoice({
          action: 'issue',
          orderId: order.internal_id,
          user,
          organizationId: effectiveOrgId,
        });
        if (issueRes.status >= 400) {
          cor29Error = issueRes.body?.error || 'No se pudo emitir la factura ante la DIAN';
          if (issueRes.body?.invoice) invoice = issueRes.body.invoice;
        } else {
          issued = true;
          if (issueRes.body?.invoice) invoice = issueRes.body.invoice;
        }
      }
    }
  }

  recordFiscalAudit(
    order,
    user,
    'preparacion_pedido',
    cor29Error ? 'error' : 'exito',
    cor29Error
      ? `Pedido en Preparando; error al sincronizar con COR29: ${cor29Error}`
      : alreadyIssued
        ? `Factura ya emitida en COR29 (${invoice?.folio || invoice?.crumi_id}); duplicado evitado`
        : issued
          ? `Factura ${invoice?.folio || ''} emitida en COR29 al pasar a En preparación`
          : 'Borrador de factura COR29 preparado al pasar a En preparación'
  );

  return {
    status: 200,
    body: {
      ok: !cor29Error,
      invoice,
      drafted,
      issued,
      already_issued: alreadyIssued,
      ...(cor29Error ? { error: cor29Error } : {}),
    },
  };
}

export async function autoInvoicePreparingOrders({
  organizationId = 'org-undertop',
  autoIssue = false,
  user = null,
} = {}) {
  const org = Database.get('Organization', organizationId);
  const scopedDb = Database.forOrganization(organizationId, org?.name);
  const allOrders = scopedDb.find('Order', {}, { limit: 500 }).items || [];
  const preparingOrders = allOrders.filter(
    (o) =>
      String(o?.status || '').toLowerCase() === 'en_preparacion' ||
      String(o?.original_status || '').toLowerCase() === 'handling'
  );

  const shouldIssue = autoIssue === true || process.env.COR29_AUTO_ISSUE === 'true';
  let processed = 0;
  let drafted = 0;
  let issued = 0;
  const errors = [];

  for (const order of preparingOrders) {
    const existingInv = (scopedDb.find('Invoice', { order: order.internal_id }, { limit: 1 }).items || [])[0] || null;
    const needsDraft = !existingInv || !existingInv.crumi_id || Boolean(existingInv.draft_dirty);
    const needsIssue = shouldIssue && !isInvoiceLockedOrIssued(existingInv);

    if (!needsDraft && !needsIssue) continue;

    processed++;
    try {
      const res = await handlePrepareOrder({
        orderId: order.internal_id,
        user,
        organizationId,
        autoIssue: shouldIssue,
      });
      if (res.body?.drafted) drafted++;
      if (res.body?.issued) issued++;
      if (res.body?.error) {
        errors.push({ orderId: order.internal_id, error: res.body.error });
      }
    } catch (err) {
      errors.push({ orderId: order.internal_id, error: err.message });
    }
  }

  return {
    organizationId,
    total_preparing: preparingOrders.length,
    processed,
    drafted,
    issued,
    errors,
  };
}

function parseCsvRecords(text = '') {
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
  return rows;
}

function toNum(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const clean = String(val ?? '').replace(/[^0-9.-]/g, '');
  const n = Number(clean);
  return Number.isFinite(n) ? n : 0;
}

function normHeader(h = '') {
  return String(h || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function parseAddiSettlementCsv(csvText = '') {
  const rows = parseCsvRecords(csvText);
  const summaries = [];
  const transactions = [];

  const summaryHeaderIdx = rows.findIndex(
    (r) => r.some((c) => normHeader(c) === 'id reporte') && r.some((c) => normHeader(c) === 'fecha de pago')
  );
  if (summaryHeaderIdx >= 0) {
    const headers = rows[summaryHeaderIdx].map(normHeader);
    for (let i = summaryHeaderIdx + 1; i < rows.length; i++) {
      const r = rows[i];
      const first = normHeader(r[0]);
      if (!first || first.startsWith('total pagos') || first.startsWith('detalle transacciones')) break;
      const obj = Object.fromEntries(headers.map((h, idx) => [h, r[idx] || '']));
      summaries.push({
        report_id: obj['id reporte'] || '',
        payment_date: obj['fecha de pago'] || '',
        status: obj['estado'] || '',
        total_sales: toNum(obj['total ventas']),
        total_cancelled: toNum(obj['ventas canceladas']),
        intermediation_fee: toNum(obj['monto tarifa de intermediacion']),
        marketplace_fee: toNum(obj['monto tarifa marketplace']),
        iva_fees: toNum(obj['iva por tarifas addi']),
        total_to_pay: toNum(obj['total a pagar']),
      });
    }
  }

  const txHeaderIdx = rows.findIndex(
    (r) => r.some((c) => normHeader(c) === 'id operacion') && r.some((c) => normHeader(c) === 'id pedido')
  );
  if (txHeaderIdx >= 0) {
    const headers = rows[txHeaderIdx].map(normHeader);
    for (let i = txHeaderIdx + 1; i < rows.length; i++) {
      const r = rows[i];
      if (!r.some((c) => String(c || '').trim())) continue;
      const obj = Object.fromEntries(headers.map((h, idx) => [h, r[idx] || '']));
      const addiOrderId = obj['id pedido'] || '';
      const customerDoc = String(obj['numero de documento'] || '').replace(/\s/g, '');
      if (!addiOrderId && !customerDoc) continue;

      transactions.push({
        tx_status: obj['estado de la transaccion'] || '',
        ally_name: obj['nombre del aliado'] || '',
        store_name: obj['nombre tienda'] || '',
        payment_channel: obj['tipo de venta'] || '',
        operation_id: obj['id operacion'] || '',
        credit_id: obj['id credito'] || '',
        installments: toNum(obj['cuotas']) || 1,
        customer_doc: customerDoc,
        sale_date: obj['fecha de venta'] || '',
        cancel_date: obj['fecha cancelacion'] || '',
        payment_date: obj['fecha de pago'] || '',
        gross_amount: toNum(obj['total ventas (1)']),
        cancel_amount: toNum(obj['total cancelaciones']),
        discount_addi: toNum(obj['descuento addi']),
        discount_merchant: toNum(obj['descuento comercio']),
        intermediation_fee: toNum(obj['tarifa de intermediacion ($)']),
        marketplace_fee: toNum(obj['tarifa marketplace ($)']),
        total_fees: toNum(obj['total tarifas addi']),
        net_before_taxes: toNum(obj['valor neto despues de tarifas addi (3)']),
        iva_fees: toNum(obj['iva']),
        total_taxes: toNum(obj['total impuestos (4)']),
        net_amount: toNum(obj['total a pagar']),
        addi_order_id: addiOrderId,
        core_order_id: addiOrderId.replace(/^[a-z]+-/i, '').trim(),
      });
    }
  }

  return { summaries, transactions };
}

export async function reconcileAddiSettlement({
  csvText = '',
  transactions: inputTxs = null,
  organizationId = 'org-undertop',
  user = null,
} = {}) {
  const parsed = csvText ? parseAddiSettlementCsv(csvText) : { summaries: [], transactions: inputTxs || [] };
  const summary = parsed.summaries[0] || null;
  const paidTxs = (parsed.transactions || []).filter(
    (t) => t.gross_amount > 0 && t.cancel_amount === 0 && !t.cancel_date && !/cancel/i.test(t.tx_status)
  );

  const org = Database.get('Organization', organizationId);
  const scopedDb = Database.forOrganization(organizationId, org?.name);
  const config = getCor29Config(organizationId);
  const vtexAccount = config.vtexAccount || (organizationId === 'org-undertop' ? 'undertop017' : 'append637');

  const { fetchVtexOrderDetail, mapMarketplacePayload, persistMappedOrder, searchVtexOrderByQuery } = await import(
    './webhooks.js'
  );

  const earliestSale = paidTxs
    .map((t) => t.sale_date)
    .filter(Boolean)
    .sort()[0];
  const remotePool = config.configured
    ? await fetchRemoteInvoicesPool(config, dateWindowAround(earliestSale || '') || {})
    : [];

  const results = [];
  for (const tx of paidTxs) {
    const coreId = tx.core_order_id;
    let allOrders = scopedDb.find('Order', {}, { limit: 1000 }).items || [];
    let order =
      allOrders.find(
        (o) =>
          o.external_id === tx.addi_order_id ||
          (coreId && (o.external_id === `MKT-${coreId}` || String(o.external_id || '').endsWith(coreId)))
      ) || null;

    if (!order && coreId) {
      let detail =
        (await fetchVtexOrderDetail(vtexAccount, `MKT-${coreId}`)) ||
        (await fetchVtexOrderDetail(vtexAccount, tx.addi_order_id));
      if (!detail) {
        const listHits = await searchVtexOrderByQuery(vtexAccount, coreId);
        const hit = listHits.find((h) => String(h.orderId || '').endsWith(coreId)) || listHits[0];
        if (hit?.orderId) detail = await fetchVtexOrderDetail(vtexAccount, hit.orderId);
      }
      if (detail) {
        const mapped = mapMarketplacePayload('vtex', { ...detail, Domain: vtexAccount });
        const saved = await persistMappedOrder(mapped, {
          sourceName: 'Conciliación Addi',
          autoInvoice: false,
        });
        order = saved.savedOrder;
      }
    }

    if (!order) {
      results.push({
        addi_order_id: tx.addi_order_id,
        customer_doc: tx.customer_doc,
        matched: false,
        error: `Pedido ${tx.addi_order_id} no encontrado en VTEX (${vtexAccount})`,
      });
      continue;
    }

    let invoice = (scopedDb.find('Invoice', { order: order.internal_id }, { limit: 1 }).items || [])[0] || null;
    if (!invoice) {
      invoice = scopedDb.create('Invoice', {
        order: order.internal_id,
        company: order.company || org?.name || config.organizationName,
        status: 'draft',
        draft_dirty: true,
        ...invoiceFromOrderData(order),
      });
    }

    const settlement = {
      report_id: summary?.report_id || '',
      report_payment_date: summary?.payment_date || '',
      ...tx,
    };

    invoice = Database.update('Invoice', invoice.id, {
      payment_status: 'PAGADA',
      total_paid: tx.gross_amount,
      addi_settlement: settlement,
    });

    const remoteCheck = await findExistingRemoteInvoiceForOrder({
      order,
      invoice,
      config,
      scopedDb,
      saleDate: tx.sale_date,
      cachedRemote: remotePool,
    });
    const remoteMatch = remoteCheck.match;

    const isOrderCanceled =
      String(order.status || '').toLowerCase() === 'cancelado' ||
      String(order.original_status || '').toLowerCase() === 'canceled';

    let cor29Action = 'none';
    if (remoteCheck.isEmitted && remoteMatch) {
      invoice = applyRemoteInvoiceToLocal(invoice, remoteMatch, config);
      if (extractVtexInvoiceInfo(order).isVtexInvoiced) {
        invoice = applyVtexInvoiceToLocal(invoice, order, config);
      }
      cor29Action = 'linked_existing_emitted';
    } else if (isOrderCanceled && !remoteMatch) {
      cor29Action = 'skipped_vtex_canceled';
    } else if (!invoice.crumi_id || invoice.draft_dirty || !isInvoiceLockedOrIssued(invoice)) {
      const obs = `Pedido ${order.external_id || order.internal_id} · Pagado Addi (${tx.payment_channel || 'Addi'}) · Venta ${tx.sale_date} · Pago ${tx.payment_date} · Op ${tx.operation_id} · Neto recibido ${tx.net_amount} COP`;
      const pushRes = await handleCor29Invoice({
        action: 'push_draft',
        orderId: order.internal_id,
        body: {
          forma_pago: 'CONTADO',
          medio_pago: '47',
          observaciones: obs,
        },
        user,
        organizationId,
      });
      if (pushRes.body?.invoice) invoice = pushRes.body.invoice;
      cor29Action = pushRes.body?.already_issued
        ? 'linked_existing_emitted'
        : pushRes.status < 400
          ? 'created_cash_draft'
          : `draft_error: ${pushRes.body?.error || 'error'}`;
    }

    await syncInvoiceToPostgres(invoice);
    recordFiscalAudit(
      order,
      user,
      'conciliacion_pago_addi',
      'exito',
      `Pago Addi conciliado (${tx.addi_order_id} · Bruto ${tx.gross_amount} · Neto ${tx.net_amount} COP · COR29: ${cor29Action})`
    );

    results.push({
      addi_order_id: tx.addi_order_id,
      matched: true,
      order_internal_id: order.internal_id,
      order_external_id: order.external_id,
      vtex_status: order.original_status,
      customer_name: order.customer_name,
      customer_doc: order.customer_doc,
      gross_amount: tx.gross_amount,
      total_fees: tx.total_fees,
      iva_fees: tx.iva_fees,
      net_amount: tx.net_amount,
      invoice_id: invoice.id,
      folio: invoice.folio || '',
      cufe: invoice.cufe || '',
      crumi_id: invoice.crumi_id,
      dian_status: invoice.dian_status,
      payment_status: invoice.payment_status,
      vtex_invoice_number: order.vtex_invoice?.invoice_number || '',
      vtex_tracking_number: order.vtex_invoice?.tracking_number || '',
      cor29_fecha_emision: remoteMatch?.fecha_emision || '',
      cor29_action: cor29Action,
      cor29_remote_payment_status: remoteMatch?.estado_pago || 'PENDIENTE',
    });
  }

  const cancelTxs = (parsed.transactions || []).filter(
    (t) => t.cancel_amount !== 0 || Boolean(t.cancel_date) || /cancel/i.test(t.tx_status)
  );
  for (const tx of cancelTxs) {
    const coreId = tx.core_order_id;
    const allOrders = scopedDb.find('Order', {}, { limit: 2000 }).items || [];
    const order =
      allOrders.find(
        (o) =>
          o.external_id === tx.addi_order_id ||
          (coreId && (o.external_id === `MKT-${coreId}` || String(o.external_id || '').endsWith(coreId)))
      ) || null;
    if (!order) continue;
    const invoice = (scopedDb.find('Invoice', { order: order.internal_id }, { limit: 1 }).items || [])[0] || null;
    if (!invoice) continue;
    Database.update('Invoice', invoice.id, {
      addi_settlement: {
        report_id: summary?.report_id || '',
        report_payment_date: summary?.payment_date || '',
        ...tx,
      },
    });
  }

  return {
    organizationId,
    report_summary: summary,
    total_transactions: parsed.transactions.length,
    paid_transactions: paidTxs.length,
    results,
  };
}
