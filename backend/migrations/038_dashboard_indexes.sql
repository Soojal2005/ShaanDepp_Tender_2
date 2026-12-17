CREATE INDEX IF NOT EXISTS idx_alert_profiles_user
  ON alert_profiles (user_id) WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_alert_digests_generated
  ON alert_digests (generated_at DESC);

CREATE INDEX IF NOT EXISTS idx_tenders_status_deadline
  ON tenders (status, submission_deadline)
  WHERE status = 'Open';
