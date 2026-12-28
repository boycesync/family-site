// Cloudflare Pages Function: handles everything under /api/*
// Bindings needed: DB (D1 database), PARTY_PASSWORD (secret)

const COOKIE = 'party_session';
const SESSION_SECONDS = 60 * 60 * 24 * 60; // 60 days
const enc = new TextEncoder();
// The 2026 sign-up sheet is an archive: signed-in guests can read it, but every change is refused.
// Set to false to open the sign-up sheet again.
const ARCHIVED = true;
let attendeesReady = false; // attendees table is created on first use, so older databases keep working

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });

export async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function makeToken(env) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  return `${exp}.${await hmac(env.PARTY_PASSWORD, 'session:' + exp)}`;
}

export async function validToken(env, token) {
  if (!token) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return safeEqual(sig, await hmac(env.PARTY_PASSWORD, 'session:' + exp));
}

export function getCookie(request, name) {
  const m = (request.headers.get('cookie') || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return m ? m[1] : null;
}

export const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const int = (v, min, max, dflt) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};

export async function onRequest(ctx) {
  try {
    return await handle(ctx);
  } catch (e) {
    const msg = String((e && e.message) || e);
    const hint = /no such table/i.test(msg) ? ' Run schema.sql in the D1 database Console.' : '';
    return json({ error: 'Server error: ' + msg + hint }, 500);
  }
}

