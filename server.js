// ════════════════════════════════════════════════════════════════════════════
// Joveo Supply Gap Agent — Server
// ────────────────────────────────────────────────────────────────────────────
// Zero external npm dependencies. Uses Node built-ins only.
// All secrets come from environment variables (.env / Render env vars).
// ════════════════════════════════════════════════════════════════════════════

const http    = require('http');
const https   = require('https');
const fs      = require('fs');
const path    = require('path');
const crypto  = require('crypto');
const urlMod  = require('url');

// ── CONFIG ──────────────────────────────────────────────────────────────────
const PORT             = process.env.PORT || 3000;
const DATA_FILE        = path.join(__dirname, 'data.json');
const INTEL_FILE       = path.join(__dirname, 'intel.json');
const TOKENS_FILE      = path.join(__dirname, 'tokens.json');
const CONTRACT_PATH    = path.join(__dirname, 'assets', 'contract.pdf');
const CONTRACT_NAME    = 'Joveo_Click_Purchase_Agreement_2026.pdf';

// Sender identity
const SEND_AS_EMAIL    = process.env.SEND_AS_EMAIL    || 'ishaa@joveo.com';        // group email used as From
const SEND_AS_NAME     = process.env.SEND_AS_NAME     || 'Isha Singh';
const REPLY_TO_EMAIL   = process.env.REPLY_TO_EMAIL   || 'isha.singh@joveo.com';   // personal, shown in signature / reply-to

// AI providers
const GROQ_API_KEY     = process.env.GROQ_API_KEY     || '';
const NVIDIA_API_KEY   = process.env.NVIDIA_API_KEY   || '';

// Google OAuth
const GOOGLE_CLIENT_ID     = process.env.GOOGLE_CLIENT_ID     || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
// Redirect URI. On Render set APP_URL=https://your-app.onrender.com
const APP_URL              = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const GOOGLE_REDIRECT_URI  = APP_URL + '/oauth2callback';
const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/userinfo.email'
].join(' ');

// AI providers
const PROVIDERS = {
  groq: {
    hostname: 'api.groq.com',
    path:     '/openai/v1/chat/completions',
    model:    'llama-3.3-70b-versatile',
    auth:     () => 'Bearer ' + GROQ_API_KEY
  },
  nvidia: {
    hostname: 'integrate.api.nvidia.com',
    path:     '/v1/chat/completions',
    model:    'meta/llama-3.3-70b-instruct',
    auth:     () => 'Bearer ' + NVIDIA_API_KEY
  }
};

// ── JSON FILE HELPERS ───────────────────────────────────────────────────────
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function writeJson(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); }
  catch (e) { console.error('Write error', file, e.message); }
}

const readData   = () => readJson(DATA_FILE,   { team: [], gaps: [] });
const writeData  = (d) => writeJson(DATA_FILE,  d);
const readIntel  = () => readJson(INTEL_FILE,  { successfulSubjectLines: [], bestSendTimes: {}, publisherTypeInsights: {}, responsePatterns: [] });
const writeIntel = (d) => writeJson(INTEL_FILE, d);
const readTokens = () => readJson(TOKENS_FILE, null);
const writeTokens= (d) => writeJson(TOKENS_FILE, d);

// ── HTTP HELPERS ────────────────────────────────────────────────────────────
function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); } });
    req.on('error', reject);
  });
}
function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}
function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}
function httpsRequest(options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve({ statusCode: res.statusCode, body: data, headers: res.headers }));
    });
    req.setTimeout(35000, () => { req.destroy(); reject(new Error('request timeout')); });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// ── AI CALLS (Groq → NVIDIA fallback) ───────────────────────────────────────
