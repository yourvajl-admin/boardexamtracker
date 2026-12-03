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

test('only confirmed, active paid or admin-granted accounts can receive email alerts', () => {
  assert.equal(isEligibleForEmailAlerts(eligibleSubscriber, now), true);
  assert.equal(isEligibleForEmailAlerts({ ...eligibleSubscriber, subscription: { expiresAt: now + 30_000 } }, now), false);
  assert.equal(isEligibleForEmailAlerts({
    ...eligibleSubscriber,
    subscription: { source: 'ADMIN-GRANTED', expiresAt: now + 30_000 },
  }, now), true);
  assert.equal(isEligibleForEmailAlerts({ ...eligibleSubscriber, subscription: { source: 'PAYMONGO', expiresAt: now } }, now), false);
  assert.equal(isEligibleForEmailAlerts({ ...eligibleSubscriber, confirmedAt: null }, now), false);
  assert.equal(isEligibleForEmailAlerts({ ...eligibleSubscriber, alertOptedOutAt: now }, now), false);
});

test('public subscriber marks payment status separately from active email eligibility', () => {
  const paid = publicSubscriber(eligibleSubscriber, now);
  assert.equal(paid.paid, true);
  assert.equal(paid.subscriptionStatus, 'active');
  assert.equal(paid.alertEligible, true);

  const adminGranted = publicSubscriber({
    ...eligibleSubscriber,
    subscription: { source: 'ADMIN-GRANTED', expiresAt: now + 30_000, accessReference: 'ADMIN GRANTED ACCESS' },
  }, now);
  assert.equal(adminGranted.paid, false);
  assert.equal(adminGranted.subscriptionStatus, 'active');
  assert.equal(adminGranted.alertEligible, true);
  assert.equal(adminGranted.accessReference, 'ADMIN GRANTED ACCESS');
});
