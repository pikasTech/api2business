import { fillDocument, type DocumentFetch, type DocumentRead } from "./first-document";
// @ts-expect-error This is the same untyped formatter the browser uses.
import { renderRankingSummary, validRanking, rankingToday } from "../static/ranking-summary.js";
// @ts-expect-error Shared browser and preview renderer.
import { escapeHtml } from "../static/format.js";

type Field = { textContent?: string; innerHTML?: string; className?: string; setAttribute(key: string, value: string): void };
// The same renderer supplies server and browser values. Text is escaped even
// for error descriptions. Only the two USD cells contain formatter-owned markup.
function render(template: string, ranking: unknown) {
  const values = new Map<string, Field>();
  renderRankingSummary((selector: string) => {
    const id = selector.slice(1);
    if (!values.has(id)) values.set(id, {
      setAttribute(key, value) { if (key === "class") this.className = value; },
    });
    return values.get(id);
  }, ranking, true);
  const page = template.replace(/<(strong|p|span|h2) id="((?:profit|ranking)-[a-z-]+)"([^>]*)>[^<]*<\/\1>/gu,
    (match, tag, id, attrs) => {
      const field = values.get(id);
      if (!field) return match;
      values.delete(id);
      const tone = field.className ? ' class="' + escapeHtml(field.className) + '"' : "";
      const value = field.innerHTML ?? escapeHtml(field.textContent ?? "");
      const measure = id === "ranking-active-users" ? ' elementtiming="usage-total"' : "";
      return '<' + tag + ' id="' + id + '"' + attrs + tone + measure + '>' + value + '</' + tag + '>';
    });
  if (values.size) throw new Error("Incomplete usage summary template");
  return page;
}

type RankingData = {ok?: boolean; ranking?: {
  totals?: unknown; excludeInternal?: boolean; trend?: {endDate: string}; endDate?: string;
}};

export function rankingDocument(template: string, base: string, cookieName: string, get: DocumentFetch = fetch): DocumentRead {
  return async (query, cookies) => {
    const days = query.get("days") ?? "7";
    const exclude = query.get("excludeInternal") ?? "true";
    if (!["7", "30"].includes(days) || !["true", "false"].includes(exclude)) return null;
    const path = "/api/ranking?days=" + days + "&excludeInternal=" + exclude;
    return fillDocument<RankingData>("ranking", base, path, cookieName, cookies, get, payload => {
      const rank = payload?.ranking;
      if (payload?.ok !== true || !rank?.totals || rank.excludeInternal !== (exclude === "true")
        || !rank.trend || !validRanking(payload, Number(days)) || rank.trend.endDate !== rankingToday(rank.trend)
        || rank.endDate !== rank.trend.endDate) return null;
      return render(template, rank);
    }, true);
  };
}
