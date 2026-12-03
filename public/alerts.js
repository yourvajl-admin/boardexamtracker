const $ = (selector) => document.querySelector(selector);
const message = $('#message');
const registrationSuccess = $('#registration-success');
let paymentRefreshTimer = null;
let pendingPaymentId = null;

function say(text, ok = false) {
  message.textContent = text || '';
  message.classList.toggle('ok', ok);
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'Something went wrong.');
  return body;
}

function fmtDate(value) {
  return value
    ? new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeZone: 'Asia/Manila' }).format(new Date(value))
    : '—';
}

document.querySelectorAll('.password-toggle').forEach((button) => {
  const input = button.parentElement.querySelector('input');
  const label = input.name === 'confirmPassword' ? 'confirmation password' : 'password';
  button.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.setAttribute('aria-label', `${show ? 'Hide' : 'Show'} ${label}`);
    button.setAttribute('aria-pressed', String(show));
  });
});

function renderDashboard(data) {
  const subscriber = data.subscriber;
  $('#guest').classList.add('hidden');
  $('#dashboard').classList.remove('hidden');
  $('#welcome').textContent = subscriber.fullName || subscriber.email;

  const statusFields = [
    ['Full name', subscriber.fullName || '—'],
    ['Registered email', subscriber.email],
    ['Email verification', subscriber.emailVerified ? 'Verified' : 'Not verified'],
    ['Subscription', subscriber.subscriptionStatus === 'active' ? 'Active Subscription' : subscriber.subscriptionStatus === 'expired' ? 'Subscription Expired' : 'Not Subscribed'],
    ['Access type', subscriber.subscriptionSource === 'ADMIN-GRANTED' ? 'Admin-granted access' : subscriber.subscriptionSource === 'PAYMONGO' ? 'Paid subscription' : '—'],
    ['Subscription price', '₱20.00 / 30 days'],
    ['First subscription date', fmtDate(subscriber.firstSubscribedAt)],
    ['Current subscription start date', fmtDate(subscriber.subscriptionStartedAt)],
    ['Subscription expiration date', fmtDate(subscriber.subscriptionExpiresAt)],
    ['Remaining days', String(subscriber.remainingDays || 0)],
    ['Last successful payment date', fmtDate(subscriber.lastSuccessfulPaymentDate)],
    ['Last payment amount', subscriber.lastPaymentAmount ? `₱${(subscriber.lastPaymentAmount / 100).toFixed(2)}` : '—'],
    ['Payment reference', subscriber.lastPaymentReference || '—'],
  ];
  const statusList = $('#status-list');
  statusList.replaceChildren();
  for (const [label, value] of statusFields) {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    statusList.append(term, description);
  }

  const payButton = $('#pay-button');
  payButton.textContent = subscriber.subscriptionStatus === 'active'
    ? 'Renew subscription for ₱20'
    : subscriber.subscriptionStatus === 'expired' ? 'Renew for ₱20' : 'Subscribe for ₱20';
  payButton.disabled = !subscriber.emailVerified;

  const history = $('#history');
  history.replaceChildren();
  if (!data.transactions.length) {
    history.textContent = 'No payments yet.';
  } else {
    for (const transaction of data.transactions) {
      const entry = document.createElement('p');
      const status = document.createElement('b');
      const reference = document.createElement('small');
      const amount = transaction.status === 'admin-granted' ? 'Admin grant' : `₱${(transaction.amount / 100).toFixed(2)}`;
      status.textContent = transaction.status === 'admin-granted' ? 'Admin granted access' : transaction.status;
      entry.append(status, document.createTextNode(
        ` · ${amount} · ${fmtDate(transaction.paidAt || transaction.createdAt)} · ${transaction.paymentMethod || 'QR Ph'}`
      ));
      reference.textContent = transaction.internalReference;
      entry.append(document.createElement('br'), reference);
      history.append(entry);
    }
  }
}

function renderPendingPayment(payment) {
  if (!payment?.id || !payment.qrImageUrl) {
    clearQrCard();
    return;
  }
  pendingPaymentId = payment.id;
  $('#qr-image').src = payment.qrImageUrl;
  $('#payment-status').textContent = payment.status || 'Pending';
  $('#payment-reference').textContent = `Reference: ${payment.internalReference}`;
  $('#qr-card').classList.remove('hidden');
  if (!paymentRefreshTimer) paymentRefreshTimer = window.setInterval(refreshPaymentStatus, 5000);
}

