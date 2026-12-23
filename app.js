'use strict';

/* ============================================================
   P.O.S. Music Formats – PWA (GitHub version)
   All internal data lives in data.enc.json (AES-256-GCM, key from
   PBKDF2-SHA256). It is decrypted in the browser after the password
   was entered; plaintext exists in memory only.
   Modules: Formats (+ sample player, broadcast clocks), Formative Period, Calculator
   ============================================================ */

const AAD = new TextEncoder().encode('posmf-v1');
const POOL_KEY = 'posmf.pools.v1';
const KEY_DB = 'posmf-key';

const $ = (s, r = document) => r.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf = new Intl.NumberFormat('en-GB');
const eur = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
const hrs = new Intl.NumberFormat('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const GROUP_LABEL = {
  scheduled: 'Rights-Managed', random: 'Random', fitness: 'Fitness',
  seasonal: 'Seasonal', 'royalty-free': 'Royalty-free', ai: 'AI'
};

const state = {
  data: null,
  filters: { q: '', site: '', group: '', s5000: false, hq: false },
  playing: null,
  collapsed: new Set(),     // cards the user has folded
  clockId: null, clockMode: 'std', xmasWeek: null,
  langs: new Set(),   // optional extra language for the format suggestions (all formats have English titles, so English is always included)
  clockEdits: {},
  customClocks: {}, clockFormat: null,   // clocks created by the user for formats without a standard clock (this device only)
  meta: null, metaIdx: null,      // imported track metadata (device-local) and its index by format id
  genres: new Set(), moods: new Set(),   // genre / mood selection for the format suggestions
  dir: null, dirMap: null,   // chosen sample folder (File System Access API) and its file index
  expanded: new Set(),      // formats opened inline (number / pool)
  bound: false
};

/* ============================================================
   Encryption / lock screen
   ============================================================ */

let ENC = null;   // contents of data.enc.json (public ciphertext)

const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function deriveKey(password) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: b64(ENC.salt), iterations: ENC.iter, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']   // non-extractable
  );
}

async function decryptWith(key) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(ENC.iv), additionalData: AAD }, key, b64(ENC.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}

/* optional "remember on this device": the non-extractable CryptoKey is kept in IndexedDB (never the password) */
function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(KEY_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('k');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function idbOp(mode, fn) {
  try {
    const db = await idb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('k', mode);
      const req = fn(tx.objectStore('k'));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
    });
  } catch { return undefined; }
}
const saveKey = key => idbOp('readwrite', s => s.put(key, 'main'));
const loadKey = () => idbOp('readonly', s => s.get('main'));
const clearKey = () => idbOp('readwrite', s => s.delete('main'));

let failures = 0;
async function onUnlock(e) {
  e.preventDefault();
  const msg = $('#lock-msg'), btn = $('#unlock'), pw = $('#pw');
  if (!ENC) { msg.textContent = 'The data file could not be loaded. Please reload.'; return; }
  btn.disabled = true; msg.textContent = 'Unlocking …';
  try {
    if (failures) await new Promise(r => setTimeout(r, Math.min(failures * 700, 5000)));
    const key = await deriveKey(pw.value);
    const data = await decryptWith(key);
    if ($('#remember').checked) await saveKey(key);
    pw.value = ''; failures = 0; msg.textContent = '';
    startApp(data);
  } catch {
    failures++;
    msg.textContent = 'Wrong password (or the data file has changed).';
    pw.select();
  } finally { btn.disabled = false; }
}

async function lockNow() {
  await clearKey();
  location.reload();   // drops all decrypted data from memory
}

/* ============================================================
   App start after unlock
   ============================================================ */

/* Formative phases without overlap (literature: music reminiscence bump about 10-30 years, consensus core 15-25, peaks 13-20):
   every age belongs to exactly one phase; `end` is the last age of the phase (inclusive) */
const PHASE_AGES = [[0, 12], [13, 14], [15, 25], [26, 40], [41, null]];
function fixPhases(F) {
  if (!F || !F.phases || F.phases.length !== PHASE_AGES.length) return;
  F.phases.forEach((p, i) => {
    const [a, b] = PHASE_AGES[i];
    p.start = a; p.end = b == null ? F.lastEnd : b;
    p.years = b == null ? `${a}+ Years` : `${a}-${b} Years`;
  });
}

function startApp(data) {
  state.data = data;
  fixPhases(state.data.formative);
  state.data.formats.forEach((f, i) => { f.id = i; f.base = { pool: f.pool, tracks: f.tracks, hqPool: f.hq && f.hq.pool }; });
  applyPoolOverrides();

  $('#version').textContent = data.meta.version.replace(/^V/, 'Data V');

  initCalc(data.calc);

  document.body.classList.remove('locked');
  $('#lock').hidden = true;
  $('#lock-btn').hidden = false;
  if (!state.bound) { bind(); state.bound = true; }
  state.clockEdits = loadClockEdits();
  state.customClocks = loadCustomClocks();
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch { /* optional: keep saved clock changes from being evicted */ }
  loadMeta().then(loadSync).then(() => syncFolder({ silent: true }));
  loadDir().then(h => { if (h && h.kind === 'directory') { state.dir = h; } updateSampleBar(); });
  renderFormats(); renderFormative(); renderCalc(); route();
}

/* ============================================================
   Pool CSV override (device-local)
   ============================================================ */

function readOverrides() {
  try { return JSON.parse(localStorage.getItem(POOL_KEY)) || null; } catch { return null; }
}
function applyPoolOverrides() {
  const ov = readOverrides();
  state.data.formats.forEach(f => {
    f.pool = f.base.pool; f.tracks = f.base.tracks;
    const key = String(f.number).split('-')[0].trim();
    const o = ov && ov.map[key];
    if (o) { if (o.pool) f.pool = o.pool; if (o.tracks != null) f.tracks = o.tracks; }
    if (f.hq) {   // HQ version: its own number and pool
      f.hq.pool = f.base.hqPool;
      const oh = ov && ov.map[String(f.hq.number).split('-')[0].trim()];
      if (oh && oh.pool) f.hq.pool = oh.pool;
    }
  });
  $('#pool-info').textContent = ov
    ? `Custom pool data imported on ${new Date(ov.date).toLocaleString('en-GB')} (${Object.keys(ov.map).length} formats).`
    : 'Built-in pool data is in use.';
}
function decodeCsv(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return new TextDecoder('windows-1252').decode(buf); }
}
async function importCsv(file) {
  const text = decodeCsv(await file.arrayBuffer());
  const map = {};
  text.split(/\r?\n/).slice(1).forEach(line => {
    const c = line.split(';');
    if (c.length < 4 || !c[0].trim()) return;
    const tracks = parseInt(c[3], 10);
    map[c[0].trim()] = { pool: (c[2] || '').trim(), tracks: Number.isFinite(tracks) ? tracks : null };
  });
  if (!Object.keys(map).length) { showMessage('Import failed', 'No usable rows found. Expected a semicolon-separated file with the columns format; notice; pools; format-count.'); return; }
  try { localStorage.setItem(POOL_KEY, JSON.stringify({ date: new Date().toISOString(), map })); } catch { /* storage blocked */ }
  applyPoolOverrides();
  renderFormats();
  showMessage('Pool data updated', `${Object.keys(map).length} rows read. Pool and track counts have been updated on this device.`);
}

/* ============================================================
   Track metadata (CSV import, device-local)
   One row per title. Columns (header names in English or German, any order, only "Format" is required):
   Format; Category; Title; Artist; Release; Genres; Moods; Key; Energy; Gender (Female, Male, Duet – Duet counts as Female)
   Genres / moods: several values separated by | , or ;  –  Release: year, date or period (e.g. 2011-2013).
   The data is kept in IndexedDB on this device only (never uploaded, never part of the repository).
   ============================================================ */

