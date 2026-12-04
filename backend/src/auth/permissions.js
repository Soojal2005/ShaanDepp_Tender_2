/**
 * Roles and permissions. The server decides everything from the signed-in
 * user's stored role; nothing about identity is ever read from request headers.
 *
 * The platform has exactly two kinds of account:
 *   subscriber     - a client login (the paying customer and any colleagues
 *                    sharing their account's seats)
 *   platform_admin - Shan-Deep staff, who run every operational and
 *                    administrative part of the platform
 */
export const CLIENT_ROLES = Object.freeze(['subscriber']);
export const STAFF_ROLES = Object.freeze(['platform_admin']);

export const isStaffRole = (role) => STAFF_ROLES.includes(role);

const PERMISSIONS = Object.freeze({
  // Platform administration
  'orgs:manage': ['platform_admin'],
  'users:manage': ['platform_admin'],
  'plans:manage': ['platform_admin'],
  'masters:manage': ['platform_admin'],
  'audit:view': ['platform_admin'],
  'ingestion:manage': ['platform_admin'],
  'queue:manage': ['platform_admin'],
  'jobs:manage': ['platform_admin'],
  'reports:release': ['platform_admin'],
  'subscriptions:manage': ['platform_admin'],
  'reports:generate': ['platform_admin'],
  // Staff working areas
  'enquiries:view': ['platform_admin'],
  'cases:work': ['platform_admin'],
  'cases:assign': ['platform_admin'],
  // Document building is client-request work, like enquiries and cases.
  'documents:manage': ['platform_admin'],
  // Inside a client organization: any subscriber manages their account's logins.
  'members:manage': ['subscriber'],
});

export function can(user, permission) {
  if (!user) return false;
  const allowed = PERMISSIONS[permission];
  if (!allowed) throw new Error(`Unknown permission: ${permission}`);
  return allowed.includes(user.role);
}

/** Database context for a signed-in user: staff see across organizations, clients see their own. */
export function contextFor(user) {
  return isStaffRole(user.role)
    ? { scope: 'staff', orgId: user.orgId, userId: user.id }
    : { scope: 'tenant', orgId: user.orgId, userId: user.id };
}
