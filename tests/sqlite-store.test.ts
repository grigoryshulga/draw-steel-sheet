import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { closeDatabase, openDatabase } from "../server/sqlite-db.mjs";
import { createStore } from "../server/store.mjs";
import { createTablesStore } from "../server/tables-store.mjs";
import { createStaticHandler } from "../server/static.mjs";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function makeTempDir(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(async () => {
    closeDatabase(dir);
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

describe("SQLite storage, migrations, and static cache", () => {
  it("opens SQLite with WAL mode and foreign_keys enabled", async () => {
    const dir = await makeTempDir("dss-sqlite-pragma-");
    const db = openDatabase(dir);
    const journal = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    const fk = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
    expect(journal.journal_mode.toLowerCase()).toBe("wal");
    expect(fk.foreign_keys).toBe(1);
  });

  it("migrates legacy characters/*.json once while leaving legacy files untouched", async () => {
    const dir = await makeTempDir("dss-sqlite-mig-chars-");
    const charsDir = path.join(dir, "characters");
    await fs.mkdir(charsDir, { recursive: true });
    const rawHero = JSON.stringify({
      id: "old-hero",
      name: "Ветеран",
      className: "Тень",
      ancestry: "Эльф",
      level: 4,
      updatedAt: "2024-05-01T10:00:00.000Z",
      avatar: { url: "/api/characters/old-hero/avatar?v=1" },
    });
    await fs.writeFile(path.join(charsDir, "old-hero.json"), rawHero, "utf8");
    await fs.writeFile(path.join(charsDir, "corrupt.json"), "{broken", "utf8");

    const store = createStore(dir);
    const list = await store.list();
    expect(list).toEqual([
      {
        id: "old-hero",
        name: "Ветеран",
        className: "Тень",
        ancestry: "Эльф",
        level: 4,
        updatedAt: "2024-05-01T10:00:00.000Z",
        avatarUrl: "/api/characters/old-hero/avatar?v=1",
      },
    ]);
    expect(await store.get("old-hero")).toMatchObject({ id: "old-hero", level: 4 });
    // Legacy file remains untouched on disk.
    expect(await fs.readFile(path.join(charsDir, "old-hero.json"), "utf8")).toBe(rawHero);
  });

  it("migrates legacy tables.json including events, templates, and SHA-256 operation receipts", async () => {
    const dir = await makeTempDir("dss-sqlite-mig-tables-");
    const createCmd = {
      type: "create",
      operationId: "legacy-op-1",
      payload: { name: "Старый стол", memberName: "Ведущий" },
    };
    const legacyState = {
      version: 1,
      tables: {
        "legacy-table": {
          id: "legacy-table",
          name: "Старый стол",
          ownerId: "local",
          archived: false,
          revision: 2,
          updatedAt: "2024-06-01T00:00:00.000Z",
          inviteCode: "inv-1",
          members: [{ userId: "local", name: "Ведущий", hero: null }],
          scenes: [],
          materials: [],
          events: [
            { id: "ev-1", at: "2024-06-01T00:00:00.000Z", actor: "local", text: "Первая запись", public: true, kind: "message" },
          ],
          offers: [],
          trades: [],
          visibility: {},
          heroOwners: {},
        },
      },
      templates: {
        "tpl-1": { id: "tpl-1", name: "Меч", kind: "item", version: 1, item: { id: "sword", name: "Меч", category: "gear", qty: 1, notes: "", equipped: false } },
      },
      operations: {
        "legacy-op-1": {
          fingerprint: JSON.stringify({ tableId: null, command: createCmd }),
          tableId: "legacy-table",
        },
      },
    };
    await fs.writeFile(path.join(dir, "tables.json"), JSON.stringify(legacyState), "utf8");

    const store = createTablesStore({ dataDir: dir });
    const table = await store.read("legacy-table");
    expect(table.name).toBe("Старый стол");
    expect(table.events).toHaveLength(1);
    expect(table.events[0].text).toBe("Первая запись");
    expect(await store.templates()).toHaveLength(1);
    // Replaying the migrated operation ID succeeds via SHA-256 hash match.
    const replayed = await store.command(null, createCmd);
    expect(replayed.id).toBe("legacy-table");

    // Verify operation receipt is stored as 64-char SHA-256 hex digest, not raw JSON.
    const db = openDatabase(dir);
    const opRow = db.prepare("SELECT input_hash FROM table_operations WHERE operation_id = ?").get("legacy-op-1") as { input_hash: string };
    expect(opRow.input_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("stores journal events in table_events without rewriting tables.data and cascades on delete", async () => {
    const dir = await makeTempDir("dss-sqlite-events-");
    const store = createTablesStore({ dataDir: dir });
    const created = await store.command(null, {
      type: "create",
      operationId: randomUUID(),
      payload: { name: "Журнал", memberName: "Ведущий" },
    });

    const db = openDatabase(dir);
    const dataBefore = (db.prepare("SELECT data FROM tables WHERE id = ?").get(created.id) as { data: string }).data;

    const afterEvent = await store.command(created.id, {
      type: "event",
      operationId: randomUUID(),
      expectedRevision: created.revision,
      payload: { text: "Новая запись", public: true, kind: "message" },
    });
    expect(afterEvent.revision).toBe(2);
    expect(afterEvent.events).toHaveLength(1);

    const dataAfter = (db.prepare("SELECT data FROM tables WHERE id = ?").get(created.id) as { data: string }).data;
    expect(dataAfter).toBe(dataBefore);

    const eventCount = (db.prepare("SELECT COUNT(*) AS count FROM table_events WHERE table_id = ?").get(created.id) as { count: number }).count;
    expect(eventCount).toBe(1);

    await store.command(created.id, {
      type: "delete",
      operationId: randomUUID(),
      expectedRevision: afterEvent.revision,
      payload: {},
    });
    const remainingEvents = (db.prepare("SELECT COUNT(*) AS count FROM table_events WHERE table_id = ?").get(created.id) as { count: number }).count;
    expect(remainingEvents).toBe(0);
  });

  it("prunes expired operation receipts and caps receipts per table at 1000", async () => {
    const dir = await makeTempDir("dss-sqlite-prune-");
    const store = createTablesStore({ dataDir: dir });
    const created = await store.command(null, {
      type: "create",
      operationId: "op-create",
      payload: { name: "Операции", memberName: "Ведущий" },
    });

    const db = openDatabase(dir);
    const insertOp = db.prepare(
      "INSERT INTO table_operations (operation_id, table_id, input_hash, created_at) VALUES (?, ?, ?, ?)",
    );
    const nowMs = Date.now();
    // Insert 1 expired receipt (> 7 days old) and 1005 recent receipts.
    insertOp.run("expired-op", created.id, "0".repeat(64), nowMs - 8 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 1005; i++) {
      insertOp.run(`bulk-op-${i}`, created.id, "1".repeat(64), nowMs - 10000 + i);
    }

    await store.command(created.id, {
      type: "rename",
      operationId: "op-trigger-prune",
      expectedRevision: created.revision,
      payload: { name: "После очистки" },
    });

    const expired = db.prepare("SELECT 1 FROM table_operations WHERE operation_id = ?").get("expired-op");
    expect(expired).toBeUndefined();
    const count = (db.prepare("SELECT COUNT(*) AS count FROM table_operations WHERE table_id = ?").get(created.id) as { count: number }).count;
    expect(count).toBeLessThanOrEqual(1000);
  });

  it("keeps boardView in memory without modifying SQLite on pan/zoom", async () => {
    const dir = await makeTempDir("dss-sqlite-view-");
    const store = createTablesStore({ dataDir: dir });
    const created = await store.command(null, {
      type: "create",
      operationId: randomUUID(),
      payload: { name: "Полотно", memberName: "Ведущий" },
    });

    const db = openDatabase(dir);
    const beforeDataVersion = (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    const beforeRow = db.prepare("SELECT revision, data FROM tables WHERE id = ?").get(created.id) as { revision: number; data: string };

    await store.writeBoardView(created.id, {
      type: "start",
      control: "dm",
      expectedRevision: 0,
      view: { x: 800, y: 450, zoom: 1 },
    });
    const moved = await store.writeBoardView(created.id, {
      type: "move",
      control: "dm",
      sequence: 1,
      view: { x: 920, y: 480, zoom: 2 },
    });
    expect(moved).toMatchObject({ x: 920, y: 480, zoom: 2, control: "dm" });

    const afterDataVersion = (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    const afterRow = db.prepare("SELECT revision, data FROM tables WHERE id = ?").get(created.id) as { revision: number; data: string };
    expect(afterDataVersion).toBe(beforeDataVersion);
    expect(afterRow).toEqual(beforeRow);
  });

  it("caches stat calls for immutable hashed assets and adds stale-while-revalidate to non-hashed assets", async () => {
    const dir = await makeTempDir("dss-static-cache-");
    await fs.mkdir(path.join(dir, "assets"), { recursive: true });
    await fs.writeFile(path.join(dir, "index.html"), "<main>ok</main>");
    await fs.writeFile(path.join(dir, "app.js"), "export default 1;");
    await fs.writeFile(path.join(dir, "assets", "bundle-aBc12345.js"), "console.log(1);");

    const server = http.createServer(createStaticHandler(dir));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No server address");
    const base = `http://127.0.0.1:${addr.port}`;

    // Non-hashed asset includes stale-while-revalidate=86400.
    const appRes = await fetch(`${base}/app.js`);
    expect(appRes.headers.get("cache-control")).toBe("public, max-age=3600, stale-while-revalidate=86400");

    // First request populates immutable stat cache.
    const statSpy = vi.spyOn(fs, "stat");
    const first = await fetch(`${base}/assets/bundle-aBc12345.js`);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const callsAfterFirst = statSpy.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    // Subsequent requests to the same immutable asset incur zero fs.stat calls.
    const second = await fetch(`${base}/assets/bundle-aBc12345.js`);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("console.log(1);");
    expect(statSpy.mock.calls.length).toBe(callsAfterFirst);
  });
});
