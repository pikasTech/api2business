import { expect, test } from "bun:test";

async function read(name: string) { return await Bun.file(new URL(name, import.meta.url)).text(); }

test("navigation exposes V2 as the only scheduling entry", async () => {
  const app = await read("./navigation.js");
  const http = await read("../src/http.ts");
  expect(app).toContain("['upstream-scheduling-v2', '/upstream-scheduling-v2', '上游调度 V2']");
  expect(app).not.toContain("'/scores'");
  expect(http).toContain('url.pathname === "/scores"');
  expect(http).toContain('const schedulingHome = "/upstream-scheduling-v2"');
  expect(http).toContain('return redirect(session ? schedulingHome : "/login")');
});

test("quota monitor reads usage and summary without downloading unused per-account cache", async () => {
  const app = await read("./quota-monitor.js");
  const html = await read("./quota-monitor.html");
  expect(app).not.toContain("/api/upstreams/usage-cache");
  expect(app).toContain("requestJson('/api/upstreams/quota-monitor-usage?view=dashboard',");
  expect(app).toContain("requestJson('/api/upstreams/quota-summary',");
  expect(app).toContain("quotaMonitorExcludedWallets");
  expect(app).toContain("已过滤");
  expect(app).not.toContain("/api/upstreams?page=1&pageSize=100");
  expect(app).toContain("const [{ accounts, rows, asOf }, summary] = await Promise.all(");
  expect((await read("../src/http.ts"))).toContain("pageSize must be from 1 to 100");
  expect(html).toContain('id="quota-monitor-refresh-interval"');
  expect(html).toContain('id="quota-monitor-range"');
  expect(app).toContain("function upstreamWalletMarkup(row)");
  expect(app).toContain('target="_blank"');
  expect(app).toContain('rel="noopener noreferrer"');
  expect(app).toContain("'claude-kiro'");
  expect(html).toContain('data-quota-filter="claude-kiro"');
  expect(html).toContain("Claude Kiro");
});

test("V2 account table renders quota cache coverage", async () => {
  const source = await read("./upstream-scheduling-v2.js");
  const html = await read("./upstream-scheduling-v2.html");
  expect(source).toContain("quotaCoverage");
  expect(source).toContain("cny(row.accountBalanceCny)");
  expect(source).toContain("quotaCacheStatus");
  expect(html).toContain('id="v2-scope-switch"');
  expect(html).toContain('id="v2-account-body"');
});

test("retired scheduling commands are absent from the CLI", async () => {
  const entry = new URL("../skills/api2business/scripts/api2business-cli.ts", import.meta.url);
  const result = Bun.spawnSync([process.execPath, "--no-env-file", Bun.fileURLToPath(entry), "--help", "--json"]);
  expect(result.exitCode).toBe(0);
  const commands = JSON.parse(result.stdout.toString()).commands.join("\n");
  expect(commands).toContain("upstream-scheduling-v2 scopes|plan");
  expect(commands).toContain("upstream-scheduling-v2 snapshot");
  expect(commands).toContain("priority history --over-api");
  for (const cli of [commands, await read("../skills/api2business/scripts/src/cli.ts")]) {
    expect(cli).not.toContain("priority " + "automation");
    expect(cli).not.toContain("priority" + "-plan");
    expect(cli).not.toContain("manual-create");
  }
});

test("shared navigation remains horizontally scrollable", async () => {
  const app = await read("./app.js");
  const css = await read("./styles.css");
  expect(await read("./navigation.js")).toContain('class="primary-nav" aria-label="主导航"');
  const source = app.slice(app.indexOf("const revealActive ="),app.indexOf("if (typeof ResizeObserver === 'function') new ResizeObserver(revealActive)"));
  const nav = {scrollLeft:0,scrollWidth:940,clientWidth:960,getBoundingClientRect:()=>({left:0,right:nav.clientWidth})};
  const link = {getBoundingClientRect:()=>({left:800-nav.scrollLeft,right:880-nav.scrollLeft})};
  const reveal = new Function("primaryNav","activeLink",source+"return revealActive")(nav,link);
  reveal();
  expect(nav.scrollLeft).toBe(0);
  nav.clientWidth=390;
  reveal();
  expect(nav.scrollLeft).toBe(645);
  nav.scrollLeft=610;
  reveal();
  expect(nav.scrollLeft).toBe(610);
  expect(css).toContain("overflow-x: auto");
});