async function callProvider(name, messages, maxTokens) {
  const p = PROVIDERS[name];
  const key = name === 'groq' ? GROQ_API_KEY : NVIDIA_API_KEY;
  if (!key) throw new Error(`${name} API key not set`);
  const body = JSON.stringify({ model: p.model, max_tokens: maxTokens, messages, temperature: 0.7 });
  const r = await httpsRequest({
    hostname: p.hostname, path: p.path, method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': p.auth(), 'Content-Length': Buffer.byteLength(body) }
  }, body);
  if (r.statusCode !== 200) throw new Error(`${name} HTTP ${r.statusCode}: ${r.body.slice(0, 300)}`);
  const j = JSON.parse(r.body);
  return { text: j.choices?.[0]?.message?.content || '', provider: name };
}
async function callAI(messages, maxTokens = 2000) {
  try {
    console.log('→ Groq...');
    const r = await callProvider('groq', messages, maxTokens);
    console.log('← Groq OK'); return r;
  } catch (e1) {
    console.warn('Groq failed:', e1.message.slice(0, 80), '→ NVIDIA fallback');
    try {
      const r = await callProvider('nvidia', messages, maxTokens);
      console.log('← NVIDIA OK (fallback)'); return r;
    } catch (e2) {
      throw new Error(`Groq: ${e1.message.slice(0,100)} | NVIDIA: ${e2.message.slice(0,100)}`);
    }
  }
}

// ── EMAIL DISCOVERY ─────────────────────────────────────────────────────────
function fetchPage(targetUrl, ms = 8000) {
  return new Promise(resolve => {
    try {
      const parsed = new URL(targetUrl);
      const lib = parsed.protocol === 'https:' ? https : http;
      const opts = {
        hostname: parsed.hostname,
        path: (parsed.pathname || '/') + (parsed.search || ''),
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Joveo-Partnerships/1.0)', 'Accept': 'text/html' }
      };
      const r = lib.request(opts, resp => {
        if ([301,302,303,307,308].includes(resp.statusCode) && resp.headers.location) {
          const next = resp.headers.location.startsWith('http') ? resp.headers.location : parsed.origin + resp.headers.location;
          fetchPage(next, ms).then(resolve).catch(() => resolve(''));
          return;
        }
        let data = '';
        resp.on('data', c => { data += c; if (data.length > 150000) r.destroy(); });
        resp.on('end', () => resolve(data));
      });
      r.setTimeout(ms, () => { r.destroy(); resolve(''); });
      r.on('error', () => resolve(''));
      r.end();
    } catch { resolve(''); }
  });
}
function extractEmails(html) {
  const re = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
  const all = [...new Set(html.match(re) || [])];
  const noise = ['example.com','sentry.io','wixpress.com','cloudflare.com','google.com','facebook.com','w3.org','schema.org','jquery.com','gravatar.com','godaddy.com'];
  return all.filter(e => !noise.some(n => e.toLowerCase().includes(n)));
}
function rankEmails(emails) {
  const top = ['partner','partnership','advertis','media','sales','business','bd','commercial','publisher'];
  const ok  = ['contact','info','hello','team','support','general'];
  return emails.sort((a, b) => {
    const al = a.toLowerCase(), bl = b.toLowerCase();
    const as = top.some(k => al.includes(k)) ? 0 : ok.some(k => al.includes(k)) ? 1 : 2;
    const bs = top.some(k => bl.includes(k)) ? 0 : ok.some(k => bl.includes(k)) ? 1 : 2;
    return as - bs;
  });
}
async function discoverEmails(pubUrl) {
  if (!pubUrl) return [];
  const base = new URL(pubUrl.startsWith('http') ? pubUrl : 'https://' + pubUrl).origin;
  const pages = ['/advertise','/advertisers','/partnerships','/partners','/contact','/contact-us','/media-kit','/about','/about-us',''];
  const found = new Set();
  for (const p of pages.slice(0, 6)) {
    try {
      const html = await fetchPage(base + p, 6000);
      extractEmails(html).forEach(e => found.add(e));
      if (found.size >= 10) break;
    } catch {}
  }
  return rankEmails([...found]).slice(0, 8);
}

