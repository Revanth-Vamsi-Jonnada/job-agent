// Job Agent v3: anyone uploads a CV and gets UK and remote jobs, scored and tailored.
//  - Jobs come from free APIs (Adzuna, Reed, Remotive, RemoteOK, company boards), searched in parallel
//  - The CV is read by Claude once, then lives only in the visitor's browser; the server keeps nothing
//  - A tailored CV and cover letter stream out in a few seconds
// No npm install needed (Node 18+).  Start: node server.js  ->  http://localhost:5178

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createSources, runSearch } = require('./lib/sources');
const { createClaude } = require('./lib/claude');
const { profileFromUpload, cleanProfile, httpError, MAX_BYTES } = require('./lib/cv');
const { tailorStreams } = require('./lib/tailor');

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon',
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const HOUR = 36e5;

// Per-visitor and whole-site limits, because every parse and tailor is a paid AI call.
function createLimiter(env) {
  const n = (k, d) => Number(env[k]) || d;
  const limits = { parse: n('LIMIT_PARSE_PER_HOUR', 8), tailor: n('LIMIT_TAILOR_PER_HOUR', 40), search: n('LIMIT_SEARCH_PER_HOUR', 150) };
  const siteDaily = n('AI_DAILY_LIMIT', 2000);
  const hits = new Map();
  let day = { date: '', n: 0 };
  return {
    limits,
    allow(kind, who) {
      const now = Date.now();
      const key = kind + ':' + who;
      const recent = (hits.get(key) || []).filter(t => now - t < HOUR);
      if (recent.length >= limits[kind]) { hits.set(key, recent); return { ok: false, message: 'Too many requests from you this hour. Try again later.' }; }
      if (kind !== 'search') {
        const today = new Date().toISOString().slice(0, 10);
        if (day.date !== today) day = { date: today, n: 0 };
        if (day.n >= siteDaily) return { ok: false, message: 'The AI has reached its daily limit. Try again tomorrow.' };
        day.n++;
      }
      recent.push(now);
      hits.set(key, recent);
      if (hits.size > 20000) hits.clear(); // memory guard
      return { ok: true };
    },
  };
}

