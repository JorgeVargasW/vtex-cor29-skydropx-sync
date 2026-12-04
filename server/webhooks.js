import crypto from 'crypto';
import { Database } from './db.js';
import { handleCor29Invoice, handlePrepareOrder } from './cor29.js';

const WEBHOOK_LOGS = [];
const MAX_LOGS = 100;

const COMPANY_APPEND = {
  organizationId: 'org-append',
  company: 'Append Colombia SAS',
  company_id: 'append',
  company_tax_id: 'NIT 901928649',
};

const COMPANY_UNDERTOP = {
  organizationId: 'org-undertop',
  company: 'Jorge Vargas Feliciano (UnderTop)',
  company_id: 'jorge',
  company_tax_id: 'CC 1001270023',
};

const ACTIVE_PAID_STATUSES = new Set([
  'pagado',
  'en_preparacion',
  'en_empaque',
  'listo_despacho',
  'enviado',
  'entregado',
]);

const ML_STATUS_MAP = {
  payment_required: 'pendiente_pago',
  payment_in_process: 'pendiente_pago',
  paid: 'pagado',
  confirmed: 'pagado',
  handling: 'en_preparacion',
  ready_to_print: 'en_preparacion',
  ready_to_ship: 'listo_despacho',
  shipped: 'enviado',
  delivered: 'entregado',
  cancelled: 'cancelado',
  canceled: 'cancelado',
};

const FB_STATUS_MAP = {
  pending: 'pendiente_pago',
  unpaid: 'pendiente_pago',
  paid: 'pagado',
  ready_to_ship: 'listo_despacho',
  packed: 'en_empaque',
  shipped: 'enviado',
  delivered: 'entregado',
  canceled: 'cancelado',
  cancelled: 'cancelado',
  returned: 'cancelado',
  failed: 'cancelado',
};

const VTEX_STATUS_MAP = {
  'payment-pending': 'pendiente_pago',
  'waiting-ffmt-seller-confirmation': 'pendiente_pago',
  'waiting-seller': 'pendiente_pago',
  'waiting-ffmt-rtm-confirmation': 'pendiente_pago',
  'window-to-cancel': 'pagado',
  'ready-for-handling': 'pagado',
  handling: 'en_preparacion',
  invoice: 'en_empaque',
  invoiced: 'enviado',
  canceled: 'cancelado',
  'cancel-pending': 'con_novedad',
};

const CHANNEL_LABELS = {
  addi: 'Addi',
  exito: 'Éxito',
  falabella: 'Falabella',
  carulla: 'Carulla',
  olimpica: 'Olímpica',
  mercadolibre: 'Mercado Libre',
  meli: 'Mercado Libre',
  tiendanube: 'Tienda Nube',
  amazon: 'Amazon',
  linio: 'Linio',
  walmart: 'Walmart',
};

function recordLog(entry) {
  const full = {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    ...entry,
  };
  WEBHOOK_LOGS.unshift(full);
  if (WEBHOOK_LOGS.length > MAX_LOGS) WEBHOOK_LOGS.length = MAX_LOGS;

  const prefix = `[WEBHOOK][${full.timestamp}][${String(full.marketplace || 'unknown').toUpperCase()}]`;
  const summary = `status=${full.http_status} action=${full.action} order=${full.order_id || '-'} security=${full.security?.status || '-'}`;
  if (full.http_status >= 400) {
    console.error(`${prefix} REJECTED/ERROR | ${summary} | reason=${full.error || 'unknown'} | payload=${JSON.stringify(full.payload_preview)}`);
  } else {
    console.log(`${prefix} OK | ${summary} | stockChanges=${JSON.stringify(full.stock_changes || [])}`);
  }
  return full;
}