// ── PUBLISHER CLASSIFICATION ────────────────────────────────────────────────
function classifyPublisher(pub) {
  const model = (pub.model || '').toLowerCase();
  if (model === 'posting' || model === 'subscription') return 'posting';
  if (model === 'cpc' || model === 'cpa') return 'programmatic';
  const text = ((pub.name || '') + ' ' + (pub.why || '')).toLowerCase();
  const postingKw = ['post a job','job posting','per post','monthly plan','subscription','pricing page','contact us for pricing','request quote','get a quote','listed price'];
  if (postingKw.some(k => text.includes(k))) return 'posting';
  return 'programmatic';
}

// ── FOLLOW-UP SCHEDULER ─────────────────────────────────────────────────────
function checkFollowUps() {
  const data = readData();
  const week = 7 * 24 * 60 * 60 * 1000;
  let changed = false;
  (data.gaps || []).forEach(g => {
    if (g.stage === 'Email Sent' && g.lastEmailedAt && !g.followUpDue) {
      if (Date.now() - new Date(g.lastEmailedAt).getTime() >= week) {
        g.followUpDue = true; changed = true;
        console.log('Follow-up due:', g.name);
      }
    }
    if (g.followUpDue && g.stage !== 'Email Sent') { g.followUpDue = false; changed = true; }
  });
  if (changed) writeData(data);
}
setInterval(checkFollowUps, 60 * 60 * 1000);

// ════════════════════════════════════════════════════════════════════════════
// GMAIL OAUTH 2.0 (Authorization Code Flow with refresh tokens)
// ════════════════════════════════════════════════════════════════════════════

function buildGoogleAuthUrl() {
  const params = new URLSearchParams({
    client_id:     GOOGLE_CLIENT_ID,
    redirect_uri:  GOOGLE_REDIRECT_URI,
    response_type: 'code',
    scope:         GMAIL_SCOPES,
    access_type:   'offline',
    prompt:        'consent',     // force refresh_token on every auth
    login_hint:    REPLY_TO_EMAIL // hint the personal email that has ishaa@joveo.com as send-as
  });
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString();
}

async function exchangeCodeForTokens(code) {
  const body = new URLSearchParams({
    code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
    redirect_uri: GOOGLE_REDIRECT_URI, grant_type: 'authorization_code'
  }).toString();
  const r = await httpsRequest({
    hostname: 'oauth2.googleapis.com', path: '/token', method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }
  }, body);
  if (r.statusCode !== 200) throw new Error('token exchange failed: ' + r.body);
  return JSON.parse(r.body);
}

async function refreshAccessToken(refreshToken) {
  const body = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
    refresh_token: refreshToken, grant_type: 'refresh_token'
  }).toString();
  const r = await httpsRequest({
    hostname: 'oauth2.googleapis.com', path: '/token', method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }
  }, body);
  if (r.statusCode !== 200) throw new Error('token refresh failed: ' + r.body);
  return JSON.parse(r.body);
}

async function getUserEmail(accessToken) {
  const r = await httpsRequest({
    hostname: 'www.googleapis.com', path: '/oauth2/v2/userinfo', method: 'GET',
    headers: { 'Authorization': 'Bearer ' + accessToken }
  });
  if (r.statusCode !== 200) throw new Error('userinfo failed: ' + r.body);
  return JSON.parse(r.body).email;
}

// Return a currently-valid access token, refreshing if needed
async function getValidAccessToken() {
  const t = readTokens();
  if (!t || !t.refresh_token) throw new Error('Gmail not connected. Visit /auth/google to connect.');
  if (t.access_token && t.expiry_ts && Date.now() < t.expiry_ts - 60_000) {
    return t.access_token;
  }
  const refreshed = await refreshAccessToken(t.refresh_token);
  const updated = {
    ...t,
    access_token: refreshed.access_token,
    expiry_ts:    Date.now() + (refreshed.expires_in || 3600) * 1000
  };
  writeTokens(updated);
  return updated.access_token;
}

