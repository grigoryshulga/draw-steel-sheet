import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  compactCharacterForStorage,
  createCharacter,
  normalizeCharacter,
} from "../src/lib/defaults";
import {
  createOfflineStore,
  OFFLINE_IDB_NAME,
  OFFLINE_IDB_STORES,
  type CharacterRecovery,
  type StorageLike,
} from "../src/lib/persistence/offline-store";
import { createOfflineRepository } from "../src/lib/persistence/offline-repository";
import {
  CharacterConflictError,
  CharacterStorageError,
  type CharacterRepository,
} from "../src/lib/persistence/repository";
import { ABILITY_COMPENDIUM } from "../src/data/compendium";
import type { Character, CompendiumAbility } from "../src/types";

function createMemoryStorage(): StorageLike & { keys(): string[] } {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
    removeItem: (key: string) => {
      entries.delete(key);
    },
    keys: () => [...entries.keys()],
  };
}

/** Minimal spec-compatible in-memory IndexedDB fake for unit testing offline-store. */
function createFakeIndexedDB({ failOpen = false }: { failOpen?: boolean } = {}) {
  const databases = new Map<
    string,
    {
      stores: Map<
        string,
        {
          keyPath: string;
          indexes: Map<string, string>;
          records: Map<string, Record<string, unknown>>;
        }
      >;
    }
  >();

  function makeRequest<T>(executor: () => T): IDBRequest<T> {
    const req: Partial<IDBRequest<T>> = {
      result: undefined as unknown as T,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        (req as { result: T }).result = executor();
        req.onsuccess?.(new Event("success") as never);
      } catch (err) {
        (req as { error: DOMException }).error =
          err instanceof DOMException ? err : new DOMException(String(err));
        req.onerror?.(new Event("error") as never);
      }
    });
    return req as IDBRequest<T>;
  }

  const factory: Partial<IDBFactory> = {
    open(name: string) {
      const openReq: Partial<IDBOpenDBRequest> = {
        result: undefined as unknown as IDBDatabase,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        if (failOpen) {
          (openReq as { error: DOMException }).error = new DOMException(
            "IndexedDB blocked",
            "SecurityError",
          );
          openReq.onerror?.(new Event("error") as never);
          return;
        }
        let dbState = databases.get(name);
        const isNew = !dbState;
        if (!dbState) {
          dbState = { stores: new Map() };
          databases.set(name, dbState);
        }
        const currentDbState = dbState;
        const db: Partial<IDBDatabase> = {
          name,
          get objectStoreNames() {
            const names = [...currentDbState.stores.keys()];
            return {
              contains: (storeName: string) => names.includes(storeName),
              length: names.length,
              item: (i: number) => names[i] ?? null,
              [Symbol.iterator]: () => names[Symbol.iterator](),
            } as unknown as DOMStringList;
          },
          createObjectStore(storeName: string, options?: IDBObjectStoreParameters) {
            const storeData = {
              keyPath: String(options?.keyPath ?? "key"),
              indexes: new Map<string, string>(),
              records: new Map<string, Record<string, unknown>>(),
            };
            currentDbState.stores.set(storeName, storeData);
            return {
              createIndex(indexName: string, keyPath: string) {
                storeData.indexes.set(indexName, keyPath);
                return {} as IDBIndex;
              },
            } as unknown as IDBObjectStore;
          },
          transaction(storeNames: string | Iterable<string>) {
            const names =
              typeof storeNames === "string" ? [storeNames] : [...storeNames];
            const tx: Partial<IDBTransaction> = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore(storeName: string) {
                if (!names.includes(storeName)) {
                  throw new DOMException(`Store ${storeName} not in transaction`);
                }
                const storeData = currentDbState.stores.get(storeName)!;
                return {
                  put(value: Record<string, unknown>) {
                    const cloned = structuredClone(value);
                    storeData.records.set(
                      String(cloned[storeData.keyPath]),
                      cloned,
                    );
                    return makeRequest(() => cloned[storeData.keyPath]);
                  },
                  delete(key: IDBValidKey) {
                    storeData.records.delete(String(key));
                    return makeRequest(() => undefined);
                  },
                  index(indexName: string) {
                    const idxPath = storeData.indexes.get(indexName)!;
                    return {
                      getAll(query?: IDBValidKey) {
                        return makeRequest(() =>
                          [...storeData.records.values()]
                            .filter((rec) =>
                              query === undefined ? true : rec[idxPath] === query,
                            )
                            .map((rec) => structuredClone(rec)),
                        );
                      },
                    } as unknown as IDBIndex;
                  },
                } as unknown as IDBObjectStore;
              },
            };
            queueMicrotask(() => {
              tx.oncomplete?.(new Event("complete") as never);
            });
            return tx as IDBTransaction;
          },
          close: vi.fn(),
        };
        (openReq as { result: IDBDatabase }).result = db as IDBDatabase;
        if (isNew) {
          openReq.onupgradeneeded?.(new Event("upgradeneeded") as never);
        }
        openReq.onsuccess?.(new Event("success") as never);
      });
      return openReq as IDBOpenDBRequest;
    },
  };

  return {
    indexedDB: factory as IDBFactory,
    databases,
  };
}

