-- ============================================================================
-- 026 - Sellable subscriptions, admin-assigned pricing, and payments
--
-- Until now the only commercial object was `plans`: a quota tier (daily alert
-- cap, seat limit, alert-profile limit) attached 1:1 to an organization, with no
-- price, no term and no expiry. That table is left exactly as it is and keeps
-- that job.
--
-- What this migration adds is a different thing that happens to share the word
-- "plan": a sellable product a PERSON buys for a fixed term, of which one person
-- may hold several at once (email alerts, web access, analytical reports). Hence
-- `subscription_plans` rather than more columns on `plans` — half of which would
-- be meaningless on every row of the other kind.
--
-- The money flow is deliberately three separate records, because they fail
-- independently and a payment status is not a subscription status:
--
--   subscription_requests  what the customer asked for, and what the admin
--                          priced it at
--   payments               one attempt to pay for that request, with the
--                          provider's own ids
--   subscriptions          the entitlement that a verified payment produced,
--                          with its own start and expiry
--
-- Ownership is the USER, not the organization. That is new here: every existing
-- policy is organization-scoped. `app.current_user_id` has been set on every
-- request since the beginning (see backend/src/db/index.js) but no policy has
-- ever read it, so this migration adds the helper for it.
-- ============================================================================

-- The user-scoped counterpart of current_tenant_org_id() (002_rls.sql). Same
-- regex guard: a malformed or missing setting yields NULL, which fails every
-- comparison, so a context that was never established can read nothing.
CREATE OR REPLACE FUNCTION current_app_user_id() RETURNS int
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN nullif(current_setting('app.current_user_id', true), '') ~ '^[0-9]{1,9}$'
    THEN current_setting('app.current_user_id', true)::int
  END
$$;

