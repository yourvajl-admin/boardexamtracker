const crypto = require('node:crypto');

const COOKIE_NAME = 'bet_subscriber_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function config() {
  const secret = process.env.SUBSCRIBER_SESSION_SECRET || '';
  return { secret, configured: secret.length >= 32 };
}

function sign(value, secret) {
  return crypto.createHmac('sha256', secret).update(value).digest('base64url');
}

function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 256) {
    throw new Error('Password must contain 10 to 256 characters.');
  }
  const salt = crypto.randomBytes(16).toString('base64url');
  const digest = crypto.scryptSync(password, salt, 64).toString('base64url');
  return `scrypt$${salt}$${digest}`;
}

function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const [algorithm, salt, digest] = stored.split('$');
  if (algorithm !== 'scrypt' || !salt || !digest) return false;
  const candidate = crypto.scryptSync(password, salt, 64).toString('base64url');
  const left = Buffer.from(candidate);
  const right = Buffer.from(digest);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function createSession(subscriber, secret) {
  const payload = Buffer.from(JSON.stringify({
    sub: subscriber.id,
    email: subscriber.email,
    exp: Date.now() + SESSION_TTL_MS,
  })).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

function readSession(req, secret) {
  const raw = String(req.headers.cookie || '').split(/;\s*/).find((item) => item.startsWith(`${COOKIE_NAME}=`));
  if (!raw) return null;
  const value = decodeURIComponent(raw.slice(COOKIE_NAME.length + 1));
  const [payload, signature] = value.split('.');
  if (!payload || !signature) return null;
  const expected = sign(payload, secret);
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return parsed?.exp > Date.now() && typeof parsed.email === 'string' ? parsed : null;
  } catch { return null; }
}

function setSessionCookie(res, req, token) {
  const secure = req.secure || process.env.NODE_ENV === 'production';
  res.cookie(COOKIE_NAME, token, { httpOnly: true, secure, sameSite: 'lax', maxAge: SESSION_TTL_MS, path: '/' });
}

function clearSessionCookie(res, req) {
  const secure = req.secure || process.env.NODE_ENV === 'production';
  res.clearCookie(COOKIE_NAME, { httpOnly: true, secure, sameSite: 'lax', path: '/' });
}

module.exports = { config, hashPassword, verifyPassword, createSession, readSession, setSessionCookie, clearSessionCookie };
