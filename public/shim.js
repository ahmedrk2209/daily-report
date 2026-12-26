// Connects the report page to this Cloudflare Worker.
// One batched check every 12 s covers all live views. Works through short connection drops:
// what you type is kept on this device and sent when the connection returns.
(function () {
  const enc = encodeURIComponent;
  const JSONH = { 'Content-Type': 'application/json' };
  const LS = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch (e) {} }
  };

  // ---------- copies of what was read last, for opening reports without a connection
  function cacheGet(k) { return LS.get('drc:' + k); }
  function cachePut(k, v) {
    if (!LS.set('drc:' + k, v)) { evict(25); LS.set('drc:' + k, v); }
    const idx = (LS.get('drc_idx') || []).filter(x => x !== k); idx.push(k);
    while (idx.length > 160) LS.del('drc:' + idx.shift());
    LS.set('drc_idx', idx);
  }
  function evict(n) { const idx = LS.get('drc_idx') || []; for (let i = 0; i < n && idx.length; i++) LS.del('drc:' + idx.shift()); LS.set('drc_idx', idx); }

  // ---------- writes waiting for the connection (the newest value per document)
  const Q = { load() { return LS.get('drq') || {}; }, save(q) { return LS.set('drq', q); } };
  window.__pendingSync = () => Object.keys(Q.load()).length;
  window.__dropped = [];
  let netDown = false, flushing = false, lastDropMsg = '';
  const loaded = new Set();

  function queueWrite(path, data, merge) {
    const q = Q.load(), old = q[path];
    if (merge && old) { old.data = Object.assign({}, old.data, data); old.t = Date.now(); }
    else q[path] = { data, merge: !!merge, t: Date.now() };
    if (!Q.save(q)) { const e = new Error('storage full'); e.code = 'storage'; throw e; }
    status();
  }
  async function flush() {
    if (flushing) return;
    const q = Q.load(), paths = Object.keys(q);
    if (!paths.length) return;
    flushing = true;
    try {
      for (const p of paths) {
        const it = q[p];
        let r;
        try {
          r = await fetch('/api/doc?path=' + enc(p), { method: 'PUT', credentials: 'same-origin', headers: JSONH, body: JSON.stringify({ data: it.data, merge: it.merge }) });
        } catch (e) { netDown = true; break; }
        netDown = false;
        if (r.status === 401) break;
        const permanent = r.ok || (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429);
        if (!permanent) break;
        const cur = Q.load();
        if (cur[p] && cur[p].t === it.t) delete cur[p];
        Q.save(cur);
        if (!r.ok) window.__dropped.push({ path: p, status: r.status });
      }
    } finally { flushing = false; status(); schedule(800); }
  }

  // ---------- the bar that tells people what is going on
  let bar = null;
  function status() {
    if (!bar) return;
    const n = window.__pendingSync(), off = netDown || navigator.onLine === false, dr = window.__dropped.length;
    let t = '';
    if (dr) t = 'Some changes made without a connection could not be saved, because that report was closed or locked in the meantime. (Tap to hide.)';
    else if (off && n) t = 'No connection: ' + n + ' ' + (n === 1 ? 'change is' : 'changes are') + ' saved on this device and will be sent when it returns.';
    else if (off) t = 'No connection. You can read the reports you opened before and keep typing. Your changes are kept on this device.';
    else if (n) t = 'Sending ' + n + ' saved ' + (n === 1 ? 'change' : 'changes') + '\u2026';
    bar.textContent = t; bar.classList.toggle('on', !!t); bar.style.background = dr ? '#c62828' : '#b7791f';
  }
  window.addEventListener('online', () => { netDown = false; status(); flush(); schedule(300); });
  window.addEventListener('offline', () => { netDown = true; status(); });
  setInterval(() => { if (window.__pendingSync() > 0) flush(); }, 15000);

  // ---------- requests
  const api = async (url, opt) => {
    let r;
    try { r = await fetch(url, Object.assign({ credentials: 'same-origin' }, opt)); }
    catch (err) { netDown = true; status(); const e = new Error('network'); e.network = true; throw e; }
    if (netDown) { netDown = false; status(); setTimeout(flush, 100); }
    if (r.status === 401) { location.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search); throw new Error('auth'); }
    if (!r.ok) { const e = new Error('http ' + r.status); e.status = r.status; e.code = r.status === 403 ? 'permission_denied' : 'error'; throw e; }
    return r;
  };
  const j = async (u, o) => (await api(u, o)).json();
  const retryable = e => e && (e.network || e.status >= 500 || e.status === 408 || e.status === 429);
  const doneDays = new Set();
  const put = async (path, data, merge) => {
    if (path.startsWith('days/')) { if (doneDays.has(path)) return; doneDays.add(path); } // index write once per session
    if (!loaded.has(path) && !cacheGet('doc:' + path) && (netDown || navigator.onLine === false)) {
      const e = new Error('not loaded'); e.code = 'unavailable'; throw e; // never write over a report that was not read first
    }
    const c = cacheGet('doc:' + path);
    cachePut('doc:' + path, { exists: true, data: merge ? Object.assign({}, c && c.data, data) : data });
    if (Q.load()[path] || netDown || navigator.onLine === false) { queueWrite(path, data, merge); flush(); return; }
    try {
      await api('/api/doc?path=' + enc(path), { method: 'PUT', headers: JSONH, body: JSON.stringify({ data, merge: !!merge }) });
    } catch (e) {
      if (retryable(e)) { queueWrite(path, data, merge); return; }
      throw e;
    }
    schedule(1500);
  };
  const meta = { hasPendingWrites: false, fromCache: false };
  const docSnap = (path, r) => ({ id: path.split('/').pop(), exists: r.exists, data: () => r.data, metadata: meta });
  const colSnap = r => ({ docs: r.docs.map(d => ({ id: d.id, data: () => d.data })), metadata: meta });

  const subs = new Map(); let nid = 0, timer = null, kick = null, polling = false;
  function schedule(ms) { clearTimeout(kick); kick = setTimeout(poll, ms); }
  async function poll() {
    if (polling || !subs.size || document.hidden) return;
    polling = true;
    try {
      const list = [...subs.entries()].map(([i, s]) => ({ i, kind: s.kind, path: s.path, ver: s.ver }));
      const r = await j('/api/sync', { method: 'POST', headers: JSONH, body: JSON.stringify({ subs: list }) });
      r.changes.forEach(c => {
        const s = subs.get(c.i); if (!s) return;
        s.cached = false;
        if (s.kind === 'doc') {
          s.ver = c.v; loaded.add(s.path);
          const pay = { exists: c.exists, data: c.data };
          if (!(Q.load()[s.path])) { cachePut('doc:' + s.path, pay); s.next(pay); } // keep unsent local edits on screen
        } else { s.ver = c.sig; const pay = { docs: c.docs }; cachePut('col:' + s.path, pay); s.next(pay); }
      });
    } catch (e) {
      if (e && e.network) {
        // no connection: show the copy saved on this device for anything not shown yet
        subs.forEach(s => {
          if (s.ver !== null || s.cached) return;
          const c = cacheGet(s.kind + ':' + s.path);
          if (c) { s.cached = true; if (s.kind === 'doc') loaded.add(s.path); s.next(c); }
        });
      } else subs.forEach(s => s.error && s.error(e));
    }
    polling = false;
  }
  function listen(kind, path, next, error) {
    const id = ++nid; subs.set(id, { kind, path, ver: null, next, error, cached: false });
    if (!timer) timer = setInterval(poll, 12000);
    schedule(60);
    return () => { subs.delete(id); };
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { schedule(200); flush(); } });

  const db = {
    doc: path => ({
      get: async () => {
        try { const r = await j('/api/doc?path=' + enc(path)); cachePut('doc:' + path, r); loaded.add(path); return docSnap(path, r); }
        catch (e) { const c = e && e.network ? cacheGet('doc:' + path) : null; if (c) { loaded.add(path); return docSnap(path, c); } throw e; }
      },
      set: async data => { await put(path, data, false); },
      update: async data => { await put(path, data, true); },
      delete: async () => { await api('/api/doc?path=' + enc(path), { method: 'DELETE' }); schedule(1500); },
      onSnapshot: (next, error) => listen('doc', path, r => next(docSnap(path, r)), error)
    }),
    collection: path => ({
      get: async () => {
        try { const r = await j('/api/col?path=' + enc(path)); cachePut('col:' + path, r); return colSnap(r); }
        catch (e) { const c = e && e.network ? cacheGet('col:' + path) : null; if (c) return colSnap(c); throw e; }
      },
      onSnapshot: (next, error) => listen('col', path, r => next(colSnap(r)), error)
    })
  };
  const assets = {
    upload: (blob, opt) => j('/api/upload?type=' + enc((opt && opt.type) || blob.type || 'application/octet-stream'), { method: 'POST', body: blob }),
    delete: async id => { await api('/api/asset?id=' + enc(typeof id === 'string' ? id : id.id), { method: 'DELETE' }); }
  };
  let mePromise = null, mediaOn = null;
  const getMe = () => mePromise || (mePromise = j('/api/me').then(m => { LS.set('drme', m); return m; }, e => {
    mePromise = null;
    const m = e && e.network ? LS.get('drme') : null;
    if (m) return m;
    throw e;
  }));
  const user = {
    id: async () => (await getMe()).id,
    canEdit: async () => (await getMe()).role === 'admin',
    profiles: ids => j('/api/profiles?ids=' + enc(ids.join(',')))
  };
  const downloads = {
    save: async ({ filename, data }) => {
      const a = document.createElement('a'), u = URL.createObjectURL(data);
      a.href = u; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 3000);
    }
  };
  window.claude = {
    use: async name => {
      const me = await getMe();
      if (name === 'db') return db;
      if (name === 'assets') {
        if (me.role === 'viewer' || me.role === 'manager') return null;
        if (mediaOn === null) { try { mediaOn = (await (await fetch('/api/status')).json()).media; } catch (e) { mediaOn = false; } }
        return mediaOn ? assets : null;
      }
      if (name === 'user') return user;
      if (name === 'downloads') return downloads;
      return null;
    }
  };
  const css = document.createElement('style');
  css.textContent = '.viewer .del,.viewer .add,.viewer #samples .addbar,.viewer #photos .addbar,.viewer #lock,.viewer #submitBtn{display:none!important}' +
    '#offbar{display:none;position:sticky;top:env(safe-area-inset-top,0px);z-index:40;color:#fff;padding:8px 14px;font:700 14px/1.4 system-ui,sans-serif;text-align:center;cursor:pointer}#offbar.on{display:block}@media print{#offbar{display:none!important}}';
  document.head.appendChild(css);
  const mountBar = () => {
    bar = document.createElement('div'); bar.id = 'offbar'; bar.setAttribute('role', 'status');
    bar.onclick = () => { if (window.__dropped.length) { window.__dropped.length = 0; status(); } };
    document.body.insertBefore(bar, document.body.firstChild); status();
  };
  document.readyState === 'loading' ? addEventListener('DOMContentLoaded', mountBar) : mountBar();
  getMe().then(me => {
    const go = () => {
      const hb = document.querySelector('header .bar');
      if (hb) {
        if (me.role === 'admin') {
          const u = document.createElement('button'); u.textContent = 'Users';
          u.onclick = () => { location.href = '/admin.html'; }; hb.appendChild(u);
        }
        const b = document.createElement('button');
        b.textContent = me.name + ' \u00B7 Sign out';
        b.onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.href = '/login.html'; };
        hb.appendChild(b);
      }
      if (me.role === 'viewer' || me.role === 'manager') {
        document.body.classList.add('viewer');
        new MutationObserver(() => document.querySelectorAll('td input,td select,td textarea,.pcard input').forEach(e => { e.disabled = true; }))
          .observe(document.body, { childList: true, subtree: true });
      }
    };
    document.readyState === 'loading' ? addEventListener('DOMContentLoaded', go) : go();
  }).catch(() => {});
  setTimeout(flush, 1500);
})();
