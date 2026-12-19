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
