# Family Christmas Party Sign-Up

A shared sign-up sheet. Anyone with the family password can add groups and tasks, and sign up as themselves or for multiple spots. A sidebar shows who's coming: people RSVP with the name of everyone in their party, and the page keeps a running headcount. Runs entirely on Cloudflare (Pages + Functions + D1), free tier is plenty.

```
public/index.html                         landing page (boycesync.com)
public/napolitanchristmas2026/index.html  the sign-up sheet (boycesync.com/napolitanchristmas2026)
public/rollingroakians/index.html         bowling league scores (boycesync.com/rollingroakians)
public/movies/index.html               box office by year and our Letterboxd ratings (boycesync.com/movies)
public/movies/films.json               the movie lists
public/home/index.html                 home maintenance tracker (boycesync.com/home)
functions/api/home/[[path]].js  the home maintenance API
functions/api/movies/[[path]].js  the top movies API
functions/api/[[path]].js  the API (login, tasks, groups, signups, attendees)
schema.sql                 database tables
```

## Archive

The 2026 sign-up sheet is read-only. The page has no editing controls, and the API refuses every change while `ARCHIVED` is `true` in `functions/api/[[path]].js`. Guests still sign in with the family password to see it. The message about 2027 is in the `archive` entry of the page's `EVENT` block. The editing version of the page is in the Git history, for reuse in 2027.

## Deploy

1. **Push to GitHub.** Put this folder's contents at the root of a new repo.
2. **Create the database.** Cloudflare dashboard → Storage & Databases → D1 → Create database (name it `christmas-signup`). Open its **Console** tab, paste in everything from `schema.sql`, and run it.
3. **Create the Pages project.** Workers & Pages → Create → Pages → Connect to Git → pick the repo.
   - Framework preset: None
   - Build command: *(leave empty)*
   - Build output directory: `public`
4. **Connect the database and set the password.** In the Pages project → Settings:
   - Bindings → Add → D1 database → variable name **`DB`** → pick `christmas-signup`
   - Variables and Secrets → Add → name **`PARTY_PASSWORD`**, type Secret, value = your family password
   - Add both for Production (and Preview if you use it), then redeploy (Deployments → Retry deployment).
5. **Add your domain.** Pages project → Custom domains → add `boycesync.com` (the landing page is at `/`, the sign-up sheet at `/napolitanchristmas2026`).

## Customizing

- Event details (date, place, and the Arrival / Dinner / Games / Dessert times in the sidebar): the `schedule`, `date` and `place` entries in the same `EVENT` block.
- Title and subtitle: the `EVENT` block at the top of the `<script>` in `public/napolitanchristmas2026/index.html`.
- Change the password: edit `PARTY_PASSWORD` and redeploy. Everyone gets logged out.

## Top movies

- Uses the same database and family password as the sign-up sheet. Its table is created the first time the page loads.
- Anyone can view the page. Adding, importing or removing accounts (the **Manage accounts** button) needs the family password.
- Ratings refresh from each person's public Letterboxd feed when someone opens the page, at most every 30 minutes. The GitHub Actions workflow `.github/workflows/letterboxd.yml` also requests the page's data every 3 hours, so new diary entries are picked up when nobody visits. The feed only holds the latest few diary entries (10 when checked in December 2026), so import each person's Letterboxd export once for full history.
- `films.json` holds each year's 50 highest-grossing movies worldwide, its 50 highest in the US and Canada, and every Best Picture nominee, as `[title, worldwide gross, rank or null, 0 | 1 nominee | 2 winner, Rotten Tomatoes score or null, its page there or null, US and Canada gross or null]`. The page's year slider has a start and an end; for several years it shows the top 50 across all of them. It is a snapshot from Wikipedia (which quotes the Rotten Tomatoes scores) and does not update by itself.
- The **Calendar** view (`/movies/#calendar`) lists every diary entry by the month it was watched, newest first. It uses the diaries in the exports plus new entries from the feed. Films marked as watched on Letterboxd without a date are not on it.
- `data/letterboxd/` holds films, ratings and diary dates from Letterboxd exports that are built into the site. A diary row is `[title, year, date watched, rating or null, 1 if a rewatch]`.

## Home maintenance

- Private: it has its own password, separate from the family one that party guests know. In the Pages project → Settings → Variables and Secrets, add **`HOME_PASSWORD`** (type Secret), then redeploy. Until then the page says it isn't set up.
- Uses the same `DB` database. Its tables (`home_tasks`, `home_log`) are created the first time someone signs in.
- Marking a task done logs it and moves the due date on from the day it was done. History stays when a task is deleted.
- An activity is maintenance or an improvement, and repeats, is due once, or has no date (anytime).
- `house.js` draws the 3D house. The outside follows photos of the real house; the rooms are a stand-in layout. The floor buttons cut the model at one level and look straight down. The house number is left out on purpose, because this repository is public. `three-0.160.0.min.js` is [three.js](https://threejs.org) (MIT), with its deprecation warning removed.
- The common tasks and room ideas are the `COMMON` list in `public/home/index.html`.
- It isn't linked from the landing page.

## Notes

- The attendees table is created automatically the first time the page loads, so a database set up before the sidebar existed keeps working. `schema.sql` also includes it for new setups.

- One shared password for everyone; there are no individual accounts.
- Sessions last 60 days via a secure, HttpOnly cookie.