test("account display names preserve provider suffixes", async () => {
  const source = await read("./upstream-values.js");
  const start = source.indexOf("export function displayAccountName(value, baseUrl = '')");
  const end = source.indexOf("\n}", start) + 2;
  const displayAccountName = new Function(`${source.slice(start, end).replace("export function", "function")}; return displayAccountName`)();
  expect(displayAccountName("https://hyueapi.com pro 0.2", "https://hyueapi.com")).toBe("https://hyueapi.com pro");
  expect(displayAccountName("https://foo.test Grok-0.24", "https://foo.test")).toBe("https://foo.test Grok-0.24");
});

test("keyboard tab focus wraps, skips disabled platforms and never commits a choice on arrows",async()=>{
  const app = await read("./app.js");
  const source = app.slice(app.indexOf("function moveTabFocus("),app.indexOf("async function shell()"));
  const move = new Function(source + "return moveTabFocus")();
  let selected=0, focus=0;
  const list = {querySelectorAll:(q:string)=>tabs.filter(tab=>!tab.disabled || !q.includes(':not(:disabled)'))};
  const tabs: any[] = [0,1,2].map(n=>({disabled:n===1, closest:(s:string)=>s.includes("tablist") ? list : tabs[n],
    setAttribute:()=>{},focus:()=>{focus=n},click:()=>{selected=n}}));
  let prevented=0;
  const key=(value:string)=>move({target:tabs[focus],key:value,preventDefault:()=>{prevented++}});
  key('ArrowLeft');expect(focus).toBe(2);
  key('ArrowRight');expect(focus).toBe(0);
  key('End');expect(focus).toBe(2);
  key('Home');expect(focus).toBe(0);
  key('ArrowRight');expect(focus).toBe(2);
  key('Enter');key(' ');
  expect(prevented).toBe(5);
  expect(selected).toBe(0);
  tabs[focus].click();
  expect(selected).toBe(2);
});

test('wide table controls only show for scrollable columns, settle once per frame and follow resizes', async () => {
  const app = await read('./app.js')
  const source = app.slice(app.indexOf('function bindTableNavigation'), app.indexOf('function moveTabFocus'))
  const frames: Function[] = []
  const observed: any[] = []
  let resize!: Function, click!: Function, scroll!: Function
  class Button { disabled = false }
  const styles: Record<string,string> = {}
  const controls = {
    hidden: false, firstElementChild: new Button(), lastElementChild: new Button(),
    setAttribute() {}, style: { setProperty(name:string,value:string) { styles[name] = value } },
    addEventListener(_name:string, fn:Function) { click = fn },
  }
  let overflowX = 'auto'
  const table: any = {}
  const wrap = {
    scrollLeft: 0, scrollWidth: 1000, clientWidth: 390, closest: () => null, querySelector: () => table,
    before() {}, setAttribute() {}, addEventListener(_name:string, fn:Function) { scroll = fn },
    scrollBy({left}:{left:number}) { wrap.scrollLeft = Math.min(610, Math.max(0,wrap.scrollLeft+left)); scroll() },
  }
  table.parentElement = wrap
  const bind = new Function('document','requestAnimationFrame','ResizeObserver','HTMLButtonElement','getComputedStyle',
    source + 'return bindTableNavigation')({createElement:()=>controls}, (fn:Function)=>frames.push(fn),
    class { constructor(cb:Function) {resize=cb} observe(t:any){observed.push(t)} }, Button, (element:any) => ({overflowX,...element.style}))
  bind([wrap])
  expect(observed.length).toBe(2)
  const update = () => { resize(observed.map(target => ({target}))); expect(frames).toHaveLength(1); frames.shift()!() }
  update()
  expect(controls.hidden).toBeFalse()
  expect(controls.firstElementChild.disabled).toBeTrue()
  expect(styles['--span']).toBe('39.00%')
  click({target:controls.lastElementChild})
  update()
  expect(wrap.scrollLeft).toBe(250)
  expect(controls.firstElementChild.disabled).toBeFalse()
  click({target:controls.lastElementChild})
  click({target:controls.lastElementChild})
  update()
  expect(controls.lastElementChild.disabled).toBeTrue()
  click({target:controls.firstElementChild})
  update()
  expect(wrap.scrollLeft).toBe(360)
  overflowX = 'visible'
  update()
  expect(controls.hidden).toBeTrue()
  overflowX = 'auto'
  wrap.clientWidth = 0
  update()
  expect(controls.hidden).toBeTrue()
  wrap.clientWidth = 1000
  update()
  expect(controls.hidden).toBeTrue()
  wrap.clientWidth = 960
  update()
  expect(controls.hidden).toBeFalse()
  wrap.clientWidth = 360
  wrap.scrollLeft = 0
  wrap.scrollWidth = 1116
  const cells = [36,108,...Array(9).fill(108)].map((width,i)=>({
    style:{position:'sticky',left:i<2 ? (i ? '36px' : '0px') : 'auto'},
    getBoundingClientRect:()=>({width}),
  }))
  table.tHead = { rows:[{cells}] }
  update()
  click({target:controls.lastElementChild})
  update()
  expect(wrap.scrollLeft).toBe(216)
  click({target:controls.firstElementChild})
  update()
  expect(wrap.scrollLeft).toBe(0)
})

