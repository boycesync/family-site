// Cloudflare Pages Function: handles everything under /api/movies/*
// Reading is public. Adding, importing and removing accounts needs the family password (same login as the sign-up sheet).
// Ratings come from each member's public Letterboxd RSS feed (only the latest few diary entries, 10 when checked in December 2026) plus an optional
// import of their Letterboxd export, which holds their full history.

import { json, validToken, getCookie, clean } from '../[[path]].js';
import list from '../../../public/movies/films.json';
import syrupExport from '../../../data/letterboxd/cinemasyrup.json';
import fredExport from '../../../data/letterboxd/fredfilmstone.json';

const REFRESH_MS = 30 * 60 * 1000;
const FEED_TIMEOUT_MS = 6000;
const MAX_IMPORT = 20000;
// Accounts on the page from the start. Only used when the table is first created, so removing one later sticks.
const STARTERS = [
  ['cinemasyrup', 'Movie Syrup'],
  ['fredfilmstone', 'FredFilmstone'],
];
// Letterboxd exports kept in the repository. A newer one, here or imported on the page, replaces an older one.
const EXPORTS = { cinemasyrup: syrupExport, fredfilmstone: fredExport };
let tableReady = false; // created on first use, so existing databases keep working

// ---- Matching ----
const norm = (s) =>
  s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/×/g, 'x').replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, '');

// Letterboxd titles that differ from the list's
const ALIASES = { thefantastic4firststeps: 'thefantasticfourfirststeps', se7en: 'seven' };

// A title without its subtitle or its series name: "F1: The Movie" and "Star Wars: The Mandalorian and Grogu"
// also go by "F1" and "The Mandalorian and Grogu".
function shortNames(title) {
  const names = [title.split(' (')[0]];
  const colon = title.indexOf(':');
  if (colon > 0) names.push(title.slice(0, colon), title.slice(colon + 1));
  return names.map(norm).filter((n) => n && n !== norm(title));
}

// Every listed movie, looked up by title. A movie's id is "year|title".
const byTitle = new Map();
const byYear = new Map();
for (const [y, films] of Object.entries(list.years)) {
  const year = Number(y);
  const entries = films.map(([title]) => ({ id: `${y}|${title}`, year, key: norm(title), short: shortNames(title) }));
  byYear.set(year, entries);
  for (const e of entries) byTitle.set(e.key, [...(byTitle.get(e.key) || []), e]);
}

function findId(title, year) {
  const key = ALIASES[norm(title)] || norm(title);
  // Years can differ by one between sources (festival premiere vs. release)
  const gap = (e) => Math.abs(e.year - year);
  const exact = (byTitle.get(key) || []).filter((e) => gap(e) <= 1).sort((x, y) => gap(x) - gap(y))[0];
  if (exact) return exact.id;
  const short = shortNames(title);
  const close = (byYear.get(year) || []).filter((e) => e.short.includes(key) || short.includes(e.key));
  return close.length === 1 ? close[0].id : null;
}

// Films are stored as { "title|year": [title, year, rating or null] }
function mergeFilms(target, films) {
  for (const [title, year, rating] of films) {
    const key = `${norm(title)}|${year || ''}`;
    const old = target[key];
    target[key] = [title, year, rating ?? (old ? old[2] : null)];
  }
  return target;
}

// ---- Letterboxd feed ----
const decode = (s) =>
  s
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

function parseFeed(xml) {
  const films = [];
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const tag = (name) => {
      const m = item.match(new RegExp(`<letterboxd:${name}>([\\s\\S]*?)</letterboxd:${name}>`));
      return m ? decode(m[1].trim()) : '';
    };
    const title = tag('filmTitle');
    if (title) films.push([title, Number(tag('filmYear')) || null, Number(tag('memberRating')) || null]);
  }
  return films.reverse(); // the feed is newest first; the newest rating should win
}

async function fetchFeed(username) {
  let res;
  try {
    res = await fetch(`https://letterboxd.com/${username.toLowerCase()}/rss/`, {
      headers: { accept: 'application/rss+xml, application/xml' },
      signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
    });
  } catch {
    return { error: 'Letterboxd did not respond.' };
  }
  if (res.status === 404) return { missing: true, error: 'No Letterboxd account has this username.' };
  if (!res.ok) return { error: `Letterboxd refused the update (${res.status}).` };
  const xml = await res.text();
  if (!xml.includes('<rss')) return { error: 'Letterboxd sent something other than a feed.' };
  return { films: parseFeed(xml) };
}

async function refresh(db, member) {
  const feed = await fetchFeed(member.username);
  const now = Date.now();
  member.checked_at = now;
  member.error = feed.error || '';
  if (feed.films) {
    member.synced_at = now;
    member.feed = JSON.stringify(mergeFilms(JSON.parse(member.feed), feed.films));
  }
  await db
    .prepare('UPDATE movie_members SET feed=?, synced_at=?, checked_at=?, error=? WHERE username=?')
    .bind(member.feed, member.synced_at, member.checked_at, member.error, member.username)
    .run();
}

