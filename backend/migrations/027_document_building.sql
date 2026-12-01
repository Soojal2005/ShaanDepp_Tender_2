-- ============================================================================
-- 027 - Document-building services and the single request queue
--
-- Shan-Deep prepares business documents and certificates for clients (MSME /
-- Udyam registration first). A client can ask for them in two places — while
-- registering, and later from the portal — and both must land in ONE queue, or
-- staff end up working two lists and the same request gets done twice.
--
-- The complication is that "while registering" happens before the client
-- exists. Registration writes an `enquiries` row; an administrator approves it
-- and only then are the organization and user created (see
-- backend/src/routes/admin.js, approve). So the onboarding answers are captured
-- on the enquiry here, and are turned into real `document_requests` inside that
-- same approval transaction — which is why `document_requests.source` records
-- where the request came from.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- The catalogue
-- ----------------------------------------------------------------------------
-- Rows, not code: the client will add services over time, and adding one must
-- not need a release. Both the registration form and the portal read this same
-- list from the API, so there is no second copy to drift (contrast
-- src/content/industries.js, which has to be kept byte-for-byte in sync by hand).
CREATE TABLE IF NOT EXISTS document_services (
  id              int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug            text NOT NULL UNIQUE,
  name            text NOT NULL,
  name_hi         text,
  description     text,
  description_hi  text,
  category        text,
  sort_order      int NOT NULL DEFAULT 0,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_document_services_active ON document_services (is_active, sort_order);

INSERT INTO document_services (slug, name, name_hi, description, description_hi, category, sort_order) VALUES
  ('msme-udyam', 'MSME / Udyam registration certificate', 'एमएसएमई / उद्यम पंजीकरण प्रमाणपत्र',
   'Registration of your business as a Micro, Small or Medium Enterprise, which most government tenders ask for and which carries fee and EMD concessions.',
   'आपके व्यवसाय का सूक्ष्म, लघु या मध्यम उद्यम के रूप में पंजीकरण, जो अधिकांश सरकारी टेंडरों में माँगा जाता है और जिस पर शुल्क एवं ईएमडी में छूट मिलती है।',
   'Registration', 1),
  ('gem-seller', 'GeM seller registration', 'जेम विक्रेता पंजीकरण',
   'Registration and catalogue setup on the Government e-Marketplace so you can receive and bid on GeM bids.',
   'सरकारी ई-मार्केटप्लेस पर पंजीकरण और कैटलॉग सेटअप ताकि आप जेम बिड प्राप्त कर सकें और उन पर बोली लगा सकें।',
   'Registration', 2),
  ('digital-signature', 'Digital Signature Certificate (DSC)', 'डिजिटल हस्ताक्षर प्रमाणपत्र (डीएससी)',
   'The Class 3 signing certificate required to submit a bid on any government e-procurement portal.',
   'किसी भी सरकारी ई-प्रोक्योरमेंट पोर्टल पर बोली जमा करने के लिए आवश्यक क्लास 3 हस्ताक्षर प्रमाणपत्र।',
   'Registration', 3),
  ('startup-india', 'Startup India recognition', 'स्टार्टअप इंडिया मान्यता',
   'DPIIT recognition, which brings tender fee and prior-experience relaxations for eligible businesses.',
   'डीपीआईआईटी मान्यता, जो पात्र व्यवसायों को टेंडर शुल्क और पूर्व-अनुभव में छूट दिलाती है।',
   'Registration', 4),
  ('iso-certification', 'ISO certification', 'आईएसओ प्रमाणन',
   'ISO 9001 and related certification, often a qualifying requirement in technical bid evaluation.',
   'आईएसओ 9001 एवं संबंधित प्रमाणन, जो तकनीकी बोली मूल्यांकन में प्रायः एक अर्हता शर्त होती है।',
   'Quality', 5),
  ('tender-dossier', 'Tender document preparation', 'टेंडर दस्तावेज़ तैयारी',
   'Preparation of a complete bid set for a specific tender: forms, affidavits, declarations and the technical compliance sheet.',
   'किसी विशिष्ट टेंडर के लिए पूर्ण बोली सेट की तैयारी: फॉर्म, शपथ-पत्र, घोषणाएँ और तकनीकी अनुपालन पत्रक।',
   'Bidding', 6)
ON CONFLICT (slug) DO NOTHING;

-- Shared reference data: any signed-in context reads, only staff/system write.
ALTER TABLE document_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_services FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS read_authenticated ON document_services;
CREATE POLICY read_authenticated ON document_services FOR SELECT USING (is_authenticated());
DROP POLICY IF EXISTS write_priv ON document_services;
CREATE POLICY write_priv ON document_services FOR ALL USING (is_privileged()) WITH CHECK (is_privileged());

-- ----------------------------------------------------------------------------
-- The one queue
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS document_requests (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id  int NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id          int NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  service_id       int NOT NULL REFERENCES document_services(id),
  source           text NOT NULL CHECK (source IN ('registration', 'dashboard')),
  status           text NOT NULL DEFAULT 'requested'
                   CHECK (status IN ('requested', 'under_review', 'awaiting_information',
                                     'in_progress', 'completed', 'rejected')),
  user_note        text,
  admin_note       text,
  completed_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- One open request per person per service. This is the rule that stops a client
-- who ticked "help me with MSME" during registration from creating a second,
-- confusing record by asking again from the portal: the API turns the refusal
-- into a 409 carrying the existing request's id, and the screen points at it.
-- Finished and rejected requests are excluded, so asking again next year works.
CREATE UNIQUE INDEX IF NOT EXISTS uq_document_requests_open
  ON document_requests (user_id, service_id)
  WHERE status NOT IN ('completed', 'rejected');
CREATE INDEX IF NOT EXISTS idx_document_requests_queue
  ON document_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_document_requests_user
  ON document_requests (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_document_requests_service
  ON document_requests (service_id, status);

ALTER TABLE document_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_requests FORCE ROW LEVEL SECURITY;
-- The client reads their own; staff move them through the workflow, which the
-- API does in system scope after authorising it.
DROP POLICY IF EXISTS tenant_own_read ON document_requests;
CREATE POLICY tenant_own_read ON document_requests FOR SELECT
  USING (is_privileged() OR (organization_id = current_tenant_org_id() AND user_id = current_app_user_id()));
DROP POLICY IF EXISTS write_priv ON document_requests;
CREATE POLICY write_priv ON document_requests FOR ALL
  USING (is_privileged()) WITH CHECK (is_privileged());

-- ----------------------------------------------------------------------------
-- Onboarding answers
-- ----------------------------------------------------------------------------
-- Captured on the enquiry, because at that point there is no account to hang
-- them on, then carried onto the organization when the account is created.
-- `has_msme_certificate` is deliberately nullable: NULL means "never asked",
-- which is the truth for every account that registered before this release.
ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS has_msme_certificate boolean;
ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS msme_help_requested boolean NOT NULL DEFAULT false;
ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS document_service_slugs text[] NOT NULL DEFAULT '{}';

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS has_msme_certificate boolean;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS msme_help_requested boolean NOT NULL DEFAULT false;