function createFakeRemote(initial?: Character) {
  let server: Character | null = initial ?? createCharacter({ name: "Герой" });
  server.updatedAt = "2026-11-07T00:00:00.000Z";
  let revision = 0;
  const remote: CharacterRepository = {
    listCharacters: vi.fn(async () =>
      server
        ? [
            {
              id: server.id,
              name: server.name,
              className: server.className,
              ancestry: server.ancestry,
              level: server.level,
              updatedAt: server.updatedAt,
            },
          ]
        : [],
    ),
    loadCharacter: vi.fn(async () => {
      if (!server) throw new CharacterStorageError("Не найден", 404);
      return structuredClone(server);
    }),
    saveCharacter: vi.fn(async (document, options) => {
      if (options?.expectedUpdatedAt !== (server?.updatedAt ?? null)) {
        throw new CharacterConflictError(
          document,
          structuredClone(server),
          options?.expectedUpdatedAt ?? null,
        );
      }
      server = {
        ...structuredClone(document),
        updatedAt: `2026-11-07T00:00:00.${String(++revision).padStart(3, "0")}Z`,
      };
      return structuredClone(server);
    }),
    deleteCharacter: vi.fn(async () => {
      server = null;
    }),
    uploadAvatar: vi.fn(),
    deleteAvatar: vi.fn(),
  };
  return {
    remote,
    get server() {
      return server;
    },
    set server(doc: Character | null) {
      server = doc;
    },
  };
}

describe("offline-store in-memory cache and recovery pruning", () => {
  it("serves recoveries from memory cache without re-scanning storage on every keystroke", async () => {
    const disk = createMemoryStorage();
    const keySpy = vi.spyOn(disk, "key");
    const getItemSpy = vi.spyOn(disk, "getItem");
    const cloud = createFakeRemote();
    const store = createOfflineStore("user-1", disk);
    const repo = createOfflineRepository({
      remote: cloud.remote,
      scope: "user-1",
      store,
      online: () => false,
    });

    const base = createCharacter({ name: "Начало" });
    repo.stageCharacter({ ...base, name: "Ввод 0" });
    keySpy.mockClear();
    getItemSpy.mockClear();

    for (let i = 1; i <= 20; i++) {
      repo.stageCharacter({ ...base, name: `Ввод ${i}` });
    }

    expect(keySpy).not.toHaveBeenCalled();
    expect(getItemSpy).not.toHaveBeenCalled();
    store.dispose?.();
  });

  it("removes non-conflict recoveries on save and removes all recoveries on deleteCharacter", async () => {
    const disk = createMemoryStorage();
    const cloud = createFakeRemote();
    const store = createOfflineStore("user-1", disk);
    const repo = createOfflineRepository({
      remote: cloud.remote,
      scope: "user-1",
      store,
    });

    const doc = await repo.loadCharacter(cloud.server!.id);
    await repo.saveCharacter({ ...doc, name: "Сохранён" });

    expect(
      disk.keys().filter((k) => k.includes(":recovery:")),
    ).toHaveLength(0);
    expect(repo.getState().recoveries).toHaveLength(0);

    // Stage an unsaved edit, then delete the character — recovery must be purged.
    repo.stageCharacter({ ...doc, name: "Черновик перед удалением" });
    expect(
      disk.keys().filter((k) => k.includes(":recovery:")),
    ).toHaveLength(1);

    await repo.deleteCharacter(doc.id);
    expect(
      disk.keys().filter((k) => k.includes(":recovery:")),
    ).toHaveLength(0);
    expect(repo.getState().recoveries).toHaveLength(0);
    expect(repo.getState().pendingCount).toBe(0);
    store.dispose?.();
  });

  it("strips base from resolved conflicts and caps resolved conflict history at 5", async () => {
    const disk = createMemoryStorage();
    const cloud = createFakeRemote();
    const repo = createOfflineRepository({
      remote: cloud.remote,
      scope: "user-1",
      store: createOfflineStore("user-1", disk),
    });

    let current = await repo.loadCharacter(cloud.server!.id);
    for (let i = 1; i <= 7; i++) {
      cloud.server = {
        ...cloud.server!,
        name: `Сервер ${i}`,
        updatedAt: `2026-11-07T00:0${i}:00.000Z`,
      };
      await expect(
        repo.saveCharacter({ ...current, name: `Местная ${i}` }),
      ).rejects.toBeInstanceOf(CharacterConflictError);

      const [conflict] = repo.getState().conflicts;
      current = (await repo.resolveConflict(conflict.id, "use-server"))!;
    }

    const resolved = repo.getState().recoveries;
    expect(resolved).toHaveLength(5);
    expect(resolved.every((r) => r.state === "resolved")).toBe(true);
    expect(resolved.every((r) => r.base === null)).toBe(true);
    expect(resolved.map((r) => r.document.name)).toEqual([
      "Местная 3",
      "Местная 4",
      "Местная 5",
      "Местная 6",
      "Местная 7",
    ]);
    expect(
      disk.keys().filter((k) => k.includes(":recovery:")),
    ).toHaveLength(5);
  });
});

