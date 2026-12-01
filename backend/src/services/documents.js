/**
 * Document-building requests.
 *
 * One queue, two doors. A client can ask for a document while registering
 * (before they have an account) or later from the portal, and staff must see a
 * single list either way — so both doors call `createRequests` here, and the
 * only thing that differs is the `source` recorded on the row.
 *
 * The rule that keeps the queue honest is "one open request per person per
 * service", enforced by a partial unique index in migration 027. Someone who
 * ticked "help me with MSME" while registering and then asks again from the
 * portal is told about the request they already have, rather than quietly
 * creating a second one for staff to work twice.
 */
import { badRequest, conflict, notFound } from '../errors.js';
import { audit } from './audit.js';

export const STATUSES = Object.freeze([
  'requested', 'under_review', 'awaiting_information', 'in_progress', 'completed', 'rejected',
]);
export const SOURCES = Object.freeze(['registration', 'dashboard']);
/** Statuses that still occupy the "one open request" slot. */
const OPEN = Object.freeze(['requested', 'under_review', 'awaiting_information', 'in_progress']);

export const serviceView = (r) => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  nameHi: r.name_hi,
  description: r.description,
  descriptionHi: r.description_hi,
  category: r.category,
});

export const requestView = (r) => ({
  id: r.id,
  serviceSlug: r.service_slug,
  serviceName: r.service_name,
  source: r.source,
  status: r.status,
  userNote: r.user_note,
  adminNote: r.admin_note,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  completedAt: r.completed_at,
});

export async function listServices(q, { includeInactive = false } = {}) {
  const rows = await q.many(
    `SELECT id, slug, name, name_hi, description, description_hi, category
       FROM document_services ${includeInactive ? '' : 'WHERE is_active'}
      ORDER BY sort_order, id`
  );
  return rows.map(serviceView);
}

export async function listMine(q, userId) {
  const rows = await q.many(
    `SELECT r.id, r.source, r.status, r.user_note, r.admin_note, r.created_at, r.updated_at, r.completed_at,
            s.slug AS service_slug, s.name AS service_name
       FROM document_requests r JOIN document_services s ON s.id = r.service_id
      WHERE r.user_id = $1 ORDER BY r.created_at DESC`,
    [userId]
  );
  return rows.map(requestView);
}

/** Resolve a mixed list of ids and slugs to active catalogue rows, in catalogue order. */
async function resolveServices(q, { serviceIds = [], slugs = [] }) {
  const ids = [...new Set(serviceIds.map(Number).filter(Number.isInteger))];
  const codes = [...new Set(slugs.map((s) => String(s).trim()).filter(Boolean))];
  if (!ids.length && !codes.length) throw badRequest('Choose at least one document');
  const rows = await q.many(
    `SELECT id, slug, name FROM document_services
      WHERE is_active AND (id = ANY($1::int[]) OR slug = ANY($2::text[]))
      ORDER BY sort_order, id`,
    [ids, codes]
  );
  if (!rows.length) throw badRequest('None of those documents are available');
  return rows;
}

/**
 * Create requests for one or more services.
 *
 * Partial success is the right answer for a multi-select: if two of three are
 * new, make those two and say which one was already in hand. Asking for a
 * single service that is already open is a conflict, carrying the existing id
 * so the screen can point at it — the same shape the submission desk uses.
 */