test("group details keep unrelated ids and names separate, escaped and accessible", async () => {
  const values = await read("./upstream-values.js");
  const format = await read("./format.js");
  const markup = new Function(
    format.slice(format.indexOf("const entities"),format.indexOf("// Missing samples")).replace("export ", "") +
    values.slice(values.indexOf("export function upstreamGroupMarkup"),values.indexOf("export function upstreamOperationId")).replace("export ", "") +
    "\nreturn upstreamGroupMarkup")();
  expect(markup({})).toBe("<span>未分组</span>");
  const ids = markup({groupIds:[4,8]});
  expect(ids).toContain("2 个分组");
  expect(ids).toContain("#4、<wbr>#8");
  expect(ids).not.toContain("<details>");
  const label = "长分组".repeat(12);
  const both = markup({groupIds:[7,9,12],groupNames:[label, "<script>alert(1)</script>"]});
  expect(both).toContain("<details><summary>3 个分组");
  expect(both).toContain("#12</small></summary><ul><li>" + label + "</li>");
  expect(both).toContain("&lt;script&gt;");
  expect(both).not.toContain("<script>");
  expect(markup({groupNames:["独立分组"]})).toContain("1 个分组</summary>");
});

test("supplier navigation and group disclosure never open the account editor", async () => {
  const source = await read("./upstreams.js");
  const bind = new Function("$", "lastUpstreamRows", "openEdit",
    source.slice(source.indexOf("  $('#upstream-body').addEventListener('click'"),
      source.indexOf("  $('#upstream-create').addEventListener('click'")));
  const edited: unknown[] = [];
  let click: Function | undefined;
  const row = {id: 42, name: "target"};
  bind(() => ({addEventListener: (key:string,handler:Function) => {
    expect(key).toBe("click"); click = handler;
  }}), [{id: 20},row], (item:unknown) => edited.push(item));
  const select = (kind:string, id = "42") => click!({target:{ closest: (query:string) =>
    query === ".upstream-row" ? {dataset:{id}} : query.split(", ").includes(kind) }});
  select("details"); select("a"); select("button","19");
  expect(edited).toHaveLength(0);
  select("button"); select("td");
  expect(edited).toEqual([row,row]);
});

test("late wallet data updates only the matching numeric cells without replacing an open group or newer result", async () => {
  const src = await read("./upstreams.js")
  const seen: string[] = []
  const usage = new Map<number,any>()
  const el = (id:number) => ({dataset:{id},querySelector:(key:string)=>({
    set outerHTML(html:string) { seen.push(id + key + html) },
  })})
  const bind = new Function("$","lastUpstreamRows","upstreamUsageById","usageCells",
    src.slice(src.indexOf("  function updateUsage(results)"),src.indexOf("  const render = (data)")) +
    "\nreturn updateUsage")
  const update = bind(()=>({querySelectorAll:()=>[el(5),el(8)]}),[{id:5},{id:8}],usage,
    (_:unknown, item:any)=>({rate:"-",balance:item.balance,tokens:"-",amount:"-"}))
  update([{accountId:8,queriedAt:"2026-12-19T10:00:00Z",balance:"42"},{accountId:9,balance:"elsewhere"}])
  update([{accountId:8,queriedAt:"2026-12-19T09:00:00Z",balance:"35"}])
  expect(seen).toEqual(["8.upstream-rate-","8.upstream-balance42","8.upstream-tokens-","8.upstream-amount-"])
  expect(usage.get(8).balance).toBe("42")
})
