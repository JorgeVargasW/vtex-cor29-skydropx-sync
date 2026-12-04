import { Database } from './db.js';
import { normalizeCarrierName } from './webhooks.js';

const DEFAULT_SKYDROPX_URL = 'https://app.skydropx.com';

/**
 * Resolve Skydropx API credentials from organization config or environment variables.
 */
export function getSkydropxConfig(organizationId = 'org-undertop') {
  const org = Database.get('Organization', organizationId) || {};
  const configs = Database.forOrganization(organizationId, org.name).find('ProviderConfig', {}, { limit: 30 }).items || [];
  const cfg = configs.find((c) => c.provider === 'skydropx') || {};
  const creds = cfg.credentials || {};

  const baseUrl = String(creds.base_url || process.env.SKYDROPX_BASE_URL || DEFAULT_SKYDROPX_URL)
    .trim()
    .replace(/\/+$/, '');
  const accountEmail = String(creds.account_email || process.env.SKYDROPX_ACCOUNT_EMAIL || '').trim();
  const clientId = String(creds.client_id || process.env.SKYDROPX_CLIENT_ID || '').trim();
  const clientSecret = String(creds.client_secret || process.env.SKYDROPX_CLIENT_SECRET || '').trim();

  return {
    provider: 'skydropx',
    organizationId,
    baseUrl,
    accountEmail,
    clientId,
    clientSecret,
    configured: Boolean(clientId && clientSecret),
  };
}

/**
 * Exchange Skydropx OAuth client_credentials for an access_token.
 */
