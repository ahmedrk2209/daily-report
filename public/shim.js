// Connects the report page to this Cloudflare Worker. One batched check every 12 s covers all live views.
(function () {
  const enc = encodeURIComponent;
  const api = async (url, opt) => {
    const r = await fetch(url, Object.assign({ credentials: 'same-origin' }, opt));
    if (r.status === 401) { location.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search); throw new Error('auth'); }
    if (!r.ok) { const e = new Error('http ' + r.status); e.code = r.status === 403 ? 'permission_denied' : 'error'; throw e; }
    return r;
  };
  const j = async (u, o) => (await api(u, o)).json();
  const JSONH = { 'Content-Type': 'application/json' };
  const doneDays = new Set();
  const put = async (path, data, merge) => {
    if (path.startsWith('days/')) { if (doneDays.has(path)) return; doneDays.add(path); } // index write once per session
    await api('/api/doc?path=' + enc(path), { method: 'PUT', headers: JSONH, body: JSON.stringify({ data, merge: !!merge }) });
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
        if (s.kind === 'doc') { s.ver = c.v; s.next({ exists: c.exists, data: c.data }); }
        else { s.ver = c.sig; s.next({ docs: c.docs }); }
      });
    } catch (e) { subs.forEach(s => s.error && s.error(e)); }
    polling = false;
  }
  function listen(kind, path, next, error) {
    const id = ++nid; subs.set(id, { kind, path, ver: null, next, error });
    if (!timer) timer = setInterval(poll, 12000);
    schedule(60);
    return () => { subs.delete(id); };
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(200); });

  const db = {
    doc: path => ({
      get: async () => docSnap(path, await j('/api/doc?path=' + enc(path))),
      set: async data => { await put(path, data, false); },
      update: async data => { await put(path, data, true); },
      delete: async () => { await api('/api/doc?path=' + enc(path), { method: 'DELETE' }); schedule(1500); },
      onSnapshot: (next, error) => listen('doc', path, r => next(docSnap(path, r)), error)
    }),
    collection: path => ({
      get: async () => colSnap(await j('/api/col?path=' + enc(path))),
      onSnapshot: (next, error) => listen('col', path, r => next(colSnap(r)), error)
    })
  };
  const assets = {
    upload: (blob, opt) => j('/api/upload?type=' + enc((opt && opt.type) || blob.type || 'application/octet-stream'), { method: 'POST', body: blob }),
    delete: async id => { await api('/api/asset?id=' + enc(typeof id === 'string' ? id : id.id), { method: 'DELETE' }); }
  };
  let mePromise = null, mediaOn = null;
  const getMe = () => mePromise || (mePromise = j('/api/me'));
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
  css.textContent = '.viewer .del,.viewer .add,.viewer #samples .addbar,.viewer #photos .addbar,.viewer #lock,.viewer #submitBtn{display:none!important}';
  document.head.appendChild(css);
  getMe().then(me => {
    const go = () => {
      const bar = document.querySelector('header .bar');
      if (bar) {
        if (me.role === 'admin') {
          const u = document.createElement('button'); u.textContent = 'Users';
          u.onclick = () => { location.href = '/admin.html'; }; bar.appendChild(u);
        }
        const b = document.createElement('button');
        b.textContent = me.name + ' \u00B7 Sign out';
        b.onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.href = '/login.html'; };
        bar.appendChild(b);
      }
      if (me.role === 'viewer' || me.role === 'manager') {
        document.body.classList.add('viewer');
        new MutationObserver(() => document.querySelectorAll('td input,td select,td textarea,.pcard input').forEach(e => { e.disabled = true; }))
          .observe(document.body, { childList: true, subtree: true });
      }
    };
    document.readyState === 'loading' ? addEventListener('DOMContentLoaded', go) : go();
  }).catch(() => {});
})();
