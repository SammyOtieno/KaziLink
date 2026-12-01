'use strict';
// Pure money rules from the SRS (BR-3, BR-4). All amounts are whole Kenyan shillings.

const TASK_TYPES = ['Share', 'Review', 'Survey', 'Social', 'Sale'];

/** BR-3: funded tasks = budget / price, rounded down. */
function fundedTasks(budget, price) {
  return Math.floor(budget / price);
}

/** BR-4: commission = price x rate, with the rate fixed when the campaign was created. */
function commissionFor(price, ratePercent) {
  return Math.round((price * ratePercent) / 100);
}

/** BR-4: earner reward = price minus commission. */
function rewardFor(price, ratePercent) {
  return price - commissionFor(price, ratePercent);
}

/** Normalise a Kenyan mobile number to 2547XXXXXXXX or 2541XXXXXXXX, or return null. */
function normalizePhone(input) {
  const digits = String(input || '').replace(/[\s\-()]/g, '');
  let m = /^(?:\+?254|0)([17]\d{8})$/.exec(digits);
  return m ? '254' + m[1] : null;
}

module.exports = { TASK_TYPES, fundedTasks, commissionFor, rewardFor, normalizePhone };
