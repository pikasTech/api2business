import { expect, test } from "bun:test";
import { historyChartMarkup, historyTooltip } from "./history-chart.js";

test("automatic balance axis keeps distinct negative points above the plot floor", () => {
  const points = [-1, -2].map((balance, index) => ({ sampledAt: `2026-08-02T0${index}:00:00Z`, balance }));
  const options = { series: [{ key: "balance", label: "余额", className: "balance" }], valueFormatter: String };
  const markup = historyChartMarkup(points, options);
  const line = markup.match(/<polyline[^>]*points="([^"]+)"/)![1]!;
  const y = line.split(" ").map(point => Number(point.split(",")[1]));
  expect(y[1]!).toBeGreaterThan(y[0]!);
  expect(y[0]!).toBeGreaterThanOrEqual(24);
  expect(y[1]!).toBeLessThan(164);
  expect(historyTooltip(points[1], options)).toContain("余额：-2");
  // An explicit lower bound still reports clipping for nonnegative metrics.
  expect(historyChartMarkup(points, { ...options, yMin: 0 })).toContain("低于图表下限 0");
});

test("24h history uses one pointer target and two paths with real gap breaks", () => {
  const points = Array.from({length:1440}, (_, i) => ({ sampledAt: i * 60000, balance: i === 4 ? null : i, missing: i === 2 }));
  const options = { series:[{key:"balance",className:"money",label:"余额"}], unit:"元", missingKey:"missing", interactiveTrack:true };
  const markup = historyChartMarkup(points, options);
  expect(markup.match(/chart-hover-column/g)).toHaveLength(1);
  expect(markup.match(/<path /g)).toHaveLength(2);
  expect(markup.match(/<path [^>]+>/g)![0]!.match(/M/g)).toHaveLength(2);
  expect(historyTooltip(points[2], options)).toContain("缺数据，沿用最近值");
  expect(historyTooltip(points[4], options)).toContain("无数据");
});

test('zero usage does not repeat the same rounded axis label, small viewports fit the legend', () => {
  const data = [1,2].map(sampledAt => ({sampledAt,amount:0}))
  const markup = historyChartMarkup(data, {series:[{key:'amount',className:'test',label:'消费'}], interactiveTrack:true,
    chartWidth:318,chartHeight:148, valueFormatter: (v:number) => Number(v).toFixed(2)})
  expect(markup.match(/>0\.00<\/text>/g)).toHaveLength(1)
  expect(markup).toContain('x="0" y="1" width="318" height="38"')
  expect(markup).toContain('y="144"')
})

test('one resize observation per chart, latest response wins, arrows and unavailable data reset correctly', async () => {
  const { runInNewContext } = await import('node:vm')
  const { decimal, escapeHtml } = await import('./format.js')
  const source = await Bun.file(new URL('./history-chart.js',import.meta.url)).text()
  let resize!: (entries:unknown[])=>void
  let subscriptions = 0
  class Observer {
    constructor(callback:typeof resize) { resize = callback }
    observe() { subscriptions++ }
  }
  const attrs = new Map<string,string>()
  const box = () => ({width:460,height:148,left:0,top:0})
  const track = {x:{baseVal:{value:64}},width:{baseVal:{value:386}}, getBoundingClientRect:box,
    parentElement:{classList:{add(){},remove(){}}},previousElementSibling:{ setAttribute(){} }}
  const tooltip = {style:{},textContent:'',getBoundingClientRect:()=>({...box(),width:108,height:40})}
  const svg:any = {innerHTML:'',parentElement:{querySelector:()=>tooltip,getBoundingClientRect:box},
    setAttribute: (key:string,value:string)=>attrs.set(key,value), removeAttribute:(key:string)=>attrs.delete(key),
    querySelector:()=>svg.innerHTML.includes('chart-hover-column') ? track : null}
  const render = runInNewContext(source.replace(/^import .*$/gm,'').replaceAll('export ','')+'\nrenderHistoryChart',
    {decimal, escapeHtml, ResizeObserver:Observer})
  const draw = (values:number[]) => render(svg, values.map((value,i)=>({sampledAt:i,value})),
    {series:[{key:'value',label:'余额',className:'line'}],valueFormatter:String})
  draw([10,11,12])
  draw([20,21,22])
  resize([{target:svg,contentRect:box()}])
  expect(attrs.get('viewBox')).toBe('0 0 460 148')
  expect(attrs.get('aria-valuetext')).toContain('余额：22')
  svg.onkeydown({key:'ArrowLeft',preventDefault(){}})
  expect(tooltip.textContent).toContain('余额：21')
  resize([{target:svg,contentRect:{width:320,height:132}}])
  expect(attrs.get('viewBox')).toBe('0 0 320 132')
  expect(attrs.get('aria-valuenow')).toBe('1')
  draw([30,31,32])
  expect(tooltip.textContent).toContain('余额：31')
  draw([])
  expect(attrs.get('role')).toBe('img')
  expect(attrs.has('tabindex')).toBeFalse()
  expect(attrs.has('aria-valuetext')).toBeFalse()
  expect(svg.onkeydown).toBeNull()
  expect(subscriptions).toBe(1)
})
