/**
 * The customer's own document-building requests: the catalogue, asking for one
 * or several, and watching them move.
 *
 * The same `createRequests` serves this and the registration path, so there is
 * one definition of what a request is and one place the duplicate rule lives.
 */
import { Router } from 'express';
import { requireAuth, withSystemDb, withUserDb } from '../auth/middleware.js';
import { asyncHandler } from '../errors.js';
import { actorOf } from '../services/audit.js';
import { createRequests, listMine, listServices } from '../services/documents.js';
import { parse, z } from '../validate.js';

export function documentRoutes() {
  const r = Router();
  r.use(requireAuth);

  r.get('/services', asyncHandler(async (req, res) => {
    res.json({ services: await withUserDb(req, (q) => listServices(q)) });
  }));

  r.get('/requests', asyncHandler(async (req, res) => {
    res.json({ requests: await withUserDb(req, (q) => listMine(q, req.auth.user.id)) });
  }));

  /**
   * Ask for one or several documents in a single submission.
   *
   * Partial success is deliberate: with three ticked and one already in hand,
   * the two new ones are created and the answer names the one that was not, so
   * the customer is never told "no" for work they genuinely still need.
   */
  r.post('/requests', asyncHandler(async (req, res) => {
    const input = parse(
      z.object({
        serviceIds: z.array(z.coerce.number().int().positive()).max(25).optional(),
        slugs: z.array(z.string().trim().min(1).max(80)).max(25).optional(),
        note: z.string().trim().max(2000).optional(),
      }),
      req.body
    );
    const out = await withSystemDb(req, (q) =>
      createRequests(q, actorOf(req), {
        orgId: req.auth.user.orgId,
        userId: req.auth.user.id,
        serviceIds: input.serviceIds ?? [],
        slugs: input.slugs ?? [],
        source: 'dashboard',
        note: input.note ?? null,
      }));
    res.status(201).json(out);
  }));

  return r;
}