describe("IndexedDB unified offline store and localStorage migration", () => {
  it("migrates legacy localStorage keys into draw-steel-offline-v1, drops resolved bloat, and cleans localStorage", async () => {
    const { indexedDB, databases } = createFakeIndexedDB();
    const legacyDisk = createMemoryStorage();
    const hero = createCharacter({ name: "Мигрированный" });
    const pendingRec: CharacterRecovery = {
      id: "rec-pending",
      versionId: "v1",
      document: hero,
      base: null,
      expectedUpdatedAt: hero.updatedAt,
      editedAt: "2026-11-07T01:00:00.000Z",
      state: "pending",
    };
    const resolvedBloat: CharacterRecovery = {
      id: "rec-bloat",
      versionId: "v2",
      document: hero,
      base: hero,
      expectedUpdatedAt: hero.updatedAt,
      editedAt: "2026-11-07T00:00:00.000Z",
      state: "resolved",
    };

    // Seed legacy localStorage for user-a and another account user-b
    const legacyStoreA = createOfflineStore("user-a", legacyDisk, {
      indexedDB: null,
    });
    legacyStoreA.putSnapshot(hero);
    legacyStoreA.putSummaries([
      {
        id: hero.id,
        name: hero.name,
        className: hero.className,
        ancestry: hero.ancestry,
        level: hero.level,
        updatedAt: hero.updatedAt,
      },
    ]);
    legacyStoreA.putRecovery(pendingRec);
    legacyStoreA.putRecovery(resolvedBloat);
    legacyStoreA.dispose?.();

    const legacyStoreB = createOfflineStore("user-b", legacyDisk, {
      indexedDB: null,
    });
    legacyStoreB.putSnapshot(createCharacter({ name: "Чужой" }));
    legacyStoreB.dispose?.();

    const idbStore = createOfflineStore("user-a", legacyDisk, { indexedDB });
    await idbStore.ready;

    // Verify DB schema
    const dbState = databases.get(OFFLINE_IDB_NAME);
    expect(dbState).toBeDefined();
    expect([...dbState!.stores.keys()].sort()).toEqual(
      [...OFFLINE_IDB_STORES].sort(),
    );

    // Verify migrated data in memory
    expect(idbStore.snapshots()).toHaveLength(1);
    expect(idbStore.snapshots()[0].name).toBe("Мигрированный");
    expect(idbStore.summaries()).toHaveLength(1);
    expect(idbStore.recoveries()).toHaveLength(1);
    expect(idbStore.recoveries()[0].id).toBe("rec-pending");

    // Verify user-a legacy keys were cleaned from localStorage, while user-b remains untouched
    expect(
      legacyDisk.keys().filter((k) => k.includes(":user-a:")),
    ).toHaveLength(0);
    expect(
      legacyDisk.keys().filter((k) => k.includes(":user-b:")),
    ).toHaveLength(1);
    idbStore.dispose?.();

    // Reopen a fresh store against the same IndexedDB (empty localStorage)
    const reopened = createOfflineStore("user-a", createMemoryStorage(), {
      indexedDB,
    });
    await reopened.ready;
    expect(reopened.snapshots()[0].name).toBe("Мигрированный");
    expect(reopened.summaries()).toHaveLength(1);
    expect(reopened.recoveries()[0].id).toBe("rec-pending");
    reopened.dispose?.();
  });

  it("falls back gracefully to localStorage when IndexedDB open fails", async () => {
    const { indexedDB } = createFakeIndexedDB({ failOpen: true });
    const disk = createMemoryStorage();
    const store = createOfflineStore("user-a", disk, { indexedDB });
    const hero = createCharacter({ name: "Запасной" });

    // Synchronous write before IDB open rejects
    store.putSnapshot(hero);
    await store.ready;

    expect(store.snapshots()).toHaveLength(1);
    expect(disk.keys().some((k) => k.includes("snapshot:"))).toBe(true);
    store.dispose?.();
  });
});

