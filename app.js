'use strict';

/* ============================================================
   P.O.S. Music Formats – PWA (GitHub version)
   All internal data lives in data.enc.json (AES-256-GCM, key from
   PBKDF2-SHA256). It is decrypted in the browser after the password
   was entered; plaintext exists in memory only.
   Modules: Formats (+ sample player), Profiles, Calculator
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
  scheduled: 'Scheduled', random: 'Random', fitness: 'Fitness',
  seasonal: 'Seasonal', 'royalty-free': 'Royalty-free', ai: 'AI'
};

const state = {
  data: null,
  filters: { q: '', site: '', group: '', s5000: false },
  sort: { key: 'name', dir: 1 },
  playing: null,
  pq: '',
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

function startApp(data) {
  state.data = data;
  state.data.formats.forEach((f, i) => { f.id = i; f.base = { pool: f.pool, tracks: f.tracks }; });
  applyPoolOverrides();

  $('#version').textContent = data.meta.version.replace(/^V/, 'Data V');
  const sites = [...new Set(data.formats.map(f => f.site))];
  $('#f-site').innerHTML = '<option value="">All sites</option>' + sites.map(s => `<option>${esc(s)}</option>`).join('');

  initCalc(data.calc);

  document.body.classList.remove('locked');
  $('#lock').hidden = true;
  $('#lock-btn').hidden = false;
  if (!state.bound) { bind(); state.bound = true; }
  renderFormats(); renderProfiles(); renderCalc(); route();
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
   Routing
   ============================================================ */

