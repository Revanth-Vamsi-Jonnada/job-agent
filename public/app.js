/* Job Agent v3 front-end (no framework). Job and CV text is only ever inserted as text, never as HTML.
   The CV profile lives in this browser's localStorage; the server keeps nothing. */
(() => {
const $ = s => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid.nodeType ? kid : document.createTextNode(kid));
  return n;
};
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem('ja3.' + k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem('ja3.' + k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
  del: k => localStorage.removeItem('ja3.' + k),
};
const MAX_FILE = 5 * 1024 * 1024;

let status = { ai: false, sources: [] };
let profile = store.get('profile', null);
let prefs = { location: 'UK', remote: true, posted: '30d', ...store.get('prefs', {}) };
let saved = store.get('saved', {});
let jobs = new Map();
let view = { chance: '', text: '', savedOnly: false };
let lastQuery = '';
let searching = null;
let sheet = null;
const tailored = new Map(); // finished CV + letter per job, so reopening is instant

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 3500);
}

// Reads a server-sent-event stream from fetch, so errors (such as rate limits) can show their message.
async function sse(url, { method = 'GET', body, signal, on }) {
  const res = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body && JSON.stringify(body), signal });
  if (!res.ok) {
    let msg = `Something went wrong (${res.status}).`;
    try { msg = (await res.json()).error || msg; } catch { /* keep the generic message */ }
    throw new Error(msg);
  }
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let end;
    while ((end = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, end); buf = buf.slice(end + 2);
      let ev = 'message', data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) ev = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (data) on(ev, JSON.parse(data));
    }
  }
}

// ---------- CV ----------
function setCvStatus(msg, isError = false, busy = false) {
  const s = $('#cvStatus');
  s.className = 'status' + (isError ? ' err' : '');
  s.replaceChildren(busy ? el('span', { class: 'spinner' }) : '', msg ? ' ' + msg : '');
}

function renderCv() {
  $('#cvEmpty').hidden = Boolean(profile);
  $('#cvReady').hidden = !profile;
  if (!profile) return;
  $('#cvName').textContent = profile.name || 'Your CV';
  $('#cvMeta').textContent = [profile.headline, `${(profile.skills || []).length} skills`, profile.yearsExperience ? `${profile.yearsExperience} yrs experience` : ''].filter(Boolean).join(' · ');
  $('#roleChips').replaceChildren(...(profile.targetRoles || []).map(r => el('button', { class: 'chip', type: 'button', onclick: () => { $('#q').value = r; search(r); } }, r)));
}

function rescore() {
  for (const j of jobs.values()) j.m = score(j);
  render();
}

async function sendCv(payload) {
  if (!status.ai) return setCvStatus('Reading CVs is switched off on this server (no AI key set).', true);
  setCvStatus('Reading your CV, about 10 seconds…', false, true);
  try {
    const res = await fetch('/api/cv/parse', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || 'Could not read that CV.');
    profile = d.profile; store.set('profile', profile);
    setCvStatus(''); renderCv(); rescore();
    if (!$('#q').value && profile.targetRoles && profile.targetRoles[0]) $('#q').value = profile.targetRoles[0];
    toast('CV ready. Pick a role below and search.');
  } catch (e) { setCvStatus(e.message, true); }
}

function sendFile(file) {
  if (!file) return;
  if (file.size > MAX_FILE) return setCvStatus('That file is over 5 MB.', true);
  const r = new FileReader();
  r.onload = () => sendCv({ filename: file.name, mime: file.type, data: String(r.result).split(',')[1] });
  r.onerror = () => setCvStatus('Could not read that file.', true);
  r.readAsDataURL(file);
}

// ---------- results ----------
const score = job => (profile ? JobMatch.scoreJob(job, profile, { query: lastQuery }) : null);
const ago = d => {
  if (!d) return '';
  const n = Math.round((Date.now() - new Date(d + 'T12:00:00').getTime()) / 864e5);
  return n <= 0 ? 'today' : n === 1 ? 'yesterday' : n < 31 ? `${n} days ago` : d;
};

