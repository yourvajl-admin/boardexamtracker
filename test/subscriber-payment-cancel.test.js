const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createSession } = require('../src/subscriber-auth');
const { createSession: createAdminSession } = require('../src/admin-auth');

const redisUrl = 'https://mock-upstash-cancel.invalid';
const sessionSecret = 'test-subscriber-session-secret-with-more-than-thirty-two-characters';
process.env.UPSTASH_REDIS_REST_URL = redisUrl;
process.env.UPSTASH_REDIS_REST_TOKEN = 'test-only-token';
process.env.SUBSCRIBER_SESSION_SECRET = sessionSecret;
process.env.ADMIN_USERNAME = 'test-admin';
process.env.ADMIN_PASSWORD = 'test-admin-password';
process.env.ADMIN_SESSION_SECRET = 'test-admin-session-secret-with-more-than-thirty-two-characters';
process.env.PAYMONGO_SECRET_KEY = 'sk_test_payment-cancel';
process.env.PAYMONGO_WEBHOOK_SECRET = 'whsk_test_payment-cancel';

const values = new Map();
const hashes = new Map();
const sortedSets = new Map();
const originalFetch = global.fetch;
const paymongoRequests = [];
let server;
let baseUrl;

function hashFor(key) {
  if (!hashes.has(key)) hashes.set(key, new Map());
  return hashes.get(key);
}

function redisCommand([operation, key, ...args]) {
  if (operation === 'GET') return values.get(key) ?? null;
  if (operation === 'SET') {
    if (args.includes('NX') && values.has(key)) return null;
    values.set(key, args[0]);
    return 'OK';
  }
  if (operation === 'DEL') return values.delete(key) ? 1 : 0;
  if (operation === 'HGET') return hashFor(key).get(args[0]) ?? null;
  if (operation === 'HGETALL') return [...hashFor(key)].flat();
  if (operation === 'ZREVRANGE') {
    return [...(sortedSets.get(key) || new Map())]
      .sort((left, right) => right[1] - left[1])
      .slice(Number(args[0]), Number(args[1]) + 1)
      .map(([member]) => member);
  }
  if (operation === 'HMGET') return args.map((member) => hashFor(key).get(member) ?? null);
  if (operation === 'HSET') {
    hashFor(key).set(args[0], args[1]);
    return 1;
  }
  if (operation === 'ZADD') {
    if (!sortedSets.has(key)) sortedSets.set(key, new Map());
    sortedSets.get(key).set(args[1], Number(args[0]));
    return 1;
  }
  throw new Error(`Unexpected Redis operation ${operation}`);
}

