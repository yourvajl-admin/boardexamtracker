const crypto = require('node:crypto');
const { allSubscribers, findSubscriberByEmail, publicSubscriber, redisCommand, saveSubscriber } = require('./subscriptions');

const PRICE_CENTAVOS = 2000;
const CURRENCY = 'PHP';
const PERIOD_DAYS = 30;
const PAYMENT_METHOD = 'qrph';
const TRANSACTIONS_KEY = 'boardexamtracker:subscription:transactions:v1';
const TRANSACTION_INDEX_KEY = 'boardexamtracker:subscription:transactions:index:v1';
const PAYMENT_INTENT_KEY_PREFIX = 'boardexamtracker:subscription:payment-intent:v1:';
const WEBHOOK_EVENT_KEY_PREFIX = 'boardexamtracker:subscription:webhook-event:v1:';
const PAYMENT_LOCK_KEY_PREFIX = 'boardexamtracker:subscription:payment-lock:v1:';

function paymentReference() {
  return `BET-${crypto.randomUUID().replace(/-/g, '').slice(0, 18).toUpperCase()}`;
}

function toSafeTransaction(transaction) {
  return {
    id: transaction.id,
    subscriberId: transaction.subscriberId,
    subscriberEmail: transaction.subscriberEmail,
    amount: transaction.amount,
    currency: transaction.currency,
    paymentMethod: transaction.paymentMethod,
    paymongoPaymentIntentId: transaction.paymongoPaymentIntentId || null,
    paymongoPaymentId: transaction.paymongoPaymentId || null,
    internalReference: transaction.internalReference,
    status: transaction.status,
    createdAt: transaction.createdAt,
    updatedAt: transaction.updatedAt,
    paidAt: transaction.paidAt || null,
    expiresAt: transaction.expiresAt || null,
    subscriptionStartAt: transaction.subscriptionStartAt || null,
    subscriptionExpiresAt: transaction.subscriptionExpiresAt || null,
    source: transaction.source || 'PAYMONGO',
  };
}

async function saveTransaction(transaction) {
  transaction.updatedAt = Date.now();
  await redisCommand('HSET', TRANSACTIONS_KEY, transaction.id, JSON.stringify(transaction));
  await redisCommand('ZADD', TRANSACTION_INDEX_KEY, String(transaction.createdAt), transaction.id);
  if (transaction.paymongoPaymentIntentId) {
    await redisCommand('SET', `${PAYMENT_INTENT_KEY_PREFIX}${transaction.paymongoPaymentIntentId}`, transaction.id, 'EX', 60 * 60 * 24 * 400);
  }
  return transaction;
}

async function getTransaction(id) {
  const value = await redisCommand('HGET', TRANSACTIONS_KEY, id);
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}

async function getTransactionByPaymentIntent(paymentIntentId) {
  if (!paymentIntentId) return null;
  const id = await redisCommand('GET', `${PAYMENT_INTENT_KEY_PREFIX}${paymentIntentId}`);
  return typeof id === 'string' ? getTransaction(id) : null;
}

async function createPendingTransaction(subscriber) {
  const now = Date.now();
  const transaction = {
    id: crypto.randomUUID(),
    subscriberId: subscriber.id,
    subscriberEmail: subscriber.email,
    amount: PRICE_CENTAVOS,
    currency: CURRENCY,
    paymentMethod: PAYMENT_METHOD,
    paymongoPaymentIntentId: null,
    internalReference: paymentReference(),
    status: 'pending',
    qrImageUrl: null,
    expiresAt: null,
    createdAt: now,
    updatedAt: now,
    source: 'PAYMONGO',
  };
  return saveTransaction(transaction);
}

async function attachPaymentIntent(transaction, { paymentIntentId, qrImageUrl, expiresAt }) {
  if (!transaction || transaction.status !== 'pending') throw new Error('Only a pending payment can be prepared.');
  transaction.paymongoPaymentIntentId = paymentIntentId;
  transaction.qrImageUrl = qrImageUrl;
  transaction.expiresAt = expiresAt || null;
  return saveTransaction(transaction);
}

function verifiedPaymentMatches(transaction, intent) {
  const attributes = intent?.data?.attributes || intent?.attributes || {};
  const metadata = attributes.metadata || {};
  return Boolean(
    transaction
    && attributes.amount === PRICE_CENTAVOS
    && String(attributes.currency || '').toUpperCase() === CURRENCY
    && Array.isArray(attributes.payment_method_allowed)
    && attributes.payment_method_allowed.length === 1
    && attributes.payment_method_allowed[0] === PAYMENT_METHOD
    && metadata.internal_reference === transaction.internalReference
    && metadata.subscriber_id === transaction.subscriberId
    && attributes.status === 'succeeded'
  );
}

