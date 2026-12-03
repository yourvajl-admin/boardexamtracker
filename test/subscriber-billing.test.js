const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { verifiedPaymentMatches, PRICE_CENTAVOS, CURRENCY, PAYMENT_METHOD, toSafeTransaction } = require('../src/subscriber-billing');
const { extractPaymentIntentId, cancelPaymentIntent } = require('../src/paymongo');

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

test('cancels a PayMongo payment intent through its cancellation endpoint', async (t) => {
  const previousSecret = process.env.PAYMONGO_SECRET_KEY;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.PAYMONGO_SECRET_KEY;
    else process.env.PAYMONGO_SECRET_KEY = previousSecret;
  });
  process.env.PAYMONGO_SECRET_KEY = 'sk_test_payment-cancel';
  let request;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    request = { url, method: options.method };
    return { ok: true, json: async () => ({ data: { attributes: { status: 'cancelled' } } }) };
  });

  const result = await cancelPaymentIntent('pi_to_cancel');
  assert.equal(request.url, 'https://api.paymongo.com/v1/payment_intents/pi_to_cancel/cancel');
  assert.equal(request.method, 'POST');
  assert.equal(result.data.attributes.status, 'cancelled');
});
