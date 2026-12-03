const test = require('node:test');
const assert = require('node:assert/strict');
const { verifiedPaymentMatches, PRICE_CENTAVOS, CURRENCY, PAYMENT_METHOD, toSafeTransaction } = require('../src/subscriber-billing');
const { extractPaymentIntentId } = require('../src/paymongo');

test('accepts only the exact verified QR Ph PHP 20 payment intent', () => {
  const transaction = { internalReference: 'BET-TEST', subscriberId: 'subscriber-1' };
  const intent = { data: { attributes: { amount: PRICE_CENTAVOS, currency: CURRENCY, status: 'succeeded', payment_method_allowed: [PAYMENT_METHOD], metadata: { internal_reference: 'BET-TEST', subscriber_id: 'subscriber-1' } } } };
  assert.equal(verifiedPaymentMatches(transaction, intent), true);
  intent.data.attributes.amount = 2001;
  assert.equal(verifiedPaymentMatches(transaction, intent), false);
});

test('transaction public representation excludes the QR code payload', () => {
  const result = toSafeTransaction({ id: 'tx', subscriberId: 'id', subscriberEmail: 'person@example.com', amount: 2000, currency: 'PHP', paymentMethod: 'qrph', internalReference: 'BET', status: 'pending', createdAt: 1, updatedAt: 1, qrImageUrl: 'data:image/png;base64,secret' });
  assert.equal('qrImageUrl' in result, false);
});

test('extracts payment intent IDs from QR Ph and checkout session events', () => {
  assert.equal(extractPaymentIntentId({
    data: { attributes: { data: { attributes: { payment_intent_id: 'pi_qrph' } } } },
  }), 'pi_qrph');
  assert.equal(extractPaymentIntentId({
    data: { attributes: { data: { attributes: { payment_intent: { id: 'pi_checkout' } } } } },
  }), 'pi_checkout');
});