async function applyVerifiedPayment(transaction, intent, { adminGranted = false } = {}) {
  if (!transaction) throw new Error('Payment transaction was not found.');
  if (transaction.status === 'paid' || transaction.status === 'admin-granted') return { transaction, alreadyProcessed: true };
  if (!adminGranted && !verifiedPaymentMatches(transaction, intent)) throw new Error('PayMongo payment verification failed.');
  const subscriber = await findSubscriberByEmail(transaction.subscriberEmail);
  if (!subscriber || subscriber.id !== transaction.subscriberId) throw new Error('The payment subscriber could not be verified.');

  const now = Date.now();
  const previousExpiresAt = Number(subscriber.subscription?.expiresAt) || 0;
  const startsAt = previousExpiresAt > now ? previousExpiresAt : now;
  const expiresAt = startsAt + PERIOD_DAYS * 24 * 60 * 60 * 1000;
  subscriber.subscription = {
    status: 'active',
    firstSubscribedAt: Number(subscriber.subscription?.firstSubscribedAt) || now,
    startedAt: startsAt,
    expiresAt,
    source: adminGranted ? 'ADMIN-GRANTED' : 'PAYMONGO',
  };
  await saveSubscriber(subscriber);

  transaction.status = adminGranted ? 'admin-granted' : 'paid';
  transaction.source = adminGranted ? 'ADMIN-GRANTED' : 'PAYMONGO';
  transaction.paidAt = now;
  transaction.subscriptionStartAt = startsAt;
  transaction.subscriptionExpiresAt = expiresAt;
  const intentAttributes = intent?.data?.attributes || intent?.attributes || {};
  transaction.paymongoPaymentId = intentAttributes?.payments?.[0]?.id
    || intentAttributes?.last_payment_error?.payment?.id
    || transaction.paymongoPaymentId
    || null;
  await saveTransaction(transaction);
  return { transaction, subscriber, alreadyProcessed: false };
}

async function grantSubscription(subscriber, { days = PERIOD_DAYS, reason = 'ADMIN-GRANTED' } = {}) {
  if (!subscriber?.id || !subscriber?.email) throw new Error('Subscriber was not found.');
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error('Subscription days must be between 1 and 3650.');
  const transaction = await createPendingTransaction(subscriber);
  const now = Date.now();
  const previousExpiresAt = Number(subscriber.subscription?.expiresAt) || 0;
  const startsAt = previousExpiresAt > now ? previousExpiresAt : now;
  const expiresAt = startsAt + days * 24 * 60 * 60 * 1000;
  subscriber.subscription = {
    status: 'active', firstSubscribedAt: Number(subscriber.subscription?.firstSubscribedAt) || now,
    startedAt: startsAt, expiresAt, source: reason,
  };
  await saveSubscriber(subscriber);
  transaction.status = 'admin-granted';
  transaction.source = reason;
  transaction.amount = 0;
  transaction.paidAt = now;
  transaction.subscriptionStartAt = startsAt;
  transaction.subscriptionExpiresAt = expiresAt;
  await saveTransaction(transaction);
  return { transaction, subscriber };
}

async function updateTransactionStatus(paymentIntentId, status) {
  const transaction = await getTransactionByPaymentIntent(paymentIntentId);
  if (!transaction || transaction.status === 'paid') return transaction;
  transaction.status = status;
  await saveTransaction(transaction);
  return transaction;
}

async function recordWebhookEvent(eventId, eventType, status) {
  if (!eventId) return false;
  const key = `${WEBHOOK_EVENT_KEY_PREFIX}${eventId}`;
  const result = await redisCommand('SET', key, JSON.stringify({ eventType, status, processedAt: Date.now() }), 'NX', 'EX', 60 * 60 * 24 * 400);
  return result === 'OK';
}

async function webhookAlreadyHandled(eventId) {
  if (!eventId) return false;
  return Boolean(await redisCommand('GET', `${WEBHOOK_EVENT_KEY_PREFIX}${eventId}`));
}

async function acquirePaymentLock(paymentIntentId) {
  const token = crypto.randomUUID();
  const key = `${PAYMENT_LOCK_KEY_PREFIX}${paymentIntentId}`;
  const acquired = await redisCommand('SET', key, token, 'NX', 'EX', 90);
  return acquired === 'OK' ? { key, token } : null;
}

