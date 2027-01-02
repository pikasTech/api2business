export const MONITOR_EMAIL = "monitor-user@sub2api.platform-infra.local";
export const galleryKeyName = "api2business-probe-pelican";

// Only managed identities own probe costs. A key name alone must never
// transfer a customer's debit to internal procurement.
export const probeUserSql = `(LOWER(u.email) = '${MONITOR_EMAIL}'
  OR LOWER(u.email) LIKE 'api2business-probe-%@sub2api.platform-infra.local')`;

// Cost reports use usage ownership. Service-quality filters additionally isolate
// test keys/groups and must not be used to attribute a customer's money.
export const probeOwnerIdsSql = "SELECT u.id FROM users u WHERE " + probeUserSql;
export const directUsageSql = `(u.api_key_id IS NULL OR u.api_key_id NOT IN
  (SELECT value::bigint FROM jsonb_array_elements_text($5::text::jsonb)))`;
export const nonProbeCostSql = `(u.user_id IS NULL OR u.user_id NOT IN (${probeOwnerIdsSql})) AND ${directUsageSql}`;
