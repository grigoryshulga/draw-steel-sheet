import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  migrateLegacyCharacters,
  openDatabase,
  setMeta,
  withTransaction,
} from "./sqlite-db.mjs";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_BYTES = 2 * 1024 * 1024;
/** Подготовленный портрет приходит уже сжатым; запас только на служебные заголовки. */
const MAX_AVATAR_BYTES = 512 * 1024;
// Separate store instances in this process must participate in the same CAS queue.
const mutations = new Map();

function isDocument(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function corruptDocument() {
  return Object.assign(new Error("Файл персонажа повреждён"), { status: 500 });
}

export function createStore(dataDir) {
  const resolvedDir = path.resolve(dataDir);
  const charactersDir = path.join(dataDir, "characters");
  const avatarsDir = path.join(dataDir, "avatars");

  function getDb() {
    const db = openDatabase(resolvedDir);
    migrateLegacyCharacters(db, resolvedDir);
    return db;
  }

  // Serialize mutations per character; unrelated characters remain independent.
  function mutate(id, operation) {
    const key = `${resolvedDir}\0${id}`;
    const previous = mutations.get(key) || Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    mutations.set(key, pending);
    const cleanup = () => {
      if (mutations.get(key) === pending) mutations.delete(key);
    };
    pending.then(cleanup, cleanup);
    return pending;
  }

  async function ensureAvatarsDir() {
    await fs.mkdir(avatarsDir, { recursive: true });
  }

  function validateId(id) {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      throw Object.assign(new Error("Некорректный идентификатор персонажа"), {
        status: 400,
      });
    }
  }

  function avatarFileFor(id) {
    validateId(id);
    return path.join(avatarsDir, `${id}.webp`);
  }

  function parseStoredDocument(id, raw) {
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch {
      throw corruptDocument();
    }
    if (!isDocument(doc) || doc.id !== id) throw corruptDocument();
    return doc;
  }

  async function list() {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT id, name, class_name, ancestry, level, updated_at, avatar_url
         FROM characters
         ORDER BY updated_at DESC, id ASC`,
      )
      .all();
    return rows.map((row) => ({
      id: row.id,
      name: row.name || "Без имени",
      className: row.class_name || "",
      ancestry: row.ancestry || "",
      level: row.level ?? 1,
      updatedAt: row.updated_at || "",
      ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}),
    }));
  }

  async function get(id) {
    validateId(id);
    const db = getDb();
    const row = db
      .prepare("SELECT document FROM characters WHERE id = ?")
      .get(id);
    if (!row) {
      throw Object.assign(new Error("Персонаж не найден"), { status: 404 });
    }
    return parseStoredDocument(id, row.document);
  }

  function save(id, doc, options) {
    return mutate(id, () => saveDocument(id, doc, options));
  }

  async function saveDocument(id, doc, options) {
    validateId(id);
    if (!isDocument(doc)) {
      throw Object.assign(new Error("Ожидается объект персонажа"), {
        status: 400,
      });
    }
    if (doc.id && doc.id !== id) {
      throw Object.assign(new Error("Идентификатор в документе не совпадает"), {
        status: 400,
      });
    }
    const db = getDb();
    return withTransaction(db, () => {
      const existing = db
        .prepare("SELECT document FROM characters WHERE id = ?")
        .get(id);
      const previous = existing ? parseStoredDocument(id, existing.document) : null;
      if (
        options &&
        Object.hasOwn(options, "expectedUpdatedAt") &&
        (options.expectedUpdatedAt === null
          ? previous !== null
          : options.expectedUpdatedAt !== previous?.updatedAt)
      ) {
        throw Object.assign(new Error("Герой уже изменён на сервере"), {
          status: 409,
          server: previous,
        });
      }
      const payload = {
        ...doc,
        id,
        updatedAt: new Date(
          Math.max(Date.now(), (Date.parse(previous?.updatedAt) || 0) + 1),
        ).toISOString(),
      };
      const json = JSON.stringify(payload);
      if (Buffer.byteLength(json, "utf8") > MAX_BYTES) {
        throw Object.assign(new Error("Персонаж слишком большой"), {
          status: 413,
        });
      }
      const name = typeof payload.name === "string" ? payload.name : "";
      const className = typeof payload.className === "string" ? payload.className : "";
      const ancestry = typeof payload.ancestry === "string" ? payload.ancestry : "";
      const level =
        typeof payload.level === "number" && Number.isFinite(payload.level)
          ? payload.level
          : 1;
      const avatarUrl =
        payload.avatar &&
        typeof payload.avatar.url === "string" &&
        payload.avatar.url
          ? payload.avatar.url
          : null;

      db.prepare(
        `INSERT INTO characters (id, name, class_name, ancestry, level, updated_at, avatar_url, document)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           class_name = excluded.class_name,
           ancestry = excluded.ancestry,
           level = excluded.level,
           updated_at = excluded.updated_at,
           avatar_url = excluded.avatar_url,
           document = excluded.document`,
      ).run(id, name, className, ancestry, level, payload.updatedAt, avatarUrl, json);
      setMeta(db, "characters_migrated", "1");
      return payload;
    });
  }

  function remove(id) {
    return mutate(id, () => removeDocument(id));
  }

  async function removeDocument(id) {
    validateId(id);
    const db = getDb();
    withTransaction(db, () => {
      db.prepare("DELETE FROM characters WHERE id = ?").run(id);
      setMeta(db, "characters_migrated", "1");
    });
    // Портрет не должен переживать героя.
    await fs.rm(avatarFileFor(id), { force: true }).catch(() => {});
  }

  function saveAvatar(id, buffer) {
    return mutate(id, () => writeAvatar(id, buffer));
  }

  async function writeAvatar(id, buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw Object.assign(new Error("Пустой файл портрета"), { status: 400 });
    }
    if (buffer.length > MAX_AVATAR_BYTES) {
      throw Object.assign(new Error("Портрет больше 512 КБ"), { status: 413 });
    }
    const isWebp =
      buffer.length > 12 &&
      buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP";
    if (!isWebp) {
      throw Object.assign(new Error("Поддерживается только WebP"), {
        status: 415,
      });
    }
    await ensureAvatarsDir();
    const target = avatarFileFor(id);
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, buffer, { flag: "wx" });
      await fs.rename(temp, target);
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {});
    }
  }

  async function readAvatar(id) {
    try {
      return await fs.readFile(avatarFileFor(id));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  function removeAvatar(id) {
    return mutate(id, () => removeAvatarFile(id));
  }

  async function removeAvatarFile(id) {
    await fs.rm(avatarFileFor(id), { force: true });
  }

  return {
    list,
    get,
    save,
    remove,
    saveAvatar,
    readAvatar,
    removeAvatar,
    charactersDir,
    avatarsDir,
  };
}
