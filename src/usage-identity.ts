import type { AppConfig, IdentityField } from "./config";
import type { Sub2ApiUser } from "./types";

export function normalized(value: string): string {
  return value.trim().toLocaleLowerCase("en-US");
}

export function identityValues(user: Pick<Sub2ApiUser,"username" | "email">, fields: IdentityField[]): string[] {
  return fields.map((field) => {
    if (field === "username") return normalized(user.username ?? "");
    if (field === "email") return normalized(user.email ?? "");
    return normalized((user.email ?? "").split("@", 1)[0] ?? "");
  }).filter(Boolean);
}

export function userExclusion(config: AppConfig) {
  const eligibility = config.lottery.eligibility;
  const roles = new Set(eligibility.excludedRoles.map(normalized));
  const statuses = new Set(eligibility.statuses.map(normalized));
  const identities = new Set(eligibility.excludedIdentities.map(normalized));
  return (user: Pick<Sub2ApiUser,"username" | "email" | "role" | "status">) => roles.has(normalized(user.role)) || !statuses.has(normalized(user.status)) || identityValues(user, eligibility.identityFields).some((value) => identities.has(value));
}

export function internalUser(config: AppConfig) {
  const internal = new Set(config.ranking.internalIdentities.map(normalized));
  return (user: Pick<Sub2ApiUser,"username" | "email">) => identityValues(user, ["username", "email", "emailLocalPart"])
    .some(value => internal.has(value));
}