async function load() {
  try {
    const data = await request('/api/account/me');
    renderDashboard(data);
    renderPendingPayment(data.pendingPayment);
    return data;
  } catch {
    clearQrCard();
    $('#guest').classList.remove('hidden');
    $('#dashboard').classList.add('hidden');
    return null;
  }
}

function clearQrCard() {
  window.clearInterval(paymentRefreshTimer);
  paymentRefreshTimer = null;
  pendingPaymentId = null;
  $('#qr-image').removeAttribute('src');
  $('#payment-reference').textContent = '';
  $('#qr-card').classList.add('hidden');
}

async function refreshPaymentStatus() {
  try {
    const data = await request('/api/account/me');
    const transaction = data.transactions.find((item) => item.id === pendingPaymentId);
    renderDashboard(data);
    if (transaction?.status === 'paid') {
      clearQrCard();
      say('Payment verified. Your email-alert subscription is active.', true);
    } else if (['failed', 'expired', 'cancelled', 'refunded'].includes(transaction?.status)) {
      const status = transaction.status;
      clearQrCard();
      say(`This payment was ${status}. You may start a new payment when ready.`);
    } else {
      renderPendingPayment(data.pendingPayment);
    }
  } catch {
    say('Could not refresh payment status. Your payment will still be verified securely by PayMongo.');
  }
}

$('#register-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = Object.fromEntries(new FormData(form));
  try {
    await request('/api/account/register', { method: 'POST', body: JSON.stringify(values) });
    $('#login-form [name="email"]').value = String(values.email).trim().toLowerCase();
    form.reset();
    say('');
    registrationSuccess.showModal();
  } catch (error) {
    say(error.message);
  }
});

$('#registration-success-continue').addEventListener('click', () => {
  registrationSuccess.close();
  $('#login-form [name="password"]').focus();
});

$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await request('/api/account/login', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) });
    await load();
    say('Signed in.', true);
  } catch (error) {
    say(error.message);
  }
});

$('#logout').addEventListener('click', async () => {
  try {
    await request('/api/account/logout', { method: 'POST', body: '{}' });
    await load();
  } catch (error) {
    say(error.message);
  }
});

$('#forgot').addEventListener('click', async () => {
  const email = prompt('Enter your account email address.');
  if (!email) return;
  try {
    const data = await request('/api/account/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
    say(data.message, true);
  } catch (error) {
    say(error.message);
  }
});

$('#pay-button').addEventListener('click', async () => {
  const button = $('#pay-button');
  button.disabled = true;
  try {
    const data = await request('/api/subscription/qrph', { method: 'POST', body: '{}' });
    renderPendingPayment(data.transaction);
    say('Your QR Ph payment is pending until verified by PayMongo.', true);
  } catch (error) {
    say(error.message);
  } finally {
    window.setTimeout(() => { button.disabled = false; }, 1000);
  }
});

$('#cancel-payment').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (!pendingPaymentId) return;
  button.disabled = true;
  button.textContent = 'Cancelling…';
  try {
    await request(`/api/subscription/transactions/${encodeURIComponent(pendingPaymentId)}/cancel`, {
      method: 'POST',
      body: '{}',
    });
    clearQrCard();
    await load();
    say('Pending payment cancelled. The QR code has been removed. You can start a new payment when ready.', true);
  } catch (error) {
    say(error.message);
  } finally {
    button.disabled = false;
    button.textContent = 'Cancel pending payment';
  }
});

$('#change-email-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    const data = await request('/api/account/change-email', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    say(data.message, true);
    form.reset();
  } catch (error) {
    say(error.message);
  }
});

const reset = new URLSearchParams(location.search).get('reset');
if (reset) {
  const password = prompt('Enter a new password (at least 10 characters).');
  const confirmPassword = password && prompt('Confirm your new password.');
  if (password && confirmPassword) {
    request('/api/account/reset-password', { method: 'POST', body: JSON.stringify({ token: reset, password, confirmPassword }) })
      .then(() => say('Password reset. You can now sign in.', true))
      .catch((error) => say(error.message));
  }
}

load();
