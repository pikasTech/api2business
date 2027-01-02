export const MONITOR_EMAIL = "monitor-user@sub2api.platform-infra.local";
export const galleryKeyName = "api2business-probe-pelican";

// Only managed identities own probe costs. A key name alone must never
// transfer a customer's debit to internal procurement.
export const probeUserSql = `(LOWER(u.email) = '${MONITOR_EMAIL}'
  OR LOWER(u.email) LIKE 'api2business-probe-%@sub2api.platform-infra.local')`;