function drawSources(state) {
  $('#srcs').replaceChildren(...[...state].map(([name, s]) => el('span', { class: 'srcchip ' + s.s, title: s.error || '' },
    s.s === 'pending' ? el('span', { class: 'spinner sm' }) : s.s === 'err' ? '! ' : '✓ ', name, s.n != null ? ` ${s.n}` : '')));
}

let paintQueued = false;
function schedule() { if (!paintQueued) { paintQueued = true; requestAnimationFrame(() => { paintQueued = false; render(); }); } }

function card(job) {
  const m = job.m;
  const ring = m ? el('div', { class: 'ring ' + m.label }, el('b', {}, String(m.score))) : el('div', { class: 'ring none' }, el('b', {}, '–'));
  if (m) ring.style.setProperty('--p', m.score);
  const isSaved = Boolean(saved[job.id]);
  return el('article', { class: 'card' },
    ring,
    el('div', { class: 'body' },
      el('h3', {}, job.title),
      el('div', { class: 'co' }, [job.company, job.location].filter(Boolean).join(' · ')),
      el('div', { class: 'meta' },
        m ? el('span', { class: 'pill ' + m.label }, m.label + ' match') : el('span', { class: 'pill neutral' }, 'Add your CV to see the match'),
        job.salary ? el('span', { class: 'pill neutral' }, job.salary) : null,
        job.remote ? el('span', { class: 'pill neutral' }, 'Remote') : null,
        el('span', { class: 'muted small' }, [job.source, ago(job.date)].filter(Boolean).join(' · '))),
      m ? el('div', { class: 'tags' }, (m.matched || []).slice(0, 5).map(s => el('span', { class: 'tag' }, s)), (m.warnings || []).slice(0, 2).map(w => el('span', { class: 'tag warn' }, w))) : null,
      job.snippet ? el('div', { class: 'snip' }, job.snippet.replace(/\s+/g, ' ').slice(0, 260)) : null),
    el('div', { class: 'actions' },
      el('button', { class: 'btn primary', type: 'button', onclick: () => openTailor(job) }, 'Tailor my CV'),
      el('a', { class: 'btn', href: job.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open job ↗'),
      el('button', { class: 'btn ghost', type: 'button', 'aria-pressed': isSaved, onclick: () => toggleSave(job) }, isSaved ? '★ Saved' : '☆ Save')));
}

function render() {
  const base = view.savedOnly ? Object.values(saved).map(j => ({ ...j, m: score(j) })) : [...jobs.values()];
  const t = view.text.toLowerCase();
  const list = base.filter(j => (!view.chance || (j.m && j.m.label === view.chance)) && (!t || `${j.title} ${j.company} ${j.location}`.toLowerCase().includes(t)))
    .sort((a, b) => (b.m ? b.m.score : 0) - (a.m ? a.m.score : 0) || String(b.date).localeCompare(String(a.date)));
  $('#resHead').hidden = !jobs.size && !view.savedOnly && !searching;
  $('#resCount').textContent = searching && !jobs.size ? 'Searching…' : `${list.length} job${list.length === 1 ? '' : 's'}`;
  $('#savedN').textContent = Object.keys(saved).length;
  const cards = $('#cards');
  if (!list.length) {
    cards.replaceChildren(searching ? '' : el('div', { class: 'empty' }, view.savedOnly ? 'Nothing saved yet.' : jobs.size ? 'No jobs match that filter.' : 'No jobs found. Try a broader role, "Any" date, or a different place.'));
    return;
  }
  cards.replaceChildren(...list.slice(0, 150).map(card));
}

function toggleSave(job) {
  if (saved[job.id]) delete saved[job.id];
  else if (Object.keys(saved).length >= 100) return toast('You can save up to 100 jobs.');
  else { const { m, ...plain } = job; saved[job.id] = plain; }
  store.set('saved', saved); render();
}

async function search(q) {
  q = String(q ?? $('#q').value).trim();
  if (!q) return $('#q').focus();
  prefs = { ...prefs, q, location: $('#loc').value.trim() || 'UK', remote: $('#remote').checked };
  store.set('prefs', prefs);
  if (searching) searching.abort();
  const ac = searching = new AbortController();
  jobs = new Map(); lastQuery = q; view.savedOnly = false; $('#savedBtn').setAttribute('aria-pressed', 'false');
  const state = new Map((status.sources || []).map(n => [n, { s: 'pending' }]));
  drawSources(state);
  $('#resNote').textContent = '';
  $('#goBtn').disabled = true;
  render();
  const t0 = performance.now();
  try {
    await sse('/api/search?' + new URLSearchParams({ q, location: prefs.location, remote: prefs.remote ? '1' : '0', posted: prefs.posted }), {
      signal: ac.signal,
      on(ev, d) {
        if (ev === 'source') {
          state.set(d.name, d.error ? { s: 'err', error: d.error } : { s: 'ok', n: d.jobs.length });
          drawSources(state);
          for (const j of d.jobs) { j.m = score(j); jobs.set(j.id, j); }
          schedule();
        } else if (ev === 'done') $('#resNote').textContent = `in ${((performance.now() - t0) / 1000).toFixed(1)} s` + (profile ? ', best match first' : '');
        else if (ev === 'fail') throw new Error(d.message);
      },
    });
  } catch (e) { if (e.name !== 'AbortError') toast(e.message); }
  finally { if (searching === ac) { searching = null; $('#goBtn').disabled = false; render(); } }
}

// ---------- tailor sheet ----------
function inline(text) {
  const frag = document.createDocumentFragment();
  for (const part of text.split(/(\*\*[^*]+\*\*|\*[^*]+\*|_[^_]+_)/)) {
    if (!part) continue;
    if (/^\*\*[^*]+\*\*$/.test(part)) frag.append(el('strong', {}, part.slice(2, -2)));
    else if (/^(\*[^*]+\*|_[^_]+_)$/.test(part)) frag.append(el('em', {}, part.slice(1, -1)));
    else frag.append(part);
  }
  return frag;
}
function mdToDom(md) {
  const root = document.createElement('div');
  let ul = null, m;
  for (const raw of md.split('\n')) {
    const line = raw.trimEnd();
    if ((m = /^(#{1,3})\s+(.*)$/.exec(line))) { ul = null; root.append(el('h' + m[1].length, {}, inline(m[2]))); }
    else if ((m = /^\s*[-*•]\s+(.*)$/.exec(line))) { if (!ul) { ul = el('ul'); root.append(ul); } ul.append(el('li', {}, inline(m[1]))); }
    else if (!line.trim()) ul = null;
    else { ul = null; root.append(el('p', {}, inline(line))); }
  }
  return root;
}

function paint(s) {
  if (sheet !== s) return;
  $('#docCv').replaceChildren(mdToDom(s.cv));
  $('#docLetter').textContent = s.letter;
}
function setTab(name) {
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('on', b.dataset.tab === name);
  $('#paneCv').hidden = name !== 'cv';
  $('#paneLetter').hidden = name !== 'letter';
}
const activeTab = () => ($('#paneCv').hidden ? 'letter' : 'cv');

function openTailor(job) {
  if (!profile) { toast('Add your CV first.'); $('#cvCard').scrollIntoView({ behavior: 'smooth' }); return; }
  if (!status.ai) return toast('Tailoring is switched off on this server (no AI key).');
  if (sheet) sheet.ac.abort();
  const cached = tailored.get(job.id);
  const s = sheet = { ac: new AbortController(), job, cv: cached ? cached.cv : '', letter: cached ? cached.letter : '' };
  $('#sheetTitle').textContent = job.title;
  $('#sheetSub').textContent = [job.company, job.location].filter(Boolean).join(' · ');
  $('#applyBtn').href = job.url;
  setTab('cv'); $('#sheetBg').hidden = false; paint(s);
  const say = (msg, busy) => { if (sheet === s) $('#sheetStatus').replaceChildren(busy ? el('span', { class: 'spinner' }) : '', ' ' + msg); };
  if (cached) return say('Ready. Check every line before you send it.');
  say('Writing your tailored CV and cover letter…', true);
  let raf = 0;
  const { title, company, location, snippet, url, ref } = job;
  sse('/api/tailor', {
    method: 'POST', signal: s.ac.signal, body: { profile, job: { title, company, location, snippet, url, ref } },
    on(ev, d) {
      if (ev === 'cv') s.cv += d.t;
      else if (ev === 'letter') s.letter += d.t;
      else if (ev === 'fail') throw new Error(d.message);
      if (ev !== 'done' && !raf) raf = requestAnimationFrame(() => { raf = 0; paint(s); });
    },
  }).then(() => { tailored.set(job.id, { cv: s.cv, letter: s.letter }); paint(s); say('Ready. Check every line before you send it.'); })
    .catch(e => { if (e.name !== 'AbortError') say(e.message); });
}

function closeSheet() { if (sheet) sheet.ac.abort(); sheet = null; $('#sheetBg').hidden = true; }

// ---------- wiring ----------
function seg(root, onPick) {
  root.addEventListener('click', e => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    root.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
    onPick(b.dataset.v);
  });
}
function init() {
  $('#q').value = prefs.q || ''; $('#loc').value = prefs.location; $('#remote').checked = prefs.remote;
  $('#posted').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === prefs.posted));
  $('#searchForm').addEventListener('submit', e => { e.preventDefault(); search(); });
  seg($('#posted'), v => { prefs.posted = v; store.set('prefs', prefs); if (jobs.size) search(); });
  seg($('#chance'), v => { view.chance = v; render(); });
  $('#filter').addEventListener('input', e => { view.text = e.target.value.trim(); render(); });
  $('#savedBtn').addEventListener('click', e => { view.savedOnly = !view.savedOnly; e.currentTarget.setAttribute('aria-pressed', String(view.savedOnly)); $('#resHead').hidden = false; render(); });

  $('#cvFile').addEventListener('change', e => { sendFile(e.target.files[0]); e.target.value = ''; });
  $('#cvPasteBtn').addEventListener('click', () => { const text = $('#cvText').value.trim(); if (text) sendCv({ text }); else setCvStatus('Paste your CV text first.', true); });
  const drop = $('#drop');
  for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); });
  for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); });
  drop.addEventListener('drop', e => sendFile(e.dataTransfer.files[0]));
  $('#cvReplace').addEventListener('click', () => { $('#cvEmpty').hidden = false; $('#cvReady').hidden = true; });
  $('#cvRemove').addEventListener('click', () => { if (confirm('Remove your CV from this browser?')) { profile = null; store.del('profile'); renderCv(); rescore(); } });

  $('#sheetClose').addEventListener('click', closeSheet);
  $('#sheetBg').addEventListener('click', e => { if (e.target.id === 'sheetBg') closeSheet(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && sheet) closeSheet(); });
  $('.tabs').addEventListener('click', e => { const b = e.target.closest('button[data-tab]'); if (b) setTab(b.dataset.tab); });
  $('#printBtn').addEventListener('click', () => window.print());
  $('#copyBtn').addEventListener('click', async () => {
    if (!sheet) return;
    try { await navigator.clipboard.writeText(activeTab() === 'cv' ? sheet.cv : sheet.letter); toast('Copied'); } catch { toast('Could not copy: select the text and copy it.'); }
  });

  renderCv(); render();
  fetch('/api/status').then(r => r.json()).then(s => { status = s; if (!s.ai) setCvStatus('Heads up: the server has no AI key, so CV upload and tailoring are off. Job search still works.', true); }).catch(() => {});
}
init();

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
})();
