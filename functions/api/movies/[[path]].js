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

// ---- Diaries ----
// One viewing is [title, year, date watched as YYYY-MM-DD, rating or null, 1 when a rewatch].
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// The feed's viewings are stored by Letterboxd's own number, so editing one on Letterboxd replaces it here
function mergeViewings(target, films) {
  for (const { id, viewing } of films) if (id && DATE.test(viewing[2])) target[id] = viewing;
  return target;
}

// Everything from the export and the feed, newest first. An export has no numbers, so the same film on the same day counts once.
function diaryOf(m) {
  const all = new Map();
  for (const v of [...JSON.parse(m.diary_imported || '[]'), ...Object.values(JSON.parse(m.diary_feed || '{}'))]) {
    all.set(`${norm(v[0])}|${v[1] || ''}|${v[2]}`, v);
  }
  return [...all.values()].sort((x, y) => (x[2] < y[2] ? 1 : x[2] > y[2] ? -1 : 0));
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
    if (!title) continue;
    const film = [title, Number(tag('filmYear')) || null, Number(tag('memberRating')) || null];
    const id = (item.match(/<guid[^>]*>[^<]*?(\d+)<\/guid>/) || [])[1];
    films.push({ film, id, viewing: [film[0], film[1], tag('watchedDate'), film[2], tag('rewatch') === 'Yes' ? 1 : 0] });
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
    member.feed = JSON.stringify(mergeFilms(JSON.parse(member.feed), feed.films.map((f) => f.film)));
    member.diary_feed = JSON.stringify(mergeViewings(JSON.parse(member.diary_feed || '{}'), feed.films));
  }
  const saves = [
    db
      .prepare('UPDATE movie_members SET feed=?, synced_at=?, checked_at=?, error=? WHERE username=?')
      .bind(member.feed, member.synced_at, member.checked_at, member.error, member.username),
  ];
  if (feed.films) saves.push(saveDiaryFeed(db, member.username, member.diary_feed));
  await db.batch(saves);
}

const saveDiaryFeed = (db, username, feed) =>
  db
    .prepare('INSERT INTO movie_diaries (username, feed) VALUES (?,?) ON CONFLICT(username) DO UPDATE SET feed=excluded.feed')
    .bind(username, feed);

// `everyone` holds all the viewings on the calendar, from every member's diary
function publicMember(m, diary, everyone) {
  const all = mergeFilms(JSON.parse(m.imported), Object.values(JSON.parse(m.feed)));
  const films = {}; // movie id -> rating, or null when seen but not rated
  for (const [title, year, rating] of Object.values(all)) {
    const id = findId(title, year);
    if (id) films[id] = rating ?? films[id] ?? null;
  }
  const seen = {}; // "title|year" -> rating, for calendar movies this member has seen at any time, dated or not
  for (const [title, year] of everyone) {
    const film = all[`${norm(title)}|${year || ''}`];
    if (film) seen[`${title}|${year || ''}`] = film[2];
  }
  return { username: m.username, name: m.name, films, diary, seen, syncedAt: m.synced_at, importedAt: m.imported_at, error: m.error };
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
      db.prepare(
        `CREATE TABLE IF NOT EXISTS movie_diaries (
          username TEXT PRIMARY KEY COLLATE NOCASE,
          feed TEXT NOT NULL DEFAULT '{}',
          imported TEXT NOT NULL DEFAULT '[]',
          imported_at INTEGER
        )`
      ),
    ];
    if (!existing) {
      for (const starter of STARTERS) {
        setup.push(db.prepare('INSERT INTO movie_members (username, name) VALUES (?,?) ON CONFLICT(username) DO NOTHING').bind(...starter));
      }
    }
    for (const [username, { exportedAt, films, diary }] of Object.entries(EXPORTS)) {
      const at = Date.parse(exportedAt);
      setup.push(
        db
          .prepare('UPDATE movie_members SET imported=?, imported_at=? WHERE username=? AND COALESCE(imported_at, 0) < ?')
          .bind(JSON.stringify(mergeFilms({}, films)), at, username, at),
        db
          .prepare(
            `INSERT INTO movie_diaries (username, imported, imported_at) SELECT username, ?, ? FROM movie_members WHERE username=?
             ON CONFLICT(username) DO UPDATE SET imported=excluded.imported, imported_at=excluded.imported_at
             WHERE COALESCE(movie_diaries.imported_at, 0) < excluded.imported_at`
          )
          .bind(JSON.stringify(diary), at, username)
      );
    }
    await db.batch(setup);
    tableReady = true;
  }

  const signedIn = !!env.PARTY_PASSWORD && (await validToken(env, getCookie(request, 'party_session')));

  if (!a && method === 'GET') {
    const { results } = await db
      .prepare(
        `SELECT m.*, d.feed AS diary_feed, d.imported AS diary_imported FROM movie_members m
         LEFT JOIN movie_diaries d ON d.username = m.username ORDER BY m.created_at, m.rowid`
      )
      .all();
    await Promise.all(results.filter((m) => Date.now() - m.checked_at > REFRESH_MS).map((m) => refresh(db, m)));
    const diaries = results.map(diaryOf);
    const everyone = diaries.flat();
    return json({ signedIn, members: results.map((m, i) => publicMember(m, diaries[i], everyone)) });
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
      .bind(username, clean(body.name, 30) || username, JSON.stringify(mergeFilms({}, (feed.films || []).map((f) => f.film))), feed.films ? now : null, now, feed.error || '')
      .run();
    if (!r.meta.changes) return json({ error: 'That account is already on the page.' }, 409);
    await saveDiaryFeed(db, username, JSON.stringify(mergeViewings({}, feed.films || []))).run();
    return json({ ok: true, warning: feed.error || '' });
  }

  const member = rawName && (await db.prepare('SELECT * FROM movie_members WHERE username=?').bind(rawName).first());
  if (!member) return json({ error: 'That account is not on the page.' }, 404);

  if (action === 'import' && method === 'POST') {
    const rows = (list) => (Array.isArray(list) ? list : []).slice(0, MAX_IMPORT).filter(Array.isArray);
    const stars = (rating) => (Number(rating) >= 0.5 && Number(rating) <= 5 ? Number(rating) : null);
    const films = rows(body.films)
      .map(([title, year, rating]) => [clean(title, 200), Number(year) || null, stars(rating)])
      .filter(([title]) => title);
    const diary = rows(body.diary)
      .map(([title, year, date, rating, again]) => [clean(title, 200), Number(year) || null, clean(date, 10), stars(rating), again ? 1 : 0])
      .filter(([title, , date]) => title && DATE.test(date));
    if (!films.length) return json({ error: 'No films were found in that file.' }, 400);
    // A new export is the latest word, so it replaces what the feed had gathered so far.
    const now = Date.now();
    const saves = [
      db
        .prepare("UPDATE movie_members SET imported=?, imported_at=?, feed='{}', checked_at=0 WHERE username=?")
        .bind(JSON.stringify(mergeFilms({}, films)), now, member.username),
    ];
    // Files without a diary leave the calendar as it is
    if (diary.length) {
      saves.push(db.prepare('INSERT OR REPLACE INTO movie_diaries (username, imported, imported_at) VALUES (?,?,?)').bind(member.username, JSON.stringify(diary), now));
    }
    await db.batch(saves);
    return json({ ok: true, count: films.length });
  }
  if (!action && method === 'DELETE') {
    await db.batch(['movie_members', 'movie_diaries'].map((table) => db.prepare(`DELETE FROM ${table} WHERE username=?`).bind(member.username)));
    return json({ ok: true });
  }
  return json({ error: 'Not found' }, 404);
}