async function handle({ request, env, params }) {
  const parts = params.path || [];
  const method = request.method;

  if (!env.PARTY_PASSWORD) return json({ error: 'Server not configured: set the PARTY_PASSWORD secret.' }, 500);
  if (!env.DB) return json({ error: 'Server not configured: bind the D1 database as DB.' }, 500);

  let body = {};
  if (method !== 'GET' && method !== 'HEAD') {
    try {
      body = await request.json();
    } catch {
      body = {};
    }
  }

  // ---- Auth ----
  if (parts[0] === 'login' && method === 'POST') {
    const given = await hmac('cmp', String(body.password ?? ''));
    const real = await hmac('cmp', env.PARTY_PASSWORD);
    if (!safeEqual(given, real)) {
      await new Promise((r) => setTimeout(r, 600)); // slow down guessing
      return json({ error: 'Wrong password' }, 401);
    }
    const token = await makeToken(env);
    return json({ ok: true }, 200, {
      'set-cookie': `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_SECONDS}`,
    });
  }
  if (parts[0] === 'logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
  }

  if (!(await validToken(env, getCookie(request, COOKIE)))) return json({ error: 'Not signed in' }, 401);

  if (ARCHIVED && method !== 'GET') return json({ error: 'The 2026 sign-up sheet is now an archive and can no longer be changed.' }, 403);

  const db = env.DB;
  const [a, id, b] = parts;
  const num = Number(id);

  if (!attendeesReady) {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS attendees (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          guests INTEGER NOT NULL DEFAULT 1,
          note TEXT DEFAULT '',
          created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )`
      )
      .run();
    // Added later: every person's name in the party, stored as a JSON list
    const cols = await db.prepare('PRAGMA table_info(attendees)').all();
    if (!cols.results.some((c) => c.name === 'members')) {
      await db.prepare("ALTER TABLE attendees ADD COLUMN members TEXT NOT NULL DEFAULT '[]'").run();
    }
    attendeesReady = true;
  }

  // ---- Read everything ----
  if (a === 'state' && method === 'GET') {
    const [g, t, s, at] = await db.batch([
      db.prepare('SELECT id, name FROM task_groups ORDER BY id'),
      db.prepare('SELECT id, group_id, title, notes, needed FROM tasks ORDER BY id'),
      db.prepare('SELECT id, task_id, name, qty, note FROM signups ORDER BY id'),
      db.prepare('SELECT id, name, guests, note, members FROM attendees ORDER BY id'),
    ]);
    const attendees = at.results.map((r) => {
      let members = [];
      try { members = JSON.parse(r.members || '[]'); } catch {}
      return { ...r, members: Array.isArray(members) ? members : [] };
    });
    return json({ groups: g.results, tasks: t.results, signups: s.results, attendees });
  }

  // ---- Groups ----
  if (a === 'groups') {
    if (!id && method === 'POST') {
      const name = clean(body.name, 80);
      if (!name) return json({ error: 'Group name is required' }, 400);
      const r = await db.prepare('INSERT INTO task_groups (name) VALUES (?)').bind(name).run();
      return json({ id: r.meta.last_row_id });
    }
    if (id && method === 'PATCH') {
      const name = clean(body.name, 80);
      if (!name) return json({ error: 'Group name is required' }, 400);
      await db.prepare('UPDATE task_groups SET name=? WHERE id=?').bind(name, num).run();
      return json({ ok: true });
    }
    if (id && method === 'DELETE') {
      // tasks in the group are kept and become ungrouped
      await db.prepare('UPDATE tasks SET group_id=NULL WHERE group_id=?').bind(num).run();
      await db.prepare('DELETE FROM task_groups WHERE id=?').bind(num).run();
      return json({ ok: true });
    }
  }

  // ---- Tasks ----
  if (a === 'tasks') {
    if (!id && method === 'POST') {
      const title = clean(body.title, 120);
      if (!title) return json({ error: 'Task name is required' }, 400);
      const groupId = body.group_id ? int(body.group_id, 1, 1e12, null) : null;
      const r = await db
        .prepare('INSERT INTO tasks (group_id, title, notes, needed) VALUES (?,?,?,?)')
        .bind(groupId, title, clean(body.notes, 300), int(body.needed, 0, 200, 0))
        .run();
      return json({ id: r.meta.last_row_id });
    }
    if (id && !b && method === 'PATCH') {
      const title = clean(body.title, 120);
      if (!title) return json({ error: 'Task name is required' }, 400);
      const groupId = body.group_id ? int(body.group_id, 1, 1e12, null) : null;
      await db
        .prepare('UPDATE tasks SET group_id=?, title=?, notes=?, needed=? WHERE id=?')
        .bind(groupId, title, clean(body.notes, 300), int(body.needed, 0, 200, 0), num)
        .run();
      return json({ ok: true });
    }
    if (id && !b && method === 'DELETE') {
      await db.prepare('DELETE FROM signups WHERE task_id=?').bind(num).run();
      await db.prepare('DELETE FROM tasks WHERE id=?').bind(num).run();
      return json({ ok: true });
    }
    if (id && b === 'signups' && method === 'POST') {
      const name = clean(body.name, 60);
      if (!name) return json({ error: 'Your name is required' }, 400);
      const qty = int(body.qty, 1, 50, 1);
      const note = clean(body.note, 200);
      // Atomic: only insert if the task exists and has enough spots left
      const r = await db
        .prepare(
          `INSERT INTO signups (task_id, name, qty, note)
           SELECT ?1, ?2, ?3, ?4
           WHERE EXISTS (
             SELECT 1 FROM tasks t WHERE t.id = ?1 AND
             (t.needed = 0 OR (SELECT COALESCE(SUM(qty),0) FROM signups WHERE task_id = ?1) + ?3 <= t.needed)
           )`
        )
        .bind(num, name, qty, note)
        .run();
      if (r.meta.changes === 0) {
        const t = await db
          .prepare('SELECT needed, (SELECT COALESCE(SUM(qty),0) FROM signups WHERE task_id=tasks.id) AS filled FROM tasks WHERE id=?')
          .bind(num)
          .first();
        if (!t) return json({ error: 'That task no longer exists' }, 404);
        const left = t.needed - t.filled;
        return json({ error: left <= 0 ? 'That task is already full.' : `Only ${left} spot${left === 1 ? '' : 's'} left.` }, 409);
      }
      return json({ id: r.meta.last_row_id });
    }
  }

  // ---- Attendees ----
  if (a === 'attendees') {
    const members = (Array.isArray(body.members) ? body.members : []).map((m) => clean(m, 60)).filter(Boolean).slice(0, 30);
    const name = clean(body.name, 60); // party name; blank when the guest didn't give one
    const guests = members.length;
    const note = clean(body.note, 200);
    if ((method === 'POST' || method === 'PATCH') && !members.length) return json({ error: 'Add at least one name' }, 400);
    if (!id && method === 'POST') {
      const r = await db
        .prepare('INSERT INTO attendees (name, guests, note, members) VALUES (?,?,?,?)')
        .bind(name, guests, note, JSON.stringify(members))
        .run();
      return json({ id: r.meta.last_row_id });
    }
    if (id && method === 'PATCH') {
      await db
        .prepare('UPDATE attendees SET name=?, guests=?, note=?, members=? WHERE id=?')
        .bind(name, guests, note, JSON.stringify(members), num)
        .run();
      return json({ ok: true });
    }
    if (id && method === 'DELETE') {
      await db.prepare('DELETE FROM attendees WHERE id=?').bind(num).run();
      return json({ ok: true });
    }
  }

  // ---- Signups ----
  if (a === 'signups' && id && method === 'PATCH') {
    const name = clean(body.name, 60);
    if (!name) return json({ error: 'A name is required' }, 400);
    const qty = int(body.qty, 1, 50, 1);
    const note = clean(body.note, 200);
    // Only allow if the task still has room, not counting this sign-up's own spots
    const r = await db
      .prepare(
        `UPDATE signups SET name = ?2, qty = ?3, note = ?4
         WHERE id = ?1 AND EXISTS (
           SELECT 1 FROM tasks t WHERE t.id = signups.task_id AND
           (t.needed = 0 OR (SELECT COALESCE(SUM(qty),0) FROM signups o WHERE o.task_id = t.id AND o.id <> ?1) + ?3 <= t.needed)
         )`
      )
      .bind(num, name, qty, note)
      .run();
    if (r.meta.changes === 0) {
      const t = await db
        .prepare(
          `SELECT t.needed, (SELECT COALESCE(SUM(qty),0) FROM signups o WHERE o.task_id = t.id AND o.id <> ?1) AS others
           FROM signups s JOIN tasks t ON t.id = s.task_id WHERE s.id = ?1`
        )
        .bind(num)
        .first();
      if (!t) return json({ error: 'That sign-up no longer exists' }, 404);
      const left = Math.max(0, t.needed - t.others);
      return json({ error: `Only ${left} spot${left === 1 ? '' : 's'} available for this sign-up.` }, 409);
    }
    return json({ ok: true });
  }
  if (a === 'signups' && id && method === 'DELETE') {
    await db.prepare('DELETE FROM signups WHERE id=?').bind(num).run();
    return json({ ok: true });
  }

  return json({ error: 'Not found' }, 404);
}