export async function getSkydropxAccessToken(config = getSkydropxConfig()) {
  if (!config.configured) {
    throw new Error('Skydropx no tiene client_id y client_secret configurados.');
  }
  const res = await fetch(`${config.baseUrl}/api/v1/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: config.clientId,
      client_secret: config.clientSecret,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok || !json?.access_token) {
    throw new Error(`Error autenticando con Skydropx (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  return json.access_token;
}

function mapSkydropxTrackingStatus(trackingStatus = '', displayName = '', workflowStatus = '') {
  const raw = String(trackingStatus || '').toLowerCase().trim();
  const disp = String(displayName || '').trim();
  if (raw === 'delivered' || /^entregado$/i.test(disp)) return 'Entregado';
  if (raw === 'out_for_delivery' || /reparto|en camino a entrega/i.test(disp)) return 'En reparto';
  if (raw === 'in_transit' || /tr[áa]nsito|en camino/i.test(disp)) return 'En tránsito';
  if (raw === 'picked_up' || raw === 'collected' || /recolectado|en transportadora/i.test(disp)) return 'En transportadora';
  if (raw === 'created' || raw === 'pending' || raw === 'label_created' || /cread|preparaci[óo]n/i.test(disp)) {
    return 'Guía generada';
  }
  if (raw === 'canceled' || raw === 'cancelled' || /cancelad/i.test(disp)) return 'Cancelado';
  if (raw === 'exception' || raw === 'incident' || /novedad|incidencia|excepci[óo]n/i.test(disp)) {
    return disp || 'Novedad - Envío';
  }
  if (disp) return disp;
  return workflowStatus === 'success' ? 'Guía generada' : workflowStatus || '';
}

function normText(v = '') {
  return String(v || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanPhoneDigits(v = '') {
  const digits = String(v || '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function daysApart(dateA = '', dateB = '') {
  const ta = new Date(dateA).getTime();
  const tb = new Date(dateB).getTime();
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return 9999;
  return Math.abs(ta - tb) / (1000 * 60 * 60 * 24);
}

/**
 * Fetch and normalize all shipments from Skydropx resolving JSON:API included relationships.
 */
export async function fetchAllSkydropxShipments(config = getSkydropxConfig()) {
  const token = await getSkydropxAccessToken(config);
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };

  const shipments = [];
  let page = 1;
  let totalPages = 1;

  while (page <= totalPages) {
    const res = await fetch(`${config.baseUrl}/api/v1/shipments?page=${page}&per_page=20`, {
      headers,
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      const errTxt = await res.text();
      throw new Error(`Error consultando envíos Skydropx p.${page} (HTTP ${res.status}): ${errTxt.slice(0, 200)}`);
    }
    const json = await res.json();
    const meta = json?.meta || {};
    totalPages = Number(meta.total_pages || 1);

    const includedMap = new Map();
    for (const inc of Array.isArray(json?.included) ? json.included : []) {
      if (inc?.type && inc?.id) {
        includedMap.set(`${inc.type}:${inc.id}`, inc.attributes || {});
      }
    }

    for (const item of Array.isArray(json?.data) ? json.data : []) {
      const attr = item?.attributes || {};
      const rel = item?.relationships || {};

      const pkgRef = rel?.packages?.data?.[0];
      const pkgAttr = pkgRef ? includedMap.get(`${pkgRef.type}:${pkgRef.id}`) || {} : {};

      const toRef = rel?.address_to?.data;
      const toAttr = toRef ? includedMap.get(`${toRef.type}:${toRef.id}`) || {} : {};

      const fromRef = rel?.address_from?.data;
      const fromAttr = fromRef ? includedMap.get(`${fromRef.type}:${fromRef.id}`) || {} : {};

      const trackingNumber = String(pkgAttr.tracking_number || attr.master_tracking_number || '').trim();
      const trackingUrl = String(pkgAttr.tracking_url_provider || '').trim();
      const rawCarrier = String(attr.carrier_name || '').trim();
      const carrier = normalizeCarrierName(rawCarrier, trackingUrl, trackingNumber) || rawCarrier;
      const shippingStatus = mapSkydropxTrackingStatus(
        pkgAttr.tracking_status,
        pkgAttr.tracking_status_display_name,
        attr.workflow_status
      );

      shipments.push({
        id: item.id,
        tracking_number: trackingNumber,
        carrier,
        raw_carrier: rawCarrier,
        platform: 'Skydropx',
        cost: attr.total != null ? Math.round(Number(attr.total) || 0) : null,
        workflow_status: String(attr.workflow_status || '').trim(),
        payment_status: String(attr.payment_status || '').trim(),
        tracking_status: String(pkgAttr.tracking_status || '').trim(),
        tracking_status_display_name: String(pkgAttr.tracking_status_display_name || '').trim(),
        shipping_status: shippingStatus,
        tracking_url: trackingUrl,
        label_url: String(pkgAttr.label_url || '').trim(),
        order_id_ref: String(attr.order_id || '').trim(),
        source: String(attr.source || '').trim(),
        service_name: String(attr.service_name || '').trim(),
        created_at: String(attr.created_at || '').trim(),
        updated_at: String(attr.updated_at || '').trim(),
        recipient_name: String(toAttr.name || toAttr.full_name || '').trim(),
        recipient_email: String(toAttr.email || '').trim().toLowerCase(),
        recipient_phone: cleanPhoneDigits(toAttr.phone || ''),
        recipient_city: String(toAttr.area_level2 || toAttr.city || toAttr.locality || '').trim(),
        recipient_street: String(toAttr.street1 || toAttr.address1 || '').trim(),
        recipient_reference: String(toAttr.reference || '').trim(),
        sender_name: String(fromAttr.name || fromAttr.company || '').trim(),
        sender_email: String(fromAttr.email || '').trim().toLowerCase(),
        package_content: String(pkgAttr.package_content || pkgAttr.consignment_note || '').trim(),
      });
    }

    page = meta.next_page ? Number(meta.next_page) : page + 1;
    if (!meta.next_page) break;
  }

  return shipments;
}

/**
 * Match a Skydropx shipment against local orders without creating ambiguous links.
 */
export function matchShipmentToOrder(shipment, orders = []) {
  const trk = String(shipment.tracking_number || '').trim();
  const trkNoZero = trk.replace(/^0+/, '');
  if (trk) {
    const byTracking = orders.filter((o) => {
      const g1 = String(o?.shipping_info?.tracking_number || '').trim();
      const g2 = String(o?.vtex_invoice?.tracking_number || '').trim();
      return [g1, g2].some((g) => g && (g === trk || (trkNoZero && g.replace(/^0+/, '') === trkNoZero)));
    });
    if (byTracking.length === 1) return { order: byTracking[0], matchedBy: 'tracking_number', ambiguous: false };
    if (byTracking.length > 1) return { order: byTracking[0], matchedBy: 'tracking_number', ambiguous: true, candidates: byTracking };
  }

  const refTexts = [shipment.order_id_ref, shipment.recipient_reference, shipment.recipient_email].filter(Boolean).join(' ');
  const mOrder = refTexts.match(/\b((?:MKT-)?1[5678]\d{11}(?:-\d{2})?)\b/i);
  if (mOrder) {
    const needle = mOrder[1].toUpperCase();
    const byId = orders.find(
      (o) => String(o.external_id || '').toUpperCase().includes(needle) || String(o.order_number || '').includes(needle)
    );
    if (byId) return { order: byId, matchedBy: 'order_reference', ambiguous: false };
  }

  const shipEmail = String(shipment.recipient_email || '').trim().toLowerCase();
  if (shipEmail.includes('@')) {
    const byEmail = orders.filter((o) => String(o.customer_email || '').trim().toLowerCase() === shipEmail);
    if (byEmail.length === 1) return { order: byEmail[0], matchedBy: 'customer_email', ambiguous: false };
    if (byEmail.length > 1) {
      const nonCanceled = byEmail.filter((o) => String(o.original_status || '').toLowerCase() !== 'canceled');
      if (nonCanceled.length === 1) return { order: nonCanceled[0], matchedBy: 'customer_email', ambiguous: false };
    }
  }

  const shipName = normText(shipment.recipient_name);
  const shipPhone = cleanPhoneDigits(shipment.recipient_phone);

  const candidates = orders.filter((o) => {
    const oName = normText(o.customer_name);
    const oRecName = normText(o.shipping_address?.receiverName);
    const oPhone = cleanPhoneDigits(o.customer_phone);
    const oEmail = String(o.customer_email || '').trim().toLowerCase();

    const phoneOk = shipPhone.length >= 7 && oPhone === shipPhone;
    const emailOk = shipEmail.includes('@') && oEmail === shipEmail;
    const nameTokens = shipName.split(' ').filter((t) => t.length >= 3);
    const targetName = `${oName} ${oRecName}`;
    const nameExact = shipName.length >= 5 && (oName === shipName || oRecName === shipName);
    const nameTokensOk =
      nameTokens.length >= 2 && nameTokens.every((t) => targetName.includes(t));

    if (!phoneOk && !emailOk && !nameExact && !nameTokensOk) return false;
    const gapDays = daysApart(shipment.created_at, o.created_date || o.order_date);
    return gapDays <= 45;
  });

  if (candidates.length === 1) {
    return { order: candidates[0], matchedBy: 'recipient_match', ambiguous: false };
  }
  if (candidates.length > 1) {
    candidates.sort(
      (a, b) => daysApart(shipment.created_at, a.created_date || a.order_date) - daysApart(shipment.created_at, b.created_date || b.order_date)
    );
    return { order: null, matchedBy: 'ambiguous_recipient', ambiguous: true, candidates };
  }

  return { order: null, matchedBy: 'unmatched', ambiguous: false };
}

/**
 * Sync all Skydropx shipments from the configured account into org-undertop orders.
 */
export async function syncSkydropxShipments({ organizationId = 'org-undertop' } = {}) {
  const config = getSkydropxConfig(organizationId);
  const shipments = await fetchAllSkydropxShipments(config);
  const org = Database.get('Organization', organizationId);
  const scopedDb = Database.forOrganization(organizationId, org?.name || 'UnderTop');
  const orders = scopedDb.find('Order', {}, { limit: 2000 }).items || [];

  let matchedCount = 0;
  let updatedCount = 0;
  const details = [];

  Database.setAutoSave(false);
  try {
    for (const s of shipments) {
      const isCancelled = s.workflow_status === 'cancelled' || s.tracking_status === 'canceled';
      const m = matchShipmentToOrder(s, orders);
      if (m.order && !isCancelled) {
        matchedCount++;
        const prevShip = m.order.shipping_info || {};
        const prevInv = m.order.vtex_invoice || null;

        const nextShip = {
          ...prevShip,
          tracking_number: s.tracking_number || prevShip.tracking_number || '',
          platform: 'Skydropx',
          carrier: s.carrier || prevShip.carrier || '',
          shipping_status: s.shipping_status || prevShip.shipping_status || '',
          shipping_cost_real: s.cost != null ? s.cost : prevShip.shipping_cost_real,
          skydropx_shipment_id: s.id,
          skydropx_account: config.accountEmail,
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

        scopedDb.update('Order', m.order.id, patch);
        updatedCount++;
      }

      details.push({
        shipment_id: s.id,
        tracking_number: s.tracking_number,
        carrier: s.carrier,
        cost: s.cost,
        workflow_status: s.workflow_status,
        shipping_status: s.shipping_status,
        recipient_name: s.recipient_name,
        recipient_city: s.recipient_city,
        created_at: s.created_at,
        matched: Boolean(m.order),
        matched_by: m.matchedBy,
        ambiguous: Boolean(m.ambiguous),
        order_external_id: m.order?.external_id || null,
        order_vtex_status: m.order?.original_status || null,
      });
    }
  } finally {
    Database.setAutoSave(true);
    Database.flush();
  }

  return {
    ok: true,
    organizationId,
    account: config.accountEmail,
    total_shipments: shipments.length,
    matched: matchedCount,
    updated: updatedCount,
    unmatched: shipments.length - matchedCount,
    shipments: details,
  };
}
