// Cloudflare Pages Function: handles everything under /api/home/* (the home maintenance app)
// Bindings needed: DB (D1 database, shared with the rest of the site), HOME_PASSWORD (secret)
// It has its own password because the family password is known to every Christmas guest.

import { json, hmac, safeEqual, getCookie, clean } from '../[[path]].js';

const COOKIE = 'home_session';
const SESSION_SECONDS = 60 * 60 * 24 * 180; // 180 days
const AREAS = ['house', 'roof', 'bedrooms', 'bathroom', 'living', 'kitchen', 'basement', 'garage', 'yard'];
const KINDS = ['maintenance', 'improvement'];
const UNITS = ['day', 'week', 'month', 'year'];
const MAX_BULK = 60;
const HISTORY_LIMIT = 1000;
let tablesReady = false; // created on first use, so there is no schema step

export async function onRequest(ctx) {
  try {
    return await handle(ctx);
  } catch (e) {
    if (e instanceof BadInput) return json({ error: e.message }, 400);
    return json({ error: 'Server error: ' + String((e && e.message) || e) }, 500);
  }
}

class BadInput extends Error {}

async function validSession(env, token) {
  const [exp, sig] = (token || '').split('.');
  if (!exp || !sig || !(Number(exp) > Date.now() / 1000)) return false;
  return safeEqual(sig, await hmac(env.HOME_PASSWORD, 'home:' + exp));
}

const cookie = (value, age) => ({
  'set-cookie': `${COOKIE}=${value}; Path=/api/home; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`,
});

// A real calendar date as YYYY-MM-DD
function date(v, label) {
  const d = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(v + 'T00:00:00Z') : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw new BadInput(`${label} needs a valid date`);
  return v;
}

function readTask(b) {
  const title = clean(b.title, 120);
  if (!title) throw new BadInput('The task needs a name');
  const every = Number(b.every_n) || 0; // 0 = one time only
  if (!Number.isInteger(every) || every < 0 || every > 999) throw new BadInput('Repeat needs a whole number from 1 to 999');
  return [
    title,
    AREAS.includes(b.area) ? b.area : 'house',
    every,
    UNITS.includes(b.every_unit) ? b.every_unit : 'month',
    b.next_due || every ? date(b.next_due, 'Next due') : null, // no date and no repeat = do it anytime
    KINDS.includes(b.kind) ? b.kind : 'maintenance',
    clean(b.supplies, 200),
    clean(b.notes, 1000),
  ];
}

