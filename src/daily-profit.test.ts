import { dailyEntries } from "./accounting-aggregate";
import { expect, test } from "bun:test";
import { buildDailyProfitReport } from "./daily-profit";

test("combines daily ledgers and releases deferred cost when liability falls", () => {
  const result = buildDailyProfitReport({
    selector: "2026-07-31",
    dayComplete: true,
    alipay: { revenueCny: 100 },
    wechat: { revenueCny: 0 },
    accountImportCosts: { totalCostCny: 275.45 },
    liability: {
      opening: { redeemableBalanceUsd: 14402.29918452 },
      closing: { redeemableBalanceUsd: 14302.8240122 },
      redeemableChangeUsd: -99.47517232,
    },
    replay: { complete: true },
    databaseQueries: 1,
  }, {
    manualIncomeCny: 130,
    manualExpenseCny: 0,
    yamlIncomeCny: 0,
    yamlCostCny: 40,
    procurementRefundCny: 0,
    upstreamRechargeCny: 70,
    upstreamCapitalCny: 55,
    upstreamCapitalCoverage: { rechargeWalletCount: 3, capitalizedWalletCount: 2, missingWallets: ["https://missing.example"] },
    deferredCostRateCnyPerApiUsd: 0.08,
  });

  expect(result.revenue).toEqual({ alipayCny: 100, wechatCny:0, manualCny: 130, yamlCny: 0, totalCny: 230 });
  expect(result.directCosts).toMatchObject({ accountImportCny: 275.45, upstreamRechargeCny: 70, upstreamCapitalCny: 55, upstreamConsumedCny: 15, yamlCostCny: 40, totalCny: 330.45 });
  expect(result.cashGrossProfitCny).toBe(-155.45);
  expect(result.capitalAdjusted).toMatchObject({ coverage: { rechargeWalletCount: 3, capitalizedWalletCount: 2, missingWallets: ["https://missing.example"] } });
  expect(result.deferredCost).toMatchObject({ changeCny: -7.95801379, treatment: "release" });
  expect(result.adjustedProfitCny).toBe(-92.49);
  expect(result.databaseQueries).toBe(1);
});

test("missing receipts and a failed sample read retain known components without a fabricated profit",()=>{
  const ledger={manualIncomeCny:1,manualExpenseCny:0,yamlIncomeCny:0,yamlCostCny:0,procurementRefundCny:0,
    upstreamRechargeCny:5,upstreamCapitalCny:0,deferredCostRateCnyPerApiUsd:0.1};
  const facts={accountImportCosts:{totalCostCny:0},
    liability:{opening:{redeemableBalanceUsd:0},closing:{redeemableBalanceUsd:0},redeemableChangeUsd:0},
    alipay:{revenueCny:10},wechat:{revenueCny:null,knownCny:3,missing:1}};
  expect(()=>buildDailyProfitReport({...facts,alipay:{}},ledger)).toThrow("alipay.revenueCny");
  expect(()=>buildDailyProfitReport(facts,{...ledger,yamlCostCny:NaN})).toThrow("yamlCostCny");
  const partial={ok:false,operatingGrossProfitCny:null,cashGrossProfitCny:null,adjustedProfitCny:null};
  expect(buildDailyProfitReport(facts,ledger)).toMatchObject({...partial,wechat:{knownCny:3,missing:1},revenue:{alipayCny:10,totalCny:null}});
  const report=buildDailyProfitReport({...facts,wechat:{revenueCny:2}},{...ledger,samplingError:"钱包采样读取失败"});
  expect(report).toMatchObject({...partial,error:"钱包采样读取失败",revenue:{totalCny:13},directCosts:{upstreamRechargeCny:5}});
});

test("daily YAML amounts preserve zero, report an invalid row and leave other dates alone",()=>{
  const day="2026-03-01";
  const read=(rows:unknown[])=>dailyEntries(rows,"periodCosts",day);
  expect(read([{period:"2026-03"},{occurredOn:"2026-03-02"},{occurredOn:day,amountCny:"0"}]))
    .toEqual({entries:[{occurredOn:day,amountCny:0}],undated:1});
  for (const amountCny of [undefined,null,"",false,"oops"]) {
    expect(()=>read([{occurredOn:day,amountCny}])).toThrow("2026-03-01 profit.periodCosts[0].amountCny");
  }
  expect(()=>read([{occurredOn:day,amountCny:3,kind:"recharge"}])).toThrow("充值账号或金额");
});
