const crypto = require('node:crypto');

const API_BASE = 'https://api.paymongo.com/v1';
const QRPH = 'qrph';

function config() {
  const secretKey = process.env.PAYMONGO_SECRET_KEY || '';
  const webhookSecret = process.env.PAYMONGO_WEBHOOK_SECRET || '';
  const mode = process.env.PAYMONGO_MODE === 'test' ? 'test' : 'live';
  return { secretKey, webhookSecret, mode, configured: Boolean(secretKey && webhookSecret) };
}

async function request(path, { method = 'GET', body } = {}) {
  const { secretKey } = config();
  if (!secretKey) throw new Error('PayMongo is not configured.');
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`PayMongo returned HTTP ${response.status}.`);
  return payload;
}

function requireQrImageUrl(value) {
  if (typeof value !== 'string' || !value) throw new Error('PayMongo did not return a QR Ph image.');
  if (/^data:image\/(?:png|svg\+xml);base64,/i.test(value)) return value;
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:') throw new Error('PayMongo returned an unsafe QR image URL.');
  return value;
}

async function createQrPhPayment({ internalReference, subscriberId }) {
  const intent = await request('/payment_intents', {
    method: 'POST',
    body: { data: { attributes: {
      amount: 2000,
      currency: 'PHP',
      payment_method_allowed: [QRPH],
      description: 'BoardExamTracker 30-day email alert subscription',
      metadata: { internal_reference: internalReference, subscriber_id: subscriberId },
    } } },
  });
  const intentId = intent?.data?.id;
  const clientKey = intent?.data?.attributes?.client_key;
  if (!intentId || !clientKey) throw new Error('PayMongo did not create a payment intent.');
  const method = await request('/payment_methods', { method: 'POST', body: { data: { attributes: { type: QRPH } } } });
  const methodId = method?.data?.id;
  if (!methodId) throw new Error('PayMongo did not create a QR Ph payment method.');
  const attached = await request(`/payment_intents/${encodeURIComponent(intentId)}/attach`, {
    method: 'POST',
    body: { data: { attributes: { payment_method: methodId, client_key: clientKey } } },
  });
  const attributes = attached?.data?.attributes || {};
  return {
    paymentIntentId: intentId,
    qrImageUrl: requireQrImageUrl(attributes?.next_action?.code?.image_url),
    expiresAt: attributes?.next_action?.code?.expires_at ? Date.parse(attributes.next_action.code.expires_at) : null,
  };
}

async function retrievePaymentIntent(id) {
  return request(`/payment_intents/${encodeURIComponent(id)}`);
}

async function cancelPaymentIntent(id) {
  return request(`/payment_intents/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
}

function verifyWebhook(rawBody, signatureHeader) {
  const { webhookSecret, mode } = config();
  if (!webhookSecret) return false;
  const fields = Object.fromEntries(String(signatureHeader || '').split(',').map((part) => part.trim().split('=').map((value) => value.trim())).filter((pair) => pair.length === 2));
  const timestamp = fields.t;
  const received = mode === 'test' ? fields.te : fields.li;
  if (!timestamp || !received || Math.abs(Date.now() - Number(timestamp) * 1000) > 5 * 60 * 1000) return false;
  const expected = crypto.createHmac('sha256', webhookSecret).update(`${timestamp}.${rawBody}`).digest('hex');
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function extractPaymentIntentId(event) {
  const resource = event?.data?.attributes?.data || {};
  const attributes = resource?.attributes || {};
  return String(
    attributes.payment_intent_id
    || attributes.payment_intent?.id
    || resource?.attributes?.payment_intent?.id
    || ''
  ).trim() || null;
}

module.exports = { QRPH, config, createQrPhPayment, retrievePaymentIntent, cancelPaymentIntent, verifyWebhook, extractPaymentIntentId };
