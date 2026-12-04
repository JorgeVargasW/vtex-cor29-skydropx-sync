import crypto from 'crypto';
import { Database } from './db.js';

export const DEFAULT_ORG_ID = 'org-append';

export const ORG_SCOPED_ENTITIES = [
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
];

function slugifyOrg(text = '') {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function inferOrganizationIdFromRecord(record = {}) {
  if (record?.organizationId) return record.organizationId;
  const text = `${record?.company || ''} ${record?.company_id || ''} ${record?.vtex_account || ''}`.toLowerCase();
  if (text.includes('undertop') || text.includes('jorge') || text.includes('undertop017')) {
    return 'org-undertop';
  }
  return DEFAULT_ORG_ID;
}

async function syncOrganizationToPostgres(org) {
  if (!process.env.DATABASE_URL || !org?.id) return;
  try {
    const { PrismaClient } = await import('@prisma/client');
    const prisma = new PrismaClient();
    try {
      await prisma.organization.upsert({
        where: { id: org.id },
        update: {
          slug: org.slug,
          name: org.name,
          legal_name: org.legal_name || org.name,
          tax_id_type: org.tax_id_type || 'NIT',
          tax_id: org.tax_id || null,
          billing_provider: org.billing_provider || 'cor29',
          cor29_config: org.cor29_config || null,
          payment_gateways: org.payment_gateways || null,
          shipping_config: org.shipping_config || null,
          marketplace_configs: org.marketplace_configs || null,
          active: org.active !== false,
        },
        create: {
          id: org.id,
          slug: org.slug,
          name: org.name,
          legal_name: org.legal_name || org.name,
          tax_id_type: org.tax_id_type || 'NIT',
          tax_id: org.tax_id || null,
          billing_provider: org.billing_provider || 'cor29',
          cor29_config: org.cor29_config || null,
          payment_gateways: org.payment_gateways || null,
          shipping_config: org.shipping_config || null,
          marketplace_configs: org.marketplace_configs || null,
          active: org.active !== false,
        },
      });
    } finally {
      await prisma.$disconnect();
    }
  } catch {
    // Fallback local si PostgreSQL/Prisma Client no está conectado
  }
}

async function syncMemberToPostgres(member) {
  if (!process.env.DATABASE_URL || !member?.user_id || !member?.organization_id) return;
  try {
    const { PrismaClient } = await import('@prisma/client');
    const prisma = new PrismaClient();
    try {
      await prisma.organizationMember.upsert({
        where: {
          user_id_organization_id: {
            user_id: member.user_id,
            organization_id: member.organization_id,
          },
        },
        update: {
          role: member.role || 'admin',
          is_default: Boolean(member.is_default),
        },
        create: {
          id: member.id,
          user_id: member.user_id,
          organization_id: member.organization_id,
          role: member.role || 'admin',
          is_default: Boolean(member.is_default),
        },
      });
    } finally {
      await prisma.$disconnect();
    }
  } catch {
    // Fallback local
  }
}

export function getSeedOrganizations() {
  return [
    {
      id: 'org-append',
      slug: 'append',
      name: 'Append Colombia SAS',
      legal_name: 'Append Colombia S.A.S.',
      tax_id_type: 'NIT',
      tax_id: '901928649',
      billing_provider: 'cor29',
      cor29_config: {
        api_url:
          process.env.COR29_API_URL ||
          process.env.CRUMI_MCP_URL ||
          'https://rvxnmaminoqoihgpdflc.supabase.co/functions/v1/mcp-server',
        api_token: process.env.COR29_API_TOKEN || process.env.CRUMI_MCP_TOKEN || '',
        prefijo: process.env.COR29_PREFIJO || 'FE',
        resolucion_dian: '',
      },
      payment_gateways: { bold: true, addi: true, sistecredito: true, mercadopago: true },
      shipping_config: { skydropx: true, envioclick: true, envia: true, enviame: true },
      active: true,
    },
    {
      id: 'org-undertop',
      slug: 'undertop',
      vtex_account: 'undertop017',
      name: 'Jorge Vargas Feliciano (UnderTop)',
      legal_name: 'Jorge Vargas Feliciano',
      tax_id_type: 'CC',
      tax_id: '1001270023',
      billing_provider: 'cor29',
      cor29_config: {
        vtex_account: 'undertop017',
        api_url:
          process.env.COR29_UNDERTOP017_API_URL ||
          'https://rvxnmaminoqoihgpdflc.supabase.co/functions/v1/mcp-server',
        api_token: process.env.COR29_UNDERTOP017_API_TOKEN || '',
        prefijo: 'UT',
        resolucion_dian: '',
      },
      payment_gateways: { bold: true, addi: false, sistecredito: false, mercadopago: true },
      shipping_config: { skydropx: true, envioclick: false, envia: true, enviame: true },
      active: true,
    },
  ];
}

let initialized = false;

export function ensureOrganizationsAndBackfill() {
  const existingOrgs = Database.find('Organization', {}, { limit: 100 }).items || [];
  if (!initialized || existingOrgs.length === 0) {
    for (const def of getSeedOrganizations()) {
      const found = existingOrgs.find((o) => o.id === def.id || o.slug === def.slug);
      if (!found) {
        Database.create('Organization', def);
      }
    }

    // Backfill limpio de organizationId en colecciones heredadas que no lo tenían explícito
    for (const entity of ORG_SCOPED_ENTITIES) {
      const items = Database.find(entity, {}, { limit: 2000 }).items || [];
      for (const item of items) {
        if (!item?.id || item.organizationId) continue;
        const orgId = inferOrganizationIdFromRecord(item);
        Database.update(entity, item.id, { organizationId: orgId });
      }
    }

    // Asegurar bodega por defecto para org-undertop si aún no tiene ninguna
    const utWarehouses = Database.forOrganization('org-undertop').find('Warehouse', {}, { limit: 10 }).items || [];
    if (utWarehouses.length === 0) {
      Database.forOrganization('org-undertop', 'Jorge Vargas Feliciano (UnderTop)').create('Warehouse', {
        id: 'wh-undertop-principal',
        name: 'Bodega Principal UnderTop',
        code: 'UT-PRINCIPAL',
        type: 'fisica',
        feeds_store: true,
        is_default: true,
        address: { city: 'Bogotá', state: 'Cundinamarca' },
        active: true,
      });
    }

    initialized = true;
  }
}

export function sanitizeOrganization(org) {
  if (!org) return null;
  const cor29 = org.cor29_config || {};
  return {
    id: org.id,
    slug: org.slug,
    name: org.name,
    legal_name: org.legal_name || org.name,
    tax_id_type: org.tax_id_type || 'NIT',
    tax_id: org.tax_id || '',
    billing_provider: org.billing_provider || 'cor29',
    cor29_config: {
      api_url: cor29.api_url || 'https://rvxnmaminoqoihgpdflc.supabase.co/functions/v1/mcp-server',
      prefijo: cor29.prefijo || 'FE',
      resolucion_dian: cor29.resolucion_dian || '',
      has_token: Boolean(cor29.api_token),
    },
    payment_gateways: org.payment_gateways || {},
    shipping_config: org.shipping_config || {},
    active: org.active !== false,
    created_date: org.created_date,
    updated_date: org.updated_date,
  };
}

export function getUserOrganizations(user = null) {
  ensureOrganizationsAndBackfill();
  const orgs = (Database.find('Organization', { active: true }, { limit: 100, sort: 'created_date' }).items || []).filter(
    (o) => o.active !== false
  );

  if (!user?.id) {
    return orgs;
  }

  // Los administradores globales obtienen membresía automática a todas las organizaciones activas
  const memberships = Database.find('OrganizationMember', { user_id: user.id }, { limit: 100 }).items || [];
  if (user.role === 'admin') {
    for (const org of orgs) {
      if (!memberships.some((m) => m.organization_id === org.id)) {
        const member = Database.create('OrganizationMember', {
          id: `mem-${user.id}-${org.id}`,
          user_id: user.id,
          organization_id: org.id,
          role: 'admin',
          is_default: org.id === DEFAULT_ORG_ID,
        });
        memberships.push(member);
      }
    }
    return orgs;
  }

  const allowedIds = new Set(memberships.map((m) => m.organization_id));
  const allowedOrgs = orgs.filter((o) => allowedIds.has(o.id));
  return allowedOrgs.length > 0 ? allowedOrgs : orgs.filter((o) => o.id === DEFAULT_ORG_ID);
}

export function extractOrgIdFromToken(bearer = '') {
  // Soporta jwt-admin:<userId>@<orgId> o jwt-admin:<userId>
  if (!bearer || !bearer.includes('@')) return '';
  const tail = bearer.split('@')[1] || '';
  return tail.trim();
}

export function resolveOrganizationContext({ req, parsedUrl, user = null } = {}) {
  ensureOrganizationsAndBackfill();

  const headerOrg = String(req?.headers?.['x-organization-id'] || '').trim();
  const queryOrg = String(parsedUrl?.searchParams?.get('organizationId') || '').trim();
  const authHeader = String(req?.headers?.authorization || '').trim();
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const tokenOrg = extractOrgIdFromToken(bearer);

  const userOrgs = getUserOrganizations(user);
  const requestedId = headerOrg || queryOrg || tokenOrg;

  if (requestedId) {
    const allowedMatch = userOrgs.find(
      (o) => o.id === requestedId || o.slug === requestedId || o.name === requestedId
    );
    if (!allowedMatch) {
      const existsInDb = Database.find('Organization', {}, { limit: 100 }).items?.find(
        (o) => o.id === requestedId || o.slug === requestedId
      );
      if (existsInDb && user) {
        const err = new Error('No tienes acceso a la organización solicitada.');
        err.status = 403;
        throw err;
      }
      // Si no existe esa organización, devolver error explícito cuando se envió x-organization-id
      if (headerOrg) {
        const err = new Error(`Organización "${headerOrg}" no encontrada.`);
        err.status = 404;
        throw err;
      }
    } else {
      return {
        organizationId: allowedMatch.id,
        organization: allowedMatch,
        organizations: userOrgs,
        db: Database.forOrganization(allowedMatch.id, allowedMatch.name),
      };
    }
  }

  const fallbackOrg = userOrgs.find((o) => o.id === DEFAULT_ORG_ID) || userOrgs[0];
  const activeId = fallbackOrg?.id || DEFAULT_ORG_ID;
  return {
    organizationId: activeId,
    organization: fallbackOrg || getSeedOrganizations()[0],
    organizations: userOrgs,
    db: Database.forOrganization(activeId, fallbackOrg?.name || 'Append Colombia SAS'),
  };
}

export async function createOrganizationRecord(payload = {}, ownerUser = null) {
  ensureOrganizationsAndBackfill();
  const name = String(payload.name || '').trim();
  if (!name) {
    const err = new Error('El nombre de la organización es obligatorio.');
    err.status = 400;
    throw err;
  }

  const slug = slugifyOrg(payload.slug || name) || crypto.randomUUID().slice(0, 8);
  const existing = Database.find('Organization', {}, { limit: 100 }).items || [];
  if (existing.some((o) => o.slug === slug)) {
    const err = new Error(`Ya existe una organización con identificador "${slug}".`);
    err.status = 409;
    throw err;
  }

  const orgId = payload.id || `org-${slug}-${crypto.randomUUID().slice(0, 6)}`;
  const created = Database.create('Organization', {
    id: orgId,
    slug,
    name,
    legal_name: String(payload.legal_name || name).trim(),
    tax_id_type: payload.tax_id_type || 'NIT',
    tax_id: String(payload.tax_id || '').trim(),
    billing_provider: payload.billing_provider || 'cor29',
    cor29_config: {
      api_url:
        payload.cor29_api_url ||
        payload.cor29_config?.api_url ||
        'https://rvxnmaminoqoihgpdflc.supabase.co/functions/v1/mcp-server',
      api_token: payload.cor29_api_token || payload.cor29_config?.api_token || '',
      prefijo: String(payload.prefijo || payload.cor29_config?.prefijo || 'FE').toUpperCase(),
      resolucion_dian: payload.resolucion_dian || payload.cor29_config?.resolucion_dian || '',
    },
    payment_gateways: payload.payment_gateways || { bold: true, addi: false, sistecredito: false },
    shipping_config: payload.shipping_config || { skydropx: true, envia: true, enviame: true },
    active: true,
    created_by_id: ownerUser?.id || null,
  });

  // Crear bodega principal inicial para la nueva organización
  Database.forOrganization(created.id, created.name).create('Warehouse', {
    name: `Bodega Principal · ${created.name}`,
    code: `${slug.toUpperCase().slice(0, 6)}-01`,
    type: 'fisica',
    feeds_store: true,
    is_default: true,
    active: true,
  });

  if (ownerUser?.id) {
    const member = Database.create('OrganizationMember', {
      id: `mem-${ownerUser.id}-${created.id}`,
      user_id: ownerUser.id,
      organization_id: created.id,
      role: 'admin',
      is_default: false,
    });
    await syncMemberToPostgres(member);
  }

  await syncOrganizationToPostgres(created);
  return created;
}

export async function updateOrganizationRecord(orgId, patch = {}) {
  ensureOrganizationsAndBackfill();
  const current = Database.get('Organization', orgId);
  if (!current) {
    const err = new Error('Organización no encontrada.');
    err.status = 404;
    throw err;
  }

  const nextCor29 = {
    ...(current.cor29_config || {}),
    ...(patch.cor29_config || {}),
  };
  if (patch.cor29_api_url !== undefined) nextCor29.api_url = patch.cor29_api_url;
  if (patch.cor29_api_token !== undefined) nextCor29.api_token = patch.cor29_api_token;
  if (patch.prefijo !== undefined) nextCor29.prefijo = String(patch.prefijo || 'FE').toUpperCase();
  if (patch.resolucion_dian !== undefined) nextCor29.resolucion_dian = patch.resolucion_dian;

  const updated = Database.update('Organization', orgId, {
    ...patch,
    cor29_config: nextCor29,
  });
  await syncOrganizationToPostgres(updated);
  return updated;
}

export function prismaScopedWhere(organizationId, extraWhere = {}) {
  return {
    ...extraWhere,
    organizationId: organizationId || DEFAULT_ORG_ID,
  };
}