async function createTables(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS home_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      area TEXT NOT NULL,
      every_n INTEGER NOT NULL DEFAULT 0,
      every_unit TEXT NOT NULL DEFAULT 'month',
      next_due TEXT,
      kind TEXT NOT NULL DEFAULT 'maintenance',
      finished INTEGER NOT NULL DEFAULT 0,
      supplies TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`),
    // The title and area are copied, so history survives deleting a task
    db.prepare(`CREATE TABLE IF NOT EXISTS home_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      area TEXT NOT NULL,
      kind TEXT NOT NULL,
      done_on TEXT NOT NULL,
      who TEXT NOT NULL DEFAULT '',
      cost_cents INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      prev_due TEXT,
      new_due TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`),
  ]);
  tablesReady = true;
}

async function handle({ request, env, params }) {
  const [a, id, b] = params.path || [];
  const method = request.method;
  const num = Number(id);

  if (!env.HOME_PASSWORD) return json({ error: 'Not set up yet: add the HOME_PASSWORD secret in Cloudflare, then redeploy.' }, 503);
  if (!env.DB) return json({ error: 'Not set up yet: bind the D1 database as DB in Cloudflare.' }, 503);

  let body = {};
  if (method !== 'GET' && method !== 'HEAD') {
    try {
      body = (await request.json()) || {};
    } catch {
      body = {};
    }
  }

  // ---- Auth ----
  if (a === 'login' && method === 'POST') {
    if (!safeEqual(await hmac('cmp', String(body.password ?? '')), await hmac('cmp', env.HOME_PASSWORD))) {
      await new Promise((r) => setTimeout(r, 600)); // slow down guessing
      return json({ error: 'Wrong password' }, 401);
    }
    const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    return json({ ok: true }, 200, cookie(`${exp}.${await hmac(env.HOME_PASSWORD, 'home:' + exp)}`, SESSION_SECONDS));
  }
  if (a === 'logout' && method === 'POST') return json({ ok: true }, 200, cookie('', 0));
  if (!(await validSession(env, getCookie(request, COOKIE)))) return json({ error: 'Not signed in' }, 401);

  const db = env.DB;
  if (!tablesReady) await createTables(db);

  // ---- Read everything ----
  if (a === 'state' && method === 'GET') {
    const [tasks, log] = await db.batch([
      db.prepare(`SELECT id, title, area, every_n, every_unit, next_due, kind, supplies, notes,
        (SELECT MAX(done_on) FROM home_log WHERE task_id = home_tasks.id) AS last_done
        FROM home_tasks WHERE finished = 0 ORDER BY next_due IS NULL, next_due, id`),
      db.prepare('SELECT id, task_id, title, area, kind, done_on, who, cost_cents, note FROM home_log ORDER BY done_on DESC, id DESC LIMIT ?').bind(HISTORY_LIMIT),
    ]);
    return json({ tasks: tasks.results, log: log.results });
  }

  // ---- Tasks ----
  if (a === 'tasks' && !id && method === 'POST') {
    const list = Array.isArray(body.tasks) ? body.tasks : [body];
    if (!list.length || list.length > MAX_BULK) return json({ error: `Add between 1 and ${MAX_BULK} tasks at a time` }, 400);
    const insert = db.prepare('INSERT INTO home_tasks (title, area, every_n, every_unit, next_due, kind, supplies, notes) VALUES (?,?,?,?,?,?,?,?)');
    await db.batch(list.map((t) => insert.bind(...readTask(t || {}))));
    return json({ ok: true });
  }
  if (a === 'tasks' && id && !b && method === 'PATCH') {
    const r = await db
      .prepare('UPDATE home_tasks SET title=?, area=?, every_n=?, every_unit=?, next_due=?, kind=?, supplies=?, notes=? WHERE id=?')
      .bind(...readTask(body), num)
      .run();
    return r.meta.changes ? json({ ok: true }) : json({ error: 'That task no longer exists' }, 404);
  }
  if (a === 'tasks' && id && !b && method === 'DELETE') {
    await db.prepare('DELETE FROM home_tasks WHERE id=?').bind(num).run();
    return json({ ok: true });
  }

  // ---- Mark done ----
  if (a === 'tasks' && id && b === 'done' && method === 'POST') {
    const doneOn = date(body.done_on, 'Done on');
    const was = body.prev_due ? date(body.prev_due, 'The task') : null;
    const next = body.next_due ? date(body.next_due, 'Next due') : null;
    const finished = !next && !body.keep ? 1 : 0; // keep leaves an anytime task on the list
    const cost = Math.round(Number(body.cost_cents) || 0);
    if (cost < 0 || cost > 1e9) return json({ error: 'That cost is out of range' }, 400);
    // Both only apply if the task is still as the person saw it, so two people can't log the same job twice
    const [logged] = await db.batch([
      db
        .prepare(
          `INSERT INTO home_log (task_id, title, area, kind, done_on, who, cost_cents, note, prev_due, new_due)
           SELECT id, title, area, kind, ?3, ?4, ?5, ?6, next_due, ?7 FROM home_tasks WHERE id = ?1 AND next_due IS ?2 AND finished = 0`
        )
        .bind(num, was, doneOn, clean(body.who, 60), cost, clean(body.note, 500), next),
      db.prepare('UPDATE home_tasks SET next_due = ?3, finished = ?4 WHERE id = ?1 AND next_due IS ?2 AND finished = 0').bind(num, was, next, finished),
    ]);
    if (!logged.meta.changes) return json({ error: 'Someone else just updated that task. Check it and try again.' }, 409);
    return json({ id: logged.meta.last_row_id });
  }

  // ---- Remove a history entry ----
  // The due date goes back too, if this was the task's latest entry and nobody has moved the date since
  if (a === 'log' && id && method === 'DELETE') {
    await db.batch([
      db
        .prepare(
          `UPDATE home_tasks SET finished = 0, next_due = (SELECT prev_due FROM home_log WHERE id = ?1)
           WHERE id = (SELECT task_id FROM home_log WHERE id = ?1)
             AND next_due IS (SELECT new_due FROM home_log WHERE id = ?1)
             AND ?1 = (SELECT MAX(id) FROM home_log WHERE task_id = home_tasks.id)`
        )
        .bind(num),
      db.prepare('DELETE FROM home_log WHERE id = ?').bind(num),
    ]);
    return json({ ok: true });
  }

  return json({ error: 'Not found' }, 404);
}