function createApp(opts = {}) {
  const env = opts.env || process.env;
  const root = opts.root || __dirname;
  const publicDir = path.join(root, 'public');
  const claude = opts.claude !== undefined ? opts.claude : (env.ANTHROPIC_API_KEY ? createClaude({ apiKey: env.ANTHROPIC_API_KEY, parseModel: env.PARSE_MODEL || undefined, tailorModel: env.TAILOR_MODEL || undefined }) : null);
  const sources = opts.sources || createSources({ env });
  const limiter = createLimiter(env);
  const trustProxy = Boolean(env.TRUST_PROXY || env.RENDER || env.PUBLIC_MODE);

  const clientIp = req => (trustProxy && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
  const send = (res, code, body, type = MIME['.json'], extra = {}) => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': CSP, ...extra });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const readBody = (req, limit) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(httpError(413, 'That is too large.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(httpError(400, 'Invalid JSON')); } });
    req.on('error', reject);
  });
  const sse = res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP });
    return (event, data) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  };
  const guard = (req, kind) => {
    const r = limiter.allow(kind, clientIp(req));
    if (!r.ok) throw httpError(429, r.message);
  };
  const needAi = () => { if (!claude) throw httpError(503, 'AI features are off: the server has no ANTHROPIC_API_KEY.'); };

  async function parseCv(req) {
    needAi(); guard(req, 'parse');
    const ac = new AbortController();
    req.on('close', () => ac.abort());
    const body = await readBody(req, Math.ceil(MAX_BYTES * 1.4) + 4096);
    return { profile: await profileFromUpload(claude, body, ac.signal) };
  }

  function searchStream(req, res, url) {
    guard(req, 'search');
    const q = (url.searchParams.get('q') || '').trim().slice(0, 120);
    const emit = sse(res);
    if (!q) { emit('fail', { message: 'Type the job you want first.' }); return res.end(); }
    runSearch({
      q, location: (url.searchParams.get('location') || 'UK').trim().slice(0, 80), remote: url.searchParams.get('remote') !== '0',
      posted: url.searchParams.get('posted') || 'any', sources: sources.list,
      onSource: s => emit('source', s),
    }).then(stats => emit('done', stats)).catch(e => emit('fail', { message: String(e.message || e) })).finally(() => res.end());
  }

  async function tailor(req, res) {
    needAi(); guard(req, 'tailor');
    const body = await readBody(req, 300000);
    const job = body.job || {};
    if (!/^https?:\/\//i.test(job.url || '') || !job.title) throw httpError(400, 'A job with a title and link is required.');
    const profile = cleanProfile(body.profile);
    if (!profile.name && !profile.skills.length) throw httpError(400, 'Add your CV first.');

    const ac = new AbortController();
    res.on('close', () => ac.abort());
    // A short snippet gets the full advert where the board offers one (a quick call); otherwise start straight away.
    const snippet = String(job.snippet || '');
    const description = snippet.length >= 800 ? snippet : (await sources.fullDescription(job.ref)) || snippet;
    const emit = sse(res);
    const streams = tailorStreams(claude, profile, job, description, ac.signal);
    const pump = async (it, event) => { for await (const t of it) emit(event, { t }); };
    try { await Promise.all([pump(streams.cv, 'cv'), pump(streams.letter, 'letter')]); emit('done', {}); }
    catch (e) { if (!ac.signal.aborted) emit('fail', { message: e.status ? e.message : 'Something went wrong while writing. Try again.' }); }
    res.end();
  }

  const resolveIn = (base, rel) => {
    const file = path.resolve(base, '.' + path.sep + rel);
    return file.startsWith(path.resolve(base) + path.sep) ? file : null;
  };
  const exists = f => f && fs.existsSync(f) && fs.statSync(f).isFile();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    try {
      if (p === '/healthz') return send(res, 200, 'ok', 'text/plain');
      if (p === '/api/status' && req.method === 'GET') return send(res, 200, { ai: Boolean(claude), sources: sources.list.map(s => s.name), maxFileMb: MAX_BYTES / 1048576 });
      if (p === '/api/search' && req.method === 'GET') return searchStream(req, res, url);
      if (p === '/api/cv/parse' && req.method === 'POST') return send(res, 200, await parseCv(req));
      if (p === '/api/tailor' && req.method === 'POST') return await tailor(req, res);
      if (req.method === 'GET' && !p.startsWith('/api/')) {
        const file = resolveIn(publicDir, p === '/' ? 'index.html' : p.slice(1));
        if (!exists(file)) return send(res, 404, { error: 'Not found' });
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP });
        return fs.createReadStream(file).pipe(res);
      }
      send(res, 404, { error: 'Not found' });
    } catch (e) {
      const code = e.status || 500;
      if (code === 500) console.error(e);
      if (!res.headersSent) send(res, code, { error: code === 500 ? 'Something went wrong.' : e.message });
      else res.end();
    }
  });

  return { server, claude, sources, limiter };
}

if (require.main === module) {
  loadEnv(path.join(__dirname, '.env'));
  const hosted = Boolean(process.env.RENDER || process.env.PUBLIC_MODE);
  const PORT = Number(process.env.PORT) || 5178;
  const HOST = hosted || process.argv.includes('--phone') ? '0.0.0.0' : (process.env.HOST || '127.0.0.1');
  const { server, claude, sources } = createApp();
  server.listen(PORT, HOST, () => {
    console.log(`\n  Job Agent running:  http://localhost:${PORT}${hosted ? ' (hosted mode)' : ''}`);
    console.log(`  Job sources: ${sources.list.map(s => s.name).join(', ')}`);
    if (!process.env.ADZUNA_APP_ID || !process.env.ADZUNA_APP_KEY) console.log('  Tip: add ADZUNA_APP_ID and ADZUNA_APP_KEY (free, developer.adzuna.com) for UK job boards.');
    if (!process.env.REED_API_KEY) console.log('  Tip: add REED_API_KEY (free, reed.co.uk/developers) for more UK jobs.');
    if (!claude) console.log('  Note: ANTHROPIC_API_KEY is not set, so CV upload and tailoring are off. Job search still works.');
    if (HOST === '0.0.0.0' && !hosted) {
      Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).forEach(i => console.log(`  On your phone (same Wi-Fi):  http://${i.address}:${PORT}`));
    }
    console.log('');
  });
  process.on('SIGTERM', () => process.exit(0));
}

module.exports = { createApp };
