import { walletFlows } from "./wallet-flow";
type Entry = {wallet:string; amountCny:number};
const sum = (values:number[]) => values.reduce((a,b)=>a+b,0);
const amount = (n:number) => Number(n.toFixed(8));

// Assign a movement to its closing observation. The opening anchor is never a
// purchase. A recorded top-up replaces one rise in the same wallet/day; use
// the closest face value first so multiple, partial entries remain auditable.
export function dailyWalletCosts(rows:Record<string,unknown>[], excluded:string[], start:string, end:string, entries:Entry[]) {
  const lower = Date.parse(start), upper = Date.parse(end);
  const histories = walletFlows(rows.filter(r=>(r.at instanceof Date ? r.at.getTime() : Date.parse(String(r.at)))<upper),excluded,true);
  const byWallet = new Map(histories.filter(w=>Date.parse(w.lastAt)>=lower).map(w=>[w.wallet,w]));
  const keys = new Set([...byWallet.keys(),...entries.map(e=>e.wallet)]);
  const wallets = [...keys].map(wallet=>{
    const w = byWallet.get(wallet);
    const changes = w?.changes?.filter(c=>Date.parse(c.at)>=lower) ?? [];
    const credits = changes.filter(c=>c.usd>0).map(c=>({...c,registeredCny:null as number|null}));
    const registered = entries.filter(e=>e.wallet===wallet);
    for (const entry of registered) {
      const match = credits.filter(c=>c.registeredCny===null)
        .sort((a,b)=>Math.abs(a.cny-entry.amountCny)-Math.abs(b.cny-entry.amountCny))[0];
      if (match) match.registeredCny=entry.amountCny;
    }
    const recordedCny = sum(registered.map(e=>e.amountCny));
    const inferredCny = sum(credits.filter(c=>c.registeredCny===null).map(c=>c.cny));
    const rechargeCny = recordedCny+inferredCny;
    const decreaseCny = -sum(changes.filter(c=>c.usd<0).map(c=>c.cny));
    const missingOpening = !w || Date.parse(w.firstAt)>=lower;
    // Without any observation, retain the registered expense and flag the gap.
    const consumedCny = w ? decreaseCny : recordedCny;
    return {wallet,credits,registeredCount:registered.length,recordedCny:amount(recordedCny),
      inferredCny:amount(inferredCny),rechargeCny:amount(rechargeCny),decreaseCny:amount(decreaseCny),
      consumedCny:amount(consumedCny),firstAt:w?.firstAt ?? null,lastAt:w?.lastAt ?? null,missingOpening};
  });
  const total = (f:"recordedCny"|"inferredCny"|"rechargeCny"|"consumedCny"|"decreaseCny")=>amount(sum(wallets.map(w=>w[f])));
  const credits = wallets.flatMap(w=>w.credits);
  const missingWallets = wallets.filter(w=>!w.lastAt).map(w=>w.wallet);
  const missingOpening = wallets.filter(w=>w.missingOpening).map(w=>w.wallet);
  const rechargeWalletCount = wallets.filter(w=>w.rechargeCny>0).length;
  return {wallets,recordedCny:total("recordedCny"),inferredCny:total("inferredCny"),
    observedCny:amount(sum(credits.map(c=>c.cny))),riseCount:credits.length,
    inferredCount:credits.filter(c=>c.registeredCny===null).length,
    rechargeCny:total("rechargeCny"),decreaseCny:total("decreaseCny"),consumedCny:total("consumedCny"),
    capitalChangeCny:amount(total("rechargeCny")-total("consumedCny")),
    coverage:{rechargeWalletCount,capitalizedWalletCount:rechargeWalletCount-missingWallets.length,missingWallets,missingOpening}};
}
