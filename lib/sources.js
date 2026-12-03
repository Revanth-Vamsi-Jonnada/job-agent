// Job sources: free APIs, queried in parallel and cached, replacing the Apify Google searches.
//   UK boards       Adzuna, Reed                    (free API keys; skipped when the key is not set)
//   Remote boards   Remotive, RemoteOK              (no key)
//   Company boards  Greenhouse, Lever, Ashby        (public JSON, list in lib/boards.json)
// Every source returns jobs already filtered to the search; scoring happens in the browser.
const crypto = require('crypto');
const { words, has } = require('../public/match.js');
const BOARDS = require('./boards.json');

const UA = 'job-agent/3 (+https://github.com/Revanth-Vamsi-Jonnada/job-agent)';
const HOUR = 36e5;
const SNIPPET = 2500;
const DAYS = { '24h': 1, '3d': 3, '7d': 7, '30d': 30, any: null };

async function httpGetJson(url, { headers = {}, timeoutMs = 8000 } = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}

// Caches the promise, so two searches at once share one request; a failed request is not kept.
function ttlCache(ttlMs, max = 100) {
  const m = new Map();
  return {
    get(key, load) {
      const hit = m.get(key);
      if (hit && hit.exp > Date.now()) return hit.p;
      if (m.size >= max) m.delete(m.keys().next().value);
      const p = load();
      m.set(key, { p, exp: Date.now() + ttlMs });
      p.catch(() => m.delete(key));
      return p;
    },
  };
}

const ENT = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" };
const decode = s => s.replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (_, e) => ENT[e]);
function htmlToText(h) {
  let s = String(h || '');
  if (!s.includes('<') && s.includes('&lt;')) s = decode(s); // Greenhouse sends escaped HTML
  s = s.replace(/<\s*(br|\/p|\/li|\/div|\/h[1-6]|\/tr)\s*\/?>/gi, '\n').replace(/<li[^>]*>/gi, '- ').replace(/<[^>]+>/g, ' ');
  return decode(s).replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const iso = v => { const d = new Date(v); return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10); };
const reedDate = s => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s || ''); return m ? `${m[3]}-${m[2]}-${m[1]}` : iso(s); };
const money = n => '£' + Math.round(n).toLocaleString('en-GB');
const salary = (lo, hi) => (lo && hi && lo !== hi ? `${money(lo)} - ${money(hi)}` : lo || hi ? money(lo || hi) : '');
const cutoff = days => (days ? new Date(Date.now() - days * 864e5).toISOString().slice(0, 10) : '');
const fresh = (job, days) => !days || !job.date || job.date >= cutoff(days);

const UK_RE = /\b(uk|u\.k\.|united kingdom|great britain|britain|england|scotland|wales|northern ireland|london|manchester|birmingham|leeds|bristol|edinburgh|glasgow|cardiff|belfast|cambridge|oxford|newcastle|liverpool|sheffield|nottingham|reading|brighton|southampton|leicester)\b/i;
const isUkWide = loc => !String(loc || '').trim() || /^(uk|united kingdom|gb|britain|great britain)$/i.test(String(loc).trim());
const isRemoteOnly = loc => /^remote$/i.test(String(loc || '').trim());
const wantRemote = p => Boolean(p.remote) || isRemoteOnly(p.location);

// A remote job suits a UK candidate when it names the UK / Europe / worldwide, or names no region at all.
const remoteOk = loc => { const l = String(loc || '').trim(); return !l || /^(remote|anywhere)$/i.test(l) || UK_RE.test(l) || /worldwide|anywhere|global|emea|europe/i.test(l); };

// Does a job in `jobLoc` suit this search? Remote jobs only when remote is wanted; otherwise the place must match.
function locOk(jobLoc, p) {
  const l = String(jobLoc || '');
  if (/remote|anywhere|worldwide|work from home/i.test(l)) return wantRemote(p) && remoteOk(l);
  if (isRemoteOnly(p.location)) return false;
  if (isUkWide(p.location)) return UK_RE.test(l);
  return l.toLowerCase().includes(String(p.location).trim().toLowerCase());
}

