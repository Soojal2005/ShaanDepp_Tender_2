import fs from 'node:fs';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { attachAuth, csrfProtect, requireAuth } from './auth/middleware.js';
import { FEATURES, requireFeature } from './auth/features.js';
import { config } from './config.js';
import { errorHandler, notFoundHandler } from './errors.js';
import { log } from './log.js';
import { adminRoutes } from './routes/admin.js';
import { adminDocumentRoutes, adminSubscriptionRoutes } from './routes/adminSubscriptions.js';
import { adminIngestionRoutes } from './routes/adminIngestion.js';
import { adminJobsRoutes, adminMailRoutes } from './routes/adminOps.js';
import { adminAlertRoutes, alertRoutes } from './routes/alerts.js';
import { authRoutes } from './routes/auth.js';
import { caseRoutes } from './routes/cases.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { documentRoutes } from './routes/documents.js';
import { mastersRoutes } from './routes/masters.js';
import { opportunityRoutes } from './routes/opportunities.js';
import { subscriptionRoutes } from './routes/subscriptions.js';
import { orgRoutes } from './routes/org.js';
import { publicRoutes } from './routes/public.js';
import { adminReportRoutes, reportRoutes } from './routes/reports.js';
import { resultsRoutes } from './routes/results.js';
import { savedSearchRoutes, tendersRoutes } from './routes/tenders.js';

function buildLimiters(enabled) {
  const make = (limit, windowMs = 15 * 60 * 1000) =>
    enabled
      ? rateLimit({
          windowMs,
          limit,
          standardHeaders: 'draft-7',
          legacyHeaders: false,
          message: { error: { message: 'Too many requests. Please try again later.', code: 'rate_limited' } },
        })
      : (req, res, next) => next();
  // Test sends are limited per signed-in person, not per address, so one office behind one IP is not blocked.
  const perUser = (limit, windowMs) =>
    enabled
      ? rateLimit({
          windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false,
          keyGenerator: (req) => `user:${req.auth?.user?.id ?? 'anonymous'}`,
          message: { error: { message: 'Too many test emails. Please try again later.', code: 'rate_limited' } },
        })
      : (req, res, next) => next();
  // A generous ceiling for the whole API per address; the limits above are the tight ones.
  const api = enabled && config.isProd ? make(3000) : (req, res, next) => next();
  // Each document download is a live fetch to a government portal, so cap it per person.
  return { login: make(20), passwordReset: make(10), enquiry: make(5), otpRequest: make(8), alertTest: perUser(10, 60 * 60 * 1000), documentDownload: perUser(120, 60 * 60 * 1000), api };
}

// Paths the single-page app answers. Anything else gets a real 404 status (with the same page).
const SPA_ROUTES = /^\/(?:$|services(?:\/|$)|about\/?$|contact\/?$|get-started\/?$|request-access\/?$|privacy\/?$|terms\/?$|disclaimer\/?$|login\/?$|forgot-password\/?$|reset-password\/?$|app(?:\/|$))/;