describe("compactCharacterForStorage v2", () => {
  it("strips catalog-derived ability fields, default conditions, and redundant ancestryTraits without mutating input", () => {
    const base = createCharacter({ name: "Аларик", className: "Неистовый" });
    const sampleCompendium: CompendiumAbility[] = ABILITY_COMPENDIUM.slice(0, 8);
    const rich: Character = {
      ...base,
      abilities: sampleCompendium.map((ab, idx) => ({
        ...ab,
        originalId: ab.originalId ?? `orig-${idx}`,
        originalName: ab.originalName ?? `Original Ability ${idx}`,
        originalDescription:
          ab.originalDescription ??
          "Long English compendium text that is lazily resolved by abilityOriginal.ts from the catalog.".repeat(
            4,
          ),
        originalCoverage: { status: "complete" },
        legacyId: `legacy-${idx}`,
      })),
      conditions: {
        ...base.conditions,
        bleeding: { active: true, ends: "save" },
        prone: { active: false, ends: "end-turn" },
      },
      automation: {
        enabled: true,
        adjustments: { stamina: 3 },
        ancestryTraits: ["Каменная кожа", "Тёмное зрение"],
        ancestryTraitIds: ["ancestry.dwarf.stone-skin", "ancestry.dwarf.darkvision"],
      },
    };

    const beforeJson = JSON.stringify(rich);
    const compacted = compactCharacterForStorage(rich);
    const afterJson = JSON.stringify(compacted);

    // Input must never be mutated
    expect(JSON.stringify(rich)).toBe(beforeJson);

    // Schema compatibility
    expect(compacted.schemaVersion).toBe(1);

    // Abilities stripped of OriginalFields + CompendiumAbility fields
    for (const ability of compacted.abilities ?? []) {
      expect(ability).not.toHaveProperty("originalDescription");
      expect(ability).not.toHaveProperty("originalId");
      expect(ability).not.toHaveProperty("originalName");
      expect(ability).not.toHaveProperty("originalCoverage");
      expect(ability).not.toHaveProperty("legacyId");
      expect(ability).not.toHaveProperty("className");
      expect(ability).not.toHaveProperty("level");
      expect(ability).not.toHaveProperty("sourceKind");
      expect(ability.name).toBeTruthy();
    }

    // Sparse conditions: only active or non-default-ends kept
    expect(compacted.conditions).toEqual({
      bleeding: { active: true, ends: "save" },
      prone: { active: false, ends: "end-turn" },
    });

    // Redundant automation.ancestryTraits stripped when ancestryTraitIds populated
    expect(compacted.automation).not.toHaveProperty("ancestryTraits");
    expect(compacted.automation?.ancestryTraitIds).toEqual([
      "ancestry.dwarf.stone-skin",
      "ancestry.dwarf.darkvision",
    ]);

    // Significant size reduction
    expect(afterJson.length).toBeLessThan(beforeJson.length * 0.7);

    // Round-trip through normalizeCharacter seamlessly re-hydrates everything
    const hydrated = normalizeCharacter(JSON.parse(afterJson));
    expect(hydrated.conditions.bleeding).toEqual({ active: true, ends: "save" });
    expect(hydrated.conditions.prone).toEqual({ active: false, ends: "end-turn" });
    expect(hydrated.conditions.dazed).toEqual({ active: false, ends: "save" });
    expect(hydrated.conditions.frightened).toEqual({ active: false, ends: "save" });
    expect(hydrated.automation?.ancestryTraitIds).toEqual([
      "ancestry.dwarf.stone-skin",
      "ancestry.dwarf.darkvision",
    ]);
    expect(hydrated.automation?.ancestryTraits).toEqual([]);
    expect(hydrated.abilities).toHaveLength(rich.abilities.length);
  });

  it("keeps automation.ancestryTraits when ancestryTraitIds is absent or empty", () => {
    const hero: Character = {
      ...createCharacter({ name: "Старый лист" }),
      automation: {
        enabled: true,
        adjustments: {},
        ancestryTraits: ["Старая черта"],
      },
    };
    const compacted = compactCharacterForStorage(hero);
    expect(compacted.automation?.ancestryTraits).toEqual(["Старая черта"]);
  });
});

