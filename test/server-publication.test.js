const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.invalid';
process.env.UPSTASH_REDIS_REST_TOKEN = 'test-only-token';
process.env.CRON_SECRET = 'test-cron-secret';
process.env.ADMIN_USERNAME = 'test-admin';
process.env.ADMIN_PASSWORD = 'test-password';
process.env.ADMIN_SESSION_SECRET = 'test-admin-session-secret-value-at-least-32-characters';

const app = require('../src/server');
const values = new Map([['boardexamtracker:known-results', JSON.stringify(['https://www.prc.gov.ph/article/previous-exam-results'])]]);
const indexes = new Map();
const originalFetch = global.fetch;
let server;
let baseUrl;
let failPrcFetch = false;
const { extractResults } = require('../src/scraper');

const chemistsListingFixture = `<div class="views-row"><span>19 October, 2026</span><a href="/article/october-2026-chemists-computer-based-licensure-examination-and-chemical-technicians">October 2026 Chemists Computer-Based Licensure Examination and Chemical Technicians Licensure Examination Results Released in Three (3) Working Days</a><p>The Professional Regulation Commission announces the examination results.</p></div>`;
const metallurgicalAnnouncementFixture = `<article>
  <h1>October 2026 Metallurgical Engineers Computer-Based Licensure Examination Results Released</h1>
  <p>The Professional Regulation Commission (PRC) announces that 36 out of 42 passed the Metallurgical Engineers Computer-Based Licensure Examination administered by the Board of Metallurgical Engineering in N. C. R., Cagayan de Oro, Cebu and Lucena this October 2026.</p>
  <p>Members of the Board of Metallurgical Engineering who administered the licensure examination were Engr. Ralph A. Ante, Chairman; Engr. Juancho Pablo S. Calvez and Engr. Ludwig John H. Pascual, Members.</p>
  <a href="https://drive.google.com/file/d/example/view">Full text of the Official Result</a>
  <a href="https://drive.google.com/file/d/example-schools/view">Download</a>
  <a href="https://www.prc.gov.ph/sites/default/files/metallurgical-results.pdf">Result PDF</a>
</article>`;

function fakeRedisResponse(command) {
  const [operation, key, value] = command;
  if (operation === 'GET') return values.get(key) ?? null;
  if (operation === 'SET') {
    if (command.includes('NX') && values.has(key)) return null;
    values.set(key, value);
    return 'OK';
  }
  if (operation === 'DEL') return values.delete(key) ? 1 : 0;
  if (operation === 'ZADD') {
    if (!indexes.has(key)) indexes.set(key, new Map());
    indexes.get(key).set(command[3], Number(value));
    return 1;
  }
  if (operation === 'ZREVRANGE') return [...(indexes.get(key) || new Map()).entries()].sort((a, b) => b[1] - a[1]).slice(Number(value), Number(command[3]) + 1).map(([member]) => member);
  if (operation === 'MGET') return command.slice(1).map((recordKey) => values.get(recordKey) ?? null);
  if (operation === 'HGETALL') return [];
  throw new Error(`Unsupported mocked Redis command: ${operation}`);
}