global.fetch = async (url, options = {}) => {
  if (String(url) === redisUrl) {
    const command = JSON.parse(options.body);
    return new Response(JSON.stringify({ result: redisCommand(command) }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (String(url).startsWith('https://api.paymongo.com/v1/payment_intents/')) {
    paymongoRequests.push({ url: String(url), method: options.method });
    if (String(url).includes(failedPaymentIntentId)) {
      return new Response(JSON.stringify({ errors: [{ detail: 'Payment is already processing.' }] }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ data: { attributes: { status: 'cancelled' } } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  return originalFetch(url, options);
};

const app = require('../src/server');

function request(path, { cookie, method = 'POST', body = '{}', contentType = 'application/json' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, baseUrl), {
      method,
      headers: { ...(cookie ? { cookie } : {}), 'content-type': contentType },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : body);
  });
}

const subscriber = { id: 'subscriber-1', email: 'paid@example.com', confirmedAt: Date.now(), unsubscribeToken: 'unsubscribe-token' };
const otherSubscriber = { id: 'subscriber-2', email: 'other@example.com', confirmedAt: Date.now(), unsubscribeToken: 'other-token' };
const grantSubscriber = {
  id: 'subscriber-grant',
  email: 'grant@example.com',
  fullName: 'Grant Test',
  confirmedAt: Date.now(),
  unsubscribeToken: 'grant-unsubscribe-token',
  passwordHash: 'test-password-hash',
};
const pendingGrantSubscriber = {
  id: 'subscriber-pending-grant',
  email: 'unconfirmed-grant@example.com',
  confirmedAt: null,
  unsubscribeToken: 'unconfirmed-grant-token',
  passwordHash: 'test-password-hash',
};
const transactionId = '11111111-2222-4333-8444-555555555555';
const paymentIntentId = 'pi_pending_test';
const failedCancellationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const failedPaymentIntentId = 'pi_cancellation_rejected';
const transactionKey = 'boardexamtracker:subscription:transactions:v1';
const paymentIntentKey = `boardexamtracker:subscription:payment-intent:v1:${paymentIntentId}`;

hashFor('boardexamtracker:subscribers').set(subscriber.email, JSON.stringify(subscriber));
hashFor('boardexamtracker:subscribers').set(otherSubscriber.email, JSON.stringify(otherSubscriber));
hashFor('boardexamtracker:subscribers').set(grantSubscriber.email, JSON.stringify(grantSubscriber));
hashFor('boardexamtracker:subscribers').set(pendingGrantSubscriber.email, JSON.stringify(pendingGrantSubscriber));
hashFor(transactionKey).set(transactionId, JSON.stringify({
  id: transactionId,
  subscriberId: subscriber.id,
  subscriberEmail: subscriber.email,
  amount: 2000,
  currency: 'PHP',
  paymentMethod: 'qrph',
  paymongoPaymentIntentId: paymentIntentId,
  internalReference: 'BET-CANCELTEST',
  status: 'pending',
  qrImageUrl: 'data:image/png;base64,private-qr',
  expiresAt: Date.now() + 60_000,
  createdAt: Date.now(),
}));
values.set(paymentIntentKey, transactionId);
hashFor(transactionKey).set(failedCancellationId, JSON.stringify({
  id: failedCancellationId,
  subscriberId: subscriber.id,
  subscriberEmail: subscriber.email,
  amount: 2000,
  currency: 'PHP',
  paymentMethod: 'qrph',
  paymongoPaymentIntentId: failedPaymentIntentId,
  internalReference: 'BET-CANCELREJECT',
  status: 'pending',
  qrImageUrl: 'data:image/png;base64,keep-qr',
  expiresAt: Date.now() + 60_000,
  createdAt: Date.now(),
}));
values.set(`boardexamtracker:subscription:payment-intent:v1:${failedPaymentIntentId}`, failedCancellationId);
sortedSets.set('boardexamtracker:subscription:transactions:index:v1', new Map([
  [transactionId, Date.now()],
  [failedCancellationId, Date.now() - 1],
]));
const confirmationToken = 'c'.repeat(64);
hashFor('boardexamtracker:subscribers').set('verify@example.com', JSON.stringify({
  id: 'subscriber-confirmation',
  email: 'verify@example.com',
  confirmedAt: null,
  confirmToken: confirmationToken,
  confirmExpiresAt: Date.now() + 60_000,
  unsubscribeToken: 'confirm-unsubscribe-token',
}));

test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  global.fetch = originalFetch;
  await new Promise((resolve) => server.close(resolve));
});

test('cancels only the signed-in subscriber payment and clears its stored QR', async () => {
  const ownerCookie = `bet_subscriber_session=${createSession(subscriber, sessionSecret)}`;
  const otherCookie = `bet_subscriber_session=${createSession(otherSubscriber, sessionSecret)}`;

  const dashboard = await request('/api/account/me', { method: 'GET', cookie: ownerCookie });
  assert.equal(dashboard.status, 200, JSON.stringify(dashboard));
  assert.equal(dashboard.data.pendingPayment.id, transactionId);
  assert.equal(dashboard.data.pendingPayment.qrImageUrl, 'data:image/png;base64,private-qr');
  assert.equal('paymongoPaymentIntentId' in dashboard.data.pendingPayment, false);

  const cancelled = await request(`/api/subscription/transactions/${transactionId}/cancel`, { cookie: ownerCookie });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.transaction.status, 'cancelled');
  assert.equal('qrImageUrl' in cancelled.data.transaction, false);
  assert.equal(paymongoRequests.length, 1);
  assert.equal(paymongoRequests[0].method, 'POST');

  const saved = JSON.parse(hashFor(transactionKey).get(transactionId));
  assert.equal(saved.status, 'cancelled');
  assert.equal('qrImageUrl' in saved, false);

  const otherAttempt = await request(`/api/subscription/transactions/${transactionId}/cancel`, { cookie: otherCookie });
  assert.equal(otherAttempt.status, 404);
  assert.equal(paymongoRequests.length, 1);
});

test('keeps a pending payment and its QR when PayMongo rejects cancellation', async () => {
  const ownerCookie = `bet_subscriber_session=${createSession(subscriber, sessionSecret)}`;
  const result = await request(`/api/subscription/transactions/${failedCancellationId}/cancel`, { cookie: ownerCookie });
  assert.equal(result.status, 502);
  assert.match(result.data.error, /Could not cancel this payment/);
  const saved = JSON.parse(hashFor(transactionKey).get(failedCancellationId));
  assert.equal(saved.status, 'pending');
  assert.equal(saved.qrImageUrl, 'data:image/png;base64,keep-qr');
});

test('email confirmation directs users to subscribe and pay before receiving alerts', async () => {
  const result = await request('/api/email/confirm', {
    method: 'POST',
    body: `token=${confirmationToken}`,
    contentType: 'application/x-www-form-urlencoded',
  });
  assert.equal(result.status, 200);
  assert.match(result.data, /Email address confirmed/);
  assert.match(result.data, /You may now sign in and subscribe for PHP 20 per 30 days/);
  assert.match(result.data, /active paid subscription or admin-granted access/);
  assert.match(result.data, /href="\/alerts"/);
  assert.match(result.data, /Sign in and subscribe/);
  assert.doesNotMatch(result.data, /You will receive an email when new PRC exam results are found/);
});

test('admin grants 30 days of alert access and records the access reference', async () => {
  const adminCookie = `bet_admin_session=${createAdminSession('test-admin', process.env.ADMIN_SESSION_SECRET)}`;
  const subscriberCookie = `bet_subscriber_session=${createSession(grantSubscriber, sessionSecret)}`;
  const unauthorized = await request('/api/admin/subscribers/grant-access', {
    body: JSON.stringify({ email: grantSubscriber.email }),
  });
  assert.equal(unauthorized.status, 401);

  const unconfirmed = await request('/api/admin/subscribers/grant-access', {
    cookie: adminCookie,
    body: JSON.stringify({ email: pendingGrantSubscriber.email }),
  });
  assert.equal(unconfirmed.status, 409);

  const granted = await request('/api/admin/subscribers/grant-access', {
    cookie: adminCookie,
    body: JSON.stringify({ email: grantSubscriber.email }),
  });
  assert.equal(granted.status, 200);
  assert.equal(granted.data.subscriber.subscriptionStatus, 'active');
  assert.equal(granted.data.subscriber.alertEligible, true);
  assert.equal(granted.data.subscriber.paid, false);
  assert.equal(granted.data.transaction.internalReference, 'ADMIN GRANTED ACCESS');
  assert.equal(granted.data.transaction.amount, 0);
  assert.ok(Math.abs(granted.data.subscriber.subscriptionExpiresAt - Date.now() - 30 * 24 * 60 * 60 * 1000) < 5000);

  const dashboard = await request('/api/account/me', { method: 'GET', cookie: subscriberCookie });
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.data.subscriber.subscriptionStatus, 'active');
  assert.equal(dashboard.data.subscriber.subscriptionSource, 'ADMIN-GRANTED');
  assert.equal(dashboard.data.subscriber.lastPaymentReference, 'ADMIN GRANTED ACCESS');
  assert.equal(dashboard.data.transactions[0].status, 'admin-granted');
  assert.equal(dashboard.data.transactions[0].internalReference, 'ADMIN GRANTED ACCESS');

  const adminOverview = await request('/api/admin/subscriptions', { method: 'GET', cookie: adminCookie });
  const adminSubscriber = adminOverview.data.subscribers.find((item) => item.email === grantSubscriber.email);
  assert.equal(adminSubscriber.subscriptionStatus, 'active');
  assert.equal(adminSubscriber.alertEligible, true);
  assert.equal(adminSubscriber.paid, false);
  assert.equal(adminSubscriber.lastPaymentReference, 'ADMIN GRANTED ACCESS');
});
