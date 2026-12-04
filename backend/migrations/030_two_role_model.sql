-- ============================================================================
-- 030 - Collapse the account model to two roles: subscriber + platform_admin
--
-- The platform used to distinguish five roles:
--
--   client side : subscriber, tenant_admin
--   staff  side : analyst, case_manager, platform_admin
--
-- The product now has exactly two kinds of account - a client login
-- (subscriber) and a Shan-Deep staff login (platform_admin) - so the three
-- intermediate roles are folded into the one that keeps their abilities:
--
--   tenant_admin               -> subscriber    (client logins are all equal;
--                                                 any of them may manage the
--                                                 account's seats)
--   analyst, case_manager      -> platform_admin (staff keep full access)
--
-- RLS is unaffected: it gates on app.actor_scope ('tenant' vs 'staff'),
-- which is derived from isStaffRole(), not from the role string itself.
-- ============================================================================

-- 1. Migrate existing rows onto the two surviving roles.
UPDATE users SET role = 'subscriber'     WHERE role = 'tenant_admin';
UPDATE users SET role = 'platform_admin' WHERE role IN ('analyst', 'case_manager');

-- 2. Replace the CHECK constraint so only the two roles are accepted going forward.
--    (The inline constraint from migration 001 is auto-named users_role_check.)
ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('subscriber', 'platform_admin'));
