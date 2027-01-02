import { probeUserSql } from "./probe-identity";

type Payment = { userId:number; units:number; cny:number };
export type WechatPricing = {
  entries: (Payment & { id:number; estimated?:boolean })[];
  recurring: (Payment & { afterId:number })[];
};

function positiveId(value:number) {
  return Number.isSafeInteger(value) && value > 0;
}

export function parseWechatPricing(input:unknown): WechatPricing | undefined {
  if (input === undefined) return;
  const pricing = input as WechatPricing;
  if (!Array.isArray(pricing?.entries) || !Array.isArray(pricing.recurring)
    || Object.keys(pricing).some(key=>key!=="entries" && key!=="recurring")) {
    throw new Error("ranking.wechatPricing requires entries and recurring arrays");
  }
  const seen = new Set<string>();
  for (const [kind,rows] of Object.entries(pricing)) {
    for (const row of rows) {
      const exact = kind==="entries";
      const fields = exact ? ["id","estimated"] : ["afterId"];
      if (!row || typeof row!=="object") throw new Error("expected a WeChat pricing record");
      const id = "id" in row ? row.id : row.afterId;
      const key = exact ? String(id) : row.userId+"/"+row.units;
      if (!positiveId(row.userId) || !positiveId(id) || exact !== ("id" in row)
        || !Number.isFinite(row.units) || row.units===0 || !Number.isFinite(row.cny)
        || row.units*row.cny<0 || (!exact && (row.units<0 || row.cny<=0))
        || ("estimated" in row && row.estimated!==undefined && typeof row.estimated!=="boolean")
        || Object.keys(row).some(k=>!["userId","units","cny",...fields].includes(k)) || seen.has(key)) {
        throw new Error("invalid or duplicate ranking.wechatPricing."+kind+" item");
      }
      seen.add(key);
    }
  }
  return pricing;
}

export function fundingParameter(pricing?:WechatPricing, unit?:number) {
  return JSON.stringify({entries:pricing?.entries ?? [],recurring:pricing?.recurring ?? [],unit});
}

// Only pass positions of bound parameters here. Never interpolate ledger values.
export function wechatRevenueSql(start:string|null, end:string, param:string) {
  const policy = param+"::text::jsonb";
  return `SELECT r.id AS credit_id, r.used_by AS user_id, r.used_at, r.value::numeric AS amount,
      e.id IS NOT NULL AS matched_entry,
      COALESCE(${probeUserSql},false) AS is_probe,
      CASE WHEN e.id IS NOT NULL THEN e.cny WHEN gift THEN 0
        ELSE COALESCE(p.cny,r.value*(${policy}->>'unit')::numeric) END AS cash,
      CASE WHEN e.id IS NOT NULL THEN COALESCE(e.estimated,false) ELSE NOT gift END AS estimated
    FROM redeem_codes r JOIN users u ON u.id=r.used_by
    LEFT JOIN jsonb_to_recordset(${policy}->'entries') e(id bigint,"userId" bigint,units numeric,cny numeric,estimated boolean)
      ON e.id=r.id AND e."userId"=r.used_by AND e.units=r.value
    LEFT JOIN jsonb_to_recordset(${policy}->'recurring') p("afterId" bigint,"userId" bigint,units numeric,cny numeric)
      ON r.id>p."afterId" AND p."userId"=r.used_by AND p.units=r.value
    CROSS JOIN LATERAL (SELECT COALESCE(${probeUserSql},false) OR COALESCE(r.notes,'') ~*
      '(补偿|额度回馈|使用回馈|管理员充值链路测试|^Api2Business probe wallet replenishment|service stability compensation)' AS gift) g
    WHERE r.status='used' AND r.type='admin_balance' AND LOWER(COALESCE(u.role,''))<>'admin'
      ${start ? "AND r.used_at>="+start : ""} AND r.used_at<${end}
      AND NOT EXISTS (
        SELECT 1 FROM payment_orders o WHERE o.user_id=r.used_by AND o.recharge_code=r.code
          AND o.status='COMPLETED'
      )`;
}

// Collapse simultaneous postings before LEAD so a request matches one interval.
// The delta changes sales only. Procurement always uses the original debit.
export function fundingSql(param:string) {
  const unit = "("+param+"::text::jsonb->>'unit')::numeric";
  return `manual_credits AS MATERIALIZED (
    ${wechatRevenueSql(null,"$2::timestamptz",param)}
  ), funding AS (
    SELECT user_id,used_at,amount,cash FROM manual_credits WHERE NOT is_probe
    UNION ALL
    SELECT r.used_by,r.used_at,r.value,COALESCE(o.pay_amount,0)
    FROM redeem_codes r LEFT JOIN payment_orders o ON o.user_id=r.used_by AND o.recharge_code=r.code
      AND o.status='COMPLETED'
    WHERE r.status='used' AND r.type IN ('balance','admin_balance')
      AND r.used_at<$2::timestamptz AND r.value>0
      AND (o.pay_amount IS NOT NULL OR (o.user_id IS NULL AND r.type='balance'
        AND r.notes ~ '(^HWPOD 重置卡|服务异常补偿)'))
  ), funding_rates AS MATERIALIZED (
    SELECT user_id,used_at,LEAD(used_at) OVER w AS next_at,
      CASE WHEN SUM(SUM(amount)) OVER w>0 AND SUM(SUM(cash)) OVER w>=0
        THEN (SUM(SUM(cash)) OVER w / SUM(SUM(amount)) OVER w - ${unit}) END AS delta
    FROM funding GROUP BY user_id,used_at
    WINDOW w AS (PARTITION BY user_id ORDER BY used_at)
  )`;
}
