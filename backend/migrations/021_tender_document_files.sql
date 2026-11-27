-- Stored copies of tender documents a user fetched through the CAPTCHA relay.
--
-- The GePNIC portals publish their bid documents free to anyone, with no account
-- and no digital signature, but serve the file only after a visitor types a
-- verification code. We do not solve that code: a user is shown the portal's own
-- challenge image, types it themselves, and we forward that single answer on
-- their session (see services/gepnic/relay.js). Having paid that cost once, the
-- file is kept here so the same document is not fetched from the portal again —
-- which is also the politer outcome for the portal.
--
-- The bytes live in Postgres rather than object storage because this deployment
-- has no storage credential, only the browser's publishable key. That makes
-- size discipline the table's job: a row is written only for a document a real
-- user asked for, and the service refuses anything over its size ceiling.
--
-- Idempotent: the container runs migrations on boot in some deployments, and
-- this file must survive being re-applied.

CREATE TABLE IF NOT EXISTS tender_document_files (
  document_id   bigint PRIMARY KEY REFERENCES tender_documents(id) ON DELETE CASCADE,
  tender_id     bigint NOT NULL REFERENCES tenders(id) ON DELETE CASCADE,
  content_type  text NOT NULL,
  size_bytes    integer NOT NULL,
  checksum      text,
  bytes         bytea NOT NULL,
  -- Who paid the CAPTCHA cost, for support questions and abuse review.
  fetched_by    bigint REFERENCES users(id) ON DELETE SET NULL,
  fetched_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tender_document_files_tender ON tender_document_files (tender_id);

ALTER TABLE tender_document_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE tender_document_files FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS read_authenticated ON tender_document_files;
CREATE POLICY read_authenticated ON tender_document_files FOR SELECT USING (is_authenticated());
DROP POLICY IF EXISTS write_priv ON tender_document_files;
CREATE POLICY write_priv ON tender_document_files FOR ALL USING (is_privileged()) WITH CHECK (is_privileged());
