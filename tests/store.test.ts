import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createStore } from "../server/store.mjs";
import { openDatabase } from "../server/sqlite-db.mjs";

/** server/store.mjs — нетипизированный JS, повторяем его контракт локально. */
interface CharacterSummaryLike {
  id: string;
  name: string;
  className: string;
  ancestry: string;
  level: number;
  updatedAt: string;
  avatarUrl?: string;
}

interface CharacterStore {
  list(): Promise<CharacterSummaryLike[]>;
  get(id: string): Promise<Record<string, unknown>>;
  save(id: string, doc: object, options?: { expectedUpdatedAt: string | null }): Promise<CharacterSummaryLike & Record<string, unknown>>;
  remove(id: string): Promise<void>;
  saveAvatar(id: string, image: Buffer): Promise<void>;
  readAvatar(id: string): Promise<Buffer | null>;
  removeAvatar(id: string): Promise<void>;
  charactersDir: string;
  avatarsDir: string;
}

let dataDir: string;
let store: CharacterStore;

beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "dss-store-"));
  store = createStore(dataDir) as unknown as CharacterStore;
});

afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

function sampleDoc(name: string) {
  return {
    name,
    className: "Воин",
    ancestry: "Человек",
    level: 2,
  };
}

describe("createStore", () => {
  it("save возвращает документ с id и updatedAt, база лежит на месте без tmp-остатков", async () => {
    const saved = await store.save("hero-1", sampleDoc("Первый"));

    expect(saved.id).toBe("hero-1");
    expect(saved.name).toBe("Первый");
    expect(saved.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    const files = await fs.readdir(dataDir);
    expect(files).toContain("draw-steel.sqlite");
    expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("get возвращает сохранённый документ целиком", async () => {
    const doc = await store.get("hero-1");
    expect(doc.id).toBe("hero-1");
    expect(doc.className).toBe("Воин");
    expect(typeof doc.updatedAt).toBe("string");
  });

  it("get отсутствующего → ошибка со статусом 404", async () => {
    await expect(store.get("no-such-hero")).rejects.toMatchObject({ status: 404 });
  });

  it("list возвращает сводки; порядок — по updatedAt по убыванию", async () => {
    await store.save("hero-2", sampleDoc("Второй"));
    const list = await store.list();

    const byId = Object.fromEntries(list.map((c) => [c.id, c]));
    expect(byId["hero-1"].name).toBe("Первый");
    expect(byId["hero-2"].level).toBe(2);

    const timestamps = list.map((c) => c.updatedAt);
    const sorted = [...timestamps].sort((a, b) => (a < b ? 1 : -1));
    expect(timestamps).toEqual(sorted);
  });

  it("save обновляет updatedAt при повторной записи", async () => {
    const first = await store.save("hero-2", sampleDoc("Второй"));
    const second = await store.save("hero-2", sampleDoc("Второй-обновлённый"));
    expect(second.updatedAt >= first.updatedAt).toBe(true);
    expect(second.name).toBe("Второй-обновлённый");
    const doc = await store.get("hero-2");
    expect(doc.name).toBe("Второй-обновлённый");
  });

  it.each(["../evil", "a/b", "", "."])("некорректный id %j → статус 400", async (id) => {
    await expect(store.get(id)).rejects.toMatchObject({ status: 400 });
    await expect(store.save(id, sampleDoc("Злой"))).rejects.toMatchObject({ status: 400 });
    await expect(store.remove(id)).rejects.toMatchObject({ status: 400 });
  });

  it("id в документе, не совпадающий с id в пути → 400", async () => {
    await expect(
      store.save("hero-1", { ...sampleDoc("Двойник"), id: "hero-2" }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it.each([[1, 2, 3], "строка", null])("не-объект %j при save → 400", async (bad) => {
    await expect(store.save("bad-doc", bad as never)).rejects.toMatchObject({ status: 400 });
  });

  it("документ больше 2 МБ → 413, файл не создаётся", async () => {
    const huge = { name: "Огромный", blob: "x".repeat(2 * 1024 * 1024) };
    await expect(store.save("huge-hero", huge)).rejects.toMatchObject({ status: 413 });
    await expect(store.get("huge-hero")).rejects.toMatchObject({ status: 404 });
  });

  it("повреждённый JSON в документе не ломает list", async () => {
    const db = openDatabase(dataDir);
    db.prepare(
      "INSERT OR REPLACE INTO characters (id, name, class_name, ancestry, level, updated_at, avatar_url, document) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("broken", "Битый", "", "", 1, "2020-01-01T00:00:00Z", null, "{не json");
    const list = await store.list();
    expect(list.some((c) => c.id === "hero-1")).toBe(true);
    await expect(store.get("broken")).rejects.toMatchObject({ status: 500 });
    await store.remove("broken");
  });

  it("remove удаляет файл, повторное удаление не падает", async () => {
    await store.remove("hero-2");
    await expect(fs.access(path.join(store.charactersDir, "hero-2.json"))).rejects.toThrow();
    await expect(store.remove("hero-2")).resolves.toBeUndefined();
  });
  it("concurrent writes are ordered and never leave temporary files", async () => {
    const saves = Array.from({ length: 30 }, (_, index) =>
      store.save("concurrent", { name: `Revision ${index}`, payload: "x".repeat(10000) }),
    );
    await Promise.all(saves);
    expect((await store.get("concurrent")).name).toBe("Revision 29");
    expect((await fs.readdir(dataDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("CAS serializes across store instances and rejects a stale inventory replacement", async () => {
    const first = await store.save("cas-inventory",{ ...sampleDoc("До обмена"),inventory: [] },{ expectedUpdatedAt: null });
    const other = createStore(dataDir) as unknown as CharacterStore;
    const trading = other.save(first.id,{ ...first,inventory: [{ id: "gift",qty: 1 }] },{ expectedUpdatedAt: first.updatedAt });
    const stale = store.save(first.id,{ ...first,name: "Старый лист" },{ expectedUpdatedAt: first.updatedAt });
    const traded = await trading;
    await expect(stale).rejects.toMatchObject({ status: 409,server: traded });
    expect((await store.get(first.id)).inventory).toEqual([{ id: "gift",qty: 1 }]);
    await expect(store.save(first.id,first,{ expectedUpdatedAt: null })).rejects.toMatchObject({ status: 409 });
    expect(traded.updatedAt > first.updatedAt).toBe(true);
  });

  it("failed CAS and reads leave existing document bytes untouched", async () => {
    const bytes = '{"id":"legacy-cas", "name":"Старый герой", "updatedAt":"2020-01-01T00:00:00Z", "custom":[1,2]}';
    const db = openDatabase(dataDir);
    db.prepare(
      "INSERT OR REPLACE INTO characters (id, name, class_name, ancestry, level, updated_at, avatar_url, document) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("legacy-cas", "Старый герой", "", "", 1, "2020-01-01T00:00:00Z", null, bytes);
    await store.get("legacy-cas");
    await store.list();
    await expect(store.save("legacy-cas", sampleDoc("Заменить"), { expectedUpdatedAt: null })).rejects.toMatchObject({ status: 409 });
    const stored = db.prepare("SELECT document FROM characters WHERE id = ?").get("legacy-cas") as { document: string };
    expect(stored.document).toBe(bytes);
  });

  it("delete waits for already queued saves and does not resurrect a character", async () => {
    const save = store.save("removed-concurrently", sampleDoc("Temporary"));
    const remove = store.remove("removed-concurrently");
    await Promise.all([save, remove]);
    await expect(store.get("removed-concurrently")).rejects.toMatchObject({ status: 404 });
  });

  it("a failed mutation does not block the character queue", async () => {
    const bad = store.save("retry", null as never);
    const good = store.save("retry", sampleDoc("Recovered"));
    await expect(bad).rejects.toMatchObject({ status: 400 });
    await expect(good).resolves.toMatchObject({ name: "Recovered" });
  });

  it("legacy migration skips JSON values and documents whose identity differs from their filename", async () => {
    const migDir = await fs.mkdtemp(path.join(os.tmpdir(), "dss-store-mig-"));
    try {
      await fs.mkdir(path.join(migDir, "characters"), { recursive: true });
      await fs.writeFile(path.join(migDir, "characters", "hero-1.json"), JSON.stringify({ id: "hero-1", name: "Герой", updatedAt: "2024-01-01T00:00:00Z" }));
      await fs.writeFile(path.join(migDir, "characters", "scalar.json"), "42");
      await fs.writeFile(path.join(migDir, "characters", "mismatch.json"), JSON.stringify({ id: "hero-1" }));
      const migStore = createStore(migDir) as unknown as CharacterStore;
      const list = await migStore.list();
      expect(list.every((doc) => typeof doc.id === "string")).toBe(true);
      expect(list.filter((doc) => doc.id === "hero-1")).toHaveLength(1);
      expect(list).toHaveLength(1);
    } finally {
      await fs.rm(migDir, { recursive: true, force: true });
    }
  });

  it("get rejects corrupt documents instead of returning a different hero", async () => {
    const db = openDatabase(dataDir);
    db.prepare(
      "INSERT OR REPLACE INTO characters (id, name, class_name, ancestry, level, updated_at, avatar_url, document) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("scalar-get", "", "", "", 1, "", null, "42");
    await expect(store.get("scalar-get")).rejects.toMatchObject({ status: 500 });
    db.prepare(
      "INSERT OR REPLACE INTO characters (id, name, class_name, ancestry, level, updated_at, avatar_url, document) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("mismatch-get", "Чужой", "", "", 1, "", null, JSON.stringify({ id: "hero-1", name: "Чужой" }));
    await expect(store.get("mismatch-get")).rejects.toMatchObject({ status: 500 });
    await store.remove("scalar-get");
    await store.remove("mismatch-get");
  });

  it("lists a larger team directory without dropping summaries", async () => {
    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        store.save(`team-${String(index).padStart(2, "0")}`, sampleDoc(`Герой ${index}`)),
      ),
    );
    const list = await store.list();
    const team = list.filter((doc) => doc.id.startsWith("team-"));
    expect(team).toHaveLength(40);
    expect(new Set(team.map((doc) => doc.id)).size).toBe(40);
  });

  it("stores a WebP portrait beside the hero and includes it in the summary", async () => {
    const image = webpBuffer("portrait-data");
    await store.save("portrait-hero", { ...sampleDoc("С портретом"), avatar: { url: "/api/characters/portrait-hero/avatar?v=1" } });
    await store.saveAvatar("portrait-hero", image);

    const saved = await store.readAvatar("portrait-hero");
    expect(saved?.equals(image)).toBe(true);

    const summary = (await store.list()).find((doc) => doc.id === "portrait-hero");
    expect(summary?.avatarUrl).toBe("/api/characters/portrait-hero/avatar?v=1");

    await store.removeAvatar("portrait-hero");
    expect(await store.readAvatar("portrait-hero")).toBeNull();
  });

  it("rejects non-WebP and oversized portrait files without leftovers", async () => {
    await store.save("bad-avatar", sampleDoc("Портрет"));
    await expect(store.saveAvatar("bad-avatar", Buffer.from("PNG"))).rejects.toMatchObject({ status: 415 });
    await expect(
      store.saveAvatar("bad-avatar", Buffer.concat([webpBuffer("x"), Buffer.alloc(512 * 1024)])),
    ).rejects.toMatchObject({ status: 413 });

    const files = await fs.readdir(store.avatarsDir).catch(() => []);
    expect(files).toEqual([]);
  });

  it("removing a hero also removes the portrait file", async () => {
    await store.save("avatar-owner", sampleDoc("Владелец"));
    await store.saveAvatar("avatar-owner", webpBuffer("avatar"));
    await store.remove("avatar-owner");
    expect(await store.readAvatar("avatar-owner")).toBeNull();
  });

});

function webpBuffer(payload: string): Buffer {
  return Buffer.concat([
    Buffer.from("RIFF\x00\x00\x00\x00WEBP", "binary"),
    Buffer.from(payload, "utf8"),
  ]);
}