export function getWebhookLogs(limit = 50) {
  return WEBHOOK_LOGS.slice(0, Math.min(Number(limit) || 50, MAX_LOGS));
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getMarketplaceSecret(marketplace) {
  const mp = String(marketplace || '').toLowerCase();
  if (mp === 'mercadolibre') {
    return process.env.MERCADOLIBRE_WEBHOOK_SECRET || process.env.WEBHOOK_SECRET || '';
  }
  if (mp === 'falabella') {
    return process.env.FALABELLA_WEBHOOK_SECRET || process.env.WEBHOOK_SECRET || '';
  }
  if (mp === 'vtex') {
    return (
      process.env.VTEX_WEBHOOK_TOKEN ||
      process.env.VTEX_APPEND637_APPTOKEN ||
      process.env.VTEX_UNDERTOP017_APPTOKEN ||
      process.env.WEBHOOK_SECRET ||
      ''
    );
  }
  return process.env.WEBHOOK_SECRET || '';
}

export function verifyWebhookSecurity(marketplace, req, rawBody, searchParams) {
  const secret = getMarketplaceSecret(marketplace);
  const sigHeader =
    req.headers['x-webhook-signature'] ||
    req.headers['x-hub-signature-256'] ||
    req.headers['x-meli-signature'] ||
    req.headers['x-falabella-signature'] ||
    '';
  const tokenHeader =
    req.headers['x-webhook-token'] ||
    req.headers['x-vtex-api-apptoken'] ||
    (searchParams ? searchParams.get('token') : '') ||
    '';

  const effectiveSecret = secret || 'append-dev-secret';

  // Si el emisor envía firma HMAC explícita, debe validarse criptográficamente
  if (sigHeader) {
    const cleanSig = String(sigHeader).replace(/^sha256=/i, '').trim();
    const expectedHex = crypto
      .createHmac('sha256', effectiveSecret)
      .update(rawBody || '')
      .digest('hex');
    if (safeEqual(cleanSig.toLowerCase(), expectedHex.toLowerCase())) {
      return { valid: true, status: 'hmac_verified' };
    }
    return { valid: false, status: 'invalid_hmac_signature', reason: 'Firma HMAC-SHA256 inválida' };
  }

  // Si el emisor envía token explícito, debe coincidir
  if (tokenHeader) {
    if (safeEqual(String(tokenHeader).trim(), effectiveSecret)) {
      return { valid: true, status: 'token_verified' };
    }
    return { valid: false, status: 'invalid_token', reason: 'Token de webhook inválido' };
  }

  // Si hay secreto configurado en el servidor y no vino ni firma ni token -> rechazar
  if (secret) {
    return { valid: false, status: 'missing_credentials', reason: 'Falta firma HMAC o token de seguridad' };
  }

  // Entorno local sin secreto configurado ni credenciales explícitas
  return { valid: true, status: 'local_dev_bypass' };
}

function normalizeItems(rawItems = []) {
  return rawItems.map((i) => {
    const item = i?.item || i || {};
    const qty = Math.max(1, Number(i?.quantity ?? i?.qty ?? item?.quantity ?? 1) || 1);
    const rawPrice = Number(i?.unit_price ?? i?.price ?? item?.unit_price ?? item?.price ?? 0) || 0;
    return {
      product_id: String(i?.product_id || item?.product_id || '').trim(),
      refId: String(
        i?.sku ||
          i?.refId ||
          i?.seller_sku ||
          i?.ShopSku ||
          item?.seller_sku ||
          item?.seller_custom_field ||
          item?.id ||
          ''
      ).trim(),
      ean: String(i?.ean || item?.ean || '').trim(),
      name: String(i?.name || i?.Name || item?.title || item?.name || 'Producto').trim(),
      skuName: String(i?.skuName || i?.variation || item?.title || '').trim(),
      qty,
      quantity: qty,
      price: Math.round(rawPrice),
      sellingPrice: Math.round(rawPrice),
      imageUrl: String(i?.imageUrl || item?.picture_url || '').trim(),
    };
  });
}

export function mapMarketplacePayload(marketplace, body = {}) {
  const mp = String(marketplace || '').toLowerCase();
  const payload = body?.order || body?.data || body || {};

  if (mp === 'mercadolibre') {
    const resourceId = String(body?.resource || '').match(/(\d+)/)?.[1] || '';
    const externalId = String(payload.id || payload.order_id || resourceId || Date.now()).trim();
    const rawStatus = String(payload.status || body.status || 'paid').toLowerCase();
    const buyer = payload.buyer || {};
    const shipping = payload.shipping?.receiver_address || payload.shipping_address || {};
    const items = normalizeItems(payload.order_items || payload.items || []);
    const computedItemsTotal = items.reduce((s, it) => s + it.price * it.qty, 0);
    const total = Math.round(Number(payload.total_amount ?? payload.total ?? computedItemsTotal) || computedItemsTotal);
    const shippingCost = Math.round(Number(payload.shipping?.cost ?? payload.shipping_cost ?? 0) || 0);
    const payment = (Array.isArray(payload.payments) ? payload.payments[0] : payload.payment) || {};

    return {
      ...COMPANY_APPEND,
      marketplace: 'mercadolibre',
      channel: 'mercadolibre',
      marketplace_name: 'Mercado Libre',
      external_id: externalId,
      internal_id: String(payload.internal_id || `ML-${externalId}`),
      order_number: `ML-${externalId}`,
      customer_name:
        String(
          buyer.first_name || buyer.last_name
            ? `${buyer.first_name || ''} ${buyer.last_name || ''}`.trim()
            : buyer.nickname || payload.customer_name || 'Cliente Mercado Libre'
        ),
      customer_email: String(buyer.email || payload.customer_email || '').trim(),
      customer_phone: String(buyer.phone?.number || payload.customer_phone || '').trim(),
      customer_doc: String(buyer.billing_info?.doc_number || payload.customer_doc || '').trim(),
      shipping_address: {
        street: String(shipping.street_name || shipping.address_line || shipping.street || '').trim(),
        number: String(shipping.street_number || shipping.number || '').trim(),
        complement: String(shipping.comment || shipping.complement || '').trim(),
        neighborhood: String(shipping.neighborhood?.name || shipping.neighborhood || '').trim(),
        city: String(shipping.city?.name || shipping.city || '').trim(),
        state: String(shipping.state?.name || shipping.state || '').trim(),
        postalCode: String(shipping.zip_code || shipping.postalCode || '').trim(),
        receiverName: String(shipping.receiver_name || payload.customer_name || '').trim(),
      },
      items,
      subtotal: computedItemsTotal || total,
      shipping_cost: shippingCost,
      total,
      totals: { items: computedItemsTotal || total, shipping: shippingCost, discounts: 0, tax: 0 },
      payment_method: String(payment.payment_type || payment.payment_method_id || 'mercadopago'),
      payment_installments: Number(payment.installments) || 1,
      status: ML_STATUS_MAP[rawStatus] || 'pagado',
      original_status: rawStatus,
    };
  }

  if (mp === 'falabella') {
    const externalId = String(payload.OrderId || payload.OrderNumber || payload.id || Date.now()).trim();
    const rawStatusRaw = Array.isArray(payload.Statuses)
      ? payload.Statuses[0]
      : payload.Statuses?.Status || payload.status || payload.Status || 'paid';
    const rawStatus = String(rawStatusRaw).toLowerCase().replace(/\s+/g, '_');
    const addr = payload.AddressShipping || payload.shipping_address || {};
    const rawOrderItems = payload.OrderItems?.OrderItem || payload.OrderItems || payload.items || [];
    const itemsList = Array.isArray(rawOrderItems) ? rawOrderItems : [rawOrderItems];
    const items = itemsList.map((i) => {
      const qty = Math.max(1, Number(i.Quantity ?? i.qty ?? i.quantity ?? 1) || 1);
      const price = Math.round(Number(i.PaidPrice ?? i.ItemPrice ?? i.price ?? 0) || 0);
      return {
        product_id: String(i.product_id || '').trim(),
        refId: String(i.Sku || i.SellerSku || i.ShopSku || i.sku || i.refId || '').trim(),
        ean: String(i.Ean || i.ean || '').trim(),
        name: String(i.Name || i.name || 'Producto Falabella').trim(),
        skuName: String(i.Variation || i.skuName || '').trim(),
        qty,
        quantity: qty,
        price,
        sellingPrice: price,
        imageUrl: String(i.imageUrl || '').trim(),
      };
    });
    const computedItemsTotal = items.reduce((s, it) => s + it.price * it.qty, 0);
    const shippingCost = Math.round(Number(payload.ShippingFeeTotal ?? payload.shipping_cost ?? 0) || 0);
    const total = Math.round(Number(payload.Price ?? payload.total ?? computedItemsTotal + shippingCost) || 0);

    return {
      ...COMPANY_APPEND,
      marketplace: 'falabella',
      channel: 'falabella',
      marketplace_name: 'Falabella',
      external_id: externalId,
      internal_id: String(payload.internal_id || `FB-${externalId}`),
      order_number: String(payload.OrderNumber || `FB-${externalId}`),
      customer_name:
        String(
          payload.CustomerFirstName || payload.CustomerLastName
            ? `${payload.CustomerFirstName || ''} ${payload.CustomerLastName || ''}`.trim()
            : payload.customer_name || 'Cliente Falabella'
        ),
      customer_email: String(addr.CustomerEmail || payload.CustomerEmail || payload.customer_email || '').trim(),
      customer_phone: String(addr.Phone || addr.Phone2 || payload.customer_phone || '').trim(),
      customer_doc: String(payload.NationalRegistrationNumber || payload.customer_doc || '').trim(),
      shipping_address: {
        street: String(addr.Address1 || addr.street || '').trim(),
        number: String(addr.Address2 || addr.number || '').trim(),
        complement: String(addr.Address3 || addr.complement || '').trim(),
        neighborhood: String(addr.Ward || addr.neighborhood || '').trim(),
        city: String(addr.City || addr.city || '').trim(),
        state: String(addr.Region || addr.state || '').trim(),
        postalCode: String(addr.PostCode || addr.postalCode || '').trim(),
        receiverName: String(
          addr.FirstName || addr.LastName ? `${addr.FirstName || ''} ${addr.LastName || ''}`.trim() : payload.customer_name || ''
        ),
      },
      items,
      subtotal: computedItemsTotal,
      shipping_cost: shippingCost,
      total,
      totals: { items: computedItemsTotal, shipping: shippingCost, discounts: 0, tax: 0 },
      payment_method: String(payload.PaymentMethod || payload.payment_method || 'falabella'),
      payment_installments: Number(payload.payment_installments) || 1,
      status: FB_STATUS_MAP[rawStatus] || 'pagado',
      original_status: rawStatus,
    };
  }

  // VTEX (incluye orden completa de OMS o evento de hook VTEX)
  const rawDomain = String(payload.Domain || payload.domain || '').trim();
  const accountRaw = String(
    (rawDomain && rawDomain.toLowerCase() !== 'notification' ? rawDomain : '') ||
      payload.Origin?.Account ||
      payload.AccountName ||
      payload.account ||
      'append637'
  )
    .replace(/\.vtexcommercestable.*/i, '')
    .trim()
    .toLowerCase();
  const isUndertop = accountRaw.includes('undertop');
  const accountName = isUndertop ? 'undertop017' : 'append637';
  const companyMeta = isUndertop ? COMPANY_UNDERTOP : COMPANY_APPEND;

  const externalId = String(payload.OrderId || payload.orderId || payload.order_id || Date.now()).trim();
  const sequence = payload.sequence || externalId.replace(/[^a-zA-Z0-9-]/g, '');
  const rawStatus = String(payload.status || payload.State || payload.CurrentState || 'ready-for-handling').toLowerCase();

  const mpRaw = (typeof payload.marketplace === 'string' ? payload.marketplace : payload.marketplace?.name || '').trim();
  const mpKey = mpRaw.toLowerCase();
  const isOwn = !mpKey || mpKey === accountName || mpKey === String(payload.hostname || '').toLowerCase();
  const slug = isOwn ? 'tienda_propia' : mpKey.replace(/^mkt/, '') || 'tienda_propia';
  const label = isOwn ? 'Tienda propia' : CHANNEL_LABELS[slug] || CHANNEL_LABELS[mpKey] || mpRaw;

  const addr = payload.shippingData?.address || payload.shipping_address || {};
  const rawVtexItems = payload.items || [];
  const items = rawVtexItems.map((i) => {
    const qty = Math.max(1, Number(i.quantity ?? i.qty ?? 1) || 1);
    // En VTEX OMS los montos suelen venir en centavos cuando son enteros grandes (ej. 8900000),
    // pero en simulaciones locales también pueden venir en pesos directos si se especifica `price_in_cop`.
    const rawUnit = Number(i.sellingPrice ?? i.price ?? 0) || 0;
    const price = i.price_in_cop || !('sellingPrice' in i) ? Math.round(rawUnit) : Math.round(rawUnit / 100);
    return {
      product_id: String(i.product_id || '').trim(),
      refId: String(i.refId || i.sku || i.id || '').trim(),
      ean: String(i.ean || '').trim(),
      name: String(i.name || i.skuName || i.refId || 'Producto VTEX').trim(),
      skuName: String(i.skuName || '').trim(),
      qty,
      quantity: qty,
      price,
      sellingPrice: price,
      imageUrl: String(i.imageUrl || '').trim(),
    };
  });
  const computedItemsTotal = items.reduce((s, it) => s + it.price * it.qty, 0);
  const totalsArr = Array.isArray(payload.totals) ? payload.totals : null;
  const findVtexTotal = (id) => Math.round((totalsArr?.find((t) => t.id === id)?.value || 0) / 100);
  const vtexItemsSubtotal = totalsArr ? findVtexTotal('Items') : computedItemsTotal;
  const vtexShipping = totalsArr ? findVtexTotal('Shipping') : Number(payload.shipping_cost || 0) || 0;
  const vtexDiscounts = totalsArr ? Math.abs(findVtexTotal('Discounts')) : 0;
  const vtexTax = totalsArr ? findVtexTotal('Tax') : 0;

  const rawTotal = Number(payload.value ?? payload.total ?? 0) || 0;
  const total =
    'value' in payload && !('total' in payload)
      ? Math.round(rawTotal / 100)
      : Math.round(rawTotal || computedItemsTotal + vtexShipping);

  const vtexPayments =
    payload.paymentData?.payments ||
    payload.paymentData?.transactions?.flatMap((t) => t.payments || []) ||
    [];
  const firstVtexPayment = vtexPayments[0] || {};

  const pkgs = Array.isArray(payload.packageAttachment?.packages) ? payload.packageAttachment.packages : [];
  const pkg =
    pkgs.find((p) => String(p?.type || 'Output').toLowerCase() !== 'input' && p?.invoiceNumber) ||
    pkgs.find((p) => p?.invoiceNumber) ||
    pkgs[0] ||
    null;
  const shippingInfo = payload._shipping_info || extractShippingFromConversationMessages([], pkg, rawStatus);
  const resolvedTracking = String(pkg?.trackingNumber || shippingInfo?.tracking_number || payload.vtex_invoice?.tracking_number || '').trim();
  const rawPkgCourier = String(pkg?.courier || payload.vtex_invoice?.courier || '').trim();
  const resolvedCourier =
    shippingInfo?.carrier && (!rawPkgCourier || /est[áa]ndar/i.test(rawPkgCourier))
      ? shippingInfo.carrier
      : rawPkgCourier;
  const vtexInvoice =
    pkg || payload.vtex_invoice || resolvedTracking
      ? {
          invoice_number: String(pkg?.invoiceNumber || payload.vtex_invoice?.invoice_number || '').trim(),
          invoice_value:
            pkg?.invoiceValue != null
              ? Math.round(Number(pkg.invoiceValue) / 100)
              : (payload.vtex_invoice?.invoice_value ?? null),
          issuance_date: String(pkg?.issuanceDate || payload.vtex_invoice?.issuance_date || '').trim(),
          invoice_url: String(pkg?.invoiceUrl || payload.vtex_invoice?.invoice_url || '').trim(),
          invoice_key: String(pkg?.invoiceKey || payload.vtex_invoice?.invoice_key || '').trim(),
          tracking_number: resolvedTracking,
          tracking_url: String(pkg?.trackingUrl || payload.vtex_invoice?.tracking_url || '').trim(),
          courier: resolvedCourier,
        }
      : null;

  return {
    ...companyMeta,
    marketplace: 'vtex',
    channel: slug,
    vtex_account: accountName,
    marketplace_name: label,
    external_id: externalId,
    internal_id: String(payload.internal_id || `VT-${accountName.toUpperCase()}-${sequence}`),
    order_number: String(sequence),
    customer_name: String(
      payload.clientName ||
        (payload.clientProfileData?.firstName
          ? `${payload.clientProfileData.firstName} ${payload.clientProfileData.lastName || ''}`.trim()
          : '') ||
        payload.customer_name ||
        'Cliente VTEX'
    ),
    customer_email: String(payload.clientProfileData?.email || payload.customer_email || '').trim(),
    customer_phone: String(payload.clientProfileData?.phone || payload.customer_phone || '').trim(),
    customer_doc: String(payload.clientProfileData?.document || payload.customer_doc || '').trim(),
    shipping_address: {
      street: String(addr.street || '').trim(),
      number: String(addr.number || '').trim(),
      complement: String(addr.complement || '').trim(),
      neighborhood: String(addr.neighborhood || '').trim(),
      city: String(addr.city || '').trim(),
      state: String(addr.state || '').trim(),
      postalCode: String(addr.postalCode || '').trim(),
      receiverName: String(addr.receiverName || payload.clientName || '').trim(),
    },
    items,
    subtotal: vtexItemsSubtotal || computedItemsTotal || total,
    shipping_cost: vtexShipping,
    total,
    totals: {
      items: vtexItemsSubtotal || computedItemsTotal || total,
      shipping: vtexShipping,
      discounts: vtexDiscounts,
      tax: vtexTax,
    },
    payment_method: String(firstVtexPayment.paymentSystemName || payload.payment_method || 'vtex'),
    payment_installments: Number(firstVtexPayment.installments || payload.payment_installments) || 1,
    status: VTEX_STATUS_MAP[rawStatus] || 'pendiente_pago',
    original_status: rawStatus,
    ...(vtexInvoice ? { vtex_invoice: vtexInvoice } : {}),
    ...(shippingInfo ? { shipping_info: shippingInfo } : {}),
  };
}

function findMatchedProduct(item, products) {
  if (item.product_id) {
    const byId = products.find((p) => p.id === item.product_id);
    if (byId) return byId;
  }
  if (item.refId) {
    const refLower = item.refId.toLowerCase();
    const bySku = products.find((p) => String(p.sku || '').toLowerCase() === refLower);
    if (bySku) return bySku;
  }
  if (item.ean) {
    const eanLower = item.ean.toLowerCase();
    const byEan = products.find((p) => String(p.ean || '').toLowerCase() === eanLower);
    if (byEan) return byEan;
  }
  return null;
}

function applyStockAdjustment(mapped, existing) {
  const orgId = mapped.organizationId || 'org-append';
  const scopedDb = Database.forOrganization(orgId, mapped.company);
  const warehouses = scopedDb.find('Warehouse', {}, { limit: 100 }).items || [];
  const storeWh =
    warehouses.find((w) => w.is_default && w.active !== false) ||
    warehouses.find((w) => w.feeds_store !== false && w.active !== false) ||
    warehouses[0] ||
    { id: 'wh-principal', name: 'Bodega Principal Bogotá' };

  const shouldDiscount = ACTIVE_PAID_STATUSES.has(mapped.status) && !existing?.stock_discounted;
  const shouldReverse = mapped.status === 'cancelado' && !!existing?.stock_discounted;

  if (!shouldDiscount && !shouldReverse) {
    return {
      stock_discounted: !!existing?.stock_discounted,
      stock_changes: [],
      productUpdates: [],
      movements: [],
    };
  }

  const direction = shouldDiscount ? -1 : 1;
  const allProducts = scopedDb.find('Product', {}, { limit: 1000 }).items || [];
  const stockChanges = [];
  const productUpdates = [];
  const movements = [];
  const parentsToRefresh = new Set();

  for (const item of mapped.items || []) {
    const product = findMatchedProduct(item, allProducts);
    if (!product || product.is_digital) continue;

    const qty = Math.max(1, Number(item.qty || item.quantity) || 1);
    const map = { ...(product.stock_by_warehouse || {}) };
    const beforeTotal = Number(product.stock) || 0;
    const beforeWh = Number(map[storeWh.id] ?? beforeTotal) || 0;
    const afterWh = Math.max(0, beforeWh + direction * qty);
    map[storeWh.id] = afterWh;

    const afterTotal = Object.values(map).reduce((sum, v) => sum + (Number(v) || 0), 0);

    const updatedProd = scopedDb.update('Product', product.id, {
      stock: afterTotal,
      stock_by_warehouse: map,
    });
    productUpdates.push(updatedProd);
    if (product.parent_id) parentsToRefresh.add(product.parent_id);

    const movement = scopedDb.create('InventoryMovement', {
      organizationId: orgId,
      type: shouldDiscount ? 'venta' : 'entrada',
      qty,
      product_id: product.id,
      product_name: product.name || '',
      sku: product.sku || '',
      ean: product.ean || '',
      parent_id: product.parent_id || '',
      variant_attributes: product.variant_attributes || {},
      warehouse_id: storeWh.id,
      warehouse_name: storeWh.name,
      stock_before: beforeTotal,
      stock_after: afterTotal,
      company: mapped.company,
      source: 'webhook',
      reference: mapped.internal_id,
      channels: [mapped.channel],
      user_name: `Webhook · ${mapped.marketplace_name}`,
      description: shouldDiscount
        ? `Descuento automático por pedido ${mapped.internal_id} (${mapped.marketplace_name})`
        : `Reversión de stock por cancelación de ${mapped.internal_id}`,
    });
    movements.push(movement);

    stockChanges.push({
      product_id: product.id,
      sku: product.sku,
      qty: direction * qty,
      before: beforeTotal,
      after: afterTotal,
    });
  }

  for (const parentId of parentsToRefresh) {
    if (!scopedDb.get('Product', parentId)) continue;
    const latestProducts = scopedDb.find('Product', { parent_id: parentId }, { limit: 200 }).items || [];
    const totalStock = latestProducts.reduce((sum, c) => sum + (Number(c.stock) || 0), 0);
    const updatedParent = scopedDb.update('Product', parentId, { stock: totalStock });
    productUpdates.push(updatedParent);
  }

  return {
    stock_discounted: shouldDiscount ? true : false,
    stock_changes: stockChanges,
    productUpdates,
    movements,
  };
}

function upsertCustomerFromOrder(orderRecord, isNewOrder) {
  const email = String(orderRecord.customer_email || '').trim().toLowerCase();
  const doc = String(orderRecord.customer_doc || '').trim();
  const scopedCustomers = Database.forOrganization(orderRecord.organizationId || 'org-append', orderRecord.company);
  const customers = scopedCustomers.find('Customer', {}, { limit: 1000 }).items || [];
  const existing =
    (email && customers.find((c) => String(c.email || '').toLowerCase() === email)) ||
    (doc && customers.find((c) => String(c.doc || '') === doc)) ||
    null;

  const orderTotal = Number(orderRecord.total) || 0;
  if (existing) {
    const sources = Array.isArray(existing.sources) ? [...existing.sources] : [];
    if (orderRecord.channel && !sources.includes(orderRecord.channel)) sources.push(orderRecord.channel);
    return Database.update('Customer', existing.id, {
      name: orderRecord.customer_name || existing.name,
      phone: orderRecord.customer_phone || existing.phone,
      doc: doc || existing.doc,
      address: orderRecord.shipping_address || existing.address,
      sources,
      orders_count: (Number(existing.orders_count) || 0) + (isNewOrder ? 1 : 0),
      total_spent: (Number(existing.total_spent) || 0) + (isNewOrder ? orderTotal : 0),
      last_order_date: new Date().toISOString(),
      last_order_id: orderRecord.internal_id,
    });
  }

  return scopedCustomers.create('Customer', {
    organizationId: orderRecord.organizationId || 'org-append',
    name: orderRecord.customer_name || 'Cliente',
    email: email || undefined,
    doc: doc || undefined,
    phone: orderRecord.customer_phone || '',
    address: orderRecord.shipping_address || {},
    company: orderRecord.company,
    company_id: orderRecord.company_id,
    sources: orderRecord.channel ? [orderRecord.channel] : [],
    orders_count: 1,
    total_spent: orderTotal,
    first_order_date: new Date().toISOString(),
    last_order_date: new Date().toISOString(),
    last_order_id: orderRecord.internal_id,
  });
}

async function syncOrderWithPrismaTransaction({ orderRecord, productUpdates, movements, customerRecord, auditRecord }) {
  if (!process.env.DATABASE_URL) {
    return { status: 'skipped_no_database_url' };
  }

  let PrismaClient;
  try {
    ({ PrismaClient } = await import('@prisma/client'));
  } catch {
    return { status: 'skipped_prisma_client_not_installed' };
  }

  const prisma = new PrismaClient();
  try {
    await prisma.$transaction(async (tx) => {
      for (const prod of productUpdates) {
        await tx.product.upsert({
          where: { id: prod.id },
          update: { stock: prod.stock, stock_by_warehouse: prod.stock_by_warehouse },
          create: {
            id: prod.id,
            name: prod.name,
            sku: prod.sku,
            category: prod.category,
            price: prod.price,
            regular_price: prod.regular_price,
            sale_price: prod.sale_price,
            stock: prod.stock,
            stock_by_warehouse: prod.stock_by_warehouse,
            company: prod.company,
            is_variant: !!prod.is_variant,
            parent_id: prod.parent_id || null,
          },
        });
      }

      for (const mv of movements) {
        await tx.inventoryMovement.create({
          data: {
            id: mv.id,
            type: mv.type,
            qty: mv.qty,
            product_id: mv.product_id,
            product_name: mv.product_name,
            sku: mv.sku,
            warehouse_id: mv.warehouse_id,
            warehouse_name: mv.warehouse_name,
            stock_before: mv.stock_before,
            stock_after: mv.stock_after,
            company: mv.company,
            source: mv.source,
            reference: mv.reference,
            description: mv.description,
          },
        });
      }

      if (customerRecord) {
        await tx.customer.upsert({
          where: { id: customerRecord.id },
          update: {
            name: customerRecord.name,
            phone: customerRecord.phone,
            orders_count: customerRecord.orders_count,
            total_spent: customerRecord.total_spent,
            last_order_id: customerRecord.last_order_id,
          },
          create: {
            id: customerRecord.id,
            name: customerRecord.name,
            email: customerRecord.email || null,
            doc: customerRecord.doc || null,
            phone: customerRecord.phone || null,
            address: customerRecord.address,
            company: customerRecord.company,
            company_id: customerRecord.company_id,
            orders_count: customerRecord.orders_count,
            total_spent: customerRecord.total_spent,
            last_order_id: customerRecord.last_order_id,
          },
        });
      }

      await tx.order.upsert({
        where: { internal_id: orderRecord.internal_id },
        update: {
          status: orderRecord.status,
          original_status: orderRecord.original_status,
          total: orderRecord.total,
          items: orderRecord.items,
          shipping_address: orderRecord.shipping_address,
          last_sync_date: new Date(),
        },
        create: {
          id: orderRecord.id,
          internal_id: orderRecord.internal_id,
          order_number: orderRecord.order_number,
          marketplace: orderRecord.marketplace,
          channel: orderRecord.channel,
          marketplace_name: orderRecord.marketplace_name,
          company: orderRecord.company,
          company_id: orderRecord.company_id,
          company_tax_id: orderRecord.company_tax_id,
          external_id: orderRecord.external_id,
          customer_name: orderRecord.customer_name,
          customer_email: orderRecord.customer_email,
          customer_phone: orderRecord.customer_phone,
          customer_doc: orderRecord.customer_doc,
          shipping_address: orderRecord.shipping_address,
          items: orderRecord.items,
          subtotal: orderRecord.subtotal,
          shipping_cost: orderRecord.shipping_cost,
          total: orderRecord.total,
          totals: orderRecord.totals,
          payment_method: orderRecord.payment_method,
          payment_installments: orderRecord.payment_installments,
          status: orderRecord.status,
          original_status: orderRecord.original_status,
          last_sync_date: new Date(),
        },
      });

      await tx.auditEvent.create({
        data: {
          id: auditRecord.id,
          order: auditRecord.order,
          company: auditRecord.company,
          user_name: auditRecord.user_name,
          action: auditRecord.action,
          result: auditRecord.result,
          details: auditRecord.details,
        },
      });
    });
    return { status: 'committed_postgresql' };
  } catch (err) {
    return { status: 'postgres_error_fallback_local', error: err.message };
  } finally {
    await prisma.$disconnect();
  }
}

export function getVtexCredentials(accountName = 'undertop017') {
  const cleanAccount = String(accountName || 'undertop017')
    .replace(/\.vtexcommercestable.*/i, '')
    .trim()
    .toLowerCase();
  const orgId = cleanAccount.includes('undertop') ? 'org-undertop' : 'org-append';

  const configs = Database.find('MarketplaceConfig', { marketplace: 'vtex' }, { limit: 30 }).items || [];
  const cfg =
    configs.find((c) => String(c.credentials?.account || '').trim().toLowerCase() === cleanAccount) ||
    configs.find((c) => c.organizationId === orgId) ||
    null;

  const creds = cfg?.credentials || {};
  const envPrefix = `VTEX_${cleanAccount.toUpperCase()}`;
  const appKey = String(creds.app_key || process.env[`${envPrefix}_APPKEY`] || '').trim();
  const appToken = String(creds.app_token || process.env[`${envPrefix}_APPTOKEN`] || '').trim();

  return {
    account: cleanAccount,
    organizationId: orgId,
    appKey,
    appToken,
    syncEnabled: cfg ? cfg.sync_enabled !== false : true,
    configured: Boolean(appKey && appToken),
  };
}

export async function fetchVtexOrderDetail(accountName, orderId) {
  const creds = getVtexCredentials(accountName);
  if (!creds.configured || !orderId) return null;
  const endpoint = `https://${creds.account}.vtexcommercestable.com.br/api/oms/pvt/orders/${encodeURIComponent(orderId)}`;
  try {
    const res = await fetch(endpoint, {
      headers: {
        'X-VTEX-API-AppKey': creds.appKey,
        'X-VTEX-API-AppToken': creds.appToken,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function fetchVtexConversationMessages(accountName, orderId) {
  const creds = getVtexCredentials(accountName);
  if (!creds.configured || !orderId) return [];
  const endpoint = `https://${creds.account}.vtexcommercestable.com.br/api/oms/pvt/orders/${encodeURIComponent(orderId)}/conversation-message`;
  try {
    const res = await fetch(endpoint, {
      headers: {
        'X-VTEX-API-AppKey': creds.appKey,
        'X-VTEX-API-AppToken': creds.appToken,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function stripHtmlEmailText(html = '') {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&aacute;|&#225;/gi, 'á')
    .replace(/&eacute;|&#233;/gi, 'é')
    .replace(/&iacute;|&#237;/gi, 'í')
    .replace(/&oacute;|&#243;/gi, 'ó')
    .replace(/&uacute;|&#250;/gi, 'ú')
    .replace(/&ntilde;|&#241;/gi, 'ñ')
    .replace(/&Aacute;|&#193;/gi, 'Á')
    .replace(/&Eacute;|&#201;/gi, 'É')
    .replace(/&Iacute;|&#205;/gi, 'Í')
    .replace(/&Oacute;|&#211;/gi, 'Ó')
    .replace(/&Uacute;|&#218;/gi, 'Ú')
    .replace(/&Ntilde;|&#209;/gi, 'Ñ')
    .replace(/&iexcl;|&iquest;|&copy;|&amp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeCarrierName(rawCarrier = '', trackingUrl = '', trackingNumber = '') {
  const c = String(rawCarrier || '').trim();
  const u = String(trackingUrl || '').toLowerCase();
  const g = String(trackingNumber || '').trim().toUpperCase();
  const combined = `${c} ${u}`.toLowerCase();

  if (/\benv[ií]a\b|envia\.co/i.test(combined)) return 'ENVIA';
  if (/inter\s*rapid[ií]simo|interrapidisimo/i.test(combined)) return 'Inter Rapidísimo';
  if (/coordinadora/i.test(combined)) return 'Coordinadora';
  if (/\btcc\b/i.test(combined)) return 'TCC';
  if (/servientrega/i.test(combined)) return 'Servientrega';
  if (/deprisa/i.test(combined)) return 'Deprisa';
  if (/logistics\.append|append\s*logistics/i.test(combined) || /^AL-/i.test(g)) return 'Append Logistics';

  if (/^014\d{7,}$/.test(g)) return 'ENVIA';
  if (/^(2400|3000)\d{6,}$/.test(g)) return 'Inter Rapidísimo';
  if (/^(5810|7611|8415|7372|9320)\d{5,}$/.test(g)) return 'Coordinadora';
  if (/^617\d{5,}$/.test(g)) return 'TCC';

  if (c && !/est[áa]ndar/i.test(c)) return c;
  return '';
}

function classifyShippingEmailStatus(subject = '', text = '', fromEmail = '') {
  const s = `${subject} ${text}`.toLowerCase();
  if (fromEmail.includes('shipday') && /recibo de entrega|fue entregado/i.test(s)) return 'Entregado';
  if (fromEmail.includes('deprisa') || fromEmail.includes('latinlogistics')) {
    if (/c[oó]mo calificar[ií]as la [uú]ltima entrega/i.test(s)) return 'Entregado';
  }
  if (/ha sido entregado|fue entregado|paquete entregado|entregado con [eé]xito|\bestado\s+entregado\b/i.test(s)) {
    return 'Entregado';
  }
  if (/nos falta informaci[oó]n para entregar/i.test(s)) return 'Novedad - Falta información';
  if (/intentamos entregar|cliente ausente|no fue entregado|novedad|direcci[oó]n.*incorrecta|destinatario desconocido|devoluci[oó]n/i.test(s)) {
    return 'Novedad - Intento de entrega';
  }
  if (/\bestado\s+recoger en oficina\b|recoger en oficina/i.test(s)) return 'Disponible en oficina';
  if (/hoy llega|llegar[aá] hoy|ser[aá] entregado hoy|pr[oó]ximo a ser entregado|est[aá] por llegar|conductor est[aá] en camino/i.test(s)) {
    return 'En reparto';
  }
  if (/est[aá] en camino|va en camino|en tr[aá]nsito|\bestado\s+enviado\b/i.test(s)) return 'En tránsito';
  if (/en la transportadora|fue recolectado|ha sido recolectado|\bestado\s+recogido\b/i.test(s)) {
    return 'En transportadora';
  }
  if (/env[ií]o est[aá] en preparaci[oó]n|siendo preparado para ser transportado|tu paquete ser[aá] enviado|\bestado\s+creado\b/i.test(s)) {
    return 'Guía generada';
  }
  return '';
}

export function extractShippingFromConversationMessages(messages = [], existingPkg = null, rawStatus = '') {
  const sorted = [...(Array.isArray(messages) ? messages : [])].sort((a, b) =>
    String(a?.date || '').localeCompare(String(b?.date || ''))
  );

  let trackingNumber = '';
  let platform = '';
  let carrier = '';
  let shippingStatus = '';
  let latestEmailDate = '';
  let latestSubject = '';
  const trackingEmails = [];

  for (const msg of sorted) {
    const subject = String(msg?.subject || '').trim();
    const text = stripHtmlEmailText(msg?.body || '');
    const fromEmail = String(msg?.from?.email || '').toLowerCase();
    const fromName = String(msg?.from?.name || '').toLowerCase();
    const msgDate = String(msg?.date || '').trim();

    const isInvoiceEmail =
      fromEmail.includes('crumi.ai') ||
      fromEmail.includes('alegra.com') ||
      fromEmail.includes('cor29') ||
      fromName.includes('cor29') ||
      fromName.includes('alegra') ||
      /^\d{7,12};[^;]+;(?:FE|NC|ND|DS)/i.test(subject) ||
      /factura electr[óo]nica|comprobante electr[óo]nico/i.test(subject);
    if (isInvoiceEmail) continue;

    let msgPlatform = '';
    if (fromEmail.includes('envioclick') || fromName.includes('envioclick') || /env[ií]oclick/i.test(text)) {
      msgPlatform = 'Envioclick';
    } else if (fromEmail.includes('skydropx') || fromName.includes('skydropx') || /skydropx/i.test(text)) {
      msgPlatform = 'Skydropx';
    } else if (fromEmail.includes('envia.com') || /envia\.com/i.test(text)) {
      msgPlatform = 'Envia.com';
    } else if (fromEmail.includes('shipday') || fromEmail.includes('ordertracking.io')) {
      msgPlatform = 'Shipday';
    }

    let msgTracking = '';
    const mGuiaLabel = text.match(/N[úu]mero de gu[ií]a\s*:\s*([A-Z0-9-]{6,30})/i);
    const mSkydropxGuia = text.match(/n[úu]mero de (?:gu[ií]a|rastreo)(?:\s+es)?\s+([A-Z0-9-]{6,30})/i);
    const mEnviaDotComGuia = text.match(/\b([A-Z0-9-]{7,30})\s*:\s*\1\b/);
    const mSubjectGuia = subject.match(/\b(\d{9,20})\b/);
    const mGenericGuia = text.match(/(?:gu[ií]a(?:\s+n[úu]mero)?|tracking(?:\s+number|\s+code)?)\s*[:#]?\s*([A-Z0-9-]{6,30})/i);
    for (const candidate of [
      mGuiaLabel?.[1],
      mSkydropxGuia?.[1],
      mEnviaDotComGuia?.[1],
      mSubjectGuia?.[1],
      mGenericGuia?.[1],
    ]) {
      const clean = String(candidate || '').trim();
      if (
        clean &&
        /\d/.test(clean) &&
        !/paqueter/i.test(clean) &&
        !/^\d{13}-\d+$/.test(clean) &&
        !/^1[5678]\d{11}$/.test(clean)
      ) {
        msgTracking = clean;
        break;
      }
    }

    let msgCarrier = '';
    const mPaq = text.match(
      /Paqueter[ií]a(?:\s+que\s+realizar[áa]\s+la\s+entrega|\s+que\s+realiz[óo]\s+la\s+entrega)?\s*:\s*([A-Za-zÀ-ÿ0-9.\s-]+?)(?:\s+[A-Z0-9-]{7,30}\s*:|\s+Fecha|\s+N[úu]mero|\s+Rastrear|\s+Si\s+deseas|\s+Importante|$)/i
    );
    const mPor = text.match(
      /(?:de|por la paqueter[ií]a|transportado por|recolectado por|entregado por)\s+([A-Za-zÀ-ÿ0-9.\s-]+?)(?:\s+ha sido|\s+para iniciar|\s+y\s+|\s+en\s+|\s+hacia\s+|$)/i
    );
    const rawMsgCarrier = mPaq?.[1] || mPor?.[1] || (fromEmail.includes('deprisa') ? 'Deprisa' : '');
    if (rawMsgCarrier) {
      msgCarrier = normalizeCarrierName(rawMsgCarrier, '', msgTracking);
    }
    if (!msgCarrier && msgTracking) {
      msgCarrier = normalizeCarrierName('', '', msgTracking);
    }

    const msgStatus = classifyShippingEmailStatus(subject, text, fromEmail);
    if (msgTracking || msgPlatform || msgStatus) {
      if (msgTracking) trackingNumber = msgTracking;
      if (msgPlatform) platform = msgPlatform;
      if (msgCarrier) carrier = msgCarrier;
      if (msgStatus) shippingStatus = msgStatus;
      if (msgDate) latestEmailDate = msgDate;
      if (subject) latestSubject = subject;
      if (msgTracking || msgStatus) {
        trackingEmails.push({
          date: msgDate,
          from: msg?.from?.email || msg?.from?.name || '',
          platform: msgPlatform || platform,
          subject,
          tracking_number: msgTracking,
          carrier: msgCarrier || carrier,
          status: msgStatus,
        });
      }
    }
  }

  const pkgTracking = String(existingPkg?.trackingNumber || '').trim();
  if (!trackingNumber && pkgTracking) {
    trackingNumber = pkgTracking;
  }
  if (!carrier) {
    carrier = normalizeCarrierName(existingPkg?.courier || '', existingPkg?.trackingUrl || '', trackingNumber);
  }

  if (!shippingStatus) {
    const raw = String(rawStatus || '').toLowerCase();
    if (raw === 'canceled') shippingStatus = 'Cancelado en VTEX';
    else if (raw === 'invoiced') shippingStatus = trackingNumber ? 'Despachado (sin correo de entrega)' : 'Facturado en VTEX';
    else if (raw === 'handling') shippingStatus = trackingNumber ? 'Guía generada (En preparación)' : 'En preparación';
    else if (raw === 'ready-for-handling') shippingStatus = trackingNumber ? 'Guía generada' : 'Listo para preparación';
    else shippingStatus = rawStatus || '';
  }

  return {
    tracking_number: trackingNumber,
    platform,
    carrier,
    shipping_status: shippingStatus,
    email_count: trackingEmails.length,
    last_email_date: latestEmailDate,
    last_email_subject: latestSubject,
    emails: trackingEmails,
  };
}

export async function searchVtexOrderByQuery(accountName, query) {
  const creds = getVtexCredentials(accountName);
  if (!creds.configured || !query) return [];
  const url = `https://${creds.account}.vtexcommercestable.com.br/api/oms/pvt/orders?q=${encodeURIComponent(query)}&per_page=10&page=1`;
  try {
    const res = await fetch(url, {
      headers: {
        'X-VTEX-API-AppKey': creds.appKey,
        'X-VTEX-API-AppToken': creds.appToken,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.list) ? data.list : [];
  } catch {
    return [];
  }
}

export async function persistMappedOrder(
  mapped,
  { sourceName = 'webhook', autoInvoice = true, cor29Sync = true, skipPostgres = false } = {}
) {
  const existingList = Database.find('Order', { internal_id: mapped.internal_id }, { limit: 1 }).items || [];
  const existing = existingList[0] || null;
  const isNew = !existing;

  const stockResult = applyStockAdjustment(mapped, existing);
  const mergedShipping =
    mapped.shipping_info?.tracking_number || mapped.shipping_info?.platform
      ? mapped.shipping_info
      : existing?.shipping_info || mapped.shipping_info || null;
  const record = {
    ...mapped,
    ...(mergedShipping ? { shipping_info: mergedShipping } : {}),
    stock_discounted: stockResult.stock_discounted,
    last_sync_date: new Date().toISOString(),
  };

  const upsertRes = Database.upsert('Order', [record], 'internal_id');
  const savedOrder = upsertRes.items[0];
  const customerRecord = upsertCustomerFromOrder(savedOrder, isNew);
  const auditRecord = Database.create('AuditEvent', {
    order: savedOrder.internal_id,
    company: savedOrder.company,
    user_name: sourceName,
    action: 'sincronizacion',
    result: 'exito',
    details: `Pedido ${isNew ? 'creado' : 'actualizado'} (${mapped.marketplace_name}) · estado=${savedOrder.status} · stock_changes=${stockResult.stock_changes.length}`,
  });

  const prismaSync = skipPostgres
    ? { status: 'skipped_batch_mode' }
    : await syncOrderWithPrismaTransaction({
        orderRecord: savedOrder,
        productUpdates: stockResult.productUpdates,
        movements: stockResult.movements,
        customerRecord,
        auditRecord,
      });

  let cor29AutoInvoice = null;
  if (autoInvoice && savedOrder.status === 'en_preparacion') {
    try {
      const prepRes = await handlePrepareOrder({
        orderId: savedOrder.internal_id,
        organizationId: savedOrder.organizationId,
      });
      cor29AutoInvoice = prepRes?.body || null;
    } catch (autoErr) {
      cor29AutoInvoice = { ok: false, error: autoErr.message };
    }
  } else if (
    cor29Sync &&
    (savedOrder.original_status === 'invoiced' ||
      savedOrder.status === 'enviado' ||
      Boolean(savedOrder.vtex_invoice?.invoice_number))
  ) {
    try {
      const syncRes = await handleCor29Invoice({
        action: 'sync',
        orderId: savedOrder.internal_id,
        organizationId: savedOrder.organizationId,
      });
      cor29AutoInvoice = syncRes?.body || null;
    } catch (syncErr) {
      cor29AutoInvoice = { ok: false, error: syncErr.message };
    }
  }

  return {
    isNew,
    savedOrder,
    stockResult,
    prismaSync,
    cor29AutoInvoice,
  };
}

export async function syncVtexOrders({ organizationId = null, page = 1 } = {}) {
  const accounts =
    organizationId === 'org-undertop'
      ? ['undertop017']
      : organizationId === 'org-append'
        ? ['append637']
        : ['undertop017', 'append637'];

  const results = [];
  let created = 0;
  let updated = 0;

  for (const account of accounts) {
    const creds = getVtexCredentials(account);
    if (!creds.configured) {
      results.push({
        account,
        configured: false,
        total: 0,
        created: 0,
        updated: 0,
        message: `Faltan credenciales VTEX (AppKey/AppToken) para ${account}.`,
      });
      continue;
    }

    const baseEndpoint = `https://${account}.vtexcommercestable.com.br/api/oms/pvt/orders`;
    const headers = {
      'X-VTEX-API-AppKey': creds.appKey,
      'X-VTEX-API-AppToken': creds.appToken,
      Accept: 'application/json',
    };

    try {
      const [handlingRes, recentRes] = await Promise.all([
        fetch(`${baseEndpoint}?f_status=handling&per_page=25&page=${page}`, {
          headers,
          signal: AbortSignal.timeout(15000),
        }),
        fetch(`${baseEndpoint}?per_page=25&page=${page}`, {
          headers,
          signal: AbortSignal.timeout(15000),
        }),
      ]);

      if (!handlingRes.ok && !recentRes.ok) {
        results.push({
          account,
          configured: true,
          error: `VTEX ${account}: HTTP ${handlingRes.status || recentRes.status}`,
          created: 0,
          updated: 0,
        });
        continue;
      }

      const summaryMap = new Map();
      for (const res of [handlingRes, recentRes]) {
        if (!res.ok) continue;
        const data = await res.json();
        for (const item of data.list || []) {
          if (item?.orderId && !summaryMap.has(item.orderId)) {
            summaryMap.set(item.orderId, item);
          }
        }
      }

      let accCreated = 0;
      let accUpdated = 0;
      for (const [orderId, summary] of summaryMap.entries()) {
        const detail = (await fetchVtexOrderDetail(account, orderId)) || summary;
        const convMsgs = await fetchVtexConversationMessages(account, orderId);
        const pkgs = Array.isArray(detail?.packageAttachment?.packages) ? detail.packageAttachment.packages : [];
        const pkg = pkgs.find((p) => p?.trackingNumber || p?.invoiceNumber) || pkgs[0] || null;
        const shippingInfo = extractShippingFromConversationMessages(convMsgs, pkg, detail?.status || summary?.status);
        const mapped = mapMarketplacePayload('vtex', { ...detail, Domain: account, _shipping_info: shippingInfo });
        const saved = await persistMappedOrder(mapped, {
          sourceName: `Sync VTEX · ${account}`,
          autoInvoice: false,
        });
        if (saved.isNew) accCreated++;
        else accUpdated++;
        await new Promise((r) => setTimeout(r, 60));
      }

      created += accCreated;
      updated += accUpdated;
      results.push({
        account,
        configured: true,
        total: summaryMap.size,
        created: accCreated,
        updated: accUpdated,
      });
    } catch (err) {
      results.push({
        account,
        configured: true,
        error: err.message,
        created: 0,
        updated: 0,
      });
    }
  }

  return { created, updated, results };
}

export async function processMarketplaceWebhook({ marketplace, req, rawBody = '', body = {}, searchParams = null }) {
  const payloadPreview = {
    keys: Object.keys(body || {}),
    id: body?.id || body?.OrderId || body?.orderId || body?.order?.id || null,
    status: body?.status || body?.State || body?.Statuses || null,
    items_count: Array.isArray(body?.order_items || body?.OrderItems || body?.items)
      ? (body.order_items || body.OrderItems || body.items).length
      : 0,
  };

  // 1. Validación de seguridad / firma
  const security = verifyWebhookSecurity(marketplace, req, rawBody, searchParams);
  if (!security.valid) {
    const log = recordLog({
      marketplace,
      http_status: 401,
      action: 'rejected',
      security,
      error: security.reason,
      payload_preview: payloadPreview,
    });
    return { status: 401, body: { ok: false, error: security.reason, security, log_id: log.id } };
  }

  // 2. Validar carga útil
  if (!body || typeof body !== 'object' || Object.keys(body).length === 0) {
    const log = recordLog({
      marketplace,
      http_status: 400,
      action: 'rejected',
      security,
      error: 'Payload JSON vacío o inválido',
      payload_preview: payloadPreview,
    });
    return { status: 400, body: { ok: false, error: 'Payload JSON vacío o inválido', log_id: log.id } };
  }

  try {
    // 2.5. Si es hook ligero de VTEX OMS sin ítems, intentar hidratar detalle desde VTEX API
    let effectiveBody = body;
    if (String(marketplace || '').toLowerCase() === 'vtex') {
      const hasItems = Array.isArray(body?.items) && body.items.length > 0;
      const hookOrderId = body?.OrderId || body?.orderId || body?.order_id;
      if (!hasItems && hookOrderId) {
        const rawDomain = String(body?.Domain || body?.domain || '').trim();
        const rawAcct =
          (rawDomain && rawDomain.toLowerCase() !== 'notification' ? rawDomain : '') ||
          body?.Origin?.Account ||
          body?.AccountName ||
          body?.account ||
          'append637';
        const acc = String(rawAcct).toLowerCase().includes('undertop') ? 'undertop017' : 'append637';
        const fullOrder = await fetchVtexOrderDetail(acc, hookOrderId);
        if (fullOrder) {
          effectiveBody = { ...fullOrder, Domain: acc };
        }
      }
    }

    // 3. Mapeo de orden + persistencia atómica + auto-facturación COR29 si está en Preparando
    const mapped = mapMarketplacePayload(marketplace, effectiveBody);
    const { isNew, savedOrder, stockResult, prismaSync, cor29AutoInvoice } = await persistMappedOrder(mapped, {
      sourceName: `${mapped.marketplace_name} webhook`,
      autoInvoice: true,
    });

    const action = isNew ? 'created' : 'updated';
    const log = recordLog({
      marketplace,
      http_status: 200,
      action,
      order_id: savedOrder.internal_id,
      channel: savedOrder.channel,
      order_status: savedOrder.status,
      total: savedOrder.total,
      stock_changes: stockResult.stock_changes,
      prisma_sync: prismaSync.status,
      security,
      payload_preview: payloadPreview,
    });

    return {
      status: 200,
      body: {
        ok: true,
        action,
        order: savedOrder,
        internal_id: savedOrder.internal_id,
        channel: savedOrder.channel,
        status: savedOrder.status,
        stock_changes: stockResult.stock_changes,
        prisma_sync: prismaSync,
        ...(cor29AutoInvoice ? { cor29_auto_invoice: cor29AutoInvoice } : {}),
        security,
        log_id: log.id,
      },
    };
  } catch (err) {
    const log = recordLog({
      marketplace,
      http_status: 500,
      action: 'error',
      security,
      error: err.message || 'Error procesando webhook',
      payload_preview: payloadPreview,
    });
    return { status: 500, body: { ok: false, error: err.message, log_id: log.id } };
  }
}
