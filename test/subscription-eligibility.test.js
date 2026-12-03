const test = require('node:test');
const assert = require('node:assert/strict');
const { isEligibleForEmailAlerts, publicSubscriber } = require('../src/subscriptions');

const now = Date.now();
const eligibleSubscriber = {
  email: 'paid@example.com',
  confirmedAt: now - 1000,
  unsubscribeToken: 'unsubscribe-token',
  subscription: { source: 'PAYMONGO', expiresAt: now + 30_000 },
};

test('only confirmed, active PayMongo-paid accounts can receive email alerts', () => {
  assert.equal(isEligibleForEmailAlerts(eligibleSubscriber, now), true);
  assert.equal(isEligibleForEmailAlerts({ ...eligibleSubscriber, subscription: { expiresAt: now + 30_000 } }, now), false);
  assert.equal(isEligibleForEmailAlerts({ ...eligibleSubscriber, subscription: { source: 'ADMIN-GRANTED', expiresAt: now + 30_000 } }, now), false);
  assert.equal(isEligibleForEmailAlerts({ ...eligibleSubscriber, subscription: { source: 'PAYMONGO', expiresAt: now } }, now), false);
  assert.equal(isEligibleForEmailAlerts({ ...eligibleSubscriber, confirmedAt: null }, now), false);
  assert.equal(isEligibleForEmailAlerts({ ...eligibleSubscriber, alertOptedOutAt: now }, now), false);
});

test('public subscriber marks payment status separately from active email eligibility', () => {
  const paid = publicSubscriber(eligibleSubscriber, now);
  assert.equal(paid.paid, true);
  assert.equal(paid.subscriptionStatus, 'active');
  assert.equal(paid.alertEligible, true);

  const manuallyGranted = publicSubscriber({
    ...eligibleSubscriber,
    subscription: { source: 'ADMIN-GRANTED', expiresAt: now + 30_000 },
  }, now);
  assert.equal(manuallyGranted.paid, false);
  assert.equal(manuallyGranted.subscriptionStatus, 'free');
  assert.equal(manuallyGranted.alertEligible, false);
});