function makeJob(source, extId, f) {
  if (!/^https?:\/\//i.test(f.url || '') || !f.title) return null;
  return {
    id: crypto.createHash('sha1').update(`${source}:${extId}`).digest('hex').slice(0, 12), source,
    title: htmlToText(f.title).slice(0, 200), company: htmlToText(f.company).slice(0, 120), location: htmlToText(f.location).slice(0, 120),
    url: f.url, snippet: htmlToText(f.snippet).slice(0, SNIPPET), date: f.date || '', remote: Boolean(f.remote) || /remote/i.test(f.location || ''),
    salary: f.salary || '', ref: f.ref,
  };
}
const compact = list => list.filter(Boolean);
const newestFirst = (a, b) => String(b.date).localeCompare(String(a.date));

function createSources({ env = process.env, getJson = httpGetJson, boards = BOARDS } = {}) {
  const list = [];
  const feeds = ttlCache(3 * HOUR);
  const boardCache = ttlCache(HOUR / 2, 200);

  if (env.ADZUNA_APP_ID && env.ADZUNA_APP_KEY) {
    list.push({ name: 'Adzuna', async run(p) {
      const qs = new URLSearchParams({ app_id: env.ADZUNA_APP_ID, app_key: env.ADZUNA_APP_KEY, results_per_page: '50', what: p.q + (isRemoteOnly(p.location) ? ' remote' : ''), 'content-type': 'application/json' });
      if (!isUkWide(p.location) && !isRemoteOnly(p.location)) qs.set('where', p.location);
      if (p.days) qs.set('max_days_old', String(p.days));
      const d = await getJson(`https://api.adzuna.com/v1/api/jobs/gb/search/1?${qs}`);
      return compact((d.results || []).map(r => makeJob('adzuna', r.id, { title: r.title, company: r.company && r.company.display_name, location: r.location && r.location.display_name, url: r.redirect_url, snippet: r.description, date: iso(r.created), salary: salary(r.salary_min, r.salary_max) })));
    } });
  }

  if (env.REED_API_KEY) {
    list.push({ name: 'Reed', async run(p) {
      const qs = new URLSearchParams({ keywords: p.q + (isRemoteOnly(p.location) ? ' remote' : ''), resultsToTake: '50' });
      if (!isUkWide(p.location) && !isRemoteOnly(p.location)) qs.set('locationName', p.location);
      const d = await getJson(`https://www.reed.co.uk/api/1.0/search?${qs}`, { headers: { Authorization: 'Basic ' + Buffer.from(env.REED_API_KEY + ':').toString('base64') } });
      return compact((d.results || []).map(r => makeJob('reed', r.jobId, { title: r.jobTitle, company: r.employerName, location: r.locationName, url: r.jobUrl, snippet: r.jobDescription, date: reedDate(r.date), salary: salary(r.minimumSalary, r.maximumSalary), ref: { type: 'reed', id: r.jobId } }))).filter(j => fresh(j, p.days));
    } });
  }

  list.push({ name: 'Remotive', async run(p) {
    if (!wantRemote(p)) return [];
    const d = await feeds.get('remotive:' + p.q.toLowerCase(), () => getJson(`https://remotive.com/api/remote-jobs?search=${encodeURIComponent(p.q)}&limit=50`));
    const ws = words(p.q); // Remotive's own search is loose, so keep only jobs whose title or tags have every search word
    return compact((d.jobs || []).filter(r => remoteOk(r.candidate_required_location) && ws.every(w => has(`${r.title} ${(r.tags || []).join(' ')}`, w))).map(r => makeJob('remotive', r.id, { title: r.title, company: r.company_name, location: r.candidate_required_location ? `Remote (${r.candidate_required_location})` : 'Remote', url: r.url, snippet: r.description, date: iso(r.publication_date), remote: true, salary: r.salary }))).filter(j => fresh(j, p.days));
  } });

  list.push({ name: 'RemoteOK', async run(p) {
    if (!wantRemote(p)) return [];
    const all = await feeds.get('remoteok', () => getJson('https://remoteok.com/api'));
    const ws = words(p.q);
    return compact(all.filter(r => r && r.position && ws.every(w => has(`${r.position} ${(r.tags || []).join(' ')}`, w)) && remoteOk(r.location))
      .map(r => makeJob('remoteok', r.id, { title: r.position, company: r.company, location: r.location ? `Remote (${r.location})` : 'Remote', url: r.url, snippet: r.description, date: iso(r.date), remote: true, salary: salary(r.salary_min, r.salary_max) })))
      .filter(j => fresh(j, p.days)).slice(0, 50);
  } });

  list.push({ name: 'Company boards', async run(p) {
    const ws = words(p.q);
    const loaded = await Promise.allSettled(boards.map(b => boardCache.get(`${b.type}:${b.board}`, () => loadBoard(b, getJson))));
    const out = [];
    for (const r of loaded) {
      if (r.status !== 'fulfilled') continue;
      for (const j of r.value) if (ws.every(w => has(j.title, w)) && locOk(j.location, p) && fresh(j, p.days)) out.push(j);
    }
    return out.sort(newestFirst).slice(0, 60);
  } });

  // The full job text for tailoring, where the board has a cheap way to get it. '' otherwise.
  async function fullDescription(ref) {
    try {
      if (!ref) return '';
      if (ref.type === 'greenhouse' && /^[\w-]+$/.test(ref.board || '') && /^\d+$/.test(String(ref.id))) {
        return htmlToText((await getJson(`https://boards-api.greenhouse.io/v1/boards/${ref.board}/jobs/${ref.id}`, { timeoutMs: 4000 })).content).slice(0, 8000);
      }
      if (ref.type === 'reed' && env.REED_API_KEY && /^\d+$/.test(String(ref.id))) {
        const d = await getJson(`https://www.reed.co.uk/api/1.0/jobs/${ref.id}`, { timeoutMs: 4000, headers: { Authorization: 'Basic ' + Buffer.from(env.REED_API_KEY + ':').toString('base64') } });
        return htmlToText(d.jobDescription).slice(0, 8000);
      }
    } catch { /* tailor from the snippet instead */ }
    return '';
  }

  return { list, fullDescription };
}

async function loadBoard(b, getJson) {
  if (b.type === 'greenhouse') {
    const d = await getJson(`https://boards-api.greenhouse.io/v1/boards/${b.board}/jobs`);
    return compact((d.jobs || []).map(j => makeJob(`gh-${b.board}`, j.id, { title: j.title, company: b.name, location: j.location && j.location.name, url: j.absolute_url, date: iso(j.first_published || j.updated_at), ref: { type: 'greenhouse', board: b.board, id: j.id } })));
  }
  if (b.type === 'lever') {
    const d = await getJson(`https://api.lever.co/v0/postings/${b.board}?mode=json`);
    return compact((d || []).map(j => makeJob(`lv-${b.board}`, j.id, { title: j.text, company: b.name, location: ((j.categories && j.categories.location) || '') + (j.workplaceType === 'remote' ? ' (Remote)' : ''), url: j.hostedUrl, snippet: j.descriptionPlain, date: iso(j.createdAt) })));
  }
  const d = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${b.board}`); // ashby
  return compact((d.jobs || []).filter(j => j.isListed !== false).map(j => makeJob(`ab-${b.board}`, j.id, { title: j.title, company: b.name, location: (j.location || '') + (j.isRemote ? ' (Remote)' : ''), url: j.jobUrl, snippet: j.descriptionPlain, date: iso(j.publishedAt) })));
}

// Runs every source at once. `onSource` fires as each one finishes, so results can stream to the page.
async function runSearch({ q, location = 'UK', remote = true, posted = 'any', sources, onSource = () => {} }) {
  const p = { q: String(q || '').trim(), location: String(location || '').trim() || 'UK', remote: Boolean(remote), days: DAYS[posted] ?? null };
  const seen = new Set();
  const stats = { total: 0, failed: 0, sources: sources.length };
  await Promise.all(sources.map(async s => {
    const t = Date.now();
    try {
      const jobs = (await s.run(p)).filter(j => {
        const k = `${j.title}|${j.company}`.toLowerCase().replace(/[^a-z0-9|]/g, '');
        return seen.has(k) ? false : (seen.add(k), true);
      });
      stats.total += jobs.length;
      onSource({ name: s.name, jobs, ms: Date.now() - t });
    } catch (e) {
      stats.failed++;
      onSource({ name: s.name, jobs: [], error: String(e.message || e).slice(0, 200), ms: Date.now() - t });
    }
  }));
  return stats;
}

module.exports = { createSources, runSearch, htmlToText, locOk, remoteOk, isUkWide, DAYS, httpGetJson };
