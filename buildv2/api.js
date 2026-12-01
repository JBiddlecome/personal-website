// /buildv2: a 26-week buying planner. The planning runs in the visitor's browser (web/planner.js + a solver
// compiled to WebAssembly); this file only gates the page behind a password and stores the current workbook.
// Everything except the login page and its stylesheet needs a session (signed cookie).
// The workbook is never in the repository: it lives in Postgres (DATABASE_URL) or, locally, in data/.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const { clientIp, createLoginGuard } = require('../lib/ratelimit');

// Read lazily: server.js loads .env files after requiring this module.
const password = () => process.env.BUILDV2_PASSWORD || process.env.BUILDV1_PASSWORD || ''; // round 1's password also opens round 2
const secret = () => process.env.BUILDV2_SECRET || crypto.createHash('sha256').update(`buildv2:${password()}`).digest('hex');
const COOKIE = 'buildv2_session';
const SESSION_DAYS = 30;
const WEB_DIR = path.join(__dirname, 'web');
const PUBLIC_FILES = new Set(['login.html', 'styles.css']);
const LOCAL_WORKBOOK = path.join(__dirname, '..', 'data', 'buildv2-workbook.xlsx');
const MAX_WORKBOOK_BYTES = 2e6;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.zip': 'application/zip',
};
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PRIVATE_HEADERS = { 'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...PRIVATE_HEADERS });
  res.end(JSON.stringify(payload));
}

// ── Sessions ──────────────────────────────────────────────────────────────────
function sign(expiresAt) {
  const payload = `buildv2|${expiresAt}`;
  const sig = crypto.createHmac('sha256', secret()).update(payload).digest('hex');
  return Buffer.from(`${payload}|${sig}`).toString('base64url');
}

function verify(token) {
  if (!token || !password()) return false;
  let decoded;
  try { decoded = Buffer.from(token, 'base64url').toString('utf8'); } catch (_) { return false; }
  const [scope, expiresAt, sig] = decoded.split('|');
  if (scope !== 'buildv2' || !expiresAt || !sig || Number(expiresAt) < Date.now()) return false;
  const expected = crypto.createHmac('sha256', secret()).update(`buildv2|${expiresAt}`).digest('hex');
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === name) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch (_) { return null; }
    }
  }
  return null;
}

const isAuthed = (req) => verify(readCookie(req, COOKIE));

// Brute-force brake: at most 5 failed logins per address, and 50 from all addresses together, per 30 minutes.
const guard = createLoginGuard({ perIp: 5, overall: 50, windowMs: 30 * 60 * 1000 });

function handleLogin(req, res, body) {
  const ip = clientIp(req);
  const expected = password();
  if (!expected) { sendJson(res, 503, { error: 'BUILDV2_PASSWORD is not configured.' }); return; }
  if (guard.blocked(ip)) { sendJson(res, 429, { error: 'Too many attempts. Try again later.' }); return; }
  const given = String((body && body.password) || '');
  const ok = crypto.timingSafeEqual(crypto.createHash('sha256').update(given).digest(), crypto.createHash('sha256').update(expected).digest());
  if (!ok) {
    guard.fail(ip);
    setTimeout(() => sendJson(res, 401, { error: 'Incorrect password.' }), 600);
    return;
  }
  const expiresAt = Date.now() + SESSION_DAYS * 864e5;
  const secure = (req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8', ...PRIVATE_HEADERS,
    'Set-Cookie': `${COOKIE}=${sign(expiresAt)}; Path=/buildv2; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`,
  });
  res.end('{"ok":true}');
}

