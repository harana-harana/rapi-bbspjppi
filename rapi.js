/* RAPI · penghubung aplikasi mandiri (GitHub Pages) ke Google Sheets lewat Apps Script.
   Menyediakan window.claude.use('db' | 'user' | 'downloads' | 'mcp') agar kode aplikasi tetap sama. */
(function () {
  'use strict';
  const API = (window.RAPI_API && !/TEMPEL|PASTE/.test(window.RAPI_API) ? window.RAPI_API : '') || localStorage.getItem('rapi-api') || '';
  const LS = {tok: 'rapi-token', me: 'rapi-me'};
  let token = localStorage.getItem(LS.tok) || '';
  let me = null; try { me = JSON.parse(localStorage.getItem(LS.me) || 'null'); } catch (e) {}
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  /* nama pengguna tanpa email: disimpan di server sebagai nama@e-rapi.my.id, jadi server tidak perlu diubah */
  const DOM = '@e-rapi.my.id';
  const idOf = (x) => { x = String(x || '').trim().toLowerCase(); return x.includes('@') ? x : x.replace(/\s+/g, '') + DOM; };
  const showId = (e) => { e = String(e || ''); return e.endsWith(DOM) ? e.slice(0, -DOM.length) : e; };
  const toast = (m) => { if (window.toast) window.toast(m); else console.log(m); };

  /* ---------- panggilan ke Apps Script ---------- */
  const OPEN = {info: 1, setup: 1, login: 1};
  async function call(a, body, tries) {
    tries = tries == null ? 2 : tries;
    if (!OPEN[a] && !token) await ready.login;
    let r, j;
    try {
      r = await fetch(API, {method: 'POST', body: JSON.stringify(Object.assign({a, t: token}, body || {})), redirect: 'follow'});
      j = await r.json();
    } catch (e) {
      if (tries > 0) { await new Promise((ok) => setTimeout(ok, 1200)); return call(a, body, tries - 1); }
      const er = new Error('offline'); er.code = 'unavailable'; throw er;
    }
    if (j && j.err) { const er = new Error(j.err); er.code = j.code || 'gagal'; if (j.code === 'auth' && token) logout(true); throw er; }
    return j;
  }

  /* ---------- cache di perangkat (IndexedDB) agar aplikasi langsung terbuka ---------- */
  const idb = {
    db: null,
    open() { if (this.db) return Promise.resolve(this.db); return new Promise((ok) => { try { const q = indexedDB.open('rapi', 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => { this.db = q.result; ok(this.db); }; q.onerror = () => ok(null); } catch (e) { ok(null); } }); },
    async get(k) { const d = await this.open(); if (!d) return null; return new Promise((ok) => { try { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => ok(q.result || null); q.onerror = () => ok(null); } catch (e) { ok(null); } }); },
    async set(k, v) { const d = await this.open(); if (!d) return; try { d.transaction('kv', 'readwrite').objectStore('kv').put(v, k); } catch (e) {} },
    async clear() { const d = await this.open(); if (!d) return; try { d.transaction('kv', 'readwrite').objectStore('kv').clear(); } catch (e) {} }
  };

  /* ---------- basis data tiruan bergaya koleksi/dokumen ---------- */
  const D = {};            // col -> {id: data}
  let ver = 0, loaded = false, fromCache = true;
  const colL = {}, docL = {};
  const pend = [];         // antrean tulis
  const pendKey = new Map();
  let flushing = false, flushT = 0, saveT = 0;
  const cacheKey = () => 'data:' + (me ? me.email : '');
  function persist() { clearTimeout(saveT); saveT = setTimeout(() => idb.set(cacheKey(), {ver, D}), 800); }
  function snap(col) { const o = D[col] || {}; return {docs: Object.keys(o).map((id) => ({id, data: () => o[id], exists: true})), metadata: {fromCache}, size: Object.keys(o).length}; }
  function emitCol(col) { (colL[col] || []).forEach((cb) => { try { cb(snap(col)); } catch (e) { console.error(e); } }); }
  function emitDoc(path) { const [c, i] = path.split('/'); const d = (D[c] || {})[i]; (docL[path] || []).forEach((cb) => { try { cb({id: i, exists: d !== undefined, data: () => d, metadata: {fromCache}}); } catch (e) { console.error(e); } }); }
  function emitAll() { Object.keys(colL).forEach(emitCol); Object.keys(docL).forEach(emitDoc); }
  const touched = new Set();
  let emitQ = 0;
  function touch(col, id) { touched.add(col + '/' + id); if (!emitQ) emitQ = setTimeout(() => { emitQ = 0; const cols = new Set(); touched.forEach((p) => { cols.add(p.split('/')[0]); if (docL[p]) emitDoc(p); }); touched.clear(); cols.forEach((c) => colL[c] && emitCol(c)); }, 0); }

  function write(op, col, id, data) {
    if (!D[col]) D[col] = {};
    if (op === 'set') D[col][id] = JSON.parse(JSON.stringify(data)); else delete D[col][id];
    touch(col, id); persist();
    const w = {op, c: col, i: id, d: op === 'set' ? D[col][id] : null, ok: () => {}, no: () => {}}; pend.push(w); pendKey.set(col + '/' + id, (pendKey.get(col + '/' + id) || 0) + 1); clearTimeout(flushT); flushT = setTimeout(flush, 250); setStatus();
    return Promise.resolve(true); /* tersimpan di perangkat dulu, dikirim ke server di latar */
  }
  const idleW = [];
  function whenIdle() { return new Promise((ok) => { if (!pend.length && !flushing) ok(); else idleW.push(ok); }); }
  async function flush() {
    if (flushing || !pend.length) return; flushing = true;
    try {
      while (pend.length) {
        const batch = []; let size = 0;
        while (pend.length && batch.length < 150 && size < 1500000) { const w = pend.shift(); size += w.d ? JSON.stringify(w.d).length : 50; batch.push(w); }
        try {
          const r = await call('write', {ops: batch.map((w) => ({op: w.op, c: w.c, i: w.i, d: w.d}))});
          batch.forEach((w) => w.ok(true));
          if (r && r.ver) { /* data akan ikut pada sinkron berikutnya */ }
        } catch (e) {
          batch.forEach((w) => w.no(e));
          toast(e.code === 'invalid_argument' ? 'Tidak tersimpan: akun ini hanya bisa melihat' : e.code === 'unavailable' ? 'Belum terkirim (tidak ada internet). Akan dicoba lagi.' : 'Gagal menyimpan: ' + e.message);
          if (e.code === 'unavailable') { batch.reverse().forEach((w) => pend.unshift(w)); batch.forEach((w) => { const k = w.c + '/' + w.i; pendKey.set(k, (pendKey.get(k) || 0) + 1); }); online = false; flushing = false; setStatus(); setTimeout(flush, 20000); return; }
          full = true;
        } finally { batch.forEach((w) => { const k = w.c + '/' + w.i, n = (pendKey.get(k) || 1) - 1; if (n) pendKey.set(k, n); else pendKey.delete(k); }); }
      }
    } finally { flushing = false; setStatus(); if (!pend.length) idleW.splice(0).forEach((f) => f()); setTimeout(sync, 300); }
  }
  let full = false, syncing = false, lastSync = 0;
  async function sync() {
    if (!token || syncing) return; if (pend.length || flushing) return;
    syncing = true;
    try {
      const r = await call('sync', {since: full ? 0 : ver}, 1);
      const wasFull = full || !ver; full = false;
      if (wasFull) { const keep = {}; pendKey.forEach((n, k) => keep[k] = 1); Object.keys(D).forEach((c) => Object.keys(D[c]).forEach((i) => { if (!keep[c + '/' + i]) delete D[c][i]; })); }
      (r.rows || []).forEach((x) => { if (pendKey.has(x.c + '/' + x.i)) return; if (!D[x.c]) D[x.c] = {}; if (x.x) delete D[x.c][x.i]; else D[x.c][x.i] = x.d; });
      ver = r.ver || ver; lastSync = Date.now();
      const first = !loaded || fromCache; loaded = true; fromCache = false;
      if (first || wasFull) emitAll(); else { const cols = new Set((r.rows || []).map((x) => x.c)); cols.forEach(emitCol); (r.rows || []).forEach((x) => docL[x.c + '/' + x.i] && emitDoc(x.c + '/' + x.i)); }
      if ((r.rows || []).length || first) persist();
      online = true;
    } catch (e) { online = false; } finally { syncing = false; setStatus(); }
  }
  let online = true;
  function setStatus() { const c = document.getElementById('sync'); if (!c || !loaded) return; if (!online) { c.innerHTML = '<i></i>Luring · tersimpan di perangkat'; c.style.color = 'var(--warn)'; } else if (pend.length || flushing) { c.innerHTML = '<i></i>Menyimpan…'; c.style.color = 'var(--teal2)'; } else { c.innerHTML = '<i></i>Tersimpan untuk tim'; c.style.color = 'var(--teal2)'; } }

  const db = {
    collection(col) {
      return {
        onSnapshot(cb) { (colL[col] = colL[col] || []).push(cb); if (loaded) setTimeout(() => cb(snap(col)), 0); return () => { colL[col] = colL[col].filter((x) => x !== cb); }; },
        async get() { await ready.data; return snap(col); },
        doc(id) { return {set: (d) => write('set', col, id, d), delete: () => write('del', col, id), async get() { await ready.data; const d = (D[col] || {})[id]; return {id, exists: d !== undefined, data: () => d}; }}; }
      };
    },
    doc(path) {
      const [c, i] = path.split('/');
      return {
        onSnapshot(cb) { (docL[path] = docL[path] || []).push(cb); if (loaded) setTimeout(() => emitDoc(path), 0); return () => { docL[path] = docL[path].filter((x) => x !== cb); }; },
        set: (d) => write('set', c, i, d), delete: () => write('del', c, i),
        async get() { await ready.data; const d = (D[c] || {})[i]; return {id: i, exists: d !== undefined, data: () => d}; }
      };
    }
  };

  /* ---------- akun ---------- */
  let users = null;
  async function loadUsers(force) { if (users && !force) return users; try { users = (await call('users')).users || []; } catch (e) { users = users || []; } return users; }
  const user = {
    id: async () => me.email, isOwner: async () => !!me.owner, canEdit: async () => !!me.owner, can: async (p) => p === 'data.write' ? me.tulis !== false : true,
    async profiles(ids) { const U = await loadUsers(); const o = {}; ids.forEach((id) => { const u = U.find((x) => x.email === id); o[id] = {name: u ? u.nama : id}; }); return o; },
    async search(q) { const U = await loadUsers(true); q = String(q || '').toLowerCase(); return U.filter((u) => u.aktif !== false && (!q || (u.nama + ' ' + u.email).toLowerCase().includes(q))).slice(0, 12).map((u) => ({id: u.email, name: u.nama + ' · ' + showId(u.email)})); }
  };
  const downloads = {async save({filename, data}) { const u = URL.createObjectURL(data); const a = document.createElement('a'); a.href = u; a.download = filename; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 4000); return true; }};
  const mcp = {async callTool(server, tool, input) { const r = await call('drive', {tool, input}); return {payload: r.payload || {}}; }};

  /* ---------- siap pakai ---------- */
  let loginOk, dataOk;
  let filesOk;
  const ready = {login: new Promise((ok) => loginOk = ok), data: new Promise((ok) => dataOk = ok), files: new Promise((ok) => filesOk = ok)};
  /* data internal (pelanggan, pendapatan, survei, data awal) tidak ditaruh di GitHub; disimpan di Google Sheet dan baru dikirim setelah masuk */
  const PRIV = /(?:^|\/)((?:data\/[\w-]+|[\w-]+_seed)\.json)(?:\?|$)/;
  const _fetch = window.fetch.bind(window);
  window.fetch = async (u, o) => {
    const url = typeof u === 'string' ? u : (u && u.url) || '';
    const m = (!/^https?:/.test(url) || url.startsWith(location.origin)) && url.match(PRIV);
    if (!m) return _fetch(u, o);
    await ready.files; const d = (D._file || {})[m[1]];
    if (!d) return new Response('{}', {status: 404});
    return new Response(JSON.stringify(d.v), {status: 200, headers: {'Content-Type': 'application/json'}});
  };
  function filesReady() { return !!(D._file && D._file['data/master.json']); }
  function dataAwal() {
    css(); const ov = document.createElement('div'); ov.className = 'rp-ov'; document.body.appendChild(ov);
    if (!me.owner) { ov.innerHTML = `<div class="rp-box">${MARK}<h1>Sebentar</h1><p>Data awal RAPI belum dipasang oleh super admin. Coba lagi nanti.</p><button onclick="location.reload()">Muat ulang</button></div>`; return; }
    ov.innerHTML = `<div class="rp-box">${MARK}<h1>Pasang data awal</h1><p>Langkah terakhir: pilih file <b>RAPI-data-awal.json</b> dari paket aplikasi. File ini berisi data pelanggan, tarif, survei, dan data awal layanan. Isinya disimpan di Google Sheet, tidak di GitHub.</p><input type="file" id="rp-awal" accept=".json,application/json"><div class="rp-er" id="rp-aer"></div></div>`;
    ov.querySelector('#rp-awal').onchange = async (e) => {
      const f = e.target.files[0], er = ov.querySelector('#rp-aer'); if (!f) return;
      try { const j = JSON.parse(await f.text()), data = j.data || {}; if (!data._file || !data._file['data/master.json']) { er.textContent = 'Ini bukan file RAPI-data-awal.json'; return; }
        er.style.color = '#0b5a52'; er.textContent = 'Mengirim ke Google Sheet…';
        Object.entries(data).forEach(([c, o]) => Object.entries(o).forEach(([i, d]) => write('set', c, i, d))); await whenIdle();
        ov.remove(); filesOk();
      } catch (x) { er.textContent = 'Gagal: ' + x.message; }
    };
  }
  async function start() {
    const c = await idb.get(cacheKey());
    if (c && c.D) { Object.assign(D, c.D); ver = c.ver || 0; loaded = true; fromCache = true; emitAll(); if (filesReady()) filesOk(); }
    loginOk();
    await sync(); if (!loaded) { loaded = true; fromCache = false; emitAll(); }
    dataOk();
    if (filesReady()) filesOk(); else dataAwal();
    setInterval(() => { if (document.visibilityState === 'visible' && Date.now() - lastSync > 15000) sync(); }, 5000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); });
    window.addEventListener('online', () => { flush(); sync(); });
    call('me').then((r) => { if (r.user) { me = r.user; localStorage.setItem(LS.me, JSON.stringify(me)); } }).catch(() => {});
    userChip();
  }
  window.claude = {use: async (cap) => { await ready.login; if (cap === 'db') return db; if (cap === 'user') return user; if (cap === 'downloads') return downloads; if (cap === 'mcp') return mcp; return null; }};

  function logout(expired) { localStorage.removeItem(LS.tok); localStorage.removeItem(LS.me); idb.clear(); token = ''; if (expired) alert('Sesi masuk berakhir. Silakan masuk lagi.'); location.reload(); }

  /* ---------- layar masuk ---------- */
  const CSS = `.rp-ov{position:fixed;inset:0;z-index:9999;background:linear-gradient(160deg,#0b5a52,#11796d 60%,#1fa08f);display:grid;place-items:center;padding:20px;font-family:'Plus Jakarta Sans',system-ui,sans-serif}
.rp-box{background:#fff;color:#14302c;border-radius:20px;padding:26px 22px;width:min(400px,100%);box-shadow:0 20px 60px rgba(0,0,0,.25)}
.rp-box h1{margin:12px 0 2px;font-size:24px}.rp-box p{margin:0 0 16px;color:#4b625e;font-size:14px}
.rp-box label{display:block;font-size:13px;font-weight:600;margin:10px 0 4px;color:#33504b}.rp-box input{width:100%;box-sizing:border-box;min-height:46px;border:1.5px solid #cfe0dc;border-radius:12px;padding:10px 12px;font:inherit;font-size:16px;background:#fff;color:#14302c}
.rp-box button{width:100%;min-height:48px;margin-top:16px;border:0;border-radius:12px;background:#0b5a52;color:#fff;font:inherit;font-weight:700;font-size:16px;cursor:pointer}.rp-box button:disabled{opacity:.6}
.rp-mk{width:48px;height:48px;border-radius:14px;background:#f08a00;display:grid;place-items:center}.rp-er{color:#b42318;font-size:13.5px;margin-top:10px;min-height:18px}.rp-ft{text-align:center;color:#8aa39e;font-size:12px;margin-top:16px}
.rp-chip{margin-left:8px;border:1px solid var(--line,#d8e4e1);background:var(--card,#fff);color:inherit;border-radius:999px;min-height:34px;padding:0 12px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;max-width:160px;overflow:hidden;text-overflow:ellipsis}
.rp-menu{position:fixed;z-index:9000;right:12px;top:58px;background:var(--card,#fff);color:var(--ink,#14302c);border:1px solid var(--line,#d8e4e1);border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.18);padding:8px;min-width:230px}
.rp-menu button{display:block;width:100%;text-align:left;border:0;background:none;color:inherit;font:inherit;font-size:14px;padding:11px 12px;border-radius:10px;cursor:pointer}.rp-menu button:hover{background:var(--mint,#e3f3ef)}.rp-menu .rp-who{padding:8px 12px 10px;font-size:13px;color:var(--mut,#5b716d);border-bottom:1px solid var(--line,#d8e4e1);margin-bottom:4px}`;
  const MARK = '<div class="rp-mk"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#2b1700" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><path d="M14 17l2.2 2.2L21 14.4"/></svg></div>';
  function css() { if (document.getElementById('rp-css')) return; const s = document.createElement('style'); s.id = 'rp-css'; s.textContent = CSS; document.head.appendChild(s); }
  function loginScreen() {
    css(); const ov = document.createElement('div'); ov.className = 'rp-ov'; document.body.appendChild(ov);
    const draw = (mode, msg) => {
      if (mode === 'noapi') { ov.innerHTML = `<div class="rp-box">${MARK}<h1>RAPI</h1><p>Alamat Apps Script belum diisi. Isi <b>config.js</b> di repositori, atau tempel alamatnya di sini untuk perangkat ini saja.</p><label>Alamat aplikasi web Apps Script</label><input id="rp-api" placeholder="https://script.google.com/macros/s/…/exec"><button id="rp-go">Simpan</button></div>`; ov.querySelector('#rp-go').onclick = () => { const v = ov.querySelector('#rp-api').value.trim(); if (/^https:\/\/script\.google(usercontent)?\.com\//.test(v)) { localStorage.setItem('rapi-api', v); location.reload(); } }; return; }
      const setup = mode === 'setup';
      ov.innerHTML = `<form class="rp-box" autocomplete="on">${MARK}<h1>RAPI</h1><p>${setup ? 'Aplikasi baru. Buat akun <b>super admin</b> pertama.' : 'Ruang Kerja Terpadu BBSPJPPI'}</p>${setup ? '<label>Nama</label><input id="rp-nm" required autocomplete="name">' : ''}<label>${setup ? 'Email' : 'Nama pengguna atau email'}</label><input id="rp-em" type="${setup ? 'email' : 'text'}" required autocomplete="username" autocapitalize="none" spellcheck="false"${setup ? ' inputmode="email"' : ''}><label>Kata sandi</label><input id="rp-pw" type="password" required minlength="6" autocomplete="${setup ? 'new-password' : 'current-password'}"><button id="rp-go" type="submit">${setup ? 'Buat akun & masuk' : 'Masuk'}</button><div class="rp-er" id="rp-er">${esc(msg || '')}</div><div class="rp-ft">${setup ? '' : 'Lupa kata sandi? Hubungi super admin RAPI.'}<br>© 2026 @harana_project</div></form>`;
      const f = ov.querySelector('form');
      f.onsubmit = async (e) => {
        e.preventDefault(); const b = ov.querySelector('#rp-go'); b.disabled = true; b.textContent = 'Memeriksa…';
        try {
          const r = await call(setup ? 'setup' : 'login', {email: idOf(ov.querySelector('#rp-em').value), sandi: ov.querySelector('#rp-pw').value, nama: setup ? ov.querySelector('#rp-nm').value.trim() : undefined}, 1);
          token = r.token; me = r.user; localStorage.setItem(LS.tok, token); localStorage.setItem(LS.me, JSON.stringify(me)); ov.remove(); start();
        } catch (er) { draw(mode, er.code === 'unavailable' ? 'Tidak tersambung ke server. Periksa internet.' : er.message); }
      };
      setTimeout(() => { const x = ov.querySelector('input'); if (x) x.focus(); }, 50);
    };
    if (!API) { draw('noapi'); return; }
    draw('login'); call('info', {}, 1).then((r) => { if (r.setup) draw('setup'); }).catch(() => {});
  }

  /* ---------- tombol akun di kanan atas ---------- */
  function userChip() {
    css(); const top = document.querySelector('.top'); if (!top || document.getElementById('rp-chip')) return;
    const b = document.createElement('button'); b.id = 'rp-chip'; b.className = 'rp-chip'; b.type = 'button'; b.textContent = '👤 ' + (me.nama || me.email).split(' ')[0]; b.title = me.email; top.appendChild(b);
    b.onclick = (e) => { e.stopPropagation(); let m = document.getElementById('rp-menu'); if (m) { m.remove(); return; } m = document.createElement('div'); m.id = 'rp-menu'; m.className = 'rp-menu'; m.innerHTML = `<div class="rp-who"><b>${esc(me.nama)}</b><br>${esc(showId(me.email))}</div><button data-r="pw">🔑 Ganti kata sandi</button><button data-r="sync">🔄 Muat ulang data</button><button data-r="out">↩ Keluar</button>`; document.body.appendChild(m);
      m.onclick = async (ev) => { const r = ev.target.dataset.r; if (!r) return; m.remove();
        if (r === 'out') { if (pend.length && !confirm('Masih ada data yang belum terkirim. Tetap keluar?')) return; logout(); }
        if (r === 'sync') { full = true; await sync(); toast('Data diperbarui'); }
        if (r === 'pw') { const a = prompt('Kata sandi lama'); if (!a) return; const n = prompt('Kata sandi baru (minimal 6 huruf)'); if (!n) return; try { await call('passwd', {lama: a, baru: n}); toast('Kata sandi diganti'); } catch (er) { alert(er.message); } }
      }; };
    document.addEventListener('click', () => { const m = document.getElementById('rp-menu'); if (m) m.remove(); });
  }

  /* ---------- kelola akun (dipanggil dari menu Akses) ---------- */
  let accDraft = null, impMsg = '', lastInfo = null;
  const infoBar = () => `<div class="card" style="background:#eaf6f2;border:1px solid #bfe3d8;padding:10px 12px;margin:0 0 10px"><b>🔑 Info login ${esc(lastInfo.nama)} siap dikirim</b><div class="note" style="margin:2px 0 8px">Berisi alamat, nama pengguna <b>${esc(showId(lastInfo.em))}</b>, kata sandi <b>${esc(lastInfo.pw)}</b>, peran dan menu. Kata sandi hanya ditampilkan sekarang; tidak bisa dilihat lagi setelah ditutup.</div><div class="row" style="gap:6px;flex-wrap:wrap;align-items:center"><a class="btn sm wa" href="${esc(window.rapiAkses && rapiAkses.wa ? rapiAkses.wa(infoTxt(lastInfo.nama, lastInfo.em, lastInfo.pw)) : 'https://wa.me/?text=' + encodeURIComponent(infoTxt(lastInfo.nama, lastInfo.em, lastInfo.pw)))}" data-warb="1" target="_blank" rel="noopener">📲 Kirim lewat WA</a><button class="btn sm" data-rapi="infocp">📋 Salin</button><button class="btn sm" data-rapi="infox">Tutup</button>${window.rapiAkses && rapiAkses.via ? '<span style="flex:1"></span>' + rapiAkses.via() : ''}</div></div>`;
  const genPw = () => { const A = 'abcdefghjkmnpqrstuvwxyz', D = '23456789', r = (x) => x[Math.floor(Math.random() * x.length)]; return r(A).toUpperCase() + r(A) + r(A) + r(A) + r(D) + r(D) + r(D) + r(D); };
  const infoTxt = (nama, em, pw) => window.rapiAkses && rapiAkses.msg ? rapiAkses.msg(em, pw, nama) : 'Halo' + (nama ? ' ' + nama : '') + ', berikut akun RAPI BBSPJPPI Anda:\n\nAlamat: ' + location.origin + '\nNama pengguna: ' + showId(em) + '\nKata sandi: ' + (pw || '(kata sandi yang sudah diberikan)') + '\n\nSetelah masuk, ganti kata sandi lewat tombol akun di kanan atas › Ganti kata sandi.';
  async function setPeran(em, pr, mode) { if (!pr || !window.rapiAkses) return; const ux = Object.assign({}, rapiAkses.users()), L = rapiAkses.list ? rapiAkses.list(ux[em]) : []; let n = mode === 'add' ? (L.includes(pr) ? L : L.concat(pr)) : mode === 'rm' ? L.filter((k) => k !== pr) : [pr]; if (!n.length) return; ux[em] = n.length === 1 ? n[0] : n; await rapiAkses.save({users: ux}); await syncTulis(em, n); }
  async function syncTulis(em, keys) { const R = window.rapiAkses ? rapiAkses.roles() : {}, tw = keys.some((k) => !(R[k] && R[k].edit === false)), u = (users || []).find((x) => x.email === em); if (u && (u.tulis !== false) !== tw) await call('userupd', {email: em, tulis: tw}); }
  function copyInfo(nama, em, pw) { try { navigator.clipboard.writeText(infoTxt(nama, em, pw)); } catch (e) {} }
  document.addEventListener('change', async (e) => { const t = e.target; if (!t || !t.dataset || !t.dataset.rapiPeran) return; const em = t.dataset.rapiPeran, pr = t.value, R = window.rapiAkses ? rapiAkses.roles() : {}; if (!pr) return; try { await setPeran(em, pr, 'add'); await loadUsers(true); toast('Peran ditambahkan'); window.render && window.render(); } catch (er) { toast(er.message); } });
  function akunUI() {
    if (!me || !(me.owner || me.admin)) return '';
    if (!users) { loadUsers().then(() => window.render && window.render()); }
    const U = users || [];
    const R = window.rapiAkses ? rapiAkses.roles() : {}, UR = window.rapiAkses ? rapiAkses.users() : {}, rl = (v) => window.rapiAkses && rapiAkses.list ? rapiAkses.list(v) : (v ? [].concat(v) : []).filter((k) => R[k]), rOpt = (sel) => Object.entries(R).map(([k, r]) => `<option value="${k}"${k === sel ? ' selected' : ''}>${esc(r.nama)}</option>`).join('');
    return `<div class="card" id="rp-acc"><h2>Akun pengguna</h2><p class="lead">Cukup isi nama, nama pengguna (tanpa email, mis. inisial <b>daf</b> atau nama panggilan) dan kata sandi awal, lalu pilih perannya. Peran menentukan menu yang tampil dan apakah tombol isian aktif. Akun lama yang memakai email tetap bisa masuk seperti biasa.</p>
${lastInfo && lastInfo.top ? infoBar() : ''}
<div class="row"><label style="flex:2 1 200px">Nama<input id="rp-an" value="${esc((accDraft || {}).nama || '')}" placeholder="Nama lengkap"></label><label style="flex:1 1 160px">Nama pengguna<input id="rp-ae" value="${esc((accDraft || {}).user || '')}" placeholder="mis. daf" autocapitalize="none" spellcheck="false"></label><label style="flex:1 1 150px">Kata sandi awal<input id="rp-ap" value="${esc((accDraft || {}).sandi || '')}" placeholder="min. 6 huruf"></label><label style="flex:1 1 170px">Peran<select id="rp-ar">${rOpt((accDraft || {}).peran || 'staf')}</select></label></div>
<div class="row" style="margin-top:8px"><button class="btn pri" data-rapi="add">+ Buat akun</button></div>
<div style="margin-top:12px">${U.map((u) => `<div class="it" style="grid-template-columns:minmax(0,1fr) auto auto auto;gap:6px;align-items:center"><div><b>${esc(u.nama)}</b>${u.owner ? ' <span class="tag t-ok">pemilik</span>' : ''}${u.aktif === false ? ' <span class="tag t-bad">nonaktif</span>' : ''}${u.tulis === false ? ' <span class="tag">hanya melihat</span>' : ''}<div class="meta">${esc(showId(u.email))}</div>${u.owner ? '' : `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px">${rl(UR[u.email]).map((k) => `<span class="tag" style="display:inline-flex;align-items:center;gap:4px">${esc(R[k].nama)}${rl(UR[u.email]).length > 1 ? `<button class="back" style="min-height:0;padding:0 2px;line-height:1" data-rapi="rmperan" data-e="${esc(u.email)}" data-k="${k}" aria-label="Lepas peran">✕</button>` : ''}</span>`).join('') || '<span class="note" style="margin:0">Belum ada peran</span>'}</div>`}</div>${u.owner ? '<span></span><span></span><span></span>' : `<select data-rapi-peran="${esc(u.email)}" aria-label="Tambah peran"><option value="">+ Tambah peran</option>${Object.entries(R).filter(([k]) => !rl(UR[u.email]).includes(k)).map(([k, r]) => `<option value="${k}">${esc(r.nama)}</option>`).join('')}</select><button class="btn sm" data-rapi="reset" data-e="${esc(u.email)}" title="Buat kata sandi baru lalu kirim info login lewat WA">🔑 Sandi baru & kirim WA</button><button class="btn sm" data-rapi="aktif" data-e="${esc(u.email)}">${u.aktif === false ? 'Aktifkan' : 'Nonaktifkan'}</button>`}</div>${lastInfo && !lastInfo.top && lastInfo.em === u.email ? infoBar() : ''}`).join('') || '<p class="note">Memuat daftar akun…</p>'}</div></div>
${me.owner ? `<div class="card"><h2>Pindahkan data dari versi Claude</h2><p class="lead">Di RAPI versi Claude, buka menu Akses lalu tekan <b>Unduh cadangan semua data</b>. Pilih file .json itu di sini. Data dengan ID yang sama akan ditimpa, data lain tidak dihapus.</p><input type="file" id="rp-imp" accept=".json,application/json"><div id="rp-impst" class="note">${esc(impMsg)}</div></div>` : ''}`;
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest && e.target.closest('[data-rapi]'); if (!b) return; const a = b.dataset.rapi, em = b.dataset.e, v = (id) => (document.getElementById(id) || {}).value || '';
    try {
      if (a === 'add') { const un = v('rp-ae').trim().toLowerCase(), pr = v('rp-ar') || 'staf', R = window.rapiAkses ? rapiAkses.roles() : {}; accDraft = {nama: v('rp-an').trim(), user: un, sandi: v('rp-ap'), peran: pr}; if (!accDraft.nama || !un || accDraft.sandi.length < 6) { toast('Isi nama, nama pengguna, dan kata sandi minimal 6 huruf'); return; } if (!un.includes('@') && !/^[a-z0-9._-]{2,30}$/.test(un)) { toast('Nama pengguna cukup huruf kecil/angka tanpa spasi, mis. daf'); return; } const em = idOf(un); if ((users || []).some((x) => x.email === em)) { toast('Nama pengguna sudah dipakai'); return; } const o = {nama: accDraft.nama, email: em, sandi: accDraft.sandi, tulis: !(R[pr] && R[pr].edit === false)}; await call('useradd', o); await setPeran(em, pr); copyInfo(o.nama, em, o.sandi); lastInfo = {nama: o.nama, em, pw: o.sandi, top: true}; accDraft = null; toast('Akun dibuat. Info login disalin; bisa juga langsung dikirim lewat WA'); }
      if (a === 'rmperan') { await setPeran(em, b.dataset.k, 'rm'); await loadUsers(true); toast('Peran dilepas'); }
      if (a === 'info') { const u = users.find((x) => x.email === em); copyInfo(u ? u.nama : '', em, ''); toast('Info login disalin'); }
      if (a === 'reset') { const n = prompt('Kata sandi lama tidak bisa ditampilkan, jadi RAPI membuat kata sandi BARU untuk ' + showId(em) + ' lalu menyiapkan pesan WA berisi info login.\n\nKata sandi baru (sudah diisi acak, boleh diganti, min. 6 huruf):', genPw()); if (!n) return; if (n.length < 6) { toast('Kata sandi minimal 6 huruf'); return; } await call('userupd', {email: em, sandi: n}); const u = (users || []).find((x) => x.email === em); lastInfo = {nama: u ? u.nama : '', em, pw: n}; copyInfo(lastInfo.nama, em, n); toast('Kata sandi baru tersimpan. Tekan 📲 Kirim lewat WA di bawah nama ' + (lastInfo.nama || showId(em))); }
      if (a === 'infocp' && lastInfo) { copyInfo(lastInfo.nama, lastInfo.em, lastInfo.pw); toast('Info login disalin'); }
      if (a === 'infox') { lastInfo = null; }
      if (a === 'tulis') { const u = users.find((x) => x.email === em); await call('userupd', {email: em, tulis: u.tulis === false}); }
      if (a === 'aktif') { const u = users.find((x) => x.email === em); await call('userupd', {email: em, aktif: u.aktif === false}); }
      await loadUsers(true); if (window.render) window.render();
    } catch (er) { toast(er.message); }
  });
  document.addEventListener('change', async (e) => {
    if (!e.target || e.target.id !== 'rp-imp') return; const f = e.target.files[0]; if (!f) return; const st = {set textContent(m) { impMsg = m; const x = document.getElementById('rp-impst'); if (x) x.textContent = m; }};
    try {
      const j = JSON.parse(await f.text()), data = j.data || j; let n = 0, tot = 0; Object.values(data).forEach((o) => tot += Object.keys(o).length);
      if (!confirm('Impor ' + tot + ' data dari ' + f.name + '?')) return;
      Object.entries(data).forEach(([c, o]) => Object.entries(o).forEach(([i, d]) => { const x = Object.assign({}, d); delete x.id; write('set', c, i, x); n++; }));
      if (st) st.textContent = 'Mengirim ' + n + ' data ke server…'; await whenIdle(); if (st) st.textContent = 'Selesai: ' + tot + ' data dipindahkan.'; toast('Data berhasil dipindahkan');
    } catch (er) { if (st) st.textContent = 'Gagal: ' + er.message; }
  });

  window.RAPI = {standalone: true, akunUI, call, sheet: async (id, gid) => (await call('sheet', {id, gid: gid || ''})).rows || [], me: () => me, flush};

  if ('serviceWorker' in navigator && location.protocol === 'https:') window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  const boot = () => { if (token && me && API) start(); else loginScreen(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