export async function createRequests(q, actor, { orgId, userId, serviceIds, slugs, source, note = null }) {
  if (!SOURCES.includes(source)) throw badRequest(`Unknown request source: ${source}`);
  const services = await resolveServices(q, { serviceIds, slugs });

  const open = await q.many(
    `SELECT r.id, r.service_id, r.status, s.slug, s.name
       FROM document_requests r JOIN document_services s ON s.id = r.service_id
      WHERE r.user_id = $1 AND r.service_id = ANY($2::int[]) AND r.status = ANY($3::text[])
      FOR UPDATE OF r`,
    [userId, services.map((s) => s.id), OPEN]
  );
  const openByService = new Map(open.map((r) => [r.service_id, r]));
  const fresh = services.filter((s) => !openByService.has(s.id));

  if (!fresh.length) {
    const first = openByService.get(services[0].id);
    throw conflict(
      services.length === 1
        ? `You already have an open request for ${services[0].name}.`
        : 'You already have open requests for all of those documents.',
      { requestId: first?.id ?? null, alreadyOpen: [...openByService.values()].map((r) => r.slug) }
    );
  }

  const created = [];
  for (const service of fresh) {
    const row = await q.one(
      `INSERT INTO document_requests (organization_id, user_id, service_id, source, user_note)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [orgId, userId, service.id, source, note]
    );
    created.push({ id: row.id, slug: service.slug, name: service.name });
    await audit(q, actor, 'document_request.create', 'document_request', row.id, {
      service: service.slug, source,
    });
  }
  return {
    created,
    alreadyOpen: [...openByService.values()].map((r) => ({ id: r.id, slug: r.slug, name: r.name })),
  };
}

/**
 * The onboarding answers, turned into real requests at the moment the account
 * is created. Called inside the approval transaction, so a failure here rolls
 * the whole approval back rather than leaving an account with lost requests.
 *
 * Never throws for "already asked": approval must not fail because a duplicate
 * slipped through, and at this point in the flow the account is brand new, so a
 * duplicate can only mean the same approval ran twice.
 */
export async function createFromOnboarding(q, actor, { orgId, userId, slugs = [], msmeHelp = false }) {
  const wanted = new Set(slugs.map((s) => String(s).trim()).filter(Boolean));
  if (msmeHelp) wanted.add('msme-udyam');
  if (!wanted.size) return { created: [] };
  try {
    const out = await createRequests(q, actor, {
      orgId, userId, slugs: [...wanted], source: 'registration',
      note: 'Requested during registration.',
    });
    return out;
  } catch (err) {
    if (err?.status === 409) return { created: [], alreadyOpen: err.details?.alreadyOpen ?? [] };
    if (err?.status === 400) return { created: [], skipped: [...wanted] };   // catalogue changed since they asked
    throw err;
  }
}

// ---- Staff side -------------------------------------------------------------

export async function listAll(q, { status, source, serviceId, search, limit = 100 }) {
  return (await q.many(
    `SELECT r.id, r.source, r.status, r.user_note, r.admin_note, r.created_at, r.updated_at, r.completed_at,
            s.slug AS service_slug, s.name AS service_name,
            u.name AS user_name, u.email AS user_email, u.id AS user_id,
            o.id AS organization_id, o.name AS organization_name,
            o.has_msme_certificate, o.msme_help_requested
       FROM document_requests r
       JOIN document_services s ON s.id = r.service_id
       JOIN users u ON u.id = r.user_id
       JOIN organizations o ON o.id = r.organization_id
      WHERE ($1::text IS NULL OR r.status = $1)
        AND ($2::text IS NULL OR r.source = $2)
        AND ($3::int IS NULL OR r.service_id = $3)
        AND ($4::text IS NULL OR u.name ILIKE '%' || $4 || '%' OR u.email ILIKE '%' || $4 || '%'
             OR o.name ILIKE '%' || $4 || '%')
      ORDER BY r.created_at DESC LIMIT $5`,
    [status ?? null, source ?? null, serviceId ?? null, search ?? null, limit]
  )).map((r) => ({
    ...requestView(r),
    user: { id: r.user_id, name: r.user_name, email: r.user_email },
    organization: { id: r.organization_id, name: r.organization_name },
    msme: { hasCertificate: r.has_msme_certificate, helpRequested: r.msme_help_requested },
  }));
}

export async function updateRequest(q, actor, requestId, { status, adminNote }) {
  if (!status && adminNote === undefined) throw badRequest('Provide a status or a note');
  const row = await q.maybeOne('SELECT id, status FROM document_requests WHERE id = $1 FOR UPDATE', [requestId]);
  if (!row) throw notFound('Request not found');
  if (status && !STATUSES.includes(status)) throw badRequest(`Unknown status: ${status}`);

  await q.query(
    `UPDATE document_requests
        SET status = coalesce($2, status),
            admin_note = coalesce($3, admin_note),
            completed_at = CASE WHEN $2 = 'completed' THEN now()
                                WHEN $2 IS NOT NULL AND $2 <> 'completed' THEN NULL
                                ELSE completed_at END,
            updated_at = now()
      WHERE id = $1`,
    [requestId, status ?? null, adminNote ?? null]
  );
  await audit(q, actor, 'document_request.update', 'document_request', requestId, {
    status: status ?? null, from: row.status,
  });
}

/** Open-work counts for the staff navigation badge. */
export async function openCount(q) {
  const row = await q.one(
    `SELECT count(*) FILTER (WHERE status = 'requested')::int AS n FROM document_requests`);
  return row.n;
}
