import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

/** @type {Map<string, DatabaseSync>} */
const databases = new Map();

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function initSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS _meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      class_name TEXT NOT NULL DEFAULT '',
      ancestry TEXT NOT NULL DEFAULT '',
      level INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT '',
      avatar_url TEXT,
      document TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_characters_updated_at
      ON characters (updated_at DESC, id ASC);

    CREATE TABLE IF NOT EXISTS tables (
      id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      member_count INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tables_updated_at
      ON tables (updated_at DESC, id ASC);

    CREATE TABLE IF NOT EXISTS table_events (
      table_id TEXT NOT NULL,
      id TEXT NOT NULL,
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      data TEXT NOT NULL,
      FOREIGN KEY (table_id) REFERENCES tables(id) ON DELETE CASCADE,
      UNIQUE (table_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_table_events_table_seq
      ON table_events (table_id, seq ASC);

    CREATE TABLE IF NOT EXISTS table_operations (
      operation_id TEXT PRIMARY KEY,
      table_id TEXT,
      input_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_table_operations_table_created
      ON table_operations (table_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_table_operations_created
      ON table_operations (created_at ASC);

    CREATE TABLE IF NOT EXISTS table_templates (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL
    );
  `);
}

export function openDatabase(dataDir) {
  const resolvedDir = path.resolve(dataDir);
  const existing = databases.get(resolvedDir);
  if (existing) return existing;

  fs.mkdirSync(resolvedDir, { recursive: true });
  const dbPath = path.join(resolvedDir, "draw-steel.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    initSchema(db);
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    throw error;
  }
  databases.set(resolvedDir, db);
  return db;
}

export function closeDatabase(dataDir) {
  const resolvedDir = path.resolve(dataDir);
  const existing = databases.get(resolvedDir);
  if (!existing) return;
  databases.delete(resolvedDir);
  try { existing.close(); } catch { /* ignore */ }
}

export function withTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  }
}

export function getMeta(db, key) {
  const row = db.prepare("SELECT value FROM _meta WHERE key = ?").get(key);
  return row ? row.value : null;
}

export function setMeta(db, key, value) {
  db.prepare(
    "INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, String(value));
}

export function hashInput(value) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * One-time automatic migration of legacy `<dataDir>/characters/*.json` files into SQLite.
 * Legacy files are left untouched on disk for safety.
 */
export function migrateLegacyCharacters(db, dataDir) {
  if (getMeta(db, "characters_migrated") === "1") return false;

  const count = db.prepare("SELECT COUNT(*) AS count FROM characters").get().count;
  if (count > 0) {
    setMeta(db, "characters_migrated", "1");
    return false;
  }

  const charactersDir = path.join(path.resolve(dataDir), "characters");
  let entries;
  try {
    entries = fs.readdirSync(charactersDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }

  const jsonFiles = entries.filter(
    (entry) => entry.isFile() && entry.name.endsWith(".json"),
  );
  if (jsonFiles.length === 0) return false;

  const insert = db.prepare(`
    INSERT OR IGNORE INTO characters (id, name, class_name, ancestry, level, updated_at, avatar_url, document)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let imported = 0;
  withTransaction(db, () => {
    if (getMeta(db, "characters_migrated") === "1") return;
    for (const entry of jsonFiles) {
      const id = entry.name.slice(0, -5);
      if (!ID_PATTERN.test(id)) continue;
      let raw;
      let doc;
      try {
        raw = fs.readFileSync(path.join(charactersDir, entry.name), "utf8");
        doc = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!isPlainObject(doc) || doc.id !== id) continue;
      const name = typeof doc.name === "string" ? doc.name : "";
      const className = typeof doc.className === "string" ? doc.className : "";
      const ancestry = typeof doc.ancestry === "string" ? doc.ancestry : "";
      const level = typeof doc.level === "number" && Number.isFinite(doc.level) ? doc.level : 1;
      const updatedAt = typeof doc.updatedAt === "string" ? doc.updatedAt : "";
      const avatarUrl =
        doc.avatar && typeof doc.avatar.url === "string" && doc.avatar.url
          ? doc.avatar.url
          : null;
      insert.run(id, name, className, ancestry, level, updatedAt, avatarUrl, JSON.stringify(doc));
      imported++;
    }
    if (imported > 0) {
      setMeta(db, "characters_migrated", "1");
    }
  });
  return imported > 0;
}

/**
 * One-time automatic migration of legacy `<dataDir>/tables.json` into SQLite.
 * Legacy file is left untouched on disk for safety.
 */
export function migrateLegacyTables(db, dataDir) {
  if (getMeta(db, "tables_migrated") === "1") return false;

  const hasTables = db.prepare("SELECT 1 FROM tables LIMIT 1").get();
  const hasTemplates = db.prepare("SELECT 1 FROM table_templates LIMIT 1").get();
  const hasOperations = db.prepare("SELECT 1 FROM table_operations LIMIT 1").get();
  if (hasTables || hasTemplates || hasOperations) {
    setMeta(db, "tables_migrated", "1");
    return false;
  }

  const tablesFile = path.join(path.resolve(dataDir), "tables.json");
  let raw;
  try {
    raw = fs.readFileSync(tablesFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }

  let state;
  try {
    state = JSON.parse(raw);
    if (
      state.version !== 1 ||
      !isPlainObject(state.tables) ||
      !isPlainObject(state.templates) ||
      !isPlainObject(state.operations)
    ) {
      throw new Error("invalid");
    }
  } catch {
    throw Object.assign(new Error("Хранилище столов повреждено"), { status: 500 });
  }

  const insertTable = db.prepare(`
    INSERT OR IGNORE INTO tables (id, revision, owner_id, name, archived, updated_at, member_count, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertEvent = db.prepare(`
    INSERT OR IGNORE INTO table_events (table_id, id, data)
    VALUES (?, ?, ?)
  `);
  const insertTemplate = db.prepare(`
    INSERT OR IGNORE INTO table_templates (id, data)
    VALUES (?, ?)
  `);
  const insertOperation = db.prepare(`
    INSERT OR IGNORE INTO table_operations (operation_id, table_id, input_hash, created_at)
    VALUES (?, ?, ?, ?)
  `);

  const nowMs = Date.now();
  withTransaction(db, () => {
    if (getMeta(db, "tables_migrated") === "1") return;
    for (const [tableId, table] of Object.entries(state.tables)) {
      if (!isPlainObject(table)) continue;
      const { events = [], boardView: _ignoredBoardView, ...rest } = table;
      const id = typeof table.id === "string" ? table.id : tableId;
      const revision = Number.isSafeInteger(table.revision) ? table.revision : 1;
      const ownerId = typeof table.ownerId === "string" ? table.ownerId : "local";
      const name = typeof table.name === "string" ? table.name : "";
      const archived = table.archived ? 1 : 0;
      const updatedAt = typeof table.updatedAt === "string" ? table.updatedAt : "";
      const memberCount = Array.isArray(table.members) ? table.members.length : 0;
      insertTable.run(
        id,
        revision,
        ownerId,
        name,
        archived,
        updatedAt,
        memberCount,
        JSON.stringify(rest),
      );
      if (Array.isArray(events)) {
        for (const event of events) {
          if (!isPlainObject(event) || typeof event.id !== "string") continue;
          insertEvent.run(id, event.id, JSON.stringify(event));
        }
      }
    }
    for (const [templateId, template] of Object.entries(state.templates)) {
      if (!isPlainObject(template)) continue;
      insertTemplate.run(templateId, JSON.stringify(template));
    }
    for (const [operationId, op] of Object.entries(state.operations)) {
      if (!isPlainObject(op) || typeof op.fingerprint !== "string") continue;
      const inputHash = hashInput(op.fingerprint);
      const tableId = typeof op.tableId === "string" ? op.tableId : null;
      insertOperation.run(operationId, tableId, inputHash, nowMs);
    }
    setMeta(db, "tables_migrated", "1");
  });

  return true;
}
