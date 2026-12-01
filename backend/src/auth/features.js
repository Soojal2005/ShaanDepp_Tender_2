/**
 * Subscription-based access control.
 *
 * Roles say what KIND of person you are; features say what you have PAID FOR.
 * They are separate gates and both apply: `requirePermission` decides whether a
 * platform admin may price a request, `requireFeature` decides whether a client
 * may open the tender search.
 *
 * Three rules this module exists to keep:
 *
 *   1. Entitlement is computed from the database on every request, by comparing
 *      `expires_at` with now(). It never trusts `subscriptions.status`, so a
 *      failed or late expiry job cannot leave a lapsed subscription working.
 *   2. Staff always pass. Analysts and case managers work inside client
 *      accounts; gating them would break the desk, not protect revenue.
 *   3. Enforcement is OFF unless SUBSCRIPTION_ENFORCEMENT says otherwise. With
 *      it off, every refusal that WOULD have happened is logged instead, so the
 *      feature-to-plan mapping can be checked against real traffic before
 *      anybody loses access.
 */
import { config } from '../config.js';
import { subscriptionRequired } from '../errors.js';
import { log } from '../log.js';
import { isStaffRole } from './permissions.js';
import { withUserDb } from './middleware.js';

/**
 * The feature keys. These strings are the contract between this file and the
 * `features` column of `subscription_plans`: selling a screen under a different
 * product is an UPDATE to that column, not a release.
 */
export const FEATURES = Object.freeze({
  ALERTS_EMAIL: 'alerts:email',
  TENDERS_WEB: 'tenders:web',
  RESULTS_WEB: 'results:web',
  ANALYTICS: 'analytics:reports',
});

const ALL_FEATURES = Object.freeze(Object.values(FEATURES));

/** What each feature is called when we have to tell someone they cannot have it. */
const FEATURE_LABEL = Object.freeze({
  'alerts:email': 'tender email alerts',
  'tenders:web': 'tender search on the website',
  'results:web': 'tender results',
  'analytics:reports': 'analytical reports',
});

export const isFeature = (value) => ALL_FEATURES.includes(value);

/**
 * The features one user currently holds, and the plans that would grant a
 * feature they do not. One query: a person has at most a handful of
 * subscriptions, and the answer is wanted on nearly every request.
 */
export async function loadEntitlements(q, userId) {
  const rows = await q.many(
    `SELECT sp.code, sp.name, sp.features, s.expires_at
       FROM subscriptions s
       JOIN subscription_plans sp ON sp.id = s.plan_id
      WHERE s.user_id = $1 AND s.status = 'active' AND s.expires_at > now()`,
    [userId]
  );
  const features = new Set();
  for (const row of rows) for (const f of row.features ?? []) features.add(f);
  return {
    features,
    plans: rows.map((r) => ({ code: r.code, name: r.name, expiresAt: r.expires_at })),
  };
}

/** Which active plans sell a given feature — used to tell the caller what to buy. */
export async function plansOffering(q, feature) {
  const rows = await q.many(
    `SELECT code, name FROM subscription_plans
      WHERE is_active AND $1 = ANY(features) ORDER BY sort_order, id`,
    [feature]
  );
  return rows.map((r) => ({ code: r.code, name: r.name }));
}

/**
 * Express gate for one feature. Mount it after `requireAuth`:
 *
 *   api.use('/results', requireAuth, requireFeature(FEATURES.RESULTS_WEB), resultsRoutes());
 */
export function requireFeature(feature) {
  if (!isFeature(feature)) throw new Error(`Unknown feature: ${feature}`);
  return (req, res, next) => {
    Promise.resolve()
      .then(async () => {
        if (!req.auth) return next();          // requireAuth has already answered this
        const user = req.auth.user;
        if (isStaffRole(user.role)) return next();

        const held = await withUserDb(req, (q) => loadEntitlements(q, user.id));
        if (held.features.has(feature)) return next();

        if (!config.subscriptions.enforce) {
          log.info('subscription gate (not enforced)', {
            userId: user.id, orgId: user.orgId, feature, path: req.originalUrl,
          });
          return next();
        }
        const plans = await withUserDb(req, (q) => plansOffering(q, feature));
        return next(subscriptionRequired(
          `Your subscription does not include ${FEATURE_LABEL[feature] ?? feature}.`,
          { feature, plans }
        ));
      })
      .catch(next);
  };
}
