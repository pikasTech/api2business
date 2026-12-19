import { fillDocument, type DocumentFetch, type DocumentRead } from "./first-document";
import type { schedulingDashboard } from "./scheduling-dashboard";
// @ts-expect-error The same untyped renderers populate the interactive dashboard.
import { renderQualitySummary, renderProbeCacheSummary, scopeButtons, snapshotDisplay } from "../static/scheduling-summary.js";
// @ts-expect-error Shared browser and preview formatters.
import { escapeHtml, fullTime } from "../static/format.js";

type Dashboard = ReturnType<typeof schedulingDashboard>;

function render(template: string, value: Dashboard) {
  const {scope, directory, data, features, cache} = value;
  const text = new Map<string, {textContent?: string}>();
  const field = (selector: string) => {
    const id = selector.slice(1);
    if (!text.has(id)) text.set(id, {});
    return text.get(id)!;
  };
  const time = (v:unknown) => v ? fullTime(new Date(String(v))) : "—";
  const grade = renderQualitySummary(field, data.poolQuality, scope);
  renderProbeCacheSummary(data.probeHistory.cacheSummary, field);
  field("#v2-snapshot-time").textContent = time(data.refreshedAt);
  field("#v2-snapshot-detail").textContent = "北京时间 · 缓存生成于 " + time(cache.capturedAt);
  const display = snapshotDisplay(value);
  field("#v2-data-detail").textContent = data.accounts.length + " 个账号 · " + display.detail;
  const controlled = features.planWrite || features.priorityAutomation || features.upstreamWrite;
  field("#v2-write-state").textContent = controlled ? "写入受控" : "写入关闭";
  field("#v2-data-state").textContent = display.previous ? display.label : "准备明细";
  const html = template.replace(/<(strong|p|dd|small|h2|span) id="(v2-[a-z-]+)"([^>]*)>[^<]*<\/\1>/gu,
    (match, tag, id, attrs) => {
      const current = text.get(id);
      if (!current) return match;
      text.delete(id);
      const measured = id === "v2-quality-score" && current.textContent !== "—" ? ' elementtiming="quality-score"' : "";
      const style = id === "v2-write-state" && controlled ? attrs.replace('data-state="success"','data-state="warning"') : attrs;
      return '<' + tag + ' id="' + id + '"' + style + measured + '>' + escapeHtml(current.textContent ?? "") + '</' + tag + '>';
    }).replace('class="pool-quality-score" data-grade="insufficient"', () => 'class="pool-quality-score" data-grade="' + escapeHtml(grade) + '"')
      .replace(/(id="v2-scope-switch">)<span[^>]*>[^<]*<\/span>/u, (_,begin) => begin + scopeButtons(directory.scopes,scope));
  if (text.size || !html.includes("data-v2-scope=")) throw new Error("Incomplete scheduling summary template");
  return html;
}

export function schedulingDocument(template:string, base:string, cookieName:string, get:DocumentFetch = fetch): DocumentRead {
  return async (query,cookies) => {
    const scope = query.get("scope");
    const path = "/api/v2/upstream-scheduling/snapshot?view=dashboard" + (scope ? "&scope=" + encodeURIComponent(scope) : "");
    return fillDocument<Dashboard>("upstream-scheduling-v2",base,path,cookieName,cookies,get, payload => {
      if (!payload?.ok || !snapshotDisplay(payload).usable || !payload.cache?.capturedAt
        || !payload.directory?.scopes?.some(item => item.enabled && item.name === payload.scope)
        || (scope || payload.directory.defaultScope) !== payload.scope) return null;
      return render(template,payload);
    });
  };
}