async function releasePaymentLock(lock) {
  if (!lock) return;
  if (await redisCommand('GET', lock.key) === lock.token) await redisCommand('DEL', lock.key);
}

async function listTransactions({ limit = 200 } = {}) {
  const ids = await redisCommand('ZREVRANGE', TRANSACTION_INDEX_KEY, '0', String(Math.max(0, limit - 1)));
  if (!Array.isArray(ids) || !ids.length) return [];
  const values = await redisCommand('HMGET', TRANSACTIONS_KEY, ...ids);
  return values.flatMap((value) => {
    try { return typeof value === 'string' ? [toSafeTransaction(JSON.parse(value))] : []; } catch { return []; }
  });
}

async function findOpenPendingTransaction(subscriberEmail) {
  const transactions = await listTransactions({ limit: 50 });
  const now = Date.now();
  const match = transactions.find((transaction) => transaction.subscriberEmail === subscriberEmail
    && transaction.status === 'pending'
    && transaction.paymongoPaymentIntentId
    && Number(transaction.expiresAt || 0) > now);
  return match ? getTransaction(match.id) : null;
}

async function getSubscriberDashboard(email) {
  const subscriber = await findSubscriberByEmail(email);
  if (!subscriber) return null;
  const transactions = (await listTransactions()).filter((transaction) => transaction.subscriberEmail === subscriber.email);
  const lastPaid = transactions.find((transaction) => transaction.status === 'paid');
  const dashboard = publicSubscriber(subscriber);
  dashboard.lastSuccessfulPaymentDate = lastPaid?.paidAt || null;
  dashboard.lastPaymentAmount = lastPaid?.amount || null;
  dashboard.lastPaymentReference = lastPaid?.internalReference || null;
  dashboard.lastPaymentMethod = lastPaid?.paymentMethod || null;
  return { subscriber: dashboard, transactions };
}

async function setSubscriptionExpiration(subscriber, expiresAt) {
  if (!subscriber?.id || !subscriber?.email) throw new Error('Subscriber was not found.');
  const timestamp = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number(expiresAt);
  if (!Number.isFinite(timestamp) || timestamp <= 0) throw new Error('Enter a valid subscription expiration date.');
  const now = Date.now();
  subscriber.subscription = {
    ...(subscriber.subscription || {}),
    status: timestamp > now ? 'active' : 'expired',
    firstSubscribedAt: Number(subscriber.subscription?.firstSubscribedAt) || now,
    startedAt: Number(subscriber.subscription?.startedAt) || now,
    expiresAt: timestamp,
    source: 'ADMIN-GRANTED',
  };
  await saveSubscriber(subscriber);
  return subscriber;
}

async function getAdminSubscriptionOverview() {
  const now = Date.now();
  const subscribers = await allSubscribers();
  const transactions = await listTransactions();
  const projected = subscribers.map((subscriber) => {
    const publicRecord = publicSubscriber(subscriber, now);
    const paid = transactions.find((transaction) => transaction.subscriberEmail === subscriber.email && transaction.status === 'paid');
    return {
      ...publicRecord,
      lastSuccessfulPaymentDate: paid?.paidAt || null,
      lastPaymentAmount: paid?.amount || null,
      lastPaymentReference: paid?.internalReference || null,
      lastPaymentMethod: paid?.paymentMethod || null,
    };
  });
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  return {
    stats: {
      totalRegisteredUsers: projected.length,
      freeUsers: projected.filter((item) => item.subscriptionStatus === 'free').length,
      paidSubscribers: projected.filter((item) => item.firstSubscribedAt).length,
      activePaidSubscribers: projected.filter((item) => item.subscriptionStatus === 'active').length,
      expiredSubscribers: projected.filter((item) => item.subscriptionStatus === 'expired').length,
      newSubscribersThisMonth: projected.filter((item) => item.accountCreatedAt && item.accountCreatedAt >= monthStart).length,
    },
    subscribers: projected,
    transactions,
  };
}

module.exports = {
  PRICE_CENTAVOS,
  CURRENCY,
  PERIOD_DAYS,
  PAYMENT_METHOD,
  applyVerifiedPayment,
  attachPaymentIntent,
  createPendingTransaction,
  getAdminSubscriptionOverview,
  findOpenPendingTransaction,
  getSubscriberDashboard,
  setSubscriptionExpiration,
  getTransactionByPaymentIntent,
  recordWebhookEvent,
  acquirePaymentLock,
  releasePaymentLock,
  grantSubscription,
  toSafeTransaction,
  updateTransactionStatus,
  verifiedPaymentMatches,
  webhookAlreadyHandled,
};