function publicMember(m) {
  const all = mergeFilms(JSON.parse(m.imported), Object.values(JSON.parse(m.feed)));
  const films = {}; // movie id -> rating, or null when seen but not rated
  for (const [title, year, rating] of Object.values(all)) {
    const id = findId(title, year);
    if (id) films[id] = rating ?? films[id] ?? null;
  }
  return { username: m.username, name: m.name, films, syncedAt: m.synced_at, importedAt: m.imported_at, error: m.error };
}

// ---- Routes ----
export async function onRequest({ request, env, params }) {
  try {
    return await handle(request, env, params.path || []);
  } catch (e) {
    return json({ error: 'Server error: ' + String((e && e.message) || e) }, 500);
  }
}

async function handle(request, env, [a, rawName, action]) {
  if (!env.DB) return json({ error: 'Server not configured: bind the D1 database as DB.' }, 500);
  const db = env.DB;
  const method = request.method;

  if (!tableReady) {
    const existing = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='movie_members'").first();
    const setup = [
      db.prepare(
        `CREATE TABLE IF NOT EXISTS movie_members (
          username TEXT PRIMARY KEY COLLATE NOCASE,
          name TEXT NOT NULL,
          feed TEXT NOT NULL DEFAULT '{}',
          imported TEXT NOT NULL DEFAULT '{}',
          synced_at INTEGER,
          checked_at INTEGER NOT NULL DEFAULT 0,
          imported_at INTEGER,
          error TEXT NOT NULL DEFAULT '',
          created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )`
      ),
    ];
    if (!existing) {
      for (const starter of STARTERS) {
        setup.push(db.prepare('INSERT INTO movie_members (username, name) VALUES (?,?) ON CONFLICT(username) DO NOTHING').bind(...starter));
      }
    }
    for (const [username, { exportedAt, films }] of Object.entries(EXPORTS)) {
      const at = Date.parse(exportedAt);
      setup.push(
        db
          .prepare('UPDATE movie_members SET imported=?, imported_at=? WHERE username=? AND COALESCE(imported_at, 0) < ?')
          .bind(JSON.stringify(mergeFilms({}, films)), at, username, at)
      );
    }
    await db.batch(setup);
    tableReady = true;
  }

  const signedIn = !!env.PARTY_PASSWORD && (await validToken(env, getCookie(request, 'party_session')));

  if (!a && method === 'GET') {
    const { results } = await db.prepare('SELECT * FROM movie_members ORDER BY created_at, rowid').all();
    await Promise.all(results.filter((m) => Date.now() - m.checked_at > REFRESH_MS).map((m) => refresh(db, m)));
    return json({ signedIn, members: results.map(publicMember) });
  }

  if (a !== 'members') return json({ error: 'Not found' }, 404);
  if (!signedIn) return json({ error: 'Not signed in' }, 401);
  const body = method === 'GET' ? {} : await request.json().catch(() => ({}));

  if (!rawName && method === 'POST') {
    const username = clean(body.username, 100).replace(/^@/, '');
    if (!/^\w{2,30}$/.test(username)) return json({ error: 'Enter the Letterboxd username, as it appears in the profile link.' }, 400);
    const feed = await fetchFeed(username);
    if (feed.missing) return json({ error: feed.error }, 404);
    const now = Date.now();
    const r = await db
      .prepare(
        `INSERT INTO movie_members (username, name, feed, synced_at, checked_at, error) VALUES (?,?,?,?,?,?)
         ON CONFLICT(username) DO NOTHING`
      )
      .bind(username, clean(body.name, 30) || username, JSON.stringify(mergeFilms({}, feed.films || [])), feed.films ? now : null, now, feed.error || '')
      .run();
    if (!r.meta.changes) return json({ error: 'That account is already on the page.' }, 409);
    return json({ ok: true, warning: feed.error || '' });
  }

  const member = rawName && (await db.prepare('SELECT * FROM movie_members WHERE username=?').bind(rawName).first());
  if (!member) return json({ error: 'That account is not on the page.' }, 404);

  if (action === 'import' && method === 'POST') {
    const films = (Array.isArray(body.films) ? body.films : [])
      .slice(0, MAX_IMPORT)
      .map((f) => {
        const [title, year, rating] = Array.isArray(f) ? f : [];
        const stars = Number(rating);
        return [clean(title, 200), Number(year) || null, stars >= 0.5 && stars <= 5 ? stars : null];
      })
      .filter(([title]) => title);
    if (!films.length) return json({ error: 'No films were found in that file.' }, 400);
    // A new export is the latest word, so it replaces what the feed had gathered so far.
    await db
      .prepare("UPDATE movie_members SET imported=?, imported_at=?, feed='{}', checked_at=0 WHERE username=?")
      .bind(JSON.stringify(mergeFilms({}, films)), Date.now(), member.username)
      .run();
    return json({ ok: true, count: films.length });
  }
  if (!action && method === 'DELETE') {
    await db.prepare('DELETE FROM movie_members WHERE username=?').bind(member.username).run();
    return json({ ok: true });
  }
  return json({ error: 'Not found' }, 404);
}
