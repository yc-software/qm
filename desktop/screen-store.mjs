import { mkdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_TEXT_CHARS = 32_000;

function clampLimit(limit) {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(Math.max(1, Math.floor(limit)), MAX_LIMIT);
}

function ftsQuery(raw) {
  const terms = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replaceAll('"', ""))
    .filter(Boolean);
  return terms.map((t) => `"${t}"`).join(" ");
}

function rowToFrame(row) {
  return {
    id: row.id,
    capturedAt: Number(row.captured_at),
    appName: row.app_name,
    bundleId: row.bundle_id ?? null,
    windowTitle: row.window_title ?? null,
    browserUrl: row.browser_url ?? null,
    textContent: row.text_content,
    source: row.source,
    jpegPath: row.jpeg_path ?? null,
    contentHash: row.content_hash,
    syncedAt: row.synced_at === null || row.synced_at === undefined ? null : Number(row.synced_at),
  };
}

function removeFile(filePath) {
  if (!filePath) return;
  try {
    unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

export function openScreenStore(baseDir) {
  mkdirSync(baseDir, { recursive: true });
  const dbPath = path.join(baseDir, "screen.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS frames (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      captured_at INTEGER NOT NULL,
      app_name TEXT NOT NULL,
      bundle_id TEXT,
      window_title TEXT,
      browser_url TEXT,
      text_content TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'a11y',
      jpeg_path TEXT,
      content_hash TEXT NOT NULL,
      synced_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS frames_captured_at ON frames (captured_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS frames_dedupe ON frames (content_hash, captured_at);
    CREATE INDEX IF NOT EXISTS frames_unsynced ON frames (captured_at ASC) WHERE synced_at IS NULL;
    CREATE VIRTUAL TABLE IF NOT EXISTS frames_fts USING fts5(
      app_name,
      window_title,
      browser_url,
      text_content,
      content='frames',
      content_rowid='rowid'
    );
    CREATE TRIGGER IF NOT EXISTS frames_ai AFTER INSERT ON frames BEGIN
      INSERT INTO frames_fts(rowid, app_name, window_title, browser_url, text_content)
      VALUES (new.rowid, new.app_name, coalesce(new.window_title, ''), coalesce(new.browser_url, ''), new.text_content);
    END;
    CREATE TRIGGER IF NOT EXISTS frames_ad AFTER DELETE ON frames BEGIN
      INSERT INTO frames_fts(frames_fts, rowid, app_name, window_title, browser_url, text_content)
      VALUES ('delete', old.rowid, old.app_name, coalesce(old.window_title, ''), coalesce(old.browser_url, ''), old.text_content);
    END;
  `);

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO frames (
      id, captured_at, app_name, bundle_id, window_title, browser_url, text_content, source, jpeg_path, content_hash, synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `);

  const unsyncedStmt = db.prepare(`
    SELECT * FROM frames WHERE synced_at IS NULL ORDER BY captured_at ASC LIMIT ?
  `);

  return {
    dbPath,

    insert(frame) {
      const id = frame.id || randomUUID();
      const info = insertStmt.run(
        id,
        Math.floor(frame.capturedAt),
        frame.appName,
        frame.bundleId ?? null,
        frame.windowTitle ?? null,
        frame.browserUrl ?? null,
        (frame.textContent ?? "").slice(0, MAX_TEXT_CHARS),
        frame.source ?? "a11y",
        frame.jpegPath ?? null,
        frame.contentHash,
      );
      return info.changes > 0 ? id : null;
    },

    search({ query, app, since, until, limit } = {}) {
      const clauses = [];
      const params = [];
      const fts = query ? ftsQuery(query) : "";
      if (app?.trim()) {
        const pattern = `%${app.trim().toLowerCase()}%`;
        clauses.push("(lower(f.app_name) LIKE ? OR lower(coalesce(f.bundle_id, '')) LIKE ?)");
        params.push(pattern, pattern);
      }
      if (since !== undefined && Number.isFinite(since)) {
        clauses.push("f.captured_at >= ?");
        params.push(Math.floor(since));
      }
      if (until !== undefined && Number.isFinite(until)) {
        clauses.push("f.captured_at <= ?");
        params.push(Math.floor(until));
      }
      const cap = clampLimit(limit);
      if (fts) {
        const where = clauses.length ? `AND ${clauses.join(" AND ")}` : "";
        const stmt = db.prepare(`
          SELECT f.* FROM frames f
          JOIN frames_fts ON frames_fts.rowid = f.rowid
          WHERE frames_fts MATCH ? ${where}
          ORDER BY f.captured_at DESC
          LIMIT ?
        `);
        return stmt.all(fts, ...params, cap).map(rowToFrame);
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const stmt = db.prepare(`
        SELECT f.* FROM frames f
        ${where}
        ORDER BY f.captured_at DESC
        LIMIT ?
      `);
      return stmt.all(...params, cap).map(rowToFrame);
    },

    timeline(opts = {}) {
      return this.search({ ...opts, query: undefined });
    },

    unsynced(limit = 100) {
      return unsyncedStmt.all(clampLimit(limit)).map(rowToFrame);
    },

    markSynced(ids, syncedAt = Date.now()) {
      if (!ids.length) return 0;
      const placeholders = ids.map(() => "?").join(",");
      const stmt = db.prepare(`UPDATE frames SET synced_at = ? WHERE id IN (${placeholders})`);
      return stmt.run(Math.floor(syncedAt), ...ids).changes;
    },

    deleteSince(sinceMs) {
      const rows =
        sinceMs !== undefined && Number.isFinite(sinceMs)
          ? db.prepare("SELECT jpeg_path FROM frames WHERE captured_at >= ?").all(Math.floor(sinceMs))
          : db.prepare("SELECT jpeg_path FROM frames").all();
      for (const row of rows) removeFile(row.jpeg_path);
      const info =
        sinceMs !== undefined && Number.isFinite(sinceMs)
          ? db.prepare("DELETE FROM frames WHERE captured_at >= ?").run(Math.floor(sinceMs))
          : db.prepare("DELETE FROM frames").run();
      return info.changes;
    },

    prune({ maxTextAgeMs = 30 * 86_400_000, maxImageAgeMs = 7 * 86_400_000, now = Date.now() } = {}) {
      const imageCutoff = Math.floor(now - maxImageAgeMs);
      const oldImages = db
        .prepare("SELECT id, jpeg_path FROM frames WHERE jpeg_path IS NOT NULL AND captured_at < ?")
        .all(imageCutoff);
      for (const row of oldImages) removeFile(row.jpeg_path);
      if (oldImages.length) {
        db.prepare("UPDATE frames SET jpeg_path = NULL WHERE jpeg_path IS NOT NULL AND captured_at < ?").run(
          imageCutoff,
        );
      }
      const textCutoff = Math.floor(now - maxTextAgeMs);
      const oldRows = db.prepare("SELECT jpeg_path FROM frames WHERE captured_at < ?").all(textCutoff);
      for (const row of oldRows) removeFile(row.jpeg_path);
      const deleted = db.prepare("DELETE FROM frames WHERE captured_at < ?").run(textCutoff).changes;
      return { prunedImages: oldImages.length, deletedFrames: deleted };
    },

    close() {
      db.close();
    },
  };
}
