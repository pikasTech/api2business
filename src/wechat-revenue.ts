// Inputs are SQL column or parameter references owned by the two report queries.
export function wechatRevenueSql(start:string, end:string) {
  return `SELECT r.used_by AS user_id, r.value::numeric AS amount
    FROM redeem_codes r JOIN users u ON u.id=r.used_by
    WHERE r.status='used' AND r.type='admin_balance' AND LOWER(COALESCE(u.role,''))<>'admin'
      AND r.used_at>=${start} AND r.used_at<${end}
      AND NOT EXISTS (
        SELECT 1 FROM payment_orders o WHERE o.user_id=r.used_by AND o.recharge_code=r.code
          AND o.provider_key='alipay' AND o.payment_type='alipay' AND o.status='COMPLETED'
      )`;
}