-- ----------------------------------------------------------------------------
-- The catalogue of sellable products
-- ----------------------------------------------------------------------------
-- `features` is the access-control contract: the keys here are what
-- backend/src/auth/features.js checks for. Selling a new bundle, or moving a
-- screen from one product to another, is an UPDATE here rather than a release.
CREATE TABLE IF NOT EXISTS subscription_plans (
  id               int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code             text NOT NULL UNIQUE,
  name             text NOT NULL,
  name_hi          text,
  description      text,
  description_hi   text,
  features         text[] NOT NULL DEFAULT '{}',
  sort_order       int NOT NULL DEFAULT 0,
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

INSERT INTO subscription_plans (code, name, name_hi, description, description_hi, features, sort_order) VALUES
  ('alerts', 'Tender Email Alerts', 'टेंडर ईमेल अलर्ट',
   'Daily tender alerts by email, matched to the categories, states and keywords you choose. Email only — it does not include access to tender results or analytical reports on the website.',
   'आपके द्वारा चुनी गई श्रेणियों, राज्यों और कीवर्ड से मेल खाते दैनिक टेंडर अलर्ट, ईमेल द्वारा। केवल ईमेल — इसमें वेबसाइट पर टेंडर परिणाम या विश्लेषणात्मक रिपोर्ट तक पहुँच शामिल नहीं है।',
   ARRAY['alerts:email'], 1),
  ('web', 'Web Access & Tender Results', 'वेब एक्सेस एवं टेंडर परिणाम',
   'Search and track live tenders on the website, and see tender results: who won, at what price, and against how many bidders.',
   'वेबसाइट पर लाइव टेंडर खोजें और ट्रैक करें, और टेंडर परिणाम देखें: किसने जीता, किस दर पर, और कितने बोलीदाताओं के बीच।',
   ARRAY['tenders:web', 'results:web'], 2),
  ('analytics', 'Analytical Reports & Data', 'विश्लेषणात्मक रिपोर्ट एवं डेटा',
   'The weekly analytical bundle and the Projects & Pipeline report: demand for what you supply, by department, government level and state, with procurement frequency and expected cycles.',
   'साप्ताहिक विश्लेषणात्मक बंडल और परियोजनाएँ एवं पाइपलाइन रिपोर्ट: आप जो आपूर्ति करते हैं उसकी माँग — विभाग, सरकार स्तर और राज्य के अनुसार, खरीद आवृत्ति और अपेक्षित चक्रों सहित।',
   ARRAY['analytics:reports'], 3)
ON CONFLICT (code) DO NOTHING;

-- Shared reference data, same posture as `plans`: any signed-in context reads,
-- only staff/system write (002_rls.sql class B).
ALTER TABLE subscription_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_plans FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS read_authenticated ON subscription_plans;
CREATE POLICY read_authenticated ON subscription_plans FOR SELECT USING (is_authenticated());
DROP POLICY IF EXISTS write_priv ON subscription_plans;
CREATE POLICY write_priv ON subscription_plans FOR ALL USING (is_privileged()) WITH CHECK (is_privileged());

-- ----------------------------------------------------------------------------
-- What the customer asked for, and what staff priced it at
-- ----------------------------------------------------------------------------
-- Nobody buys at a list price here: the customer picks a product and a term, and
-- an administrator sets the amount. `amount` is therefore NULL until it is
-- priced, and the status says which of those two states the row is in.
CREATE TABLE IF NOT EXISTS subscription_requests (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id     int NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id             int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id             int NOT NULL REFERENCES subscription_plans(id),
  duration_days       int NOT NULL CHECK (duration_days IN (183, 366)),
  status              text NOT NULL DEFAULT 'pending_review'
                      CHECK (status IN ('pending_review', 'priced', 'fulfilled', 'rejected', 'cancelled')),
  amount              numeric(12,2) CHECK (amount IS NULL OR amount > 0),
  currency            text NOT NULL DEFAULT 'INR' CHECK (char_length(currency) = 3),
  priced_by_user_id   int REFERENCES users(id) ON DELETE SET NULL,
  priced_at           timestamptz,
  admin_note          text,
  rejected_reason     text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  -- A priced request must actually carry a price.
  CONSTRAINT priced_has_amount CHECK (status <> 'priced' OR amount IS NOT NULL)
);

-- One open request per person per product. This is the whole of the "duplicate
-- subscription request" rule: it cannot be bypassed by a double-click, a retry
-- or two browser tabs, because the database refuses the second row.
CREATE UNIQUE INDEX IF NOT EXISTS uq_subscription_requests_open
  ON subscription_requests (user_id, plan_id)
  WHERE status IN ('pending_review', 'priced');
CREATE INDEX IF NOT EXISTS idx_subscription_requests_queue
  ON subscription_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_subscription_requests_user
  ON subscription_requests (user_id, created_at DESC);

ALTER TABLE subscription_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_requests FORCE ROW LEVEL SECURITY;
-- The customer may read and create their own; only staff may price, reject or
-- fulfil one, which the API does in system scope after authorising it.
DROP POLICY IF EXISTS tenant_own_read ON subscription_requests;
CREATE POLICY tenant_own_read ON subscription_requests FOR SELECT
  USING (is_privileged() OR (organization_id = current_tenant_org_id() AND user_id = current_app_user_id()));
DROP POLICY IF EXISTS write_priv ON subscription_requests;
CREATE POLICY write_priv ON subscription_requests FOR ALL
  USING (is_privileged()) WITH CHECK (is_privileged());

-- ----------------------------------------------------------------------------
-- One attempt to pay for a request
-- ----------------------------------------------------------------------------
-- Amounts are in paise, as integers, because that is the unit the payment
-- provider works in and an integer cannot drift. Rupees are derived for display.
-- The two provider id columns are UNIQUE so the same order or the same captured
-- payment can never be recorded twice.
CREATE TABLE IF NOT EXISTS payments (
  id                      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id         int NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id                 int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_request_id bigint NOT NULL REFERENCES subscription_requests(id) ON DELETE CASCADE,
  provider                text NOT NULL DEFAULT 'razorpay',
  provider_order_id       text UNIQUE,
  provider_payment_id     text UNIQUE,
  amount_paise            bigint NOT NULL CHECK (amount_paise > 0),
  currency                text NOT NULL DEFAULT 'INR' CHECK (char_length(currency) = 3),
  status                  text NOT NULL DEFAULT 'created'
                          CHECK (status IN ('created', 'processing', 'paid', 'failed', 'refunded')),
  failure_reason          text,
  receipt                 text,
  paid_at                 timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payments_request ON payments (subscription_request_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_user ON payments (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments (status, created_at DESC);

ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments FORCE ROW LEVEL SECURITY;
-- Read your own; every write is the server's, in system scope, after it has
-- verified the provider's signature.
DROP POLICY IF EXISTS tenant_own_read ON payments;
CREATE POLICY tenant_own_read ON payments FOR SELECT
  USING (is_privileged() OR (organization_id = current_tenant_org_id() AND user_id = current_app_user_id()));
DROP POLICY IF EXISTS write_priv ON payments;
CREATE POLICY write_priv ON payments FOR ALL
  USING (is_privileged()) WITH CHECK (is_privileged());

-- ----------------------------------------------------------------------------
-- Webhook ledger
-- ----------------------------------------------------------------------------
-- Payment providers retry deliveries and may send the same event more than once.
-- Every delivery is recorded here first; the UNIQUE constraint is what makes a
-- replay a no-op rather than a second activation. Staff-only: it holds raw
-- provider payloads.
CREATE TABLE IF NOT EXISTS payment_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider      text NOT NULL DEFAULT 'razorpay',
  event_id      text NOT NULL,
  event_type    text,
  payment_id    bigint REFERENCES payments(id) ON DELETE SET NULL,
  payload       jsonb,
  result        text,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  UNIQUE (provider, event_id)
);
CREATE INDEX IF NOT EXISTS idx_payment_events_received ON payment_events (received_at DESC);

ALTER TABLE payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS priv_only ON payment_events;
CREATE POLICY priv_only ON payment_events FOR ALL
  USING (is_privileged()) WITH CHECK (is_privileged());

-- ----------------------------------------------------------------------------
-- The entitlement a verified payment produced
-- ----------------------------------------------------------------------------
-- starts_at/expires_at are written from the activation moment, never from the
-- request date: the term the customer paid for begins when the money is
-- confirmed. Access checks compare expires_at live rather than trusting
-- `status`, so a missed expiry job can never keep access open.
CREATE TABLE IF NOT EXISTS subscriptions (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id   int NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id           int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id           int NOT NULL REFERENCES subscription_plans(id),
  source_request_id bigint REFERENCES subscription_requests(id) ON DELETE SET NULL,
  payment_id        bigint REFERENCES payments(id) ON DELETE SET NULL,
  status            text NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'expired', 'cancelled')),
  duration_days     int NOT NULL CHECK (duration_days > 0),
  starts_at         timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  note              text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ends_after_it_starts CHECK (expires_at > starts_at)
);

-- One live subscription per person per product. Double activation — two webhook
-- deliveries racing, or a callback and a webhook arriving together — cannot
-- produce a second entitlement; a renewal extends expires_at instead.
CREATE UNIQUE INDEX IF NOT EXISTS uq_subscriptions_active
  ON subscriptions (user_id, plan_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions (user_id, status);
CREATE INDEX IF NOT EXISTS idx_subscriptions_expiry ON subscriptions (status, expires_at);

ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_own_read ON subscriptions;
CREATE POLICY tenant_own_read ON subscriptions FOR SELECT
  USING (is_privileged() OR (organization_id = current_tenant_org_id() AND user_id = current_app_user_id()));
DROP POLICY IF EXISTS write_priv ON subscriptions;
CREATE POLICY write_priv ON subscriptions FOR ALL
  USING (is_privileged()) WITH CHECK (is_privileged());

-- ----------------------------------------------------------------------------
-- Grandfather everyone who is already paying
-- ----------------------------------------------------------------------------
-- These accounts bought unlimited access under the old arrangement and must not
-- lose anything the day gating is switched on. Each active person on an active
-- client account gets all three products for a year, marked so an administrator
-- can see why and shorten it from the admin screen. Staff accounts are skipped:
-- staff bypass the gate by role.
INSERT INTO subscriptions (organization_id, user_id, plan_id, status, duration_days, starts_at, expires_at, note)
SELECT u.organization_id, u.id, sp.id, 'active', 366, now(), now() + interval '366 days',
       'Granted automatically when subscriptions were introduced (migration 026): this account already had full access.'
  FROM users u
  JOIN organizations o ON o.id = u.organization_id
  CROSS JOIN subscription_plans sp
 WHERE u.is_active
   AND o.status = 'Active'
   AND NOT o.is_staff_org
ON CONFLICT DO NOTHING;

-- ----------------------------------------------------------------------------
-- Two more things the queue can email about
-- ----------------------------------------------------------------------------
-- Re-state the WHOLE list. Migration 015 rebuilt this constraint from a stale
-- copy, silently dropped 'case_notice', and broke every submission-desk email
-- until 018 restored it. The current set is 001 + 007 + 015 + 018, plus these.
ALTER TABLE email_queue DROP CONSTRAINT IF EXISTS email_queue_kind_check;
ALTER TABLE email_queue ADD CONSTRAINT email_queue_kind_check
  CHECK (kind IN ('digest', 'test', 'reminder', 'bundle_notice', 'password_reset', 'invite',
                  'ops_alert', 'case_notice', 'otp', 'result_alert',
                  'payment_receipt', 'subscription_notice'));
