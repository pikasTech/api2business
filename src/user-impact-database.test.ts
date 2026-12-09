import { expect, test } from "bun:test";
import { maskIdentity, parseImpactWindow, userImpactQuery } from "./user-impact-database";
import { customerBillingLimitSql } from "./scoring-error-policy";

test("parses offset-free impact windows in the owning timezone", () => {
  const window = parseImpactWindow("2026-07-23T16:00:00", "2026-07-23T17:00:00", "Asia/Shanghai");
  expect(window.startUtc).toStartWith("2026-07-23T08:00:00");
  expect(window.endUtc).toStartWith("2026-07-23T09:00:00");
  expect(window.timezone).toBe("Asia/Shanghai");
});

test("masks identities with at most three visible prefix characters", () => {
  expect(maskIdentity("wenrui")).toBe("wen***");
  expect(maskIdentity("bo")).toBe("bo***");
  expect(maskIdentity("customer@example.com", true)).toBe("cus***@example.com");
});

test("uses bounded recovery probes for direct or client-linked successful requests", () => {
  expect(userImpactQuery).toContain("created_at >= $1::timestamptz");
  expect(userImpactQuery).toContain("created_at < $2::timestamptz");
  expect(userImpactQuery).not.toContain("recovered_error_requests");
  expect(userImpactQuery).toContain("client_request_id");
  expect(userImpactQuery).toContain("terminal.error_phase='request'");
  expect(userImpactQuery).toContain("terminal.error_type='cyber_policy'");
  expect(userImpactQuery).toContain("success.request_id = request_outcomes.error_request_id");
  expect(userImpactQuery).toContain("identity_log.request_id = request_outcomes.error_request_id");
  expect(userImpactQuery).toContain("LOWER(COALESCE(error_phase, '')) <> 'client'");
  expect(userImpactQuery).toContain(customerBillingLimitSql("ops_error_logs"));
  expect(userImpactQuery).toContain("%api_key_quota_exhausted%");
  expect(userImpactQuery).toContain("LOWER(COALESCE(u.role, '')) <> 'admin'");
  expect(userImpactQuery).toContain("u.email <> 'monitor-user@sub2api.platform-infra.local'");
  expect(userImpactQuery).toContain("u.email NOT LIKE 'api2business-probe-%@sub2api.platform-infra.local'");
});
