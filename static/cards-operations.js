import { cardNumber, previewCards, cny } from './display-values.js'

export function ledgerCards($, ledger) {
  $('#ops-period').textContent = ledger.period ?? '—'
  cardNumber($('#ops-income'), ledger.summary.incomeCny, cny(ledger.summary.incomeCny))
  $('#ops-expense').textContent = cny(ledger.summary.expenseCny)
  $('#ops-profit').textContent = cny(ledger.summary.grossProfitCny)
}

previewCards(ledgerCards)
