import { isOAuthAccount } from "./account-score-eligibility";

type Row = Record<string, unknown>;

function accountKey(row: Row): string {
  if (row.accountId !== null && row.accountId !== undefined) return `id:${String(row.accountId)}`;
  return `name:${String(row.accountName ?? "").trim().toLowerCase()}`;
}

function groupValues(row: Row, plural: string, singular: string): unknown[] {
  if (Array.isArray(row[plural])) return row[plural];
  return row[singular] === null || row[singular] === undefined ? [] : [row[singular]];
}

// 分组归并只合并展示字段。分数必须来自 scoreRecentDatabaseRow，
// 这里再算一次会让快照和实时排名各走一套权重。
export function mergeAccountScores(rows: Row[]): Row[] {
  const grouped = new Map<string, {
    representative: Row;
    ids: Set<unknown>;
    names: Set<string>;
    currentlyAvailable: boolean;
  }>();
  for (const row of rows) {
    if (isOAuthAccount(row)) continue;
    const key = accountKey(row);
    let account = grouped.get(key);
    if (!account) {
      account = { representative: row, ids: new Set(), names: new Set(), currentlyAvailable: true };
      grouped.set(key, account);
    }
    for (const id of groupValues(row, "groupIds", "groupId")) {
      if (id != null) account.ids.add(id);
    }
    for (const value of groupValues(row, "groupNames", "groupName")) {
      const name = String(value).trim();
      if (name) account.names.add(name);
    }
    account.currentlyAvailable &&= (row.currentAvailable ?? row.currentlyAvailable) === true;
  }

  return [...grouped.values()].map(({ representative, ids, names, currentlyAvailable }): Row => {
    const groupIds = [...ids];
    const groupNames = [...names];
    return {
      ...representative,
      groupId: groupIds.length === 1 ? groupIds[0] : null,
      groupName: groupNames.join(" / "),
      groupIds,
      groupNames,
      currentlyAvailable,
      currentAvailable: currentlyAvailable,
      aggregation: {
        scope: "unique-account-across-groups",
        groupCount: groupNames.length,
      },
    };
  }).sort((left, right) => Number(right.score ?? -1) - Number(left.score ?? -1));
}