const META_DB = 'posmf-meta';
function metaIdb(mode, fn) {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(META_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('m');
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const db = r.result;
      const tx = db.transaction('m', mode), req = fn(tx.objectStore('m'));
      tx.oncomplete = () => { db.close(); resolve(req && req.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

const plain = v => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const META_COLS = {
  format: ['format', 'formatname'],
  category: ['category', 'kategorie', 'cat'],
  title: ['title', 'titel', 'track', 'song'],
  artist: ['artist', 'interpret', 'kunstler', 'kuenstler', 'act'],
  release: ['release', 'releasedate', 'releasedatum', 'releaseyear', 'releasejahr', 'releasezeitraum', 'year', 'jahr', 'erscheinungsjahr', 'veroffentlichung', 'veroeffentlichung'],
  genre: ['genre', 'genres'],
  mood: ['mood', 'moods', 'stimmung'],
  key: ['key', 'tonart'],
  energy: ['energy', 'energie'],
  gender: ['gender', 'geschlecht'],
  language: ['language', 'sprache', 'lang']
};
// gender of the artist: Duet counts as Female; anything else that is not recognised stays empty
const GENDER = { female: 'Female', f: 'Female', weiblich: 'Female', w: 'Female', d: 'Female', duet: 'Female', duett: 'Female', male: 'Male', m: 'Male', mannlich: 'Male', maennlich: 'Male' };

function parseCsvText(text) {   // RFC 4180 style; delimiter (; , or tab) is detected from the header line
  text = text.replace(/^\uFEFF/, '');
  const head = text.split(/\r?\n/, 1)[0];
  const cnt = ch => head.split(ch).length - 1;
  const delim = [';', '\t', ','].sort((a, b) => cnt(b) - cnt(a))[0];
  const rows = [];
  let row = [], cell = '', q = false;
  const endRow = () => { row.push(cell); cell = ''; if (row.some(c => c.trim() !== '')) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; endRow(); }
    else cell += ch;
  }
  endRow();
  return rows;
}

// code tables of the export (see "app_metadata.txt"); the codes are case sensitive (genre f = Funk, F = Folk)
const MM_GENRES = { P: 'Pop', S: 'Soul/R&B', R: 'Rock', F: 'Folk', C: 'Country', H: 'Hip-Hop', D: 'Dance', E: 'Electronic', f: 'Funk', r: 'Reggae', L: 'Latin', A: 'Alternative', B: 'Blues' };
const MM_MOODS = { h: 'Happy', m: 'Uplifting', e: 'Energetic', c: 'Chill', l: 'Sexy', i: 'Romantic', f: 'Epic', b: 'Calm', j: 'Sad', g: 'Ethereal', a: 'Aggressive', d: 'Dark', k: 'Scary' };
const MM_KEYS = { '1A': 'A-Flat Minor', '2A': 'E-Flat Minor', '3A': 'B-Flat Minor', '4A': 'F Minor', '5A': 'C Minor', '6A': 'G Minor', '7A': 'D Minor', '8A': 'A Minor', '9A': 'E Minor', '10A': 'B Minor', '11A': 'F-Sharp Minor', '12A': 'D-Flat Minor',
  '1B': 'B Major', '2B': 'F-Sharp Major', '3B': 'D-Sharp Major', '4B': 'A-Flat Major', '5B': 'E-Flat Major', '6B': 'B-Flat Major', '7B': 'F Major', '8B': 'C Major', '9B': 'G Major', '10B': 'D Major', '11B': 'A Major', '12B': 'E Major' };
// export layout without header row: Format; Category; Title; Artist; Release; Genres; Moods; Key; Energy; Gender
const MM_COLS = ['format', 'category', 'title', 'artist', 'release', 'genre', 'mood', 'key', 'energy', 'gender', 'language'];   // language: optional last column
const MM_LANG = { d: 'German', deutsch: 'German', german: 'German', e: 'English', englisch: 'English', english: 'English', f: 'French', franzosisch: 'French', french: 'French', i: 'Italian', italienisch: 'Italian', italian: 'Italian', s: 'Spanish', spanisch: 'Spanish', spanish: 'Spanish' };

function parseMeta(rows) {
  if (!rows.length) return { error: 'The file is empty.' };
  const head = rows[0].map(plain);
  const ix = {};
  for (const k in META_COLS) ix[k] = head.findIndex(h => META_COLS[k].includes(h));
  const withHeader = ix.format >= 0;
  let body = rows;
  const codes = !withHeader;   // no header row: fixed export layout with one-letter codes
  if (withHeader) body = rows.slice(1);
  else {
    if (rows[0].length < MM_COLS.length - 1) return { error: `Unknown layout: the file has no header row and only ${rows[0].length} columns (expected ${MM_COLS.length - 1}: Format; Category; Title; Artist; Release; Genres; Moods; Key; Energy; Gender, optionally followed by Language).` };
    MM_COLS.forEach((k, n) => { ix[k] = n; });
  }
  if (!body.length) return { error: 'The file has no data rows.' };
  const canon = { g: new Map(), m: new Map() };
  const label = (kind, v) => { const k = v.toLowerCase(); if (!canon[kind].has(k)) canon[kind].set(k, v); return canon[kind].get(k); };
  let badCode = 0;
  const list = (kind, v) => {
    if (codes) {   // one letter per genre / mood
      const table = kind === 'g' ? MM_GENRES : MM_MOODS;
      return [...new Set([...String(v || '').trim()].map(ch => { if (!table[ch]) badCode++; return table[ch]; }).filter(Boolean))];
    }
    return [...new Set(String(v || '').split(/[|;,]/).map(x => x.trim()).filter(Boolean).map(x => label(kind, x)))];
  };
  const names = {}, tracks = [];
  let noFormat = 0, noRelease = 0, badGender = 0, badLang = 0;
  for (const r of body) {
    const get = k => (ix[k] >= 0 ? String(r[ix[k]] ?? '').trim() : '');
    const fn = get('format');
    if (!fn) { noFormat++; continue; }
    const fk = plain(fn); names[fk] = names[fk] || fn;
    const years = (get('release').match(/(?:19|20)\d{2}/g) || []).map(Number);
    if (!years.length) noRelease++;
    let e = parseFloat(get('energy').replace(',', '.'));
    if (codes && e === 0) e = 10;   // export scale 1–9, 0 = maximum
    const gv = get('gender'), gender = GENDER[plain(gv)] || '';
    if (gv && !gender) badGender++;
    const lv = get('language'), lang = MM_LANG[plain(lv)] || '';
    if (lv && !lang) badLang++;
    let key = get('key');
    if (codes && key) { if (MM_KEYS[key.toUpperCase()]) key = `${key.toUpperCase()} (${MM_KEYS[key.toUpperCase()]})`; else badCode++; }
    tracks.push({ f: fk, c: get('category'), t: get('title'), a: get('artist'), s: gender, l: lang, y: years.length ? [Math.min(...years), Math.max(...years)] : null,
      g: list('g', get('genre')), m: list('m', get('mood')), k: key, e: Number.isFinite(e) ? e : null });
  }
  if (!tracks.length) return { error: 'No usable rows found (the Format column is empty).' };
  return { names, tracks, noFormat, noRelease, badGender, badCode, badLang, layout: withHeader ? 'header' : 'export' };
}

function setMeta(obj) {   // index the imported titles by format (format name, or the name of its broadcast clock; "… HQ" duplicates are ignored)
  state.meta = obj;
  const byKey = new Map();
  state.data.formats.forEach(f => byKey.set(plain(f.name), f));
  (state.data.clocks || []).forEach(c => { const f = state.data.formats.find(x => x.clock === c.id); if (f && !byKey.has(plain(c.name))) byKey.set(plain(c.name), f); });
  const hqKeys = new Set(state.data.formats.filter(f => f.hq).map(f => plain(f.name + ' HQ')));
  const idx = new Map(), unmatched = {};
  let ignoredHq = 0;
  for (const t of obj.tracks) {
    const f = byKey.get(t.f);
    if (f) { if (!idx.has(f.id)) idx.set(f.id, []); idx.get(f.id).push(t); }
    else if (hqKeys.has(t.f)) ignoredHq++;
    else unmatched[t.f] = (unmatched[t.f] || 0) + 1;
  }
  state.metaIdx = idx;
  state.metaInfo = { formats: idx.size, titles: [...idx.values()].reduce((n, a) => n + a.length, 0), ignoredHq,
    unmatched: Object.entries(unmatched).map(([k, n]) => [obj.names[k] || k, n]) };
}

function clearMeta() { state.meta = null; state.metaIdx = null; state.metaInfo = null; state.genres.clear(); state.moods.clear(); }

const topN = (arr, n) => { const m = new Map(); arr.forEach(v => m.set(v, (m.get(v) || 0) + 1)); return [...m].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(b[0])).slice(0, n); };

function metaStats(f) {   // numbers for the detail dialog
  const t = state.metaIdx && state.metaIdx.get(f.id);
  if (!t || !t.length) return null;
  const years = t.filter(x => x.y).flatMap(x => x.y), en = t.filter(x => x.e != null).map(x => x.e);
  return {
    total: t.length,
    cats: topN(t.map(x => x.c || '–'), 99).map(([c, n]) => {   // the period of a category is read from its oldest and youngest title
      const y = t.filter(x => (x.c || '–') === c && x.y).flatMap(x => x.y);
      return [y.length ? `${c} ${Math.min(...y)}–${Math.max(...y)}` : c, n];
    }),
    langs: topN(t.map(x => x.l).filter(Boolean), 3), nLang: t.filter(x => x.l).length,
    from: years.length ? Math.min(...years) : null, to: years.length ? Math.max(...years) : null,
    energy: en.length ? en.reduce((a, b) => a + b, 0) / en.length : null,
    artists: topN(t.map(x => x.a).filter(Boolean), 5), gender: topN(t.map(x => x.s).filter(Boolean), 2), nGender: t.filter(x => x.s).length,
    keys: topN(t.map(x => x.k).filter(Boolean), 3), genres: topN(t.flatMap(x => x.g), 5), moods: topN(t.flatMap(x => x.m), 5)
  };
}

function metaMatch(f, win) {   // titles of the format released in the target years, and those that also match the selected genres AND moods
  const t = state.metaIdx && state.metaIdx.get(f.id);
  if (!t) return null;
  const g = state.genres, m = state.moods;
  const inWin = t.filter(x => x.y && x.y[1] >= win[0] && x.y[0] <= win[1]);
  const hit = inWin.filter(x => (!g.size || x.g.some(v => g.has(v))) && (!m.size || x.m.some(v => m.has(v))));
  return { total: t.length, inWin: inWin.length, hit: hit.length,
    gAll: g.size ? t.filter(x => x.g.some(v => g.has(v))).length : 0, mAll: m.size ? t.filter(x => x.m.some(v => m.has(v))).length : 0 };   // of all titles of the format: with a selected genre / mood
}

function renderMetaUi() {
  const info = $('#meta-info'), mi = state.metaInfo;
  if (!mi) {
    info.textContent = 'No metadata imported yet.';
  } else {
    const d = new Date(state.meta.date).toLocaleString('en-GB');
    info.textContent = `${nf.format(mi.titles)} titles for ${mi.formats} ${mi.formats === 1 ? 'format' : 'formats'} (last import: ${state.meta.file || 'file'}, ${d}).`
      + (mi.ignoredHq ? ` ${nf.format(mi.ignoredHq)} rows of HQ versions ignored.` : '')
      + (mi.unmatched.length ? ` Not matched to a format: ${mi.unmatched.slice(0, 6).map(([n, c]) => `${n} (${c})`).join(', ')}${mi.unmatched.length > 6 ? ' …' : ''}.` : '');
  }
  $('#meta-reset').hidden = !mi;
  const chips = (kind, sel, attr) => {
    const vals = mi ? topN([...state.metaIdx.values()].flat().flatMap(x => x[kind]), 999) : [];
    return vals.map(([v]) => `<button type="button" class="pill ${sel.has(v) ? 'on' : ''}" data-${attr}="${esc(v)}" aria-pressed="${sel.has(v)}">${esc(v)}</button>`).join('');
  };
  const g = chips('g', state.genres, 'genre'), m = chips('m', state.moods, 'mood');
  $('#fp-genres').innerHTML = g; $('#fp-moods').innerHTML = m;
  $('#fp-genre-row').hidden = !g; $('#fp-mood-row').hidden = !m;
}

async function loadMeta() {
  try {
    const obj = await metaIdb('readonly', s => s.get('main'));
    if (obj && obj.v === 1 && Array.isArray(obj.tracks)) { setMeta(obj); renderMetaUi(); updateSuggest(); }
  } catch { /* metadata is optional */ }
}

async function mergeMeta(done) {   // done: [{file, res}] in processing order; a format in newer data replaces its old titles, all other formats stay
  let tracks = state.meta ? state.meta.tracks : [];
  const names = { ...(state.meta ? state.meta.names : {}) };
  for (const d of done) {
    const keys = new Set(Object.keys(d.res.names));
    tracks = tracks.filter(t => !keys.has(t.f)).concat(d.res.tracks);
    Object.assign(names, d.res.names);
  }
  const obj = { v: 1, date: new Date().toISOString(), file: done.map(d => d.file.name).join(', '), names, tracks };
  let stored = true;
  try { await metaIdb('readwrite', s => s.put(obj, 'main')); } catch { stored = false; }
  clearMeta(); setMeta(obj); renderMetaUi(); updateSuggest();
  return stored;
}

async function importMeta(files) {   // one export file per format
  const done = [], problems = [];
  let noRelease = 0, badGender = 0, badCode = 0, badLang = 0;
  for (const file of files) {
    const res = parseMeta(parseCsvText(decodeCsv(await file.arrayBuffer())));
    if (res.error) { problems.push(`${esc(file.name)}: ${res.error}`); continue; }
    done.push({ file, res }); noRelease += res.noRelease; badGender += res.badGender; badCode += res.badCode; badLang += res.badLang;
  }
  if (!done.length) { showMessage('Import failed', problems.join('<br>')); return; }
  const stored = await mergeMeta(done);
  const mi = state.metaInfo;
  const perFormat = done.flatMap(d => Object.entries(d.res.names).map(([k, n]) => `${esc(n)} (${nf.format(d.res.tracks.filter(t => t.f === k).length)})`));
  showMessage('Metadata imported',
    `Imported: ${perFormat.join(', ')}. Now stored: ${nf.format(mi.titles)} titles for ${mi.formats} ${mi.formats === 1 ? 'format' : 'formats'}.`
    + (mi.unmatched.length ? ` Not matched to any format: ${mi.unmatched.slice(0, 6).map(([n, c]) => `${esc(n)} (${c})`).join(', ')}.` : '')
    + (problems.length ? `<br>${problems.join('<br>')}` : '')
    + (badCode ? ` ${nf.format(badCode)} unknown genre / mood / key codes were skipped.` : '')
    + (badGender ? ` ${nf.format(badGender)} rows have an unknown gender value (expected F, M or D / Female, Male, Duet) and are not counted in the gender split.` : '')
    + (badLang ? ` ${nf.format(badLang)} rows have an unknown language code (expected D, E, F, I or S) and are not counted in the language split.` : '')
    + (noRelease ? ` ${nf.format(noRelease)} rows have no release year and are never counted as being from the target years.` : '')
    + (stored ? ' The data stays on this device.' : ' It could not be saved on this device and is lost when you reload.'));
}

async function resetMeta() {
  try { await metaIdb('readwrite', s => s.delete('main')); } catch { /* nothing stored */ }
  clearMeta(); renderMetaUi(); updateSuggest();
}

function downloadMetaTemplate() {
  const csv = '\uFEFF' + ['Format;Category;Title;Artist;Release;Genres;Moods;Key;Energy;Gender',
    'AC - Main;A0;Example title one;Example Artist;2024-03-15;Pop|Dance;Happy|Energetic;C major;72;Female',
    'AC - Main;A2;Example title two;Other Artist;2012;Rock;Nostalgic;A minor;58;Male'].join('\r\n') + '\r\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = 'metadata-template.csv';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ============================================================
   Sync folder (File System Access API, Chrome/Edge on a computer)
   One folder holds the format exports and the clock exports. "Sync" reads the files that are new or changed
   since the last sync (name + size + modification time) and updates the metadata and the own clocks.
   Nothing is written to the folder, nothing is uploaded; formats without a file in the folder keep their data.
   ============================================================ */

state.sync = { dir: null, rec: { files: {}, date: null, summary: '' }, busy: false };
const syncStatus = t => { $('#sync-status').textContent = t; };

function updateSyncBar() {
  const s = state.sync;
  if (!FS_OK) { $('#sync-btn').hidden = $('#sync-now').hidden = $('#sync-all').hidden = true; syncStatus('Syncing a folder needs Chrome or Edge on a computer.'); return; }
  $('#sync-btn').textContent = s.dir ? 'Change sync folder' : 'Choose sync folder';
  $('#sync-now').hidden = $('#sync-all').hidden = !s.dir;
  if (!s.busy) syncStatus(!s.dir ? 'No sync folder chosen yet (format exports and clocks).' : `Folder: ${s.dir.name}${s.rec.date ? ` · last sync ${new Date(s.rec.date).toLocaleString('en-GB')} · ${s.rec.summary}` : ' · not synced yet'}`);
}

async function loadSync() {
  try {
    const [h, rec] = await Promise.all([metaIdb('readonly', s => s.get('syncdir')), metaIdb('readonly', s => s.get('syncrec'))]);
    if (h && h.kind === 'directory') state.sync.dir = h;
    if (rec && rec.files) state.sync.rec = rec;
  } catch { /* sync is optional */ }
  updateSyncBar();
}

async function chooseSyncFolder() {
  try {
    const h = await showDirectoryPicker({ id: 'posmf-sync', mode: 'read' });
    state.sync.dir = h; state.sync.rec = { files: {}, date: null, summary: '' };
    await metaIdb('readwrite', s => s.put(h, 'syncdir'));
  } catch (e) { if (e && e.name !== 'AbortError') showMessage('Oops …', 'The folder could not be opened.'); return; }
  await syncFolder({ force: true });
}

function missingClocks() {   // formats without any clock, and formats that still only have the clock of the sheet
  const none = [], sheetOnly = [];
  for (const f of state.data.formats) {
    const e = state.customClocks[f.name], own = e && e.lists && e.lists.some(l => l.labels.some(Boolean));
    if (f.clock ? !(e && e.std) : !own) none.push(f.name);
  }
  return { none, sheetOnly };
}

function showMissingClocks(m) {
  const list = a => `<ul>${a.slice(0, 40).map(n => `<li>${esc(n)}</li>`).join('')}${a.length > 40 ? `<li>… and ${a.length - 40} more</li>` : ''}</ul>`;
  const parts = [];
  if (m.none.length) parts.push(`<strong>No broadcast clock yet (${m.none.length}):</strong>${list(m.none)}Add a clock file for each of them to the sync folder.`);
  if (m.sheetOnly.length) parts.push(`<strong>No clock file in the sync folder (${m.sheetOnly.length}), still the clock of the sheet:</strong>${list(m.sheetOnly)}`);
  if (parts.length) showMessage('Missing broadcast clocks', parts.join('<br>'));
}

async function syncFolder({ force = false, silent = false } = {}) {   // silent: at start-up, only if the browser still allows the folder
  const sy = state.sync, dir = sy.dir;
  if (!dir || sy.busy) return;
  try {
    let perm = await dir.queryPermission({ mode: 'read' });
    if (perm !== 'granted' && !silent) perm = await dir.requestPermission({ mode: 'read' });
    if (perm !== 'granted') { if (!silent) syncStatus('No access to the folder.'); return; }
  } catch { return; }
  sy.busy = true; syncStatus('Syncing …');
  const exportsDone = [], clocksDone = [], notes = [];
  let unchanged = 0;
  try {
    const seen = {}, changed = [], clk = {};
    if (sy.rec.clk && !force) for (const [n, fm] of Object.entries(sy.rec.clk)) clk[n] = fm;
    if (!sy.rec.clk) force = true;   // first sync with this version: read everything once so clock files are recorded
    for await (const [name, h] of dir.entries()) {
      if (h.kind !== 'file' || !/\.(txt|csv|xml)$/i.test(name)) continue;
      const file = await h.getFile(), sig = `${file.lastModified}:${file.size}`;
      seen[name] = sig;
      if (force || sy.rec.files[name] !== sig) changed.push({ name, file }); else unchanged++;
    }
    changed.sort((a, b) => a.file.lastModified - b.file.lastModified);   // the newest file of a format is applied last and wins
    const metaDone = [], unknown = [];
    for (const { name, file } of changed) {
      if (file.size > 30e6) { notes.push(`${name} is too large`); continue; }
      const text = decodeCsv(await file.arrayBuffer());
      if (/<mmClock[\s>]/.test(text)) {   // clock export
        const info = clockFileInfo(name);
        if (!info) { unknown.push(name); continue; }
        const r = clockItemsOf(name, text, info);
        notes.push(...r.problems.map(p => p.replace(/&[a-z]+;/g, '')));
        if (r.items.length) { clk[name] = info.format.name; applyClockItems(info.format, r.items, { replaceAll: info.whole }); clocksDone.push(...r.items.map(x => x.name)); }
      } else {   // format export
        const res = parseMeta(parseCsvText(text));
        if (res.error) { unknown.push(name); continue; }
        metaDone.push({ file, res });
        exportsDone.push(...Object.values(res.names));
      }
    }
    for (const n of Object.keys(clk)) if (!(n in seen)) delete clk[n];
    const keep = new Set(Object.values(clk));
    const removed = Object.keys(state.customClocks).filter(k => !keep.has(k));   // clocks without a file in the folder are deleted
    removed.forEach(k => delete state.customClocks[k]);
    if (removed.length) { saveCustomClocks(); }
    if (metaDone.length) await mergeMeta(metaDone);
    if (clocksDone.length) saveCustomClocks();
    sy.rec = { ...sy.rec, clk };
    if ($('#clockdlg').open) { if (removed.length && state.clockFormat && !clockOfFormat(state.clockFormat)) state.clockMode = 'std'; renderClocks(); }
    updateSuggest();
    const gone = Object.keys(sy.rec.files).filter(n => !(n in seen));
    if (unknown.length) notes.push(`not recognised: ${unknown.slice(0, 4).join(', ')}${unknown.length > 4 ? ' …' : ''}`);
    if (gone.length) notes.push(`no longer in the folder: ${gone.length} file(s), their data was kept`);
    if (metaDone.length) { const mi = state.metaInfo; if (mi && mi.unmatched.length) notes.push(`export not matched to a format: ${mi.unmatched.slice(0, 3).map(([n]) => n).join(', ')}`); }
    const parts = [];
    if (exportsDone.length) parts.push(`${exportsDone.length} export${exportsDone.length === 1 ? '' : 's'} (${[...new Set(exportsDone)].slice(0, 4).join(', ')}${new Set(exportsDone).size > 4 ? ' …' : ''})`);
    if (clocksDone.length) parts.push(`${clocksDone.length} clock${clocksDone.length === 1 ? '' : 's'} (${clocksDone.slice(0, 4).join(', ')}${clocksDone.length > 4 ? ' …' : ''})`);
    if (removed.length) parts.push(`${removed.length} clock${removed.length === 1 ? '' : 's'} without a file removed`);
    if (!parts.length) parts.push('everything up to date');
    if (unchanged) parts.push(`${unchanged} unchanged`);
    const miss = missingClocks();
    if (miss.none.length) notes.push(`${miss.none.length} format${miss.none.length === 1 ? '' : 's'} without a broadcast clock`);
    if (miss.sheetOnly.length) notes.push(`${miss.sheetOnly.length} without a clock file`);
    sy.rec = { files: seen, clk, date: new Date().toISOString(), summary: [...parts, ...notes].join(' · ') };
    try { await metaIdb('readwrite', s => s.put(sy.rec, 'syncrec')); } catch { /* the next sync simply reads again */ }
    if (!silent) showMissingClocks(miss);   // at start-up only the status line mentions them
  } catch (e) {
    notes.push('the folder could not be read completely');
    sy.rec = { ...sy.rec, summary: notes.join(' · ') };
  } finally {
    sy.busy = false; updateSyncBar();
  }
}

/* ============================================================
   Routing
   ============================================================ */

const TABS = ['formats', 'formative', 'calculator'];
const TAB_TITLE = { formats: 'Formats', formative: 'Formative Period', calculator: 'Calculator' };
function route() {
  const tab = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'formats';
  TABS.forEach(t => {
    $('#view-' + t).hidden = t !== tab;
    const a = $(`.tabs a[data-tab="${t}"]`);
    if (t === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  document.title = `${TAB_TITLE[tab]} – P.O.S. Music Formats`;
  if (tab === 'formative' && state.data) updateSuggest();   // clock edits may have changed the figures
}

/* ============================================================
   Formats list
   ============================================================ */

const GROUP_ORDER = ['scheduled', 'random', 'fitness', 'seasonal', 'royalty-free', 'ai'];

// HQ formats: the 3-digit format number starts with 7 (own number or the number of its HQ version)
const isHQ = f => [f.number, f.hq && f.hq.number].some(n => /^7\d{2}(\D|$)/.test(String(n || '').trim()));

function visibleFormats() {
  const { q, site, group, s5000, hq } = state.filters;
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  return state.data.formats.filter(f => {
    if (site && f.site !== site) return false;
    if (group && f.group !== group) return false;
    if (s5000 && !/^yes/i.test(f.s5000)) return false;
    if (hq && !isHQ(f)) return false;
    if (terms.length) {
      const hay = `${f.name} ${f.number} ${f.pool} ${f.notes} ${f.cycle} ${f.profile || ''} ${GROUP_LABEL[f.group]}`.toLowerCase();
      if (!terms.every(t => hay.includes(t))) return false;
    }
    return true;
  }).sort((a, b) => String(a.name).localeCompare(String(b.name), 'en', { numeric: true, sensitivity: 'base' }) || a.id - b.id);
}

const multiSite = () => new Set(state.data.formats.map(f => f.site)).size > 1;

function renderChips() {
  const sites = [...new Set(state.data.formats.map(f => f.site))];
  $('#site-chips').innerHTML = (sites.length > 1 ? ['', ...sites] : []).map(v => {
    const on = state.filters.site === v;
    return `<button class="pill ${on ? 'on' : ''}" data-site="${esc(v)}" aria-pressed="${on}" type="button">${v ? esc(v) : 'All sites'}</button>`;
  }).join('') + `<button class="pill ${state.filters.s5000 ? 'on' : ''}" data-s5000="1" aria-pressed="${state.filters.s5000}" type="button">s5000</button>`
    + `<button class="pill pill-hq ${state.filters.hq ? 'on' : ''}" data-hq="1" aria-pressed="${state.filters.hq}" type="button">HQ</button>`;
}

function itemHtml(f, running) {
  const playing = state.playing && state.playing.id === f.id;
  const open = state.expanded.has(f.id);
  const pool = [f.pool, multiSite() ? f.site : ''].filter(Boolean).map(esc).join(' · ');
  return `<div class="item ${playing ? 'playing' : ''} ${open ? 'open' : ''}" data-id="${f.id}" tabindex="0" role="button" aria-expanded="${open}" aria-label="${esc(f.name)}, show number and pool">
    <button class="play" data-play="${f.id}" tabindex="-1" aria-label="${playing && running ? 'Pause' : 'Play'} sample ${esc(f.name)}">${playing && running ? ICON.pause : ICON.play}</button>
    <div class="item-main"><div class="item-name">${esc(f.name)}</div><div class="item-sub"><span class="i-num">${f.number ? '#' + esc(f.number) : ''}</span><span class="i-pool">${pool}</span><span class="i-links"><button type="button" class="linkbtn" data-detail="${f.id}">More details</button><button type="button" class="linkbtn" data-clock-open="${f.id}">Broadcast Clock</button></span></div></div>
    <div class="item-end">${f.tracks != null ? `<strong>${nf.format(f.tracks)}</strong>tracks` : ''}</div>
  </div>`;
}

const CARD_TITLE = {
  scheduled: 'Rights-Managed formats', random: 'Random formats', fitness: 'Fitness formats',
  'royalty-free': 'Royalty-free formats', ai: 'AI formats', seasonal: 'Seasonal formats'
};
// same arrangement as the Excel sheet: left column / right column
const COLUMNS = [['scheduled', 'royalty-free', 'ai']];   // page 1: the cards stand one below the other, full width

// a number range such as "720-727" stands for several formats (8 here); all other entries count once
const formatWeight = f => { const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(String(f.number || '')); return m && +m[2] >= +m[1] ? +m[2] - +m[1] + 1 : 1; };

function cardHtml(g, items, running) {
  return `<details class="fcard" data-group="${g}" ${state.collapsed.has(g) ? '' : 'open'}>
    <summary><span class="fc-title">${CARD_TITLE[g]}</span><span class="fc-count">${items.reduce((n, f) => n + formatWeight(f), 0)}</span></summary>
    <div class="fbody"><div class="fhead" aria-hidden="true"><span></span><span>Name</span><span>Number</span><span>Pool</span><span></span><span>Tracks</span></div>${items.map(f => itemHtml(f, running)).join('')}</div>
  </details>`;
}

function renderFormats() {
  if (!state.data) return;
  renderChips();
  const list = visibleFormats();
  const running = !$('#audio').paused;
  const tops = {};                                   // keep scroll position inside the cards
  document.querySelectorAll('#list .fcard').forEach(c => { tops[c.dataset.group] = c.querySelector('.fbody').scrollTop; });
  if (!list.length) { $('#list').innerHTML = '<p class="empty">No formats match your search.</p>'; return; }
  $('#list').innerHTML = COLUMNS.map(col => {
    const cards = col.map(g => {
      const items = list.filter(f => f.group === g);
      return items.length ? cardHtml(g, items, running) : '';
    }).join('');
    return cards ? `<div class="col">${cards}</div>` : '';
  }).join('');
  document.querySelectorAll('#list .fcard').forEach(c => { if (tops[c.dataset.group]) c.querySelector('.fbody').scrollTop = tops[c.dataset.group]; });
}

function toggleItem(item) {   // number and pool are shown inside the card only after a click
  const id = +item.dataset.id, open = !state.expanded.has(id);
  state.expanded.clear();                      // only one format is open at a time
  document.querySelectorAll('#list .item.open').forEach(el => { el.classList.remove('open'); el.setAttribute('aria-expanded', 'false'); });
  if (open) state.expanded.add(id);
  item.classList.toggle('open', open); item.setAttribute('aria-expanded', open);
}

function metaHtml(f) {   // titles per format and category from the imported CSV
  const m = metaStats(f);
  if (!m) return '';
  const top = a => a.map(([v, n]) => `${esc(v)} (${nf.format(n)})`).join(' · ');
  const rows = [
    ['Titles', nf.format(m.total)], ['Per category', top(m.cats)],
    ['Release', m.from != null ? (m.from === m.to ? String(m.from) : `${m.from}–${m.to}`) : ''],
    ['Energy (avg., 1–10)', m.energy != null ? new Intl.NumberFormat('en-GB', { maximumFractionDigits: 1 }).format(m.energy) : ''],
    ['Gender', m.nGender ? m.gender.map(([v, n]) => `${esc(v)} ${new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 }).format(n / m.nGender * 100)} %`).join(' · ') : ''],
    ['Language', m.nLang ? m.langs.map(([v, n]) => `${esc(v)} ${new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 }).format(n / m.nLang * 100)} %`).join(' · ') : ''],
    ['Top artists', top(m.artists)],
    ['Keys', top(m.keys)], ['Genres', top(m.genres)], ['Moods', top(m.moods)]
  ].filter(([, v]) => v);
  return `<h3>Track metadata (CSV)</h3><dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
}

function showDetail(id) {
  const f = state.data.formats[id];
  const p = f.profile && state.data.profiles.find(x => x.name === f.profile);
  $('#d-title').textContent = f.name;
  const yes = /^yes/i.test(f.s5000);
  const kv = [
    ['Number', f.number], ['Pool', f.pool], ['Tracks', f.tracks != null ? nf.format(f.tracks) : ''],
    ['HQ version', f.hq ? [f.hq.number ? 'Number ' + f.hq.number : '', f.hq.pool ? 'Pool ' + f.hq.pool : ''].filter(Boolean).join(' · ') : ''],
    ['Update', f.cycle + (f.cycleNote ? ' (+ weekly main songs)' : '')], ['s5000', f.s5000],
    ['Date', f.date ? new Date(f.date).toLocaleDateString('en-GB') : '']
  ].filter(([, v]) => v);
  $('#d-body').innerHTML = `
    <div class="tags"><span class="tag">${esc(GROUP_LABEL[f.group])}</span>${multiSite() ? `<span class="tag">${esc(f.site)}</span>` : ''}${yes ? '<span class="tag yes">s5000</span>' : ''}${isHQ(f) ? '<span class="tag hq">HQ</span>' : ''}</div>
    <button class="btn" data-play="${f.id}" type="button">▶ Play sample</button>
    <dl class="kv">${kv.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
    ${f.notes ? `<p class="notes">${esc(f.notes)}</p>` : ''}
    ${metaHtml(f)}
    ${p ? `<h3>Profile · ${esc(p.name)}</h3>
      <p>${esc(p.description)}</p>
      <dl class="kv">
        <dt>Artists</dt><dd>${p.artists.map(esc).join(', ')}</dd>
        <dt>Sector</dt><dd>${esc(p.sector)}</dd>
        <dt>Target group</dt><dd>${esc(p.target)}</dd>
      </dl>` : ''}`;
  $('#detail').showModal();
}

/* ============================================================
   Sample player
   Samples are NOT part of the repository. Set meta.sampleBase in the
   (encrypted) data to the place where they are hosted, e.g. an
   internal https server. Default: samples/ next to the app.
   ============================================================ */

const ICON = {   // inline SVG so the symbols are exactly centred in the round buttons
  play: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M8 5.2v13.6L19 12z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z" fill="currentColor"/></svg>',
  stop: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6.5 6.5h11v11h-11z" fill="currentColor"/></svg>'
};
const audio = $('#audio');
$('#p-toggle').innerHTML = ICON.play; $('#p-stop').innerHTML = ICON.stop;

function sampleUrl(f) {
  const base = (state.data.meta.sampleBase || 'samples/').replace(/\/?$/, '/');
  return base + encodeURIComponent(f.sample) + '.mp3';
}

/* ---- sample folder on the network drive (File System Access API, Chrome/Edge) ----
   The browser cannot open \\server\share paths itself. The user picks the folder once;
   the handle is kept in IndexedDB. The MP3s stay on the drive and are never uploaded. */
const FS_OK = 'showDirectoryPicker' in window;
const saveDir = h => idbOp('readwrite', s => s.put(h, 'samples'));
const loadDir = () => idbOp('readonly', s => s.get('samples'));
const keyOf = name => name.normalize('NFC').toLowerCase();

async function buildDirMap() {
  const map = new Map();
  for await (const [name, h] of state.dir.entries()) {
    if (h.kind === 'file' && /\.mp3$/i.test(name)) map.set(keyOf(name.replace(/\.mp3$/i, '')), h);
  }
  state.dirMap = map;
}

function updateSampleBar() {
  const btn = $('#sample-btn'), st = $('#sample-status');
  if (!FS_OK) { btn.hidden = true; st.textContent = 'Playing samples from a network drive needs Chrome or Edge on a computer.'; return; }
  btn.textContent = state.dir ? 'Change sample folder' : 'Choose sample folder';
  st.textContent = state.dir ? `Folder: ${state.dir.name}${state.dirMap ? ` · ${state.dirMap.size} files` : ''}` : 'No sample folder chosen yet.';
}

async function chooseSampleFolder() {
  try {
    const h = await showDirectoryPicker({ id: 'posmf-samples', mode: 'read' });
    state.dir = h; await saveDir(h); await buildDirMap();
  } catch (e) { if (e && e.name !== 'AbortError') showMessage('Oops …', 'The folder could not be opened.'); return false; }
  updateSampleBar(); return true;
}

async function ensureDirAccess() {   // must run inside a click (permission prompt)
  if (!state.dir) return false;
  let perm = await state.dir.queryPermission({ mode: 'read' });
  if (perm !== 'granted') perm = await state.dir.requestPermission({ mode: 'read' });
  if (perm !== 'granted') return false;
  if (!state.dirMap) await buildDirMap();
  updateSampleBar(); return true;
}

let blobUrl = null;
async function resolveSample(f) {   // -> {url, modified} or null
  if (FS_OK && !state.dir && !state.data.meta.sampleBase) { if (!(await chooseSampleFolder())) return undefined; }
  if (state.dir) {
    try { if (!(await ensureDirAccess())) return undefined; } catch { return undefined; }
    let h = state.dirMap.get(keyOf(f.sample));
    if (!h) { await buildDirMap(); h = state.dirMap.get(keyOf(f.sample)); }   // folder may have changed
    if (!h) return null;
    try {
      const file = await h.getFile();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      blobUrl = URL.createObjectURL(file);
      return { url: blobUrl, modified: new Date(file.lastModified).toISOString() };
    } catch { return null; }
  }
  const url = sampleUrl(f);
  if (new URL(url, location.href).origin !== location.origin) return { url, modified: '' };   // existence check only possible same-origin
  try {
    const head = await fetch(url, { method: 'HEAD' });
    if (!head.ok || /text\/html/i.test(head.headers.get('content-type') || '')) return null;
    return { url, modified: head.headers.get('last-modified') || '' };
  } catch { return null; }
}

function showMessage(title, html) {
  $('#m-title').textContent = title;
  $('#m-body').innerHTML = `<p>${html}</p>`;
  const d = $('#msg'); if (!d.open) d.showModal();
}

async function playFormat(id) {
  const f = state.data.formats[id];
  if (state.playing && state.playing.id === id) {
    if (audio.paused) audio.play().catch(() => {}); else stopPlayer();   // pause in the list closes the player
    return;
  }
  stopPlayer();
  const res = await resolveSample(f);
  if (res === undefined) return;            // cancelled / no permission
  if (res === null) {
    showMessage('Oops …', `No sampler available for this format:<br><br><strong>${esc(f.name)}</strong><br><br>Please contact the music editorial team.`);
    return;
  }
  const { url, modified } = res;
  state.playing = f;
  audio.src = url;
  $('#p-title').textContent = f.name;
  $('#p-meta').textContent = modified ? 'Created: ' + new Date(modified).toLocaleDateString('en-GB') : '';
  $('#player').hidden = false;
  try { await audio.play(); } catch { /* handled by error event */ }
  renderFormats();
  if ($('#detail').open) $('#detail').close();
}

function stopPlayer() {
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  state.playing = null;
  $('#player').hidden = true;
  $('#p-seek').value = 0; seekFill();
  $('#p-time').textContent = '0:00';
  renderFormats();
}

const fmtTime = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
audio.addEventListener('play', () => { $('#p-toggle').innerHTML = ICON.pause; renderFormats(); });
audio.addEventListener('pause', () => { $('#p-toggle').innerHTML = ICON.play; if (state.playing) renderFormats(); });
audio.addEventListener('ended', stopPlayer);
audio.addEventListener('error', () => {
  if (!state.playing) return;
  const n = state.playing.name; stopPlayer();
  showMessage('Oops …', `No sampler available for this format:<br><br><strong>${esc(n)}</strong><br><br>Please contact the music editorial team.`);
});
let seeking = false;   // true only while the slider is being dragged (focus alone must not freeze the progress)
const seekFill = () => $('#p-seek').style.setProperty('--p', ($('#p-seek').value / 10) + '%');
const showTime = () => { $('#p-time').textContent = audio.duration ? `${fmtTime(audio.currentTime)} / ${fmtTime(audio.duration)}` : '0:00'; };
audio.addEventListener('timeupdate', () => {
  if (!audio.duration || seeking) return;
  $('#p-seek').value = Math.round(audio.currentTime / audio.duration * 1000);
  seekFill(); showTime();
});
audio.addEventListener('loadedmetadata', showTime);
$('#p-seek').addEventListener('pointerdown', () => { seeking = true; });
['pointerup', 'pointercancel', 'blur'].forEach(ev => $('#p-seek').addEventListener(ev, () => { seeking = false; }));
$('#p-seek').addEventListener('input', e => {
  if (!audio.duration) return;
  audio.currentTime = e.target.value / 1000 * audio.duration;   // jump immediately, also while dragging
  seekFill(); showTime();
});
$('#p-toggle').addEventListener('click', () => { if (audio.paused) audio.play().catch(() => {}); else audio.pause(); });
$('#p-stop').addEventListener('click', stopPlayer);

/* ============================================================
   Broadcast Clock (sheet "broadcast clock")
   Rotation counts and shares are derived from the two position
   tables of each clock (same logic as the Excel COUNTIF formulas).
   ============================================================ */

const catCode = label => String(label).split(' - ')[0].trim();
const catColor = label => { const k = state.data.clockColors, c = catCode(label); return k[c] || k[c.replace(/\d+$/, '')] || '#888888'; };   // GP1 / GP2 use the colour of GP
const pct1 = new Intl.NumberFormat('en-GB', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

function colorize(root) {   // colours are applied through the CSS object model (inline style attributes are blocked by the CSP)
  root.querySelectorAll('[data-color]').forEach(el => {
    const hex = el.dataset.color;
    el.style.setProperty('--c', hex);
    const n = parseInt(hex.slice(1), 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
    if ((0.299 * r + 0.587 * g + 0.114 * b) > 150) el.classList.add('dark-ink');
  });
  root.querySelectorAll('[data-w]').forEach(el => el.style.setProperty('--w', el.dataset.w + '%'));
}

const CLOCK_KEY = 'posmf.clocks.v1';   // local edits of the position tables (this device only)
const loadClockEdits = () => { try { return JSON.parse(localStorage.getItem(CLOCK_KEY)) || {}; } catch { return {}; } };
const saveClockEdits = () => { try { localStorage.setItem(CLOCK_KEY, JSON.stringify(state.clockEdits)); } catch { /* storage unavailable */ } };

/* ---- clocks created by the user for formats that have none ----
   Stored per format name: {lists: [{num, name, labels: [...]}], cats: [...]}; an empty label is a position that has not been assigned yet.
   cats = categories taken from the imported clock files (in file order); without it the categories of the standard clocks are offered. */
const CUSTOM_KEY = 'posmf.customclocks.v1';
const clockName = (format, n) => `${format}_Clock_${n}`;   // naming scheme of the exports: Format-Name_Clock-Name_Clock-Number
const loadCustomClocks = () => {
  let all = {};
  try { all = JSON.parse(localStorage.getItem(CUSTOM_KEY)) || {}; } catch { return {}; }
  for (const [fmt, e] of Object.entries(all)) {   // older version: two lists c1 / c2
    if (!e.lists && Array.isArray(e.c1)) all[fmt] = { lists: [{ num: 1, name: clockName(fmt, 1), labels: e.c1 }, { num: 2, name: clockName(fmt, 2), labels: e.c2 || [] }] };
  }
  return all;
};
const saveCustomClocks = () => { try { localStorage.setItem(CUSTOM_KEY, JSON.stringify(state.customClocks)); } catch { /* storage unavailable */ } };
const MAX_POS = 60;

function allCategories() {   // every category label used by the standard clocks (first occurrence order)
  return [...new Set((state.data.clocks || []).flatMap(c => c.categories))];
}
function customClockOf(f) {
  const e = f && state.customClocks[f.name];
  if (!e) return null;
  const own = e.cats && e.cats.length;
  const used = e.lists.flatMap(l => l.labels);
  return { id: 'custom:' + f.name, name: f.name, custom: true, lists: e.lists, imported: !!own,
    categories: [...new Set([...(own ? e.cats : allCategories()), ...used].filter(Boolean))], focus: '', audience: '' };
}
/* MusicMaster clock export (XML, <mmDataExchange>): every <mmClock> is "Clock_1" / "Clock_2"; each category element is one position */
function parseClockFile(text) {
  if (text.length > 2e6) return { error: 'The file is too large for a clock export.' };
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) return { error: 'The file is not a valid clock export (XML).' };
  const clocks = [];
  doc.querySelectorAll('mmClock').forEach(el => {
    const name = el.getAttribute('clockName') || '', code = el.getAttribute('clockCode') || '';
    const num = +((/(\d+)\s*$/.exec(name) || /(\d+)\s*$/.exec(code) || [])[1]);
    const labels = [];
    el.querySelectorAll('element').forEach(e => {
      const cat = [...e.querySelectorAll('property')].find(p => p.getAttribute('id') === 'CAT');
      if (!cat) return;   // not a category position
      const own = [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join('').trim();
      labels.push(own || (cat.textContent || '').trim());
    });
    clocks.push({ name, num: num || null, labels });
  });
  if (!clocks.length) return { error: 'No clock found in the file (expected <mmClock> elements).' };
  return { clocks };
}

function clockFileInfo(fileName) {   // -> {format, whole} or null; the format is matched ignoring case, hyphens and spaces
  const base = fileName.replace(/\.[^.]+$/, '');
  const find = n => state.data.formats.find(f => plain(f.name) === plain(n)) || null;
  const w = /^clocks?[_\s-]+(.+)$/i.exec(base);          // "Clocks_AC - Main": every clock of the format is in this file
  if (w && find(w[1])) return { format: find(w[1]), whole: true };
  const m = /^(.*)_([^_]+)_(\d+)$/.exec(base);           // "AC - Main_Young_Clock_1": one clock per file
  if (m && find(m[1])) return { format: find(m[1]), whole: false };
  return null;
}

function clockItemsOf(fileName, text, info) {   // clock export -> [{num, name, labels, cut}]; clocks of a whole-format file are named Format_Clock-Name
  const base = fileName.replace(/\.[^.]+$/, '');
  const res = parseClockFile(text);
  if (res.error) return { items: [], problems: [`${esc(fileName)}: ${res.error}`] };
  const whole = info && info.whole;
  const items = [], problems = [];
  for (const c of res.clocks) {
    const labels = c.labels.slice(0, MAX_POS);
    if (!labels.length) { problems.push(`${esc(fileName)}: ${esc(c.name || 'clock')} has no category positions.`); continue; }
    const title = whole ? `${info.format.name}_${c.name || 'Clock'}` : (res.clocks.length > 1 ? (c.name || base) : base);   // otherwise: named like the file
    const num = whole ? c.num : +((/_(\d+)$/.exec(title) || /(\d+)\s*$/.exec(title) || /(\d+)\s*$/.exec(c.name) || [])[1]) || null;
    items.push({ num, name: title, labels, cut: c.labels.length > MAX_POS });
  }
  return { items, problems };
}

function applyClockItems(f, items, { replaceAll = false } = {}) {   // puts imported clocks into the clock of format f; returns one line per clock
  // replaceAll: the file holds every clock of the format, so the old clocks are dropped first
  // a format with a standard clock gets it replaced (std flag); clock numbers within a format are unique
  const cur = replaceAll || !state.customClocks[f.name] ? { lists: [], cats: [] } : state.customClocks[f.name];
  const done = [];
  for (const x of items) {
    let num = x.num;
    if (!num || (replaceAll && cur.lists.some(l => l.num === num))) num = Math.max(0, ...cur.lists.map(l => l.num)) + 1;
    const at = cur.lists.findIndex(l => l.num === num);
    const entry = { num, name: x.name, labels: x.labels };
    if (at >= 0) cur.lists[at] = entry; else cur.lists.push(entry);   // the same clock number replaces its old list
    cur.cats = [...new Set([...(cur.cats || []), ...x.labels])];       // categories: order of the imported files
    done.push(`${esc(x.name)}: ${x.labels.length} positions${x.cut ? `, only the first ${MAX_POS} were taken` : ''}`);
  }
  cur.lists.sort((a, b) => a.num - b.num);
  if (f.clock) cur.std = true; else delete cur.std;
  if (done.length) state.customClocks[f.name] = cur;
  return done;
}

async function importClockFiles(files) {   // any number of clocks into the clock of the format shown in the dialog
  const f = state.clockFormat;
  if (!f) return;
  const items = [], problems = [];
  for (const file of files) { const r = clockItemsOf(file.name, await file.text()); items.push(...r.items); problems.push(...r.problems); }
  const done = applyClockItems(f, items);
  if (done.length) { saveCustomClocks(); renderClocks(); updateSuggest(); }
  showMessage(done.length ? 'Clock imported' : 'Import failed', [...done, ...problems].join('<br>'));
}

function resizeList(list, n) { n = Math.max(1, Math.min(MAX_POS, n | 0)); return list.length >= n ? list.slice(0, n) : list.concat(Array(n - list.length).fill('')); }

function clockSets(c) {   // the position lists of a clock: [{key, title, labels}] (own clocks: the stored lists themselves, any number)
  if (c.custom) return c.lists.map((l, i) => ({ key: 'k' + i, title: l.name, labels: l.labels }));
  const { c1, c2 } = clockLists(c);
  return [{ key: 'c1', title: 'Clock 1', labels: c1 }, { key: 'c2', title: 'Clock 2', labels: c2 }];
}

function clockLists(c) {   // working copy of a standard clock: the user's edits, otherwise the original positions
  const e = state.clockEdits[c.id];
  const ok = (arr, orig) => Array.isArray(arr) && arr.length === orig.length && arr.every(x => c.categories.includes(x));
  return { c1: e && ok(e.c1, c.clock1) ? e.c1 : c.clock1.slice(), c2: e && ok(e.c2, c.clock2) ? e.c2 : c.clock2.slice() };
}

function clockList(title, key, labels, editable) {
  const colors = state.data.clockColors, c = currentClock();
  return `<section class="fcard static">
    <div class="fc-head"><span class="fc-title">${esc(title)}</span><span class="fc-count">${labels.length}</span></div>
    <ol class="poslist">
      ${labels.map((l, i) => `<li><span class="pn">${i + 1}</span>${editable
        ? `<select class="cat" data-list="${key}" data-i="${i}" data-color="${catColor(l)}" aria-label="${esc(title)} position ${i + 1}">${c.custom ? `<option value=""${l === '' ? ' selected' : ''}>– select –</option>` : ''}${c.categories.map(o => `<option value="${esc(o)}"${o === l ? ' selected' : ''}>${esc(o)}${exportPeriod(o) ? ` ${exportPeriod(o)}` : ''}</option>`).join('')}</select>`
        : `<span class="cat" data-color="${catColor(l)}">${esc(l)}</span>`}</li>`).join('')}
    </ol>
    ${editable ? `<div class="pies" data-pie="${key}">${pieSvg(title, labels)}</div>` : ''}
  </section>`;
}

function overrideOf(std, e) {   // standard clock whose positions were replaced by the synced clock files (id, xmas variants and descriptions stay)
  const used = e.lists.flatMap(l => l.labels);
  return { ...std, custom: true, synced: true, imported: true, lists: e.lists, alt: undefined, clock1: undefined, clock2: undefined,
    categories: [...new Set([...(e.cats || []), ...used].filter(Boolean))] };
}
const syncActive = () => !!(state.sync && state.sync.dir && state.sync.rec && state.sync.rec.clk);
function clockOfFormat(f) {   // the clock shown and rated for a format: standard, standard replaced by synced files, or own clock
  const std = f.clock ? (state.data.clocks || []).find(c => c.id === f.clock) : null;
  const e = state.customClocks[f.name];
  if (std) return e && e.std ? overrideOf(std, e) : (syncActive() ? null : std);   // after a sync only clocks that exist as files are shown
  return customClockOf(f);
}
const baseClock = () => state.clockFormat ? clockOfFormat(state.clockFormat) : (state.data.clocks || []).find(x => x.id === state.clockId);
const currentClock = () => {   // the clock shown in the dialog: standard, or one of the xmas weeks (own id so its edits are stored separately)
  const b = baseClock();
  if (b && state.clockMode === 'xmas' && b.xmas) {
    const x = b.xmas.find(w => w.week === state.xmasWeek) || b.xmas[0];
    state.xmasWeek = x.week;
    return { ...b, id: `${b.id}:xmas:${x.week}`, categories: x.categories, clock1: x.clock1, clock2: x.clock2, alt: undefined, custom: false, synced: false, lists: undefined, imported: false };
  }
  return b;
};

function pieSvg(title, list) {   // donut with one equal slice per position, in list order; fill is a presentation attribute (allowed by the CSP)
  const colors = state.data.clockColors, n = list.length, R = 50, r = 28, cx = 60, cy = 60;
  const pt = (ang, rad) => `${(cx + rad * Math.sin(ang)).toFixed(3)} ${(cy - rad * Math.cos(ang)).toFixed(3)}`;
  const step = 2 * Math.PI / n;
  const out = list.map((label, i) => {
    const a0 = i * step, a1 = (i + 1) * step;
    return `<path fill="${catColor(label)}" stroke="var(--surface, #fff)" stroke-width="1" d="M${pt(a0, R)}A${R} ${R} 0 0 1 ${pt(a1, R)}L${pt(a1, r)}A${r} ${r} 0 0 0 ${pt(a0, r)}Z"><title>${i + 1}: ${esc(label || 'not assigned')}</title></path>`;
  }).join('');
  return `<figure class="pie"><svg viewBox="0 0 120 120" role="img" aria-label="${esc(title)} positions">${out}<text x="60" y="64" text-anchor="middle" class="pie-n">${n}</text></svg><figcaption>${esc(title)}</figcaption></figure>`;
}

function exportPeriod(label) {   // release period of the category in the imported export of the format shown ("SP - SoftPop" -> "1977-2026"); '' if unknown or already part of the label
  const t = state.clockFormat && state.metaIdx && state.metaIdx.get(state.clockFormat.id);
  if (!t || /\d{4}\s*-\s*\d{4}\s*$/.test(label)) return '';
  const ys = t.filter(x => x.y && plain(x.c || '') === plain(catCode(label))).flatMap(x => x.y);
  return ys.length ? `${Math.min(...ys)}-${Math.max(...ys)}` : '';
}
function periodsHtml(c) {   // evaluation of the clock: release period of every category, read from the export of the format
  const f = state.clockFormat, t = f && state.metaIdx && state.metaIdx.get(f.id);
  if (!t || !t.length) return '';
  const sets = clockSets(c), cats = [...new Set(sets.flatMap(x => x.labels).filter(Boolean))];
  const nf = new Intl.NumberFormat('en-GB');
  const rows = cats.map(label => {
    const own = t.filter(x => plain(x.c || '') === plain(catCode(label))), ys = own.filter(x => x.y).flatMap(x => x.y);
    const pos = sets.map(x => x.labels.filter(l => l === label).length);
    const per = ys.length ? `${Math.min(...ys)}-${Math.max(...ys)}` : /\d{4}\s*-\s*\d{4}\s*$/.test(label) ? 'in the clock name' : '–';
    return `<tr><td><span class="dot" data-color="${catColor(label)}"></span>${esc(label)}</td>${pos.map(n => `<td class="num">${n}</td>`).join('')}<td class="num">${own.length ? nf.format(own.length) : '–'}</td><td class="num">${per}</td></tr>`;
  }).join('');
  return `<section class="fcard static" id="per-card"><div class="fc-head"><span class="fc-title">Release periods (from the export)</span></div>
    <div class="per-wrap"><table class="rot per"><thead><tr><th>Category</th>${sets.map(x => `<th>${esc(x.title)}</th>`).join('')}<th>Titles</th><th>Release period</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="hint per-note">Positions per clock, titles of the category in the export, oldest to youngest release year of these titles.</p></section>`;
}
function rotationHtml(c) {
  const sets = clockSets(c);
  const rows = c.categories.map(label => {
    const counts = sets.map(x => x.labels.filter(l => l === label).length);
    if (!counts.some(Boolean)) return '';   // categories without any position (0 %) are not shown
    const cell = (v, n) => `<td class="rc"><div class="rcell"><span class="rn">${v}</span><span class="rp">${pct1.format(v / n * 100)} %</span><span class="bar"><i data-color="${catColor(label)}" data-w="${(v / n * 100).toFixed(2)}"></i></span></div></td>`;
    return `<tr><td><span class="dot" data-color="${catColor(label)}"></span>${esc(label)}${exportPeriod(label) ? ` <span class="cat-period">${exportPeriod(label)}</span>` : ''}</td>${counts.map((v, i) => cell(v, sets[i].labels.length)).join('')}</tr>`;
  }).join('');
  const un = sets.map(x => x.labels.filter(l => l === '').length);
  const num = v => `<td class="rc"><div class="rcell"><span class="rn">${v}</span></div></td>`;
  const unRow = un.some(Boolean) ? `<tr><td><span class="dot" data-color="#888888"></span>not assigned yet</td>${un.map(num).join('')}</tr>` : '';
  return `<div class="fc-head"><span class="fc-title">Rotation</span>${!c.custom && state.clockEdits[c.id] ? '<button type="button" class="pill" id="clock-reset">Reset to original</button>' : ''}</div>
      <table class="rot ${c.custom ? 'custom' : ''} ${sets.length > 2 ? 'many' : ''}">
        <thead><tr><th>Category</th>${sets.map(x => `<th>${esc(x.title)}</th>`).join('')}</tr></thead>
        <tbody>${rows}${unRow}</tbody>
        <tfoot><tr><td>Total</td>${sets.map(x => num(x.labels.length)).join('')}</tr></tfoot>
      </table>`;
}

function sizeInputs(items) {   // titles per clock: [{name, n}]
  return items.map((x, i) => `<label>${esc(x.name)} <input class="search fp-input cc-n" data-k="${i}" type="number" inputmode="numeric" min="1" max="${MAX_POS}" value="${x.n}"></label>`).join('');
}

function renderClocks() {   // renders the clock of state.clockId into the clock dialog
  const c = currentClock();
  if (!c) {   // format without a clock: offer to create one
    const f = state.clockFormat;
    if (!f) return;
    $('#clock-body').innerHTML = `<p>There is no broadcast clock for <strong>${esc(f.name)}</strong> yet. Create one: choose how many titles each clock has, then pick the category of every position from a drop-down.</p>
      <div class="fp-find">${sizeInputs([1, 2].map(n => ({ name: clockName(f.name, n), n: 18 })))}<button type="button" class="btn" id="cc-create">Create clock</button></div>
      <p class="hint">Or import the clock exports from MusicMaster (one file per clock, named Format-Name_Clock-Name_Clock-Number, any number of clocks); the clocks take the file names, the categories come from the files:</p>
      <p><label class="btn secondary" for="clock-file">Import clock file</label></p>
      <p class="hint">Titles per clock: 1–${MAX_POS}. You can change the numbers later. The clock is saved on this device only.</p>`;
    return;
  }
  const b = baseClock();
  const sets = clockSets(c);
  $('#clock-body').innerHTML = `
    ${b.xmas ? `<div class="clock-mode" role="group" aria-label="Clock variant">
      <button type="button" class="pill ${state.clockMode === 'std' ? 'on' : ''}" data-cmode="std" aria-pressed="${state.clockMode === 'std'}">Standard</button>
      <button type="button" class="pill pill-xmas ${state.clockMode === 'xmas' ? 'on' : ''}" data-cmode="xmas" aria-pressed="${state.clockMode === 'xmas'}">Xmas</button>
      ${state.clockMode === 'xmas' ? `<span class="cm-sep"></span>${b.xmas.map(w => `<button type="button" class="pill ${w.week === state.xmasWeek ? 'on' : ''}" data-cweek="${esc(w.week)}" aria-pressed="${w.week === state.xmasWeek}">${esc(w.week)}</button>`).join('')}` : ''}
    </div>` : ''}
    ${c.synced ? `<p class="hint">These positions come from the sync folder: a changed clock file replaces them. <button type="button" class="linkbtn" id="cc-original">Back to the original clock</button></p>` : ''}
    ${c.custom && !c.synced ? `<div class="fp-find">${sizeInputs(sets.map(x => ({ name: x.title, n: x.labels.length })))}</div>` : ''}
    <p class="clock-meta">${c.focus ? 'Focus ' + esc(c.focus) : ''}${c.audience ? `<span class="tag">Target audience: ${esc(c.audience)}</span>` : ''}</p>
    <section class="fcard static" id="rot-card">${rotationHtml(c)}</section>
    ${periodsHtml(c)}
    <p class="hint">Change any position with its drop-down – the percentages and charts update automatically. Your changes are saved on this device.${c.custom ? (c.imported ? ' The categories come from the imported clock files.' : ' The category list contains all categories of the standard clocks.') : ''}</p>
    <div class="clock-grid">
      ${sets.map(x => clockList(x.title, x.key, x.labels, true)).join('')}
    </div>
    ${c.custom && !c.synced ? `<div class="fp-find cc-actions"><label class="btn secondary small" for="clock-file">Import clock file</label><button type="button" class="btn ghost small" id="cc-delete">Delete clock</button></div>` : ''}
    ${c.alt ? `<details class="pools alt">
      <summary>Alternative position tables</summary>
      <p class="hint">The sheet holds a second, unlabelled pair of position tables for this clock. They are not used for the rotation figures above.</p>
      <div class="clock-grid">
        ${clockList('Clock 1 (alternative)', 'a1', c.alt.clock1, false)}
        ${clockList('Clock 2 (alternative)', 'a2', c.alt.clock2, false)}
      </div>
    </details>` : ''}`;
  colorize($('#clock-body'));
}

function showClock(id) {
  const f = state.data.formats[id];
  if (!f) return;
  state.clockFormat = f;
  state.clockId = f.clock || 'custom:' + f.name; state.clockMode = 'std'; state.xmasWeek = null;
  $('#c-title').textContent = `${f.name} · Broadcast Clock`;
  renderClocks();
  $('#clockdlg').showModal();
  $('#clock-body').scrollTop = 0;
}

function onClockEdit(sel) {
  const c = currentClock();
  const sets = clockSets(c);   // own clocks: the stored lists themselves; standard clocks: a working copy
  sets.find(x => x.key === sel.dataset.list).labels[+sel.dataset.i] = sel.value;
  if (c.custom) saveCustomClocks();
  else {
    const cur = { c1: sets[0].labels, c2: sets[1].labels };
    const same = cur.c1.join('|') === c.clock1.join('|') && cur.c2.join('|') === c.clock2.join('|');
    if (same) delete state.clockEdits[c.id]; else state.clockEdits[c.id] = cur;
    saveClockEdits();
  }
  sel.dataset.color = catColor(sel.value);
  sel.classList.remove('dark-ink');
  $('#rot-card').innerHTML = rotationHtml(c);
  if ($('#per-card')) { $('#per-card').outerHTML = periodsHtml(c); colorize($('#per-card')); }
  sets.forEach(x => { $(`#clock-body [data-pie="${x.key}"]`).innerHTML = pieSvg(x.title, x.labels); });
  colorize($('#rot-card')); colorize(sel.parentElement);
}

/* ============================================================
   Formative period (sheet "formative period")
   Release periods per age are computed from the current year with the same rule as the sheet
   (birth year + first age .. birth year + last age of the phase; phases do not overlap).
   ============================================================ */

function fpPeriod(age, i, F, year) {
  const b = year - age, a = b + F.phases[i].start;
  const e = b + F.phases[i].end;
  if (a > year) return '';
  if (a === year) return 'Today';
  return `${a}-${e >= year ? 'Today' : e}`;
}

function renderFormative() {
  const F = state.data.formative; if (!F) return;
  const year = new Date().getFullYear();
  const [a0, a1] = F.ages;
  const bandHi = F.bands.map(b => +b.split('-')[1]);
  const bandOf = age => bandHi.findIndex(h => age <= h);
  const spans = {};   // age -> rowspan for the first row of each age range
  for (let age = a0; age <= a1; age++) { const i = bandOf(age), first = age === a0 || bandOf(age - 1) !== i; if (first) spans[age] = 0; }
  let cur = null;
  for (let age = a0; age <= a1; age++) { if (age in spans) cur = age; spans[cur]++; }
  const head = F.phases.map((p, i) => `<th class="ph ph${i + 1}" scope="col"><strong>${esc(p.name)}</strong><span>${esc(p.years)}</span><em>${esc(p.desc)}</em></th>`).join('');
  let rows = '';
  for (let age = a0; age <= a1; age++) {
    rows += `<tr data-age="${age}"><th scope="row">${age}</th>${age in spans ? `<td class="band" rowspan="${spans[age]}">${esc(F.bands[bandOf(age)])}</td>` : ''}${F.phases.map((p, i) => `<td class="p${i + 1}">${esc(fpPeriod(age, i, F, year))}</td>`).join('')}</tr>`;
  }
  $('#fp-table').innerHTML = `<thead><tr><th scope="col" class="fp-age">Age</th><th scope="col" class="fp-band">Age range</th>${head}</tr></thead><tbody>${rows}</tbody>`;
  $('#fp-year').textContent = year;
  $('#fp-langs').innerHTML = (state.data.languages || []).filter(l => l !== 'English').map(l => `<button type="button" class="pill ${state.langs.has(l) ? 'on' : ''}" data-lang="${esc(l)}" aria-pressed="${state.langs.has(l)}">${esc(l)}</button>`).join('');
  if (!$('#fp-phase').options.length) {
    $('#fp-phase').innerHTML = F.phases.map((p, i) => `<option value="${i}"${i === 2 ? ' selected' : ''}>${esc(p.name)} · ${esc(p.years)} · ${esc(p.desc)}</option>`).join('');
  }
}

/* ---- format suggestions: how much of a format's broadcast clock falls into the years the target group grew up with ---- */

function catYears(label, c) {   // release period of a clock category; null = unknown, 'ignore' = not rated
  const R = state.data.clockRules || {}, code = catCode(label), year = new Date().getFullYear();
  if (!label || (R.ignore || []).includes(code)) return 'ignore';
  const own = R.periods && R.periods[c.id] && R.periods[c.id][code];
  if (own) return [own[0], own[1] == null ? year : own[1]];
  const alias = R.alias && R.alias[code];   // e.g. NM / AC = current titles = the clock's A0 category
  if (alias) { const t = c.categories.find(x => catCode(x) === alias); return t ? catYears(t, { ...c, id: null }) : null; }
  let m = /(\d{4})\s*-\s*(\d{4})\s*$/.exec(label);
  if (m) return [+m[1], +m[2]];
  m = /-\s*(\d{2})s\s*$/.exec(label);
  if (m) { const y = (+m[1] >= 30 ? 1900 : 2000) + +m[1]; return [y, y + 9]; }
  return null;
}

function targetWindow(from, to, phaseIdx) {   // release years of the chosen phase, for the youngest to the oldest age of the range
  const F = state.data.formative, year = new Date().getFullYear(), ph = F.phases;
  return [year - to + ph[phaseIdx].start, Math.min(year, year - from + ph[phaseIdx].end)];
}

function clockMatch(c, win, titles) {   // titles: the imported export of the format (release years); without it the share comes from the period overlap
  const all = clockSets(c).flatMap(x => x.labels).filter(l => catYears(l, c) !== 'ignore'), n = all.length;   // ignored categories do not count at all
  if (!n) return { score: 0, undated: 0, hits: [] };
  const years = titles && titles.some(x => x.y) ? titles.filter(x => x.y).map(x => x.y[0]) : null;
  const per = {};   // label -> {count, frac}
  let score = 0, undated = 0;
  for (const label of all) {
    const y = catYears(label, c);
    per[label] = per[label] || { count: 0, frac: 0 };
    per[label].count++;
    if (!y) {   // no period known: take the titles of the export category with the same code (e.g. "P - Pop" -> category P)
      const own = titles && titles.filter(x => x.y && plain(x.c || '') === plain(catCode(label)));
      if (own && own.length) { per[label].frac = own.filter(x => x.y[0] >= win[0] && x.y[0] <= win[1]).length / own.length; score += per[label].frac; } else undated++;
      continue;
    }
    let ov;
    if (years) {   // from the export: share of the format's titles of this category period that were released in the target years
      const pool = years.filter(v => v >= y[0] && v <= y[1]);
      ov = pool.length ? pool.filter(v => v >= win[0] && v <= win[1]).length / pool.length : 0;
    } else ov = Math.max(0, Math.min(y[1], win[1]) - Math.max(y[0], win[0]) + 1) / (y[1] - y[0] + 1);
    per[label].frac = ov; score += ov;
  }
  const hits = Object.entries(per).filter(([, v]) => v.frac > 0).sort((a, b) => b[1].count * b[1].frac - a[1].count * a[1].frac);
  return { score: score / n, undated: undated / n, hits: hits.map(([l, v]) => ({ label: l, share: v.count / n * 100, frac: v.frac })) };
}

function updateSuggest() {
  const box = $('#fp-suggest');
  let from = parseInt($('#fp-from').value, 10), to = parseInt($('#fp-to').value, 10);
  if (!Number.isFinite(from) && !Number.isFinite(to)) { box.hidden = true; return; }
  if (!Number.isFinite(from)) from = to;
  if (!Number.isFinite(to)) to = from;
  if (from > to) [from, to] = [to, from];
  const [min, max] = state.data.formative.ages;
  from = Math.max(from, min); to = Math.min(to, max);
  if (from > to) { box.hidden = true; return; }
  const phaseIdx = +$('#fp-phase').value, ph = state.data.formative.phases[phaseIdx];
  const win = targetWindow(from, to, phaseIdx);
  if (win[0] > win[1]) {   // the chosen phase has not begun yet at these ages: no release years to look at
    box.hidden = false;
    box.innerHTML = `<h3>Suggested formats</h3><p class="hint"><strong>${from === to ? `At age ${from}` : `At ages ${from}–${to}`} ${esc(ph.name)} (${esc(ph.years)}) has not begun yet, so there are no release years to suggest from.</strong> Choose an earlier phase.</p>`;
    return;
  }
  // language rule: formats with English titles are always suggested; country formats only if their language is selected
  const rated = state.data.formats.map(f => ({ f, c: clockOfFormat(f) })).filter(x => x.c && clockSets(x.c).some(set => set.labels.some(Boolean)))   // clocks with at least one assigned position
    .map(x => ({ ...x, m: clockMatch(x.c, win, state.metaIdx && state.metaIdx.get(x.f.id)) }))
    .map(x => ({ ...x, mm: metaMatch(x.f, win) }));
  // no language selected: formats with English titles; a language selected: only formats that really have titles in it (imported language column if there is one, else the language of the format; for German also a clock with GP1/GP2 German Pop positions)
  const gpClock = c => c && clockSets(c).some(set => set.labels.some(v => /^GP\d|german/i.test(v)));   // a clock with German Pop positions (GP1 / GP2) plays German titles
  const hasLang = (f, l) => { const t = state.metaIdx && state.metaIdx.get(f.id); if (t && t.some(x => x.l)) return t.some(x => x.l === l); return (f.langs || ['English']).includes(l) || (l === 'German' && gpClock(clockOfFormat(f))); };
  const byLang = rated.filter(x => state.langs.size ? [...state.langs].every(l => hasLang(x.f, l)) : (x.f.langs || ['English']).includes('English'));
  // genre / mood rule: a format is only suggested if it has titles from the target years that match the selected genre(s) AND mood(s)
  const sel = state.genres.size > 0 || state.moods.size > 0;
  const list = byLang.filter(x => !sel || (x.mm && x.mm.hit > 0))
    .map(x => sel ? { ...x, raw: x.m.score, share: x.mm.hit / x.mm.total, m: { ...x.m, score: x.m.score * x.mm.hit / x.mm.total } } : x)   // with genre / mood: clock match x share of titles that are from the target years AND match
    .sort((a, b) => b.m.score - a.m.score || a.f.name.localeCompare(b.f.name));
  const picked = [state.genres.size ? `genre ${[...state.genres].map(esc).join(' / ')}` : '', state.moods.size ? `mood ${[...state.moods].map(esc).join(' / ')}` : ''].filter(Boolean).join(' and ');
  const pf = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 });
  box.hidden = false;
  box.innerHTML = `<h3>Suggested formats</h3>
    <p class="hint">${from === to ? `Age ${from}` : `Ages ${from}–${to}`} · ${esc(ph.name)} (${esc(ph.desc)}) → focus on tracks from <strong>${win[0]}${win[1] > win[0] ? '–' + win[1] : ''}</strong>.
    The match is the share of a format's broadcast clock (Clock 1 and 2, standard clock incl. your changes) whose release period lies in these years. NM and AC count like category A0 (current titles), PM categories are ignored, categories without a known release period count as no match.</p>
    ${sel ? `<p class="hint">Genre / mood: only formats with titles from these years that match ${picked} are suggested (any of the selected values; genre and mood must both match the same title). The match shown is the clock match multiplied by the share of the format's titles that are from these years and match.</p>` : ''}
    ${list.length ? '' : `<p class="hint"><strong>${byLang.length ? 'No format has titles from these years that match the selected genre(s) / mood(s).' : 'No format matches the selected language(s).'}</strong></p>`}
    <ol class="sg-list">${list.map(({ f, m, mm, raw, share }, i) => `<li class="${i === 0 && m.score > 0 ? 'top' : ''}">
      <button type="button" class="sg-row" data-clock-open="${f.id}" aria-label="${esc(f.name)}: ${pf.format(m.score * 100)} % match, open broadcast clock">
        <span class="sg-name">${esc(f.name)}</span>
        <span class="sg-pct">${pf.format(m.score * 100)} %</span>
        <span class="bar"><i data-w="${(m.score * 100).toFixed(1)}"></i></span>
      </button>
      <span class="sg-detail">${m.hits.length ? m.hits.map(h => `${esc(h.label)} (${pf.format(h.share)} %${h.frac < 1 ? ', partly' : ''})`).join(' · ') : 'No category lies in these years.'}</span>
      ${sel && mm ? `<span class="sg-detail">Ranking: clock match ${pf.format(raw * 100)} % × ${pf.format(share * 100)} % of all titles are from these years and match ${picked}.</span>` : ''}
      ${mm && state.genres.size ? `<span class="sg-detail">Genre ${[...state.genres].map(esc).join(' / ')}: ${nf.format(mm.gAll)} of ${nf.format(mm.total)} titles (${pf.format(mm.gAll / mm.total * 100)} %).</span>` : ''}
      ${mm && state.moods.size ? `<span class="sg-detail">Mood ${[...state.moods].map(esc).join(' / ')}: ${nf.format(mm.mAll)} of ${nf.format(mm.total)} titles (${pf.format(mm.mAll / mm.total * 100)} %).</span>` : ''}
      ${mm ? `<span class="sg-detail">${sel
        ? `Metadata: ${nf.format(mm.hit)} of ${nf.format(mm.inWin)} titles from these years match (${pf.format(mm.hit / mm.inWin * 100)} %).`
        : `Metadata: ${nf.format(mm.inWin)} of ${nf.format(mm.total)} titles are from these years${mm.total ? ` (${pf.format(mm.inWin / mm.total * 100)} %)` : ''}.`}</span>` : ''}
    </li>`).join('')}</ol>
    <p class="hint">Only formats with a broadcast clock (${rated.length} of ${state.data.formats.length}) can be rated${byLang.length < rated.length ? `; ${rated.length - byLang.length} not shown because of the language selection` : ''}${list.length < byLang.length ? `; ${byLang.length - list.length} without a matching title${state.metaIdx ? '' : ' (no metadata imported)'}` : ''}. Tap a format to open its clock.</p>`;
  box.querySelectorAll('[data-w]').forEach(el => el.style.setProperty('--w', el.dataset.w + '%'));
}

function highlightRange() {
  updateSuggest();   // age range from / to (one value = one age): highlights the rows in the phase colours
  const F = state.data.formative, [min, max] = F.ages;
  let from = parseInt($('#fp-from').value, 10), to = parseInt($('#fp-to').value, 10);
  const table = $('#fp-table'), msg = $('#fp-msg');
  table.querySelectorAll('tr.hit').forEach(r => r.classList.remove('hit'));
  table.classList.remove('filtering');
  if (!Number.isFinite(from) && !Number.isFinite(to)) { msg.textContent = ''; return; }
  if (!Number.isFinite(from)) from = to;
  if (!Number.isFinite(to)) to = from;
  if (from > to) [from, to] = [to, from];
  const clamped = from < min || to > max;
  from = Math.max(from, min); to = Math.min(to, max);
  if (from > to) { msg.textContent = `Outside the table (ages ${min}–${max}).`; return; }
  const rows = [];
  for (let age = from; age <= to; age++) { const r = table.querySelector(`tr[data-age="${age}"]`); if (r) { r.classList.add('hit'); rows.push(r); } }
  table.classList.add('filtering');
  msg.textContent = (from === to ? `Age ${from}` : `Ages ${from}–${to} (${rows.length} rows)`) + (clamped ? ` – values outside ${min}–${max} were cut to the table` : '');
  const wrap = table.parentElement;   // first highlighted row just below the sticky header
  wrap.scrollTo({ top: Math.max(0, rows[0].offsetTop - table.tHead.offsetHeight - 4), behavior: 'smooth' });
}

/* ============================================================
   Calculator – all rates and rules come from the encrypted data (data.calc)
   ============================================================ */

let CALC = null;       // { hourRate, titleRate, updTitles, hint, note, counts, types:[…] }
const calcState = {};

function initCalc(c) {
  CALC = c;
  c.types.forEach(t => { calcState[t.id] = { n: t.n, pool: t.pool }; });
  $('#r-hour').value = c.hourRate;
  $('#r-title').value = c.titleRate;
  $('#r-upd').value = c.updTitles;
  $('#calc-hint').textContent = c.hint || '';
  $('#calc-note').textContent = c.note || '';
}

function calcRates() {
  const num = (id, d) => { const v = parseFloat($(id).value); return Number.isFinite(v) && v >= 0 ? v : d; };
  return { hour: num('#r-hour', CALC.hourRate), title: num('#r-title', CALC.titleRate), upd: Math.max(1, num('#r-upd', CALC.updTitles)) };
}

function calcFormat(t, s, r) {
  const n = s.n;
  const dbH = n / 100;
  const flat = t.minHour && dbH <= 1;
  const resH = n / (s.pool ? t.resPool : t.resOwn);
  const editH = s.pool ? 0 : n / 25;
  const rows = [
    { pos: 1, name: 'Research title', h: resH, total: flat ? r.hour : resH * r.hour },
    { pos: 2, name: 'Obtain title', h: null, total: s.pool ? 0 : n * r.title },
    { pos: 3, name: 'Edit tracks and create music format', h: editH, total: editH * r.hour },
    { pos: 4, name: 'Create scheduling database and encode titles', h: dbH, total: flat ? r.hour : dbH * r.hour }
  ];
  const scheduled = rows.reduce((a, x) => a + x.total, 0);
  const random = scheduled - rows[3].total;
  const m = r.upd;
  const upd = m * r.title + (m / t.resOwn + m / 25) * r.hour;   // update titles are always newly researched
  return { rows, scheduled, random, upd };
}

function renderCalc() {
  if (!CALC) return;
  const r = calcRates();
  $('#calc').innerHTML = CALC.types.map(t => {
    const s = calcState[t.id], c = calcFormat(t, s, r);
    return `<section class="calc">
      <h3>${esc(t.title)}</h3>
      <p class="sub">${esc(t.sub)}</p>
      <div class="ctrl">
        <label>Titles
          <select data-n="${esc(t.id)}">${CALC.counts.map(v => `<option ${v === s.n ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </label>
        <label class="check"><span>Use existing title pool</span><input type="checkbox" data-pool="${esc(t.id)}" ${s.pool ? 'checked' : ''}></label>
      </div>
      <div class="total"><span>Scheduled</span><strong>${eur.format(c.scheduled)}</strong></div>
      <div class="total random"><span>Random</span><strong>${eur.format(c.random)}</strong></div>
      <details class="steps" data-id="${esc(t.id)}" ${s.open ? 'open' : ''}>
        <summary>Show calculation</summary>
        <table><tbody>
          ${c.rows.map(x => `<tr><td>${x.pos}. ${esc(x.name)}</td><td class="r">${x.h == null ? '' : hrs.format(x.h) + ' h'}</td><td class="r">${eur.format(x.total)}</td></tr>`).join('')}
        </tbody></table>
      </details>
      <div class="update"><span>Update, ${r.upd} titles p.m.</span><strong>${eur.format(c.upd)}</strong></div>
    </section>`;
  }).join('');
}

/* ============================================================
   Events (bound once, after unlock)
   ============================================================ */

function bind() {
  window.addEventListener('hashchange', route);

  $('#q').addEventListener('input', e => { state.filters.q = e.target.value; renderFormats(); });
  ['#fp-from', '#fp-to'].forEach(id => $(id).addEventListener('input', highlightRange));
  $('#fp-phase').addEventListener('change', updateSuggest);
  $('#fp-langs').addEventListener('click', e => {
    const b = e.target.closest('[data-lang]'); if (!b) return;
    const l = b.dataset.lang;
    // only one extra language at a time; clicking it again switches it off
    const was = state.langs.has(l);
    state.langs.clear();
    if (!was) state.langs.add(l);
    document.querySelectorAll('#fp-langs [data-lang]').forEach(x => { const on = state.langs.has(x.dataset.lang); x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); });
    updateSuggest();
  });
  $('#meta-csv').addEventListener('change', async e => {
    const files = [...e.target.files]; e.target.value = '';
    if (files.length) { try { await importMeta(files); } catch { showMessage('Import failed', 'The file could not be read.'); } }
  });
  $('#meta-tpl').addEventListener('click', downloadMetaTemplate);
  $('#sync-btn').addEventListener('click', chooseSyncFolder);
  $('#sync-now').addEventListener('click', () => syncFolder());
  $('#sync-all').addEventListener('click', () => syncFolder({ force: true }));
  $('#meta-reset').addEventListener('click', () => { if (confirm('Remove the imported track metadata from this device?')) resetMeta(); });
  [['#fp-genres', 'genre', 'genres'], ['#fp-moods', 'mood', 'moods']].forEach(([id, attr, key]) => $(id).addEventListener('click', e => {
    const b = e.target.closest(`[data-${attr}]`); if (!b) return;
    const v = b.dataset[attr], set = state[key];
    if (set.has(v)) set.delete(v); else set.add(v);
    b.classList.toggle('on', set.has(v)); b.setAttribute('aria-pressed', set.has(v));
    updateSuggest();
  }));
  $('#fp-clear').addEventListener('click', () => { $('#fp-from').value = ''; $('#fp-to').value = ''; highlightRange(); });
  $('#list').addEventListener('toggle', e => {           // remember folded cards
    const g = e.target.dataset && e.target.dataset.group;
    if (!g) return;
    if (e.target.open) state.collapsed.delete(g); else state.collapsed.add(g);
  }, true);
  $('#site-chips').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if ('s5000' in b.dataset) state.filters.s5000 = !state.filters.s5000;
    else if ('hq' in b.dataset) state.filters.hq = !state.filters.hq;
    else state.filters.site = b.dataset.site;
    renderFormats();
  });

  document.addEventListener('click', e => {
    const play = e.target.closest('[data-play]');
    if (play) { e.stopPropagation(); playFormat(+play.dataset.play); return; }
    const item = e.target.closest('.item[data-id]');
    const ck = e.target.closest('[data-clock-open]');
    if (ck) { e.stopPropagation(); showClock(+ck.dataset.clockOpen); return; }
    const more = e.target.closest('[data-detail]');
    if (more) { e.stopPropagation(); showDetail(+more.dataset.detail); return; }
    if (item) { toggleItem(item); return; }
  });
  $('#clock-body').addEventListener('click', e => {
    const m = e.target.closest('[data-cmode]'), w = e.target.closest('[data-cweek]');
    if (m) { state.clockMode = m.dataset.cmode; renderClocks(); }
    else if (w) { state.xmasWeek = w.dataset.cweek; renderClocks(); }
  });
  $('#clock-body').addEventListener('change', e => {
    if (e.target.matches('select.cat')) { onClockEdit(e.target); return; }
    if (e.target.matches('.cc-n')) {   // titles per own clock changed
      const cur = state.customClocks[state.clockFormat.name], l = cur && cur.lists[+e.target.dataset.k];
      if (!l) return;
      l.labels = resizeList(l.labels, parseInt(e.target.value, 10) || l.labels.length);
      saveCustomClocks(); renderClocks();
    }
  });
  $('#clock-file').addEventListener('change', async e => {
    const files = [...e.target.files]; e.target.value = '';
    if (files.length) { try { await importClockFiles(files); } catch { showMessage('Import failed', 'The file could not be read.'); } }
  });
  $('#clock-body').addEventListener('click', e => {
    const f = state.clockFormat;
    if (e.target.closest('#cc-create')) {
      const n = k => Math.max(1, Math.min(MAX_POS, parseInt(document.querySelectorAll('.cc-n')[k].value, 10) || 18));
      state.customClocks[f.name] = { lists: [1, 2].map((num, k) => ({ num, name: clockName(f.name, num), labels: Array(n(k)).fill('') })), ...(f.clock ? { std: true } : {}) };
      saveCustomClocks(); renderClocks(); updateSuggest();
    } else if (e.target.closest('#cc-delete')) {
      if (!confirm(`Delete the broadcast clock of ${f.name}?`)) return;
      delete state.customClocks[f.name]; saveCustomClocks(); renderClocks(); updateSuggest();
    } else if (e.target.closest('#cc-original')) {   // synced clock -> the clock of the sheet again (until a clock file changes)
      delete state.customClocks[f.name]; saveCustomClocks(); renderClocks(); updateSuggest();
    }
  });
  $('#clock-body').addEventListener('click', e => {
    if (!e.target.closest('#clock-reset')) return;
    delete state.clockEdits[currentClock().id]; saveClockEdits(); renderClocks();
  });
  $('#list').addEventListener('keydown', e => {
    const item = e.target.closest('.item[data-id]');
    if (item && e.target === item && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleItem(item); }
  });

  $('#calc').addEventListener('change', e => {
    const n = e.target.dataset.n, p = e.target.dataset.pool;
    if (n) calcState[n].n = +e.target.value;
    if (p) calcState[p].pool = e.target.checked;
    renderCalc();
  });
  $('#calc').addEventListener('toggle', e => {          // remember which "Show calculation" boxes are open
    const id = e.target.dataset && e.target.dataset.id;
    if (id && calcState[id]) calcState[id].open = e.target.open;
  }, true);
  ['#r-hour', '#r-title', '#r-upd'].forEach(id => $(id).addEventListener('input', renderCalc));

  $('#csv').addEventListener('change', async e => {
    const file = e.target.files[0]; e.target.value = '';
    if (file) importCsv(file).catch(() => showMessage('Import failed', 'The file could not be read.'));
  });
  $('#csv-reset').addEventListener('click', () => {
    try { localStorage.removeItem(POOL_KEY); } catch { /* ignore */ }
    applyPoolOverrides(); renderFormats();
  });
}

/* ============================================================
   Start
   ============================================================ */

(async function init() {
  $('#lock-form').addEventListener('submit', onUnlock);
  $('#lock-btn').addEventListener('click', lockNow);
  $('#sample-btn').addEventListener('click', chooseSampleFolder);
  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    // look for a new app version on every start (browsers only check every ~24 h on their own)
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(r => r.update()).catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return;                       // first installation: nothing to refresh
      if (!state.data) { location.reload(); return; }   // still locked: reload straight away
      $('#version').innerHTML = 'A new version is available. <button class="chip" id="reload-app" type="button">Reload now</button>';
    });
    document.addEventListener('click', e => { if (e.target.id === 'reload-app') location.reload(); });
  }

  if (!window.crypto || !crypto.subtle) {
    $('#lock-msg').textContent = 'This browser cannot decrypt the data (secure connection / HTTPS required).';
    return;
  }
  try {
    const res = await fetch('data.enc.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    ENC = await res.json();
  } catch {
    $('#lock-msg').textContent = 'The data file could not be loaded. Please check your connection and reload.';
    return;
  }
  const key = await loadKey();            // "remember on this device"
  if (key) {
    try { startApp(await decryptWith(key)); return; }
    catch { await clearKey(); }           // data re-encrypted with a new password/salt -> ask again
  }
  $('#pw').focus();
})();
