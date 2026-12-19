import { time } from './format.js'
import { cardNumber, previewCards, number } from './display-values.js'

// Read-only numbers. Availability, credit policy and draw controls belong to the full page.
export function lotteryCards($, data) {
  $('#lottery-prize').textContent = number(data.prizeAmountUsd, 0)
  cardNumber($('#lottery-remaining'), data.remainingDraws, number(data.remainingDraws))
  $('#lottery-eligible').textContent = number(data.eligibleUserCount)
  $('#lottery-next').textContent = time(data.nextGrantAt)
}

previewCards(lotteryCards)