function request(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = http.request(url, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        resolve({ status: res.statusCode, headers: res.headers, data });
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function requestBuffer(path) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = http.request(url, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test.before(async () => {
  global.fetch = async (url, options = {}) => {
    if (/^https:\/\/(?:www\.)?prc\.gov\.ph\/article\//.test(String(url))) {
      return failPrcFetch
        ? new Response('Source unavailable', { status: 503 })
        : new Response(metallurgicalAnnouncementFixture, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (String(url) !== process.env.UPSTASH_REDIS_REST_URL) return originalFetch(url, options);
    const command = JSON.parse(options.body);
    return new Response(JSON.stringify({ result: fakeRedisResponse(command) }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  global.fetch = originalFetch;
  await new Promise((resolve) => server.close(resolve));
});

test('unauthorized users cannot inspect or trigger checker controls', async () => {
  const status = await request('/api/admin/results-check');
  const trigger = await request('/api/admin/results-check', { method: 'POST' });
  assert.equal(status.status, 401);
  assert.equal(trigger.status, 401);
});

test('latest results and professions pages are served at clean URLs', async () => {
  const results = await request('/latest-results');
  const professions = await request('/professions');
  assert.equal(results.status, 200);
  assert.match(results.data, /<link rel="canonical" href="https:\/\/www\.boardexamtracker\.com\/latest-results">/);
  assert.match(results.data, /id="results-grid"/);
  assert.equal(professions.status, 200);
  assert.match(professions.data, /<link rel="canonical" href="https:\/\/www\.boardexamtracker\.com\/professions">/);
  assert.equal((professions.data.match(/class="prof-tile"/g) || []).length, 46);
});

test('public result responses use a short edge cache', async () => {
  const cached = await request('/api/results');
  assert.match(cached.headers['cache-control'], /s-maxage=5/);
});

test('result share cards use the blue brand gradient and include the logo', async () => {
  const preview = await requestBuffer('/api/result-card/sample-result.png?title=November%202026%20Board%20Exam%20Results&category=Speech-Language%20Pathology&date=2026-12-02');
  assert.equal(preview.status, 200);
  assert.match(preview.headers['content-type'], /image\/png/);

  const { data, info } = await require('sharp')(preview.data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 1200);
  assert.equal(info.height, 630);
  const pixelAt = (x, y) => [...data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 4)];
  assert.ok(pixelAt(10, 10)[2] > pixelAt(10, 620)[2], 'background should transition from brighter blue to darker blue');
  assert.ok(pixelAt(90, 75).slice(0, 3).every((channel) => channel > 230), 'logo document mark should be visible');
});

test('PRC announcement details refresh and use a short edge cache', async () => {
  const response = await request('/api/announcement-links?version=2&url=https%3A%2F%2Fwww.prc.gov.ph%2Farticle%2Ffixture-exam-results');
  assert.equal(response.status, 200);
  assert.equal(response.data.cached, false);
  assert.ok(response.data.resources.length > 0);
  assert.equal(response.data.details.source, 'prc');
  assert.equal(response.data.details.version, 2);
  assert.equal(response.data.details.summary, 'The Professional Regulation Commission (PRC) announces that 36 out of 42 passed the Metallurgical Engineers Computer-Based Licensure Examination administered by the Board of Metallurgical Engineering in N. C. R., Cagayan de Oro, Cebu and Lucena this October 2026.');
  assert.equal(response.data.details.facts[0], 'Members of the Board of Metallurgical Engineering who administered the licensure examination were Engr. Ralph A. Ante, Chairman; Engr. Juancho Pablo S. Calvez and Engr. Ludwig John H. Pascual, Members.');
  assert.match(response.headers['cache-control'], /s-maxage=300/);
  assert.match(response.headers['cdn-cache-control'], /max-age=300/);
  assert.match(response.headers['vercel-cdn-cache-control'], /max-age=300/);
});

test('verified announcements without separate files remain cached and serve their details', async () => {
  const articleUrl = 'https://www.prc.gov.ph/article/fixture-result-with-no-files';
  const cacheKey = `boardexamtracker:announcement-links:v1:${Buffer.from(articleUrl).toString('base64url')}`;
  values.set(cacheKey, JSON.stringify({
    resources: [],
    details: { summary: 'The PRC announcement confirms the result.', facts: [], source: 'prc', version: 2 },
    linksVersion: 2,
    fetchedAt: Date.now(),
  }));
  const response = await request(`/api/announcement-links?version=3&url=${encodeURIComponent(articleUrl)}`);
  assert.equal(response.status, 200);
  assert.equal(response.data.cached, true);
  assert.deepEqual(response.data.resources, []);
  assert.match(response.data.details.summary, /confirms the result/);
});

test('bundled older result files are served immediately without fetching PRC', async () => {
  failPrcFetch = true;
  try {
    const articleUrl = 'https://www.prc.gov.ph/article/may-2026-radiologic-technologists-special-professional-licensure-examination-results';
    const response = await request(`/api/announcement-links?version=3&url=${encodeURIComponent(articleUrl)}`);
    assert.equal(response.status, 200);
    assert.equal(response.data.cached, true);
    assert.equal(response.data.resources.length, 2);
    assert.match(response.data.resources[0].url, /drive\.google\.com\/file\/d\//);
    assert.match(response.data.details.summary, /none passed out of 2 examinees/);
  } finally {
    failPrcFetch = false;
  }
});

test('refreshes older cached file lists and publishes every linked result document', async () => {
  const articleUrl = 'https://www.prc.gov.ph/article/fixture-result-with-old-file-index';
  const cacheKey = `boardexamtracker:announcement-links:v1:${Buffer.from(articleUrl).toString('base64url')}`;
  values.set(cacheKey, JSON.stringify({
    resources: [{ label: 'Old result file', url: 'https://drive.google.com/file/d/old-result/view' }],
    details: { summary: 'Previously verified result.', facts: [], source: 'prc', version: 2 },
    linksVersion: 1,
    fetchedAt: Date.now(),
  }));

  const response = await request(`/api/announcement-links?version=3&url=${encodeURIComponent(articleUrl)}`);

  assert.equal(response.status, 200);
  assert.equal(response.data.cached, false);
  assert.deepEqual(response.data.resources.map(({ url }) => url), [
    'https://drive.google.com/file/d/example/view',
    'https://drive.google.com/file/d/example-schools/view',
    'https://www.prc.gov.ph/sites/default/files/metallurgical-results.pdf',
  ]);
  assert.equal(JSON.parse(values.get(cacheKey)).linksVersion, 2);
});

test('refreshes verified file links when cached PRC details are missing', async () => {
  const articleUrl = 'https://www.prc.gov.ph/article/fixture-result-with-missing-details';
  const cacheKey = `boardexamtracker:announcement-links:v1:${Buffer.from(articleUrl).toString('base64url')}`;
  values.set(cacheKey, JSON.stringify({
    resources: [{ label: 'Previously verified official result', url: 'https://drive.google.com/file/d/cached-result/view' }],
    details: null,
    linksVersion: 2,
    fetchedAt: Date.now(),
  }));

  const response = await request(`/api/announcement-links?version=3&url=${encodeURIComponent(articleUrl)}`);

  assert.equal(response.status, 200);
  assert.equal(response.data.cached, false);
  assert.match(response.data.details.summary, /36 out of 42 passed/);
  assert.deepEqual(response.data.resources.map(({ url }) => url), [
    'https://drive.google.com/file/d/example/view',
    'https://drive.google.com/file/d/example-schools/view',
    'https://www.prc.gov.ph/sites/default/files/metallurgical-results.pdf',
  ]);
  assert.equal(JSON.parse(values.get(cacheKey)).details.source, 'prc');
});

test('announcement backfill rotates through the complete saved results archive', async () => {
  const unauthorized = await request('/api/cron/announcement-link-backfill', {
    method: 'POST',
    headers: { authorization: 'Bearer wrong-secret' },
    body: {},
  });
  assert.equal(unauthorized.status, 401);

  values.delete('boardexamtracker:results-check-lock');
  const invoke = () => request('/api/cron/announcement-link-backfill', {
    method: 'POST',
    headers: { authorization: 'Bearer test-cron-secret' },
    body: {},
  });
  const first = await invoke();
  assert.equal(first.status, 200);
  assert.ok(first.data.urls.length <= 6);
  assert.ok(first.data.scanned > 0);
  assert.ok(first.data.urls.every((url) => /^https:\/\/www\.prc\.gov\.ph\/(?:article|node)\//.test(url)));

  const second = await invoke();
  assert.equal(second.status, 200);
  assert.ok(second.data.urls.length <= 6);
  assert.ok(second.data.scanned > 0);
  assert.equal(second.data.urls.some((url) => first.data.urls.includes(url)), false);
});

test('authenticated archive backfills can cache details without the result-check lock', async () => {
  const articleUrl = 'https://www.prc.gov.ph/article/archive-result-backfill';
  const response = await request('/api/cron/cache-announcement-links', {
    method: 'POST',
    headers: { authorization: 'Bearer test-cron-secret' },
    body: {
      backfill: true,
      announcements: [{
        url: articleUrl,
        resources: [{ label: 'Official Result', url: 'https://drive.google.com/file/d/archive-result/view' }],
        linksVersion: 2,
        details: { summary: 'Official backfilled result details.', facts: ['A source-verified fact.'], source: 'prc', version: 2 },
      }],
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.data.saved, 1);
  const cacheKey = `boardexamtracker:announcement-links:v1:${Buffer.from(articleUrl).toString('base64url')}`;
  assert.equal(JSON.parse(values.get(cacheKey)).details.summary, 'Official backfilled result details.');
});

test('verified Metallurgical Engineers fallback details remain visible during a PRC outage', async () => {
  failPrcFetch = true;
  try {
    const articleUrl = 'https://www.prc.gov.ph/article/october-2026-metallurgical-engineers-computer-based-licensure-examination-results-released';
    const cacheKey = `boardexamtracker:announcement-links:v1:${Buffer.from(articleUrl).toString('base64url')}`;
    values.set(cacheKey, JSON.stringify({
      resources: [{ label: 'Cached official result', url: 'https://drive.google.com/file/d/example/view' }],
      details: { summary: '', facts: [] },
      fetchedAt: Date.now(),
    }));
    const response = await request(`/api/announcement-links?version=3&url=${encodeURIComponent(articleUrl)}`);
    assert.equal(response.status, 200);
    assert.equal(response.data.cached, true);
    assert.equal(response.data.details.source, 'prc');
    assert.equal(response.data.details.version, 2);
    assert.match(response.data.details.summary, /36 of 42 passed/);
    assert.match(response.data.details.facts[1], /Board of Metallurgical Engineering/);
    assert.equal(response.data.resources[0].label, 'Cached official result');
  } finally {
    failPrcFetch = false;
  }
});

test('verified Electrical Engineers fallback details remain visible with cached files during a PRC outage', async () => {
  failPrcFetch = true;
  try {
    const articleUrl = 'https://www.prc.gov.ph/article/september-2026-registered-electrical-engineers-and-registered-master-electricians-licensure';
    const cacheKey = `boardexamtracker:announcement-links:v1:${Buffer.from(articleUrl).toString('base64url')}`;
    values.set(cacheKey, JSON.stringify({
      resources: [{ label: 'Cached official result', url: 'https://drive.google.com/file/d/example/view' }],
      details: null,
      linksVersion: 2,
      fetchedAt: Date.now(),
    }));
    const response = await request(`/api/announcement-links?version=3&url=${encodeURIComponent(articleUrl)}`);
    assert.equal(response.status, 200);
    assert.equal(response.data.cached, true);
    assert.equal(response.data.details.source, 'prc');
    assert.equal(response.data.details.version, 2);
    assert.match(response.data.details.summary, /1,676 out of 3,399 passed/);
    assert.match(response.data.details.facts[0], /Board of Electrical Engineering/);
    assert.equal(response.data.resources[0].label, 'Cached official result');
  } finally {
    failPrcFetch = false;
  }
});

test('serves bundled files and verified details when the PRC source cannot be reached', async () => {
  failPrcFetch = true;
  try {
    const response = await request('/api/announcement-links?version=2&url=https%3A%2F%2Fwww.prc.gov.ph%2Farticle%2Foctober-2026-mining-engineers-computer-based-licensure-examination-results-released-one-1');
    assert.equal(response.status, 200);
    assert.equal(response.data.cached, true);
    assert.equal(response.data.details.source, 'prc');
    assert.equal(response.data.details.version, 2);
    assert.match(response.data.details.summary, /242 out of 279 passed/);
    assert.ok(response.data.resources.length > 0);
  } finally {
    failPrcFetch = false;
  }
});

test('new verified results persist and appear through the existing public results API once', async () => {
  const [result] = extractResults(chemistsListingFixture);
  assert.ok(result, 'the existing PRC parser recognizes the official Chemists announcement');
  assert.equal(result.date, '2026-10-19');
  assert.equal(result.url, 'https://www.prc.gov.ph/article/october-2026-chemists-computer-based-licensure-examination-and-chemical-technicians');
  const post = () => request('/api/cron/check-results', {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    body: { results: [result], pages: 2 },
  });

  const first = await post();
  assert.equal(first.status, 200);
  assert.equal(first.data.newResults, 1);
  const stored = [...values.entries()].find(([key]) => key.startsWith('boardexamtracker:announcement:v1:'));
  assert.ok(stored, 'announcement record is present in Redis');
  assert.equal(JSON.parse(stored[1]).publicationStatus, 'published');

  const visible = await request('/api/results');
  assert.equal(visible.status, 200);
  assert.ok(visible.data.results.some((item) => item.url === result.url));

  const second = await post();
  assert.equal(second.status, 200);
  assert.equal(second.data.newResults, 0);
  assert.equal([...values.keys()].filter((key) => key.startsWith('boardexamtracker:announcement:v1:')).length, 1);
});

test('an invalid or failed check leaves the already published result visible', async () => {
  const knownBefore = values.get('boardexamtracker:known-results');
  const failed = await request('/api/cron/check-results', {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    body: { results: [], pages: 0 },
  });
  assert.equal(failed.status, 502);
  assert.match(failed.data.detail, /No validated, dated result announcements/);
  assert.equal(values.get('boardexamtracker:known-results'), knownBefore, 'a failed result fetch does not change the notification baseline');
  const visible = await request('/api/results');
  assert.ok(visible.data.results.some((item) => item.url.endsWith('/october-2026-chemists-computer-based-licensure-examination-and-chemical-technicians')));
});

test('a bundled fallback snapshot is displayed without creating new-result alerts', async () => {
  const [parsed] = extractResults(chemistsListingFixture);
  const result = { ...parsed, url: 'https://www.prc.gov.ph/article/october-2026-chemists-fallback-snapshot-result' };
  const fallback = await request('/api/cron/check-results', {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    body: { results: [result], fallback: true, pages: 0 },
  });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.data.fallback, true);
  assert.equal(fallback.data.newResults, 0);
  const record = [...values.entries()]
    .filter(([key]) => key.startsWith('boardexamtracker:announcement:v1:'))
    .map(([, value]) => JSON.parse(value))
    .find((item) => item.canonicalUrl === result.url);
  assert.equal(record.notificationStatus, 'not-required');
  assert.ok(JSON.parse(values.get('boardexamtracker:known-results')).includes(result.url));
  const status = JSON.parse(values.get('boardexamtracker:results-check-status:v1'));
  assert.equal(status.state, 'error');
  assert.match(status.lastError, /fallback snapshot/);
});