// ── BUILD MIME MESSAGE ──────────────────────────────────────────────────────
// Returns base64url of full RFC 5322 message with optional PDF attachment.
function buildMimeMessage({ toEmail, subject, textBody, htmlBody, attachContract }) {
  const boundaryMixed = 'MX' + crypto.randomBytes(12).toString('hex');
  const boundaryAlt   = 'AT' + crypto.randomBytes(12).toString('hex');
  const fromHeader    = `"${SEND_AS_NAME}" <${SEND_AS_EMAIL}>`;

  // ── Alternative part (plain + html) ──
  const altPart =
    `Content-Type: multipart/alternative; boundary="${boundaryAlt}"\r\n\r\n` +
    `--${boundaryAlt}\r\n` +
    `Content-Type: text/plain; charset="UTF-8"\r\n` +
    `Content-Transfer-Encoding: 7bit\r\n\r\n` +
    textBody + `\r\n\r\n` +
    `--${boundaryAlt}\r\n` +
    `Content-Type: text/html; charset="UTF-8"\r\n` +
    `Content-Transfer-Encoding: 7bit\r\n\r\n` +
    htmlBody + `\r\n\r\n` +
    `--${boundaryAlt}--\r\n`;

  const headers = [
    `From: ${fromHeader}`,
    `To: ${toEmail}`,
    `Reply-To: ${REPLY_TO_EMAIL}`,
    `Subject: ${encodeSubjectIfNeeded(subject)}`,
    `MIME-Version: 1.0`
  ];

  let body;
  if (attachContract && fs.existsSync(CONTRACT_PATH)) {
    const pdfB64 = fs.readFileSync(CONTRACT_PATH).toString('base64');
    const pdfChunked = pdfB64.match(/.{1,76}/g).join('\r\n');
    body =
      `Content-Type: multipart/mixed; boundary="${boundaryMixed}"\r\n\r\n` +
      `--${boundaryMixed}\r\n` +
      altPart +
      `--${boundaryMixed}\r\n` +
      `Content-Type: application/pdf; name="${CONTRACT_NAME}"\r\n` +
      `Content-Description: ${CONTRACT_NAME}\r\n` +
      `Content-Disposition: attachment; filename="${CONTRACT_NAME}"\r\n` +
      `Content-Transfer-Encoding: base64\r\n\r\n` +
      pdfChunked + `\r\n\r\n` +
      `--${boundaryMixed}--\r\n`;
  } else {
    body = altPart;
  }

  const raw = headers.join('\r\n') + '\r\n' + body;
  return Buffer.from(raw, 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeSubjectIfNeeded(subj) {
  // If non-ASCII present, encode per RFC 2047
  if (/^[\x00-\x7F]*$/.test(subj)) return subj;
  return '=?UTF-8?B?' + Buffer.from(subj, 'utf8').toString('base64') + '?=';
}

async function sendGmail({ toEmail, subject, textBody, htmlBody, attachContract }) {
  const accessToken = await getValidAccessToken();
  const raw = buildMimeMessage({ toEmail, subject, textBody, htmlBody, attachContract });
  const bodyJson = JSON.stringify({ raw });
  const r = await httpsRequest({
    hostname: 'gmail.googleapis.com', path: '/gmail/v1/users/me/messages/send', method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + accessToken,
      'Content-Type':  'application/json',
      'Content-Length': Buffer.byteLength(bodyJson)
    }
  }, bodyJson);
  if (r.statusCode !== 200) throw new Error('gmail send failed: ' + r.statusCode + ' ' + r.body.slice(0, 400));
  return JSON.parse(r.body);
}

// ════════════════════════════════════════════════════════════════════════════
// HTTP SERVER
// ════════════════════════════════════════════════════════════════════════════
http.createServer(async (req, res) => {
  setCORS(res);
  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }
  const pathname = urlMod.parse(req.url).pathname;
  const query    = urlMod.parse(req.url, true).query;

  try {
    // ── AI status ─────────────────────────────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/status') {
      let groqOk = false, nvidiaOk = false;
      if (GROQ_API_KEY) { try { await callProvider('groq', [{ role: 'user', content: 'hi' }], 10); groqOk = true; } catch {} }
      if (!groqOk && NVIDIA_API_KEY) { try { await callProvider('nvidia', [{ role: 'user', content: 'hi' }], 10); nvidiaOk = true; } catch {} }
      const ok = groqOk || nvidiaOk;
      return json(res, 200, {
        ok, groqOk, nvidiaOk,
        activeProvider: groqOk ? 'groq' : nvidiaOk ? 'nvidia' : 'none',
        message: ok ? `AI ready via ${groqOk ? 'Groq' : 'NVIDIA'}` : 'AI unavailable — set GROQ_API_KEY or NVIDIA_API_KEY'
      });
    }

    // ── Data CRUD ─────────────────────────────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/data') {
      return json(res, 200, readData());
    }
    if (req.method === 'POST' && pathname === '/api/data') {
      const body = await parseBody(req);
      writeData({ ...readData(), ...body });
      return json(res, 200, { ok: true });
    }

    // ── Intel ─────────────────────────────────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/intel') {
      return json(res, 200, readIntel());
    }
    if (req.method === 'POST' && pathname === '/api/intel') {
      const body = await parseBody(req);
      const intel = readIntel();
      if (body.outcome) {
        const isSuccess = body.outcome === 'replied' || body.outcome === 'meeting';
        if (body.subjectLine && isSuccess) intel.successfulSubjectLines = [...intel.successfulSubjectLines, body.subjectLine].slice(-50);
        if (body.publisherType) {
          if (!intel.publisherTypeInsights[body.publisherType]) intel.publisherTypeInsights[body.publisherType] = { replied: 0, total: 0 };
          if (isSuccess) intel.publisherTypeInsights[body.publisherType].replied++;
          intel.publisherTypeInsights[body.publisherType].total++;
        }
        if (body.sentHour !== undefined) {
          const h = String(body.sentHour);
          if (!intel.bestSendTimes[h]) intel.bestSendTimes[h] = { success: 0, total: 0 };
          if (isSuccess) intel.bestSendTimes[h].success++;
          intel.bestSendTimes[h].total++;
        }
        if (isSuccess) intel.responsePatterns = [...intel.responsePatterns, { ...body, ts: new Date().toISOString() }].slice(-200);
        writeIntel(intel);
      }
      return json(res, 200, { ok: true });
    }

    // ── Email discovery ───────────────────────────────────────────────────
    if (req.method === 'POST' && pathname === '/api/discover-emails') {
      const body = await parseBody(req);
      if (!body.publisherUrl) return json(res, 400, { error: 'publisherUrl required' });
      try {
        const emails = await discoverEmails(body.publisherUrl);
        if (body.publisherId && emails.length > 0) {
          const data = readData();
          const gap = (data.gaps || []).find(g => g.id === body.publisherId);
          if (gap) { if (!gap.contactEmail) gap.contactEmail = emails[0]; gap.allDiscoveredEmails = emails; writeData(data); }
        }
        return json(res, 200, { ok: true, emails });
      } catch (e) {
        return json(res, 200, { ok: false, emails: [], error: e.message });
      }
    }

    // ── Follow-ups ────────────────────────────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/followups') {
      checkFollowUps();
      const data = readData();
      const due = (data.gaps || []).filter(g => g.followUpDue === true);
      return json(res, 200, { due, count: due.length });
    }

    // ── Classify ──────────────────────────────────────────────────────────
    if (req.method === 'POST' && pathname === '/api/classify') {
      const body = await parseBody(req);
      return json(res, 200, { type: classifyPublisher(body) });
    }

    // ── AI proxy ──────────────────────────────────────────────────────────
    if (req.method === 'POST' && pathname === '/api/claude') {
      const parsed = await parseBody(req);
      const messages = parsed.messages || [];
      const maxTokens = Math.min(parsed.max_tokens || 2000, 4096);
      const result = await callAI(messages, maxTokens);
      return json(res, 200, { content: [{ type: 'text', text: result.text }], provider: result.provider });
    }

    // ══════════════════════════════════════════════════════════════════════
    // GMAIL OAUTH ENDPOINTS
    // ══════════════════════════════════════════════════════════════════════
    if (req.method === 'GET' && pathname === '/auth/google') {
      if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        return res.end('<h2>Google OAuth not configured</h2><p>Set <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> env vars.</p>');
      }
      res.writeHead(302, { Location: buildGoogleAuthUrl() });
      return res.end();
    }

    if (req.method === 'GET' && pathname === '/oauth2callback') {
      if (query.error) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        return res.end('<h2>OAuth error</h2><pre>' + query.error + '</pre>');
      }
      if (!query.code) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        return res.end('<h2>Missing authorization code</h2>');
      }
      try {
        const tk = await exchangeCodeForTokens(query.code);
        const email = await getUserEmail(tk.access_token).catch(() => 'unknown');
        const stored = {
          access_token:  tk.access_token,
          refresh_token: tk.refresh_token,               // only present on first consent (prompt=consent ensures it)
          expiry_ts:     Date.now() + (tk.expires_in || 3600) * 1000,
          scope:         tk.scope,
          auth_email:    email,                          // the account that authenticated (e.g. isha.singh@joveo.com)
          send_as_email: SEND_AS_EMAIL,                  // the group address we send as (ishaa@joveo.com)
          connected_at:  new Date().toISOString()
        };
        // If Google didn't return refresh_token (returning user without consent), preserve the previous one
        if (!stored.refresh_token) {
          const prev = readTokens();
          if (prev && prev.refresh_token) stored.refresh_token = prev.refresh_token;
        }
        writeTokens(stored);
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end(`
          <!doctype html><html><head><title>Connected</title>
          <style>body{background:#04070f;color:#e8edf5;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
          .c{background:#0c1425;border:1px solid #1a2d4d;border-radius:10px;padding:40px;text-align:center;max-width:480px}
          h1{color:#10b981;margin:0 0 12px;font-size:22px}
          p{color:#8892a4;line-height:1.6;font-size:13px}
          code{background:#131f38;padding:2px 8px;border-radius:4px;color:#3b82f6}
          a{color:#3b82f6;text-decoration:none}</style></head><body>
          <div class="c">
          <h1>✓ Gmail Connected</h1>
          <p>Authenticated as <code>${email}</code><br>
          Will send email <em>as</em> <code>${SEND_AS_EMAIL}</code><br>
          (make sure <code>${SEND_AS_EMAIL}</code> is configured as a <strong>send-as alias</strong> in <code>${email}</code>'s Gmail settings)</p>
          <p><a href="/">← Back to Supply Gap Agent</a></p>
          <script>setTimeout(()=>{window.location="/";},2500);</script>
          </div></body></html>`);
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        return res.end('<h2>OAuth callback error</h2><pre>' + e.message + '</pre>');
      }
    }

    // Is Gmail connected? Returns { connected, authEmail, sendAsEmail, replyTo, expiresIn }
    if (req.method === 'GET' && pathname === '/api/gmail/status') {
      const t = readTokens();
      if (!t || !t.refresh_token) {
        return json(res, 200, {
          connected: false,
          configured: !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET),
          sendAsEmail: SEND_AS_EMAIL, sendAsName: SEND_AS_NAME, replyTo: REPLY_TO_EMAIL
        });
      }
      return json(res, 200, {
        connected: true,
        configured: true,
        authEmail:   t.auth_email,
        sendAsEmail: t.send_as_email || SEND_AS_EMAIL,
        sendAsName:  SEND_AS_NAME,
        replyTo:     REPLY_TO_EMAIL,
        connectedAt: t.connected_at,
        expiresIn:   Math.max(0, Math.floor((t.expiry_ts - Date.now()) / 1000))
      });
    }

    // Disconnect
    if (req.method === 'POST' && pathname === '/api/gmail/disconnect') {
      try { if (fs.existsSync(TOKENS_FILE)) fs.unlinkSync(TOKENS_FILE); } catch {}
      return json(res, 200, { ok: true });
    }

    // Send Gmail
    if (req.method === 'POST' && pathname === '/api/gmail/send') {
      const body = await parseBody(req);
      if (!body.to || !body.subject || !body.textBody) {
        return json(res, 400, { error: 'to, subject, textBody required' });
      }
      // Default: HTML body = text with linebreaks converted (unless caller provides richer html)
      const htmlBody = body.htmlBody || textToHtml(body.textBody);
      try {
        const result = await sendGmail({
          toEmail:        body.to,
          subject:        body.subject,
          textBody:       body.textBody,
          htmlBody,
          attachContract: !!body.attachContract
        });
        return json(res, 200, { ok: true, id: result.id, threadId: result.threadId });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    }

    // ── Static: network.js ─────────────────────────────────────────────────
    if (pathname === '/network.js') {
      fs.readFile(path.join(__dirname, 'network.js'), (err, d) => {
        if (err) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(d);
      });
      return;
    }

    // ── Catch-all: index.html ─────────────────────────────────────────────
    fs.readFile(path.join(__dirname, 'index.html'), (err, d) => {
      if (err) { res.writeHead(500); return res.end('error loading app'); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(d);
    });

  } catch (e) {
    console.error('Unhandled error:', e);
    json(res, 500, { error: e.message });
  }
}).listen(PORT, () => {
  console.log(`\n┌─────────────────────────────────────────────┐`);
  console.log(`│  Joveo Supply Gap Agent — port ${PORT}              │`);
  console.log(`└─────────────────────────────────────────────┘`);
  console.log(`  App URL:       ${APP_URL}`);
  console.log(`  Redirect URI:  ${GOOGLE_REDIRECT_URI}`);
  console.log(`  Send as:       "${SEND_AS_NAME}" <${SEND_AS_EMAIL}>`);
  console.log(`  Reply-to:      ${REPLY_TO_EMAIL}`);
  console.log(`  Contract PDF:  ${fs.existsSync(CONTRACT_PATH) ? '✓ found' : '✗ MISSING at ' + CONTRACT_PATH}`);
  console.log(`  Groq key:      ${GROQ_API_KEY ? '✓ set (' + GROQ_API_KEY.slice(0,8) + '...)' : '✗ not set'}`);
  console.log(`  NVIDIA key:    ${NVIDIA_API_KEY ? '✓ set (' + NVIDIA_API_KEY.slice(0,8) + '...)' : '✗ not set'}`);
  console.log(`  Google CID:    ${GOOGLE_CLIENT_ID ? '✓ set' : '✗ not set'}`);
  console.log(`  Google secret: ${GOOGLE_CLIENT_SECRET ? '✓ set' : '✗ not set'}`);
  const t = readTokens();
  console.log(`  Gmail:         ${t && t.refresh_token ? '✓ connected as ' + t.auth_email : '○ not connected (visit /auth/google)'}`);
  console.log('');
  checkFollowUps();
});

// ── Utility: plain text → simple HTML ───────────────────────────────────────
function textToHtml(text) {
  const esc = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  // convert URLs to links
  const linked = esc.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#2563eb;text-decoration:none">$1</a>');
  // convert newlines
  return `<div style="font-family:Arial,sans-serif;font-size:13px;color:#222;line-height:1.55;white-space:pre-wrap">${linked}</div>`;
}