const TABS = ['formats', 'profiles', 'calculator'];
function route() {
  const tab = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'formats';
  TABS.forEach(t => {
    $('#view-' + t).hidden = t !== tab;
    const a = $(`.tabs a[data-tab="${t}"]`);
    if (t === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  document.title = `${tab[0].toUpperCase() + tab.slice(1)} – P.O.S. Music Formats`;
}

/* ============================================================
   Formats list
   ============================================================ */

function visibleFormats() {
  const { q, site, group, s5000 } = state.filters;
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const { key, dir } = state.sort;
  const list = state.data.formats.filter(f => {
    if (site && f.site !== site) return false;
    if (group && f.group !== group) return false;
    if (s5000 && !/^yes/i.test(f.s5000)) return false;
    if (terms.length) {
      const hay = `${f.name} ${f.number} ${f.pool} ${f.notes} ${f.cycle} ${f.profile || ''} ${GROUP_LABEL[f.group]}`.toLowerCase();
      if (!terms.every(t => hay.includes(t))) return false;
    }
    return true;
  });
  const val = f => key === 'tracks' ? (f.tracks ?? -1)
    : key === 'number' ? (parseInt(f.number, 10) || 0)
    : String(f.name).toLowerCase();
  list.sort((a, b) => {
    const x = val(a), y = val(b);
    return (x < y ? -1 : x > y ? 1 : 0) * dir || a.id - b.id;
  });
  return list;
}

function renderFormats() {
  if (!state.data) return;
  const list = visibleFormats();
  $('#count').textContent = `${list.length} of ${state.data.formats.length} formats`;
  const rows = $('#rows');
  const running = !$('#audio').paused;
  if (!list.length) {
    rows.innerHTML = `<tr><td colspan="9" class="empty">No formats match your filters.</td></tr>`;
  } else {
    rows.innerHTML = list.map(f => {
      const playing = state.playing && state.playing.id === f.id;
      const yes = /^yes/i.test(f.s5000);
      return `<tr data-id="${f.id}" class="${playing ? 'playing' : ''}">
        <td class="c-play"><button class="play" data-play="${f.id}" aria-label="${playing && running ? 'Pause' : 'Play'} sample ${esc(f.name)}">${playing && running ? '❚❚' : '▶'}</button></td>
        <td class="name" data-label="Name">${esc(f.name)}</td>
        <td data-label="Number">${esc(f.number)}</td>
        <td data-label="Pool">${esc(f.pool)}</td>
        <td class="num" data-label="Tracks">${f.tracks != null ? nf.format(f.tracks) : ''}</td>
        <td data-label="s5000">${f.s5000 ? `<span class="tag ${yes ? 'yes' : ''}">${esc(f.s5000)}</span>` : ''}</td>
        <td data-label="Update cycle">${esc(f.cycle)}${f.cycleNote ? ` <small title="${esc(f.cycleNote)}">(+ weekly main songs)</small>` : ''}</td>
        <td class="notes" data-label="Notes">${esc(f.notes)}</td>
        <td data-label="Site"><span class="tag">${esc(f.site)}</span></td>
      </tr>`;
    }).join('');
  }
  document.querySelectorAll('thead button[data-sort]').forEach(b => {
    if (b.dataset.sort === state.sort.key) b.setAttribute('aria-sort', state.sort.dir === 1 ? 'ascending' : 'descending');
    else b.removeAttribute('aria-sort');
  });
}

function showDetail(id) {
  const f = state.data.formats[id];
  const p = f.profile && state.data.profiles.find(x => x.name === f.profile);
  $('#d-title').textContent = f.name;
  const kv = [
    ['Site', f.site], ['Type', GROUP_LABEL[f.group]], ['Number', f.number], ['Pool', f.pool],
    ['Tracks', f.tracks != null ? nf.format(f.tracks) : ''], ['s5000', f.s5000],
    ['Update cycle', f.cycle + (f.cycleNote ? ' (+ weekly main songs)' : '')],
    ['Date', f.date ? new Date(f.date).toLocaleDateString('en-GB') : ''], ['Notes', f.notes]
  ].filter(([, v]) => v);
  $('#d-body').innerHTML = `
    <dl class="kv">${kv.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
    ${p ? `<h3>Profile: ${esc(p.name)}</h3>
      <p>${esc(p.description)}</p>
      <dl class="kv">
        <dt>Artists</dt><dd>${p.artists.map(esc).join(', ')}</dd>
        <dt>Sector</dt><dd>${esc(p.sector)}</dd>
        <dt>Target group</dt><dd>${esc(p.target)}</dd>
      </dl>` : ''}
    <div class="btn-row"><button class="btn" data-play="${f.id}" type="button">▶ Play sample</button></div>`;
  $('#detail').showModal();
}

/* ============================================================
   Sample player
   Samples are NOT part of the repository. Set meta.sampleBase in the
   (encrypted) data to the place where they are hosted, e.g. an
   internal https server. Default: samples/ next to the app.
   ============================================================ */

const audio = $('#audio');

function sampleUrl(f) {
  const base = (state.data.meta.sampleBase || 'samples/').replace(/\/?$/, '/');
  return base + encodeURIComponent(f.sample) + '.mp3';
}

function showMessage(title, html) {
  $('#m-title').textContent = title;
  $('#m-body').innerHTML = `<p>${html}</p>`;
  const d = $('#msg'); if (!d.open) d.showModal();
}

async function playFormat(id) {
  const f = state.data.formats[id];
  if (state.playing && state.playing.id === id) {
    if (audio.paused) audio.play().catch(() => {}); else audio.pause();
    return;
  }
  stopPlayer();
  const url = sampleUrl(f);
  let modified = '';
  const sameOrigin = new URL(url, location.href).origin === location.origin;
  if (sameOrigin) {                         // existence check only possible for same-origin hosting
    try {
      const head = await fetch(url, { method: 'HEAD' });
      const type = head.headers.get('content-type') || '';
      if (!head.ok || /text\/html/i.test(type)) throw new Error('missing');
      modified = head.headers.get('last-modified') || '';
    } catch {
      showMessage('Oops …', `No sampler available for this format:<br><br><strong>${esc(f.name)}</strong><br><br>Please contact the music editorial team.`);
      return;
    }
  }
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
  $('#p-seek').value = 0;
  $('#p-time').textContent = '0:00';
  renderFormats();
}

const fmtTime = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
audio.addEventListener('play', () => { $('#p-toggle').textContent = '❚❚'; renderFormats(); });
audio.addEventListener('pause', () => { $('#p-toggle').textContent = '▶'; if (state.playing) renderFormats(); });
audio.addEventListener('ended', stopPlayer);
audio.addEventListener('error', () => {
  if (!state.playing) return;
  const n = state.playing.name; stopPlayer();
  showMessage('Oops …', `No sampler available for this format:<br><br><strong>${esc(n)}</strong><br><br>Please contact the music editorial team.`);
});
audio.addEventListener('timeupdate', () => {
  if (!audio.duration || document.activeElement === $('#p-seek')) return;
  $('#p-seek').value = Math.round(audio.currentTime / audio.duration * 1000);
  $('#p-time').textContent = `${fmtTime(audio.currentTime)} / ${fmtTime(audio.duration)}`;
});
$('#p-seek').addEventListener('input', e => {
  if (audio.duration) audio.currentTime = e.target.value / 1000 * audio.duration;
});
$('#p-toggle').addEventListener('click', () => { if (audio.paused) audio.play().catch(() => {}); else audio.pause(); });
$('#p-stop').addEventListener('click', stopPlayer);

/* ============================================================
   Profiles
   ============================================================ */

function renderProfiles() {
  const terms = state.pq.toLowerCase().split(/\s+/).filter(Boolean);
  const list = state.data.profiles.filter(p => {
    const hay = `${p.name} ${p.description} ${p.artists.join(' ')} ${p.sector} ${p.target}`.toLowerCase();
    return terms.every(t => hay.includes(t));
  });
  $('#profiles').innerHTML = list.map(p => {
    const linked = state.data.formats.filter(f => f.profile === p.name);
    return `<article class="card">
      <h3>${esc(p.name)} <span class="tag">${p.kind === 'main' ? 'Main format' : 'Sub format'}</span></h3>
      <p>${esc(p.description)}</p>
      <dl class="kv">
        <dt>Artists</dt><dd>${p.artists.map(esc).join(', ')}</dd>
        <dt>Sector</dt><dd>${esc(p.sector)}</dd>
        <dt>Target group</dt><dd>${esc(p.target)}</dd>
      </dl>
      ${linked.length ? `<div class="chips">${linked.map(f => `<button class="chip" data-goto="${esc(f.name)}" type="button">${esc(f.name)} · ${esc(f.site)}</button>`).join('')}</div>` : ''}
    </article>`;
  }).join('') || '<p class="empty">No profiles match your search.</p>';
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
      <header><h3>${esc(t.title)}</h3><small>${esc(t.sub)}</small></header>
      <div class="ctrl">
        <label>Number of titles
          <select data-n="${esc(t.id)}">${CALC.counts.map(v => `<option ${v === s.n ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </label>
        <label class="check"><input type="checkbox" data-pool="${esc(t.id)}" ${s.pool ? 'checked' : ''}> Use existing title pool</label>
      </div>
      <table>
        <thead><tr><th>Pos.</th><th>Process</th><th class="r">Hrs.</th><th class="r">Total</th></tr></thead>
        <tbody>
          ${c.rows.map(x => `<tr><td>${x.pos}</td><td>${esc(x.name)}</td><td class="r">${x.h == null ? '' : hrs.format(x.h)}</td><td class="r">${eur.format(x.total)}</td></tr>`).join('')}
          <tr class="sum"><td></td><td>Total scheduled format</td><td></td><td class="r">${eur.format(c.scheduled)}</td></tr>
          <tr class="sub"><td></td><td>Total random format (without Pos. 4)</td><td></td><td class="r">${eur.format(c.random)}</td></tr>
        </tbody>
      </table>
      <div class="update"><span>Regular update with ${r.upd} titles p.m.</span><span>${eur.format(c.upd)} p.m.</span></div>
    </section>`;
  }).join('');
}

/* ============================================================
   Events (bound once, after unlock)
   ============================================================ */

function bind() {
  window.addEventListener('hashchange', route);

  $('#q').addEventListener('input', e => { state.filters.q = e.target.value; renderFormats(); });
  $('#f-site').addEventListener('change', e => { state.filters.site = e.target.value; renderFormats(); });
  $('#f-group').addEventListener('change', e => { state.filters.group = e.target.value; renderFormats(); });
  $('#f-s5000').addEventListener('change', e => { state.filters.s5000 = e.target.checked; renderFormats(); });
  $('#pq').addEventListener('input', e => { state.pq = e.target.value; renderProfiles(); });

  document.querySelectorAll('thead button[data-sort]').forEach(b => b.addEventListener('click', () => {
    const k = b.dataset.sort;
    state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : 1 };
    renderFormats();
  }));

  document.addEventListener('click', e => {
    const play = e.target.closest('[data-play]');
    if (play) { e.stopPropagation(); playFormat(+play.dataset.play); return; }
    const row = e.target.closest('#rows tr[data-id]');
    if (row) { showDetail(+row.dataset.id); return; }
    const go = e.target.closest('[data-goto]');
    if (go) {
      state.filters = { q: go.dataset.goto, site: '', group: '', s5000: false };
      $('#q').value = go.dataset.goto; $('#f-site').value = ''; $('#f-group').value = ''; $('#f-s5000').checked = false;
      location.hash = '#formats'; renderFormats();
    }
  });

  $('#calc').addEventListener('change', e => {
    const n = e.target.dataset.n, p = e.target.dataset.pool;
    if (n) calcState[n].n = +e.target.value;
    if (p) calcState[p].pool = e.target.checked;
    renderCalc();
  });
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
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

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