describe("service worker caching strategy (public/offline-worker.js)", () => {
  function loadWorker() {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const storeMap = new Map<string, Map<string, Response>>();
    const addSpy = vi.fn(async (cacheName: string, url: string) => {
      const store = storeMap.get(cacheName) ?? new Map();
      storeMap.set(cacheName, store);
      store.set(url, new Response(`fetched:${url}`, { status: 200 }));
    });
    const deleteCacheSpy = vi.fn(async (name: string) => storeMap.delete(name));
    const claimSpy = vi.fn(async () => undefined);
    const skipWaitingSpy = vi.fn(async () => undefined);
    const fetchSpy = vi.fn(
      async (req: Request | string) =>
        new Response(`network:${typeof req === "string" ? req : req.url}`, {
          status: 200,
        }),
    );

    const makeCacheHandle = (cacheName: string) => ({
      match: async (req: Request | string) => {
        const key = typeof req === "string" ? req : req.url;
        return storeMap.get(cacheName)?.get(key);
      },
      add: (url: string) => addSpy(cacheName, url),
      put: async (req: Request | string, res: Response) => {
        const key = typeof req === "string" ? req : req.url;
        const store = storeMap.get(cacheName) ?? new Map();
        storeMap.set(cacheName, store);
        store.set(key, res);
      },
    });

    const caches = {
      open: async (name: string) => {
        if (!storeMap.has(name)) storeMap.set(name, new Map());
        return makeCacheHandle(name);
      },
      keys: async () => [...storeMap.keys()],
      delete: deleteCacheSpy,
      match: async (req: Request | string) => {
        const key = typeof req === "string" ? req : req.url;
        for (const store of storeMap.values()) {
          if (store.has(key)) return store.get(key);
        }
        return undefined;
      },
    };

    const selfObj = {
      location: new URL("https://sheet.example.test/"),
      clients: { claim: claimSpy },
      skipWaiting: skipWaitingSpy,
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };

    const source = readFileSync(
      resolve(process.cwd(), "public/offline-worker.js"),
      "utf8",
    );
    vm.runInNewContext(source, {
      self: selfObj,
      caches,
      fetch: fetchSpy,
      URL,
      Request,
      Response,
    });

    return {
      listeners,
      storeMap,
      addSpy,
      deleteCacheSpy,
      claimSpy,
      fetchSpy,
    };
  }

  it("cleans up old cache versions on activate and skips already-cached URLs in CACHE_ASSETS", async () => {
    const sw = loadWorker();
    sw.storeMap.set("draw-steel-app-v1", new Map());
    sw.storeMap.set("draw-steel-app-v2", new Map());
    sw.storeMap.set("draw-steel-app-v3", new Map());
    sw.storeMap.set(
      "draw-steel-app-v4",
      new Map([
        [
          "https://sheet.example.test/assets/index-Ab12Cd34.js",
          new Response("cached-js"),
        ],
      ]),
    );

    const activateWaits: Promise<unknown>[] = [];
    for (const fn of sw.listeners.get("activate") ?? []) {
      fn({ waitUntil: (p: Promise<unknown>) => activateWaits.push(p) });
    }
    await Promise.all(activateWaits);
    expect(sw.deleteCacheSpy).toHaveBeenCalledWith("draw-steel-app-v1");
    expect(sw.deleteCacheSpy).toHaveBeenCalledWith("draw-steel-app-v2");
    expect(sw.deleteCacheSpy).toHaveBeenCalledWith("draw-steel-app-v3");
    expect(sw.deleteCacheSpy).not.toHaveBeenCalledWith("draw-steel-app-v4");
    expect(sw.claimSpy).toHaveBeenCalledTimes(1);

    const msgWaits: Promise<unknown>[] = [];
    for (const fn of sw.listeners.get("message") ?? []) {
      fn({
        data: {
          type: "CACHE_ASSETS",
          urls: [
            "https://sheet.example.test/assets/index-Ab12Cd34.js",
            "https://sheet.example.test/assets/chunk-Xy98Za76.js",
            "https://sheet.example.test/api/characters",
          ],
        },
        waitUntil: (p: Promise<unknown>) => msgWaits.push(p),
      });
    }
    await Promise.all(msgWaits);
    expect(sw.addSpy).toHaveBeenCalledTimes(1);
    expect(sw.addSpy).toHaveBeenCalledWith(
      "draw-steel-app-v4",
      "https://sheet.example.test/assets/chunk-Xy98Za76.js",
    );
  });

  it("uses Cache-First for hashed /assets/*-[hash].* (hit & miss) and SWR for unhashed assets without async waitUntil", async () => {
    const sw = loadWorker();
    const hashedHitUrl = "https://sheet.example.test/assets/index-Ab12Cd34.js";
    const hashedMissUrl = "https://sheet.example.test/assets/0101-BSVB8GNU.json";
    const jsonUrl = "https://sheet.example.test/data/library.json";
    sw.storeMap.set(
      "draw-steel-app-v4",
      new Map([
        [hashedHitUrl, new Response("cached-hashed")],
        [jsonUrl, new Response("stale-json")],
      ]),
    );

    function dispatchStrictFetch(request: Request) {
      let responsePromise: Promise<Response> | undefined;
      const waits: Promise<unknown>[] = [];
      let dispatching = true;
      for (const fn of sw.listeners.get("fetch") ?? []) {
        fn({
          request,
          respondWith: (p: Promise<Response>) => {
            if (!dispatching) throw new Error("InvalidStateError: async respondWith");
            responsePromise = p;
          },
          waitUntil: (p: Promise<unknown>) => {
            if (!dispatching) throw new Error("InvalidStateError: async waitUntil");
            waits.push(p);
          },
        });
      }
      dispatching = false;
      return { responsePromise, waits };
    }

    // 1. Hashed asset cache HIT -> Cache-First (no network fetch!)
    const hit = dispatchStrictFetch(new Request(hashedHitUrl, { method: "GET" }));
    expect(await (await hit.responsePromise)!.text()).toBe("cached-hashed");
    expect(sw.fetchSpy).not.toHaveBeenCalled();

    // 2. Hashed asset cache MISS -> fetches from network, caches it, and never calls waitUntil asynchronously
    const miss = dispatchStrictFetch(new Request(hashedMissUrl, { method: "GET" }));
    expect(await (await miss.responsePromise)!.text()).toBe(`network:${hashedMissUrl}`);
    await Promise.all(miss.waits);
    expect(sw.fetchSpy).toHaveBeenCalledTimes(1);
    expect(
      await sw.storeMap.get("draw-steel-app-v4")!.get(hashedMissUrl)!.text(),
    ).toBe(`network:${hashedMissUrl}`);

    // 3. Unhashed .json -> Stale-While-Revalidate (returns stale immediately AND refreshes cache in background)
    const swr = dispatchStrictFetch(new Request(jsonUrl, { method: "GET" }));
    expect(await (await swr.responsePromise)!.text()).toBe("stale-json");
    await Promise.all(swr.waits);
    expect(sw.fetchSpy).toHaveBeenCalledTimes(2);
    const updatedCached = sw.storeMap.get("draw-steel-app-v4")!.get(jsonUrl)!;
    expect(await updatedCached.text()).toBe(`network:${jsonUrl}`);
  });
});
