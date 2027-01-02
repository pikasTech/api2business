// SQL aggregates return one row even on an empty day. Only the SQL projection
// can distinguish a real zero from a missing column or a failed read.
export function accountingAggregate(rows:Record<string,unknown>[],label:string) {
  const [row]=rows;
  if (!row || rows.length!==1) throw Error(`${label} 应有 1 行汇总，实际 ${rows.length} 行`);
  const number=(field:string)=>{
    return accountingNumber(row[field],label+" "+field);
  };
  const integer=(field:string)=>{
    const count=number(field);
    if (!Number.isSafeInteger(count) || count<0) throw Error(`${label} 计数无效 ${field}`);
    return count;
  };
  return {row,number,integer};
}

export function cashAggregate(rows:Record<string,unknown>[],label:string) {
  const {number,integer} = accountingAggregate(rows,label);
  return {total_count:integer("total_count"),income_cny:number("income_cny"),expense_cny:number("expense_cny")};
}


function accountingNumber(value:unknown,label:string) {
  if ((typeof value!=="number" && (typeof value!=="string" || !value.trim())) || !Number.isFinite(Number(value))) {
    throw Error(label+" 缺少有效数值");
  }
  return Number(value);
}

// Check amounts only for the selected business day. Monthly-only rows
// remain available to the caller for its undated-entry warning.
export function dailyEntries(input:unknown,field:"periodCosts"|"periodRevenues",day:string) {
  if (input===undefined) return {entries:[],undated:0};
  if (!Array.isArray(input)) throw Error(`profit.${field} 必须是流水数组`);
  let undated=0;
  const entries:(Record<string,unknown> & {amountCny:number})[]=[];
  for (const [index,row] of input.entries()) {
    const label=`${day} profit.${field}[${index}]`;
    if (!row || typeof row!=="object" || Array.isArray(row)) throw Error(label+" 流水格式错误");
    if (row.occurredOn!==day) {
      if (row.period===day.slice(0,7) && !row.occurredOn) undated++;
      continue;
    }
    const amountCny=accountingNumber(row.amountCny,label+".amountCny");
    if (field==="periodCosts" && row.kind==="recharge" &&
        (!Number.isSafeInteger(Number(row.accountId)) || Number(row.accountId)<=0 || amountCny<=0)) {
      throw Error(label+" 充值账号或金额无效");
    }
    entries.push({...row,amountCny});
  }
  return {entries,undated};
}