/** Serve the built website and let the browser router handle its own addresses. */
export function serveFrontend(app, dir) {
  const indexFile = path.join(dir, 'index.html');
  if (!fs.existsSync(indexFile)) {
    log.warn('website not served: no build found', { dir });
    return;
  }
  app.use(express.static(dir, {
    index: false,
    setHeaders(res, file) {
      // Built assets have content hashes in their names, so they can be cached for a year.
      if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      else if (file.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  }));
  app.get(/.*/, (req, res, next) => {
    if (req.path.startsWith('/api') || !req.accepts('html')) return next();
    res.status(SPA_ROUTES.test(req.path) ? 200 : 404).setHeader('Cache-Control', 'no-cache').sendFile(indexFile);
  });
}

/**
 * @param {{db: Awaited<ReturnType<typeof import('./db/index.js').createDatabase>>,
 *          rateLimits?: boolean,
 *          makeTenderbookClient?: () => object,
 *          mount?: (api: import('express').Router, deps: object) => void}} options
 *   `makeTenderbookClient` lets tests replace the network client; `mount` attaches extra routers.
 */
export function createApp({ db, rateLimits = true, makeTenderbookClient, jobs, schedulerRunning = false, mount } = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (config.isProd) app.set('trust proxy', 1);
  app.locals.db = db;
  app.locals.jobs = jobs;
  app.locals.schedulerRunning = schedulerRunning;

  // The page and the API share one origin in production, so scripts, data requests and forms may
  // only go to ourselves. Fonts come from Google Fonts; charts use inline style attributes.
  app.use(helmet({
    contentSecurityPolicy: config.isProd ? {
      useDefaults: false,
      directives: {
        'default-src': ["'self'"],
        // Razorpay Checkout is a hosted script that opens its own frame and
        // talks to its own API; it cannot be self-hosted. Nothing else is added.
        'script-src': ["'self'", 'https://checkout.razorpay.com'],
        'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        'font-src': ["'self'", 'https://fonts.gstatic.com'],
        'img-src': ["'self'", 'data:', 'https://*.razorpay.com'],
        'connect-src': ["'self'", 'https://*.razorpay.com', 'https://lumberjack.razorpay.com'],
        'frame-src': ["'self'", 'https://*.razorpay.com'],
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"],
        'upgrade-insecure-requests': [],
      },
    } : false,
    crossOriginEmbedderPolicy: false,
  }));
  app.use((req, res, next) => { res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()'); next(); });
  app.use(cors({ origin: config.corsOrigins, credentials: true }));
  app.use(cookieParser());
  // The payment webhook's signature is over the exact bytes the gateway sent, so
  // those bytes have to survive the JSON parser. Kept to that one path: holding a
  // copy of every request body would be a waste, and a small one at a time.
  const WEBHOOK_PATH = '/api/v1/public/payments/razorpay/webhook';
  app.use(express.json({
    limit: '1mb',
    verify: (req, res, buf) => { if (req.originalUrl?.split('?')[0] === WEBHOOK_PATH) req.rawBody = buf; },
  }));

  const limiters = buildLimiters(rateLimits);
  const api = express.Router();

  api.get('/health', async (req, res) => {
    try {
      await db.health();
      res.json({ status: 'ok', time: new Date().toISOString() });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  api.use('/public', publicRoutes({ limiters }));

  api.use(attachAuth(db));
  api.use(csrfProtect({ exempt: ['/auth/login', '/auth/forgot-password', '/auth/reset-password'] }));

  api.use('/auth', authRoutes({ limiters }));
  api.use('/org', orgRoutes());
  api.use('/masters', mastersRoutes());
  api.use('/tenders', requireAuth, requireFeature(FEATURES.TENDERS_WEB), tendersRoutes({ limiters }));
  api.use('/saved-searches', savedSearchRoutes());
  api.use('/dashboard', dashboardRoutes());
  api.use('/opportunities', requireAuth, requireFeature(FEATURES.ANALYTICS), opportunityRoutes());
  api.use('/subscriptions', subscriptionRoutes());
  api.use('/documents', documentRoutes());
  api.use('/alert-profiles', requireAuth, requireFeature(FEATURES.ALERTS_EMAIL), alertRoutes({ limiters }));
  api.use('/results', requireAuth, requireFeature(FEATURES.RESULTS_WEB), resultsRoutes());
  api.use('/reports', requireAuth, requireFeature(FEATURES.ANALYTICS), reportRoutes());
  api.use('/cases', caseRoutes());
  api.use('/admin/ingestion', requireAuth, adminIngestionRoutes({ makeClient: makeTenderbookClient }));
  api.use('/admin/reports', requireAuth, adminReportRoutes());
  api.use('/admin/mail', requireAuth, adminMailRoutes());
  api.use('/admin/jobs', requireAuth, adminJobsRoutes());
  api.use('/admin/subscriptions', requireAuth, adminSubscriptionRoutes());
  api.use('/admin/documents', requireAuth, adminDocumentRoutes());
  api.use('/admin/organizations', requireAuth, adminAlertRoutes({ limiters }));
  api.use('/admin', requireAuth, adminRoutes());
  mount?.(api, { db, limiters });

  app.use('/api/v1', limiters.api, api);
  app.use('/api', notFoundHandler);
  if (config.frontend.serve) serveFrontend(app, config.frontend.dir);
  app.use(errorHandler);
  return app;
}

