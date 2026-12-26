// Daily Work Report on Cloudflare Workers + D1 (+ optional R2 for photos and videos).
const enc = new TextEncoder();
const ITER = 10000;            // PBKDF2 rounds (kept modest for the free plan's 10 ms CPU limit)
const MAX_MEDIA = 90 * 1048576; // free plan request-body limit is 100 MB
const PATH_OK = /^[\w.@\-]+(\/[\w.@\-]+)*$/;
const ID_OK = /^[a-z0-9._-]{2,30}$/;
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS docs(path TEXT PRIMARY KEY, data TEXT NOT NULL, v INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS media(id TEXT PRIMARY KEY, type TEXT NOT NULL, owner TEXT NOT NULL, size INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS logins(id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, u TEXT NOT NULL, ok INTEGER NOT NULL, ip TEXT)'
];
let schemaDone = false, secretCache = null;

const json = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff', ...h } });
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const b64u = s => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => atob(s.replace(/-/g, '+').replace(/_/g, '/'));
const same = (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };

async function init(env) {
  if (schemaDone) return;
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  schemaDone = true;
}
async function getSecret(env) {
  if (secretCache) return secretCache;
  let r = await env.DB.prepare("SELECT v FROM meta WHERE k='secret'").first();
  if (!r) {
    await env.DB.prepare("INSERT OR IGNORE INTO meta(k,v) VALUES('secret',?)").bind(hex(crypto.getRandomValues(new Uint8Array(32)))).run();
    r = await env.DB.prepare("SELECT v FROM meta WHERE k='secret'").first();
  }
  return (secretCache = r.v);
}
async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
async function hashPw(pw, saltHex) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const salt = Uint8Array.from(saltHex.match(/../g).map(h => parseInt(h, 16)));
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITER }, k, 256));
}
async function makeCookie(env, id, req) {
  const p = b64u(id + '|' + (Date.now() + 14 * 864e5));
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return 'sid=' + p + '.' + await hmac(await getSecret(env), p) + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=1209600' + secure;
}
async function auth(req, env) {
  const m = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.get('Cookie') || '');
  if (!m) return null;
  const [p, h] = m[1].split('.');
  if (!p || !h || !same(h, await hmac(await getSecret(env), p))) return null;
  let id, exp; try { [id, exp] = unb64u(p).split('|'); } catch (e) { return null; }
  if (+exp < Date.now()) return null;
  const u = await env.DB.prepare('SELECT id,name,role FROM users WHERE id=?').bind(id).first();
  return u || null;
}
const DAY_MS = 86400000;
const LOCK_WINDOW = 15 * 60000, LOCK_AFTER = 5;
async function logLogin(env, u, ok, ip, t) {
  await env.DB.prepare('INSERT INTO logins(t,u,ok,ip) VALUES(?,?,?,?)').bind(t, u, ok, ip).run();
  if (Math.random() < 0.05) await env.DB.prepare('DELETE FROM logins WHERE t<?').bind(t - 90 * DAY_MS).run();
}
// A day is read-only for a user when: (1) someone else locked it, or
// (2) the report was submitted and either it is someone else's, or its 24 hours have passed. Admins are never blocked.
async function lockedFor(env, user, dp) {
  const m = /^reports\/([^/]+)\//.exec(dp);
  if (!m || user.role === 'admin') return false;
  const base = 'reports/' + m[1] + '/meta/';
  const [l, sb] = await env.DB.batch([
    env.DB.prepare('SELECT data FROM docs WHERE path=?').bind(base + 'lock'),
    env.DB.prepare('SELECT data FROM docs WHERE path=?').bind(base + 'submit')
  ]);
  if (l.results[0]) { const d = JSON.parse(l.results[0].data); if (d.locked && d.owner !== user.id) return true; }
  if (sb.results[0]) { const d = JSON.parse(sb.results[0].data); if (d.by !== user.id || Date.now() - d.at > DAY_MS) return true; }
  return false;
}
async function notifyTelegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return null; // notifications not set up: stay silent
  try {
    const r = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true })
    });
    return r.ok;
  } catch (e) { return false; }
}
function addDays(d, n) { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
const has = v => String(v == null ? '' : v).trim();
const UPSERT = 'INSERT INTO docs(path,data,v) VALUES(?,?,1) ON CONFLICT(path) DO UPDATE SET data=excluded.data, v=docs.v+1';
// Handover summary: every Action Taken and Maintenance entry of the 8 reports (4 days x Day+Night) ending with this 2ND NIGHT report.
async function buildSummary(env, key, meta) {
  const date = key.slice(0, 10), keys = [];
  for (let i = 3; i >= 0; i--) { const d = addDays(date, -i); keys.push(d, d + '-n'); }
  const secs = ['info', 'action', 'maintenance', 'followup'];
  const res = await env.DB.batch(keys.flatMap(k => secs.map(s => env.DB.prepare('SELECT data FROM docs WHERE path=?').bind('reports/' + k + '/sections/' + s))));
  const rowsOf = i => { const r = res[i].results[0]; if (!r) return []; try { return JSON.parse(r.data).rows || []; } catch (e) { return []; } };
  const reports = keys.map((k, ki) => {
    const info = rowsOf(ki * 4)[0] || {};
    return {
      key: k, date: k.slice(0, 10), period: k.endsWith('-n') ? 'n' : 'd', group: has(info.by), shift: has(info.shift),
      actions: rowsOf(ki * 4 + 1).filter(r => has(r.action)).map(r => ({ action: has(r.action), status: has(r.status) })),
      maintenance: rowsOf(ki * 4 + 2).filter(r => has(r.equipment) || has(r.work)).map(r => ({ equipment: '', work: [has(r.equipment), has(r.work)].filter(Boolean).join(': '), type: has(r.type), by: has(r.by), status: has(r.status) }))
    };
  });
  const follow = rowsOf((keys.length - 1) * 4 + 3).filter(r => has(r.status) !== 'Closed' && (has(r.item) || has(r.notes)))
    .map(r => ({ item: has(r.item), owner: has(r.owner), status: has(r.status), notes: has(r.notes) }));
  const doc = { id: key, group: meta.group, from: keys[0].slice(0, 10), to: date, by: meta.by, byName: meta.byName, at: meta.at, access: meta.access || [], reports, follow, builtAt: Date.now() };
  await env.DB.prepare(UPSERT).bind('summaries/' + key, JSON.stringify(doc)).run();
  return key;
}
// viewers and managers can read everything but cannot write reports
const RO = u => u.role === 'viewer' || u.role === 'manager';
const canSee = (d, u) => u.role === 'admin' || d.by === u.id || (d.access || []).includes(u.id);
const canManage = (d, u) => u.role === 'admin' || d.by === u.id;
async function createUser(env, id, name, role, password) {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await hashPw(password, salt);
  await env.DB.prepare('INSERT INTO users(id,name,role,salt,hash) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, role=excluded.role, salt=excluded.salt, hash=excluded.hash')
    .bind(id, name, role, salt, hash).run();
}
const kids = (rows, base) => rows.filter(r => !r.path.slice(base.length + 1).includes('/'));

async function serveMedia(req, env, id) {
  if (!env.MEDIA || !/^[a-f0-9]{24}$/.test(id)) return json({ error: 'not found' }, 404);
  const meta = await env.DB.prepare('SELECT type FROM media WHERE id=?').bind(id).first();
  if (!meta) return json({ error: 'not found' }, 404);
  const obj = await env.MEDIA.get(id, { range: req.headers });
  if (!obj) return json({ error: 'not found' }, 404);
  const h = new Headers({ 'Content-Type': meta.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
  if (req.headers.get('Range') && obj.range) {
    const r = obj.range, off = r.offset !== undefined ? r.offset : obj.size - r.suffix, len = r.length !== undefined ? r.length : obj.size - off;
    h.set('Content-Range', 'bytes ' + off + '-' + (off + len - 1) + '/' + obj.size); h.set('Content-Length', String(len));
    return new Response(obj.body, { status: 206, headers: h });
  }
  h.set('Content-Length', String(obj.size));
  return new Response(obj.body, { headers: h });
}

export default {
  async fetch(req, env) {
    try {
      const url = new URL(req.url), p = url.pathname, q = url.searchParams, post = req.method === 'POST';
      await init(env);

      if (p === '/api/status') {
        const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
        return json({ needsSetup: n.n === 0, media: !!env.MEDIA });
      }
      if (p === '/api/setup' && post) {
        const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
        if (n.n > 0) return json({ error: 'Already set up' }, 403);
        const b = await req.json(), id = String(b.user || '').toLowerCase().trim();
        if (!ID_OK.test(id) || String(b.password || '').length < 6) return json({ error: 'Username: 2-30 letters/numbers. Password: at least 6 characters.' }, 400);
        await createUser(env, id, String(b.name || id).slice(0, 60), 'admin', String(b.password));
        return json({ ok: true }, 200, { 'Set-Cookie': await makeCookie(env, id, req) });
      }
      if (p === '/api/login' && post) {
        const b = await req.json(), id = String(b.user || '').toLowerCase().trim().slice(0, 30);
        const now = Date.now(), ip = req.headers.get('CF-Connecting-IP') || '';
        // 5 wrong passwords in 15 minutes lock that username for 15 minutes; a correct sign-in resets the count.
        const lastOk = await env.DB.prepare('SELECT MAX(t) AS t FROM logins WHERE u=? AND ok=1').bind(id).first();
        const since = Math.max(now - LOCK_WINDOW, (lastOk && lastOk.t) || 0);
        const fails = (await env.DB.prepare('SELECT t FROM logins WHERE u=? AND ok=0 AND t>? ORDER BY t DESC LIMIT 5').bind(id, since).all()).results;
        if (fails.length >= LOCK_AFTER) {
          const mins = Math.max(1, Math.ceil((fails[0].t + LOCK_WINDOW - now) / 60000));
          await logLogin(env, id, 2, ip, now);
          return json({ error: 'Too many wrong passwords. Try again in ' + mins + ' minute' + (mins === 1 ? '' : 's') + '.' }, 429);
        }
        const u = await env.DB.prepare('SELECT salt,hash FROM users WHERE id=?').bind(id).first();
        const ok = u && same(await hashPw(String(b.password || ''), u.salt), u.hash);
        await logLogin(env, id, ok ? 1 : 0, ip, now);
        if (!ok) return json({ error: 'Wrong username or password' }, 401);
        return json({ ok: true }, 200, { 'Set-Cookie': await makeCookie(env, id, req) });
      }
      if (p === '/api/logout' && post) return json({ ok: true }, 200, { 'Set-Cookie': 'sid=; HttpOnly; Path=/; Max-Age=0' });

      const user = await auth(req, env);
      if (!user) {
        if (p.startsWith('/api/') || p.startsWith('/uploads/') || p.startsWith('/_blob/')) return json({ error: 'auth' }, 401);
        return Response.redirect(new URL('/login.html?next=' + encodeURIComponent(url.pathname + url.search), url).toString(), 302);
      }
      if (p === '/' || p === '/index.html') return env.ASSETS.fetch(new Request(new URL('/index.html', url), { method: 'GET' }));
      if (p === '/api/me') return json(user);

      if (p === '/api/profiles') {
        const ids = (q.get('ids') || '').split(',').filter(x => ID_OK.test(x)).slice(0, 20), out = {};
        for (const i of ids) { const u = await env.DB.prepare('SELECT name FROM users WHERE id=?').bind(i).first(); if (u) out[i] = { name: u.name }; }
        return json(out);
      }
      if (p === '/api/users') {
        if (user.role !== 'admin') return json({ error: 'permission_denied' }, 403);
        if (req.method === 'GET') return json({ users: (await env.DB.prepare('SELECT id,name,role FROM users ORDER BY id').all()).results });
        if (post) {
          const b = await req.json(), id = String(b.id || '').toLowerCase().trim(), role = b.role;
          if (!ID_OK.test(id) || !['admin', 'manager', 'writer', 'viewer'].includes(role) || String(b.password || '').length < 6) return json({ error: 'Username: 2-30 letters/numbers. Password: at least 6 characters.' }, 400);
          if (id === user.id && role !== 'admin') return json({ error: 'You cannot remove your own admin role.' }, 400);
          await createUser(env, id, String(b.name || id).slice(0, 60), role, String(b.password));
          return json({ ok: true });
        }
        if (req.method === 'DELETE') {
          const id = q.get('id') || '';
          if (id === user.id) return json({ error: 'You cannot delete yourself.' }, 400);
          await env.DB.prepare('DELETE FROM users WHERE id=?').bind(id).run();
          return json({ ok: true });
        }
      }

      if (p === '/api/doc' || p === '/api/col') {
        const dp = q.get('path') || '';
        if (!PATH_OK.test(dp) || dp.length > 200) return json({ error: 'bad path' }, 400);
        if (/^summaries(\/|$)/.test(dp)) return json({ error: 'permission_denied' }, 403);
        if (p === '/api/col') {
          const r = await env.DB.prepare('SELECT path,data FROM docs WHERE path>=? AND path<? ORDER BY path').bind(dp + '/', dp + '0').all();
          return json({ docs: kids(r.results, dp).map(x => ({ id: x.path.slice(dp.length + 1), data: JSON.parse(x.data) })) });
        }
        if (req.method === 'GET') {
          const r = await env.DB.prepare('SELECT data,v FROM docs WHERE path=?').bind(dp).first();
          return json(r ? { exists: true, data: JSON.parse(r.data), v: r.v } : { exists: false });
        }
        const isCfg = /^config\//.test(dp);
        if (isCfg ? (user.role !== 'admin' || dp === 'config/instructions') : (RO(user) || /\/meta\/submit$/.test(dp) || await lockedFor(env, user, dp))) return json({ error: 'permission_denied' }, 403);
        if (req.method === 'DELETE') { await env.DB.prepare('DELETE FROM docs WHERE path=?').bind(dp).run(); return json({ ok: true }); }
        if (req.method === 'PUT') {
          const b = await req.json();
          if (!b.data || typeof b.data !== 'object') return json({ error: 'bad data' }, 400);
          let data = b.data;
          if (b.merge) {
            const old = await env.DB.prepare('SELECT data FROM docs WHERE path=?').bind(dp).first();
            if (!old) return json({ error: 'not found' }, 404);
            data = { ...JSON.parse(old.data), ...b.data };
          }
          const s = JSON.stringify(data);
          if (s.length > 900000) return json({ error: 'too large' }, 413);
          await env.DB.prepare('INSERT INTO docs(path,data,v) VALUES(?,?,1) ON CONFLICT(path) DO UPDATE SET data=excluded.data, v=docs.v+1').bind(dp, s).run();
          return json({ ok: true });
        }
        return json({ error: 'method' }, 405);
      }

      if (p === '/api/logins') {
        if (user.role !== 'admin') return json({ error: 'permission_denied' }, 403);
        return json({ logins: (await env.DB.prepare('SELECT t,u,ok,ip FROM logins ORDER BY id DESC LIMIT 50').all()).results });
      }
      if (p === '/api/backup') {
        if (user.role !== 'admin') return json({ error: 'permission_denied' }, 403);
        const [d, us, md] = await env.DB.batch([
          env.DB.prepare('SELECT path,data,v FROM docs ORDER BY path'),
          env.DB.prepare('SELECT id,name,role FROM users ORDER BY id'),
          env.DB.prepare('SELECT id,type,owner,size FROM media ORDER BY id')
        ]);
        const body = { app: 'daily-report', version: 1, at: Date.now(), note: 'Passwords are not included. Photos and videos are not included.',
          docs: d.results.map(r => ({ path: r.path, v: r.v, data: JSON.parse(r.data) })), users: us.results, media: md.results };
        return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="daily-report-backup-' + new Date().toISOString().slice(0, 10) + '.json"', 'X-Content-Type-Options': 'nosniff' } });
      }
      if (p === '/api/restore' && post) {
        // Restores reports and settings from a backup file. The page sends it in small pieces.
        if (user.role !== 'admin') return json({ error: 'permission_denied' }, 403);
        const b = await req.json().catch(() => ({}));
        const docs = Array.isArray(b.docs) ? b.docs : [], media = Array.isArray(b.media) ? b.media : [];
        if (docs.length > 60 || media.length > 200) return json({ error: 'too many items in one request' }, 400);
        const stmts = []; let nd = 0, nm = 0;
        for (const d of docs) {
          if (!d || !PATH_OK.test(String(d.path)) || String(d.path).length > 200 || !d.data || typeof d.data !== 'object' || Array.isArray(d.data)) continue;
          const s = JSON.stringify(d.data);
          if (s.length > 900000) continue;
          stmts.push(env.DB.prepare(UPSERT).bind(String(d.path), s)); nd++;
        }
        for (const m of media) {
          if (m && /^[a-f0-9]{24}$/.test(String(m.id)) && /^(image|video)\/[\w.+-]+$/.test(String(m.type)) && ID_OK.test(String(m.owner))) {
            stmts.push(env.DB.prepare('INSERT OR IGNORE INTO media(id,type,owner,size) VALUES(?,?,?,?)').bind(String(m.id), String(m.type), String(m.owner), Math.max(0, +m.size || 0))); nm++;
          }
        }
        if (stmts.length) await env.DB.batch(stmts);
        return json({ ok: true, docs: nd, media: nm });
      }
      if (p === '/api/instructions' && req.method === 'PUT') {
        if (user.role !== 'admin' && user.role !== 'manager') return json({ error: 'permission_denied' }, 403);
        const b = await req.json().catch(() => ({}));
        const text = String(b.text == null ? '' : b.text).slice(0, 6000);
        await env.DB.prepare(UPSERT).bind('config/instructions', JSON.stringify({ text, by: user.name, at: Date.now() })).run();
        return json({ ok: true });
      }
      if (p === '/api/userlist') return json({ users: (await env.DB.prepare('SELECT id,name FROM users ORDER BY name').all()).results });
      if (p === '/api/summaries') {
        const r = await env.DB.prepare('SELECT data FROM docs WHERE path>=? AND path<?').bind('summaries/', 'summaries0').all();
        const list = r.results.map(x => JSON.parse(x.data)).filter(d => canSee(d, user)).sort((a, b) => b.at - a.at)
          .map(d => ({ id: d.id, group: d.group, from: d.from, to: d.to, byName: d.byName, at: d.at, mine: canManage(d, user) }));
        return json({ summaries: list });
      }
      if (p === '/api/summary' || p === '/api/summary-access' || p === '/api/summary-refresh') {
        const id = q.get('id') || '';
        if (!PATH_OK.test(id)) return json({ error: 'bad id' }, 400);
        const row = await env.DB.prepare('SELECT data FROM docs WHERE path=?').bind('summaries/' + id).first();
        if (!row) return json({ error: 'not found' }, 404);
        const d = JSON.parse(row.data);
        if (!canSee(d, user)) return json({ error: 'permission_denied' }, 403);
        if (p === '/api/summary') return json({ ...d, canManage: canManage(d, user) });
        if (!canManage(d, user)) return json({ error: 'permission_denied' }, 403);
        if (p === '/api/summary-access' && req.method === 'PUT') {
          const b = await req.json();
          d.access = (Array.isArray(b.users) ? b.users : []).map(String).filter(x => ID_OK.test(x) && x !== d.by).slice(0, 60);
          await env.DB.prepare(UPSERT).bind('summaries/' + id, JSON.stringify(d)).run();
          return json({ ok: true, access: d.access });
        }
        if (p === '/api/summary-refresh' && post) {
          await buildSummary(env, id, { group: d.group, by: d.by, byName: d.byName, at: d.at, access: d.access });
          return json({ ok: true });
        }
        return json({ error: 'method' }, 405);
      }

      // One request checks every live subscription of a page: cheap on the free plan.
      if (p === '/api/submit') {
        const date = q.get('date') || '';
        if (!/^\d{4}-\d{2}-\d{2}(-n)?$/.test(date)) return json({ error: 'bad date' }, 400);
        const sp = 'reports/' + date + '/meta/submit';
        const cur = await env.DB.prepare('SELECT data FROM docs WHERE path=?').bind(sp).first();
        if (req.method === 'DELETE') {
          if (user.role !== 'admin') return json({ error: 'permission_denied' }, 403);
          await env.DB.prepare('DELETE FROM docs WHERE path=?').bind(sp).run();
          return json({ ok: true });
        }
        if (post) {
          if (RO(user)) return json({ error: 'permission_denied' }, 403);
          if (cur) return json({ error: 'already_submitted', submit: JSON.parse(cur.data) }, 409);
          if (await lockedFor(env, user, 'reports/' + date + '/sections/x')) return json({ error: 'permission_denied' }, 403);
          const b = await req.json().catch(() => ({}));
          const info = await env.DB.prepare('SELECT data FROM docs WHERE path=?').bind('reports/' + date + '/sections/info').first();
          const row = info ? ((JSON.parse(info.data).rows || [])[0] || {}) : {};
          const pct = String(b.pct || '').replace(/[^\d]/g, '').slice(0, 3);
          const rec = { by: user.id, name: user.name, at: Date.now(), pct, group: String(row.by || '').slice(0, 40), shift: String(row.shift || '').slice(0, 20) };
          await env.DB.prepare('INSERT INTO docs(path,data,v) VALUES(?,?,1)').bind(sp, JSON.stringify(rec)).run();
          // automatic signature: the name of whoever pressed Submit
          const idoc = info ? JSON.parse(info.data) : {};
          const irows = Array.isArray(idoc.rows) && idoc.rows.length ? idoc.rows : [{}];
          irows[0].sign = user.name;
          await env.DB.prepare(UPSERT).bind('reports/' + date + '/sections/info', JSON.stringify({ ...idoc, rows: irows })).run();
          const period = date.endsWith('-n') ? 'n' : 'd';
          let summary = null;
          if (period === 'n' && rec.shift === '2ND NIGHT') {
            const old = await env.DB.prepare('SELECT data FROM docs WHERE path=?').bind('summaries/' + date).first();
            summary = await buildSummary(env, date, { group: rec.group, by: user.id, byName: user.name, at: rec.at, access: old ? (JSON.parse(old.data).access || []) : [] });
          }
          const when = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(rec.at));
          const text = '\u2705 Daily report submitted\n\uD83D\uDCC5 ' + date.slice(0, 10) + (period === 'n' ? ' \uD83C\uDF19 Night' : ' \u2600\uFE0F Day') +
            '\n\uD83D\uDC65 Group: ' + (rec.group || '-') + '  |  Shift: ' + (rec.shift || '-') +
            '\n\uD83D\uDCCA Completion: ' + (pct ? pct + '%' : '-') +
            '\n\u270D\uFE0F By: ' + user.name + '\n\uD83D\uDD52 ' + when + ' (Cairo)\n' + url.origin;
          const notified = await notifyTelegram(env, text);
          return json({ ok: true, notified, submit: rec, summary });
        }
        return json({ error: 'method' }, 405);
      }
      if (p === '/api/notify-test' && post) {
        if (user.role !== 'admin') return json({ error: 'permission_denied' }, 403);
        if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return json({ ok: false, error: 'not_configured' });
        const ok = await notifyTelegram(env, '\u2705 Test message from the Daily Work Report site. Notifications are working.');
        return json({ ok, error: ok ? null : 'telegram_rejected' });
      }

      if (p === '/api/sync' && post) {
        const { subs } = await req.json();
        if (!Array.isArray(subs) || subs.length > 40 || subs.some(s => !PATH_OK.test(String(s.path)) || /^summaries(\/|$)/.test(String(s.path)))) return json({ error: 'bad request' }, 400);
        const res = await env.DB.batch(subs.map(s => s.kind === 'doc'
          ? env.DB.prepare('SELECT data,v FROM docs WHERE path=?').bind(s.path)
          : env.DB.prepare('SELECT path,data,v FROM docs WHERE path>=? AND path<? ORDER BY path').bind(s.path + '/', s.path + '0')));
        const changes = [];
        subs.forEach((s, i) => {
          const rows = res[i].results;
          if (s.kind === 'doc') {
            const r = rows[0], v = r ? r.v : 0;
            if (v !== s.ver) changes.push({ i: s.i, exists: !!r, data: r ? JSON.parse(r.data) : null, v });
          } else {
            const k = kids(rows, s.path), sig = k.map(r => r.path + ':' + r.v).join('|');
            if (sig !== s.ver) changes.push({ i: s.i, sig, docs: k.map(r => ({ id: r.path.slice(s.path.length + 1), data: JSON.parse(r.data) })) });
          }
        });
        return json({ changes });
      }

      if (p === '/api/upload' && post) {
        if (RO(user)) return json({ error: 'permission_denied' }, 403);
        if (!env.MEDIA) return json({ error: 'media_disabled' }, 501);
        const type = q.get('type') || '', size = +req.headers.get('Content-Length') || 0;
        if (!/^(image|video)\/[\w.+\-]+$/.test(type)) return json({ error: 'unsupported_type' }, 415);
        if (!size || size > MAX_MEDIA) return json({ error: 'too_large' }, 413);
        const id = hex(crypto.getRandomValues(new Uint8Array(12)));
        await env.MEDIA.put(id, req.body);
        await env.DB.prepare('INSERT INTO media(id,type,owner,size) VALUES(?,?,?,?)').bind(id, type, user.id, size).run();
        return json({ id, url: '/uploads/' + id, sizeBytes: size, contentType: type });
      }
      if (p === '/api/asset' && req.method === 'DELETE') {
        const id = q.get('id') || '', m = await env.DB.prepare('SELECT owner FROM media WHERE id=?').bind(id).first();
        if (!m) return json({ error: 'not found' }, 404);
        if (m.owner !== user.id && user.role !== 'admin') return json({ error: 'permission_denied' }, 403);
        if (env.MEDIA) await env.MEDIA.delete(id);
        await env.DB.prepare('DELETE FROM media WHERE id=?').bind(id).run();
        return json({ ok: true });
      }
      if (p.startsWith('/uploads/') || p.startsWith('/_blob/')) return serveMedia(req, env, p.split('/')[2]);
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: 'server error' }, 500);
    }
  }
};