// ── Workbook storage: one row in Postgres, or one file locally ────────────────
let pool = null;
function getPool() {
  if (!process.env.DATABASE_URL) return null;
  if (!pool) {
    const url = process.env.DATABASE_URL;
    // Railway's private network (*.railway.internal) is plain TCP; the public proxy needs TLS.
    const ssl = /railway\.internal|localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false };
    pool = new Pool({ connectionString: url, ssl, max: 2 });
    pool.on('error', (err) => console.error('buildv2 db pool error:', err.message));
  }
  return pool;
}
let ready = null;
function ensureSchema() {
  if (!ready) {
    ready = getPool().query('CREATE TABLE IF NOT EXISTS buildv2_workbook (id INT PRIMARY KEY, name TEXT NOT NULL, bytes BYTEA NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())')
      .catch((err) => { ready = null; throw err; });
  }
  return ready;
}
async function loadWorkbook() {
  if (getPool()) {
    await ensureSchema();
    const { rows } = await getPool().query('SELECT name, bytes FROM buildv2_workbook WHERE id = 1');
    return rows[0] || null;
  }
  try { return { name: 'planner-workbook.xlsx', bytes: await fs.promises.readFile(LOCAL_WORKBOOK) }; } catch (_) { return null; }
}
async function saveWorkbook(name, bytes) {
  if (getPool()) {
    await ensureSchema();
    await getPool().query('INSERT INTO buildv2_workbook (id, name, bytes) VALUES (1, $1, $2) ON CONFLICT (id) DO UPDATE SET name = $1, bytes = $2, updated_at = now()', [name, bytes]);
    return;
  }
  await fs.promises.mkdir(path.dirname(LOCAL_WORKBOOK), { recursive: true });
  await fs.promises.writeFile(LOCAL_WORKBOOK, bytes);
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function serveWeb(res, file) {
  const full = path.join(WEB_DIR, file);
  if (!full.startsWith(WEB_DIR + path.sep) || file.split(/[\\/]/).some((part) => part.startsWith('.'))) { res.writeHead(404, PRIVATE_HEADERS); res.end('Not Found'); return; }
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain', ...PRIVATE_HEADERS }); res.end('Not Found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', ...PRIVATE_HEADERS });
    fs.createReadStream(full).pipe(res);
  });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('That file is too large.'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ── Router ────────────────────────────────────────────────────────────────────
// Returns true when the request belongs to /buildv2 (handled or rejected here).
function handleBuildv2(req, res, pathname) {
  if (pathname !== '/buildv2' && !pathname.startsWith('/buildv2/')) return false;
  route(req, res, pathname).catch((err) => {
    const status = err.status || 500;
    if (status >= 500) console.error('buildv2 error:', err);
    if (!res.headersSent) sendJson(res, status, { error: status >= 500 ? 'Something went wrong on the server.' : err.message });
  });
  return true;
}

async function route(req, res, pathname) {
  const method = req.method;

  if (!pathname.startsWith('/buildv2/api/')) {
    if (method !== 'GET') { res.writeHead(405); res.end(); return; }
    if (pathname === '/buildv2' || pathname === '/buildv2/') { serveWeb(res, isAuthed(req) ? 'index.html' : 'login.html'); return; }
    let file;
    try { file = decodeURIComponent(pathname.slice('/buildv2/'.length)); } catch (_) { res.writeHead(400); res.end('Bad Request'); return; }
    if (file.includes('\0') || (!PUBLIC_FILES.has(file) && !isAuthed(req))) { res.writeHead(404, PRIVATE_HEADERS); res.end('Not Found'); return; }
    serveWeb(res, file);
    return;
  }

  const apiPath = pathname.slice('/buildv2/api'.length);
  if (method === 'POST' && apiPath === '/login') {
    let body;
    try { body = JSON.parse((await readBody(req, 1e4)).toString('utf8') || '{}'); } catch (_) { sendJson(res, 400, { error: 'Invalid JSON body.' }); return; }
    handleLogin(req, res, body);
    return;
  }
  if (!isAuthed(req)) { sendJson(res, 401, { error: 'Login required.' }); return; }

  if (apiPath === '/workbook' && method === 'GET') {
    const wb = await loadWorkbook();
    if (!wb) { sendJson(res, 404, { error: 'No workbook has been saved yet.' }); return; }
    res.writeHead(200, { 'Content-Type': XLSX_TYPE, 'Content-Length': wb.bytes.length, 'X-Workbook-Name': encodeURIComponent(wb.name), ...PRIVATE_HEADERS });
    res.end(wb.bytes);
    return;
  }
  if (apiPath === '/workbook' && method === 'PUT') {
    const bytes = await readBody(req, MAX_WORKBOOK_BYTES);
    // An .xlsx file is a zip archive, which always starts with "PK".
    if (bytes.length < 100 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) { sendJson(res, 400, { error: 'That is not an .xlsx workbook.' }); return; }
    let name = 'workbook.xlsx';
    try { name = decodeURIComponent(String(req.headers['x-workbook-name'] || name)); } catch (_) { /* keep the default name */ }
    name = path.basename(name).replace(/[^\w .()-]/g, '_').slice(0, 100) || 'workbook.xlsx';
    await saveWorkbook(name, bytes);
    sendJson(res, 200, { ok: true });
    return;
  }
  sendJson(res, 404, { error: 'Not found.' });
}

module.exports = { handleBuildv2 };
