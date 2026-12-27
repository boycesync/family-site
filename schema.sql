CREATE TABLE IF NOT EXISTS task_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER REFERENCES task_groups(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  notes TEXT DEFAULT '',
  needed INTEGER NOT NULL DEFAULT 0, -- 0 = open-ended (no limit)
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS signups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 1,
  note TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS attendees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  guests INTEGER NOT NULL DEFAULT 1, -- people in this party, including the person signing up
  note TEXT DEFAULT '',
  members TEXT NOT NULL DEFAULT '[]', -- JSON list of every person's name in the party
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tasks_group ON tasks(group_id);
CREATE INDEX IF NOT EXISTS idx_signups_task ON signups(task_id);

-- Top movies page: one row per Letterboxd account
CREATE TABLE IF NOT EXISTS movie_members (
  username TEXT PRIMARY KEY COLLATE NOCASE,
  name TEXT NOT NULL,
  feed TEXT NOT NULL DEFAULT '{}',     -- JSON of films gathered from the Letterboxd RSS feed
  imported TEXT NOT NULL DEFAULT '{}', -- JSON of films from an uploaded Letterboxd export
  synced_at INTEGER,
  checked_at INTEGER NOT NULL DEFAULT 0,
  imported_at INTEGER,
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
