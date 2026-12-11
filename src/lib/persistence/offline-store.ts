import type { Character, CharacterSummary } from "../../types";

export interface CharacterRecovery {
  id: string;
  versionId: string;
  parent?: { id: string; versionId: string };
  document: Character;
  /** The actual acknowledged document, never the editor's updatedAt. */
  base: Character | null;
  expectedUpdatedAt: string | null;
  editedAt: string;
  state: "pending" | "resolved";
  conflict?: { server: Character | null; detectedAt: string };
  resolution?: "keep-local" | "use-server";
}

export interface CharacterOfflineStore {
  snapshots(): Character[];
  putSnapshot(document: Character): void;
  removeSnapshot(id: string): void;
  summaries(): CharacterSummary[];
  putSummaries(summaries: CharacterSummary[]): void;
  recoveries(): CharacterRecovery[];
  putRecovery(recovery: CharacterRecovery): void;
  removeRecovery(id: string): void;
  /** Reads a single recovery bypassing any in-memory cache (used to avoid cross-tab races when pruning parents). */
  readRecoveryFresh?(id: string): CharacterRecovery | undefined;
  /** Resolves once async IndexedDB hydration & localStorage migration complete. */
  ready?: Promise<void>;
  /** Releases storage listeners / IndexedDB handle when a store is torn down. */
  dispose?: () => void;
}

export type StorageLike = Pick<
  Storage,
  "length" | "key" | "getItem" | "setItem" | "removeItem"
>;

export interface OfflineStoreOptions {
  /** Override IndexedDB factory (primarily for tests); pass `null` to disable IDB. */
  indexedDB?: IDBFactory | null;
}

export const OFFLINE_IDB_NAME = "draw-steel-offline-v1";
export const OFFLINE_IDB_STORES = ["index", "snapshots", "recoveries"] as const;
type OfflineIdbStoreName = (typeof OFFLINE_IDB_STORES)[number];

interface IdbEnvelope<T> {
  key: string;
  scope: string;
  value: T;
}

function createStorageBackedStore(
  scope: string,
  storage: StorageLike | (() => StorageLike),
): CharacterOfflineStore {
  const prefix = `draw-steel:own-characters:v1:${encodeURIComponent(scope)}:`;
  const backend = () => (typeof storage === "function" ? storage() : storage);
  const key = (kind: string, id: string) =>
    `${prefix}${kind}:${encodeURIComponent(id)}`;

  let recoveryCache: Map<string, CharacterRecovery> | null = null;
  let snapshotCache: Map<string, Character> | null = null;
  let summariesCache: CharacterSummary[] | undefined;

  function invalidateCache() {
    recoveryCache = null;
    snapshotCache = null;
    summariesCache = undefined;
  }

  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(prefix)) {
      invalidateCache();
    }
  };
  const hasWindowStorageEvents =
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function";
  if (hasWindowStorageEvents) {
    window.addEventListener("storage", onStorage);
  }

  function write(kind: string, id: string, value: unknown) {
    backend().setItem(
      key(kind, id),
      JSON.stringify({ version: 1, scope, value }),
    );
  }

  function read<T>(entry: string): T | undefined {
    const raw = backend().getItem(entry);
    if (raw === null) return undefined;
    const envelope = JSON.parse(raw);
    if (envelope.version !== 1 || envelope.scope !== scope) {
      throw new Error("Локальная копия повреждена");
    }
    return envelope.value as T;
  }

  function list<T>(kind: string): T[] {
    const entries: string[] = [];
    const source = backend();
    const kindPrefix = `${prefix}${kind}:`;
    for (let index = 0; index < source.length; index++) {
      const entry = source.key(index);
      if (entry?.startsWith(kindPrefix)) entries.push(entry);
    }
    return entries.flatMap((entry) => {
      const value = read<T>(entry);
      return value === undefined ? [] : [value];
    });
  }

  return {
    snapshots() {
      if (snapshotCache === null) {
        snapshotCache = new Map(
          list<Character>("snapshot").map((doc) => [doc.id, doc]),
        );
      }
      return [...snapshotCache.values()];
    },
    putSnapshot(doc) {
      write("snapshot", doc.id, doc);
      if (snapshotCache !== null) snapshotCache.set(doc.id, doc);
    },
    removeSnapshot(id) {
      backend().removeItem(key("snapshot", id));
      snapshotCache?.delete(id);
    },
    summaries() {
      if (summariesCache === undefined) {
        summariesCache = read<CharacterSummary[]>(key("index", "all")) ?? [];
      }
      return summariesCache;
    },
    putSummaries(summaries) {
      write("index", "all", summaries);
      summariesCache = summaries;
    },
    recoveries() {
      if (recoveryCache === null) {
        recoveryCache = new Map(
          list<CharacterRecovery>("recovery").map((record) => [
            record.id,
            record,
          ]),
        );
      }
      return [...recoveryCache.values()];
    },
    putRecovery(recovery) {
      write("recovery", recovery.id, recovery);
      if (recoveryCache !== null) recoveryCache.set(recovery.id, recovery);
    },
    removeRecovery(id) {
      backend().removeItem(key("recovery", id));
      recoveryCache?.delete(id);
    },
    readRecoveryFresh(id) {
      const value = read<CharacterRecovery>(key("recovery", id));
      if (recoveryCache !== null) {
        if (value) recoveryCache.set(id, value);
        else recoveryCache.delete(id);
      }
      return value;
    },
    dispose() {
      if (hasWindowStorageEvents) {
        window.removeEventListener("storage", onStorage);
      }
    },
  };
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function openOfflineDatabase(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = idb.open(OFFLINE_IDB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const storeName of OFFLINE_IDB_STORES) {
        if (!db.objectStoreNames.contains(storeName)) {
          const objectStore = db.createObjectStore(storeName, {
            keyPath: "key",
          });
          objectStore.createIndex("scope", "scope", { unique: false });
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB open failed"));
  });
}

function createIndexedDbBackedStore(
  scope: string,
  idb: IDBFactory,
  legacyStorage: StorageLike | (() => StorageLike),
): CharacterOfflineStore {
  const scopeKey = (id: string) =>
    `${encodeURIComponent(scope)}:${encodeURIComponent(id)}`;
  const legacyPrefix = `draw-steel:own-characters:v1:${encodeURIComponent(scope)}:`;

  const snapshotsMap = new Map<string, Character>();
  const recoveriesMap = new Map<string, CharacterRecovery>();
  let summariesValue: CharacterSummary[] = [];

  const touchedSnapshots = new Set<string>();
  const touchedRecoveries = new Set<string>();
  let touchedSummaries = false;

  let db: IDBDatabase | null = null;
  let idbFailed = false;
  let disposed = false;
  let fallbackStore: CharacterOfflineStore | null = null;

  type PendingOp =
    | { type: "put"; store: OfflineIdbStoreName; record: IdbEnvelope<unknown> }
    | { type: "delete"; store: OfflineIdbStoreName; key: string };
  const pendingOps: PendingOp[] = [];

  function getFallback(): CharacterOfflineStore {
    if (!fallbackStore) {
      fallbackStore = createStorageBackedStore(scope, legacyStorage);
    }
    return fallbackStore;
  }

  function safeLegacyStorage(): StorageLike | null {
    try {
      const resolved =
        typeof legacyStorage === "function" ? legacyStorage() : legacyStorage;
      return resolved ?? null;
    } catch {
      return null;
    }
  }

  function applyOp(database: IDBDatabase, op: PendingOp): Promise<void> {
    const tx = database.transaction(op.store, "readwrite");
    const store = tx.objectStore(op.store);
    if (op.type === "put") {
      store.put(op.record);
    } else {
      store.delete(op.key);
    }
    return idbTransactionDone(tx);
  }

  function enqueueOp(op: PendingOp) {
    if (disposed) return;
    if (db) {
      void applyOp(db, op).catch(() => {
        // Keep in-memory state intact; IDB failures do not crash the editor.
      });
      return;
    }
    pendingOps.push(op);
  }

  async function migrateFromLegacyStorage(database: IDBDatabase): Promise<void> {
    const source = safeLegacyStorage();
    if (!source) return;

    const matchingKeys: string[] = [];
    for (let index = 0; index < source.length; index++) {
      const entry = source.key(index);
      if (entry?.startsWith(legacyPrefix)) matchingKeys.push(entry);
    }
    if (matchingKeys.length === 0) return;

    const toPut: Array<{
      store: OfflineIdbStoreName;
      record: IdbEnvelope<unknown>;
    }> = [];
    const migratedKeys: string[] = [];

    for (const entry of matchingKeys) {
      try {
        const raw = source.getItem(entry);
        if (raw === null) continue;
        const envelope = JSON.parse(raw);
        if (envelope?.version !== 1 || envelope?.scope !== scope) continue;
        const rest = entry.slice(legacyPrefix.length);
        if (rest.startsWith("snapshot:")) {
          const doc = envelope.value as Character;
          if (doc?.id && !touchedSnapshots.has(doc.id) && !snapshotsMap.has(doc.id)) {
            snapshotsMap.set(doc.id, doc);
            toPut.push({
              store: "snapshots",
              record: { key: scopeKey(doc.id), scope, value: doc },
            });
          }
          migratedKeys.push(entry);
        } else if (rest.startsWith("recovery:")) {
          const rec = envelope.value as CharacterRecovery;
          // Drop resolved non-conflict recovery bloat during migration.
          const isResolvedBloat = rec?.state === "resolved" && !rec?.conflict;
          if (
            rec?.id &&
            !isResolvedBloat &&
            !touchedRecoveries.has(rec.id) &&
            !recoveriesMap.has(rec.id)
          ) {
            recoveriesMap.set(rec.id, rec);
            toPut.push({
              store: "recoveries",
              record: { key: scopeKey(rec.id), scope, value: rec },
            });
          }
          migratedKeys.push(entry);
        } else if (rest === "index:all") {
          const items = envelope.value as CharacterSummary[];
          if (
            Array.isArray(items) &&
            !touchedSummaries &&
            summariesValue.length === 0
          ) {
            summariesValue = items;
            toPut.push({
              store: "index",
              record: { key: scopeKey("all"), scope, value: items },
            });
          }
          migratedKeys.push(entry);
        }
      } catch {
        // Ignore corrupted legacy entries without blocking migration of healthy ones.
      }
    }

    if (toPut.length > 0) {
      const storeNames = [...new Set(toPut.map((item) => item.store))];
      const tx = database.transaction(storeNames, "readwrite");
      for (const item of toPut) {
        tx.objectStore(item.store).put(item.record);
      }
      await idbTransactionDone(tx);
    }

    for (const entry of migratedKeys) {
      try {
        source.removeItem(entry);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  async function hydrate(): Promise<void> {
    try {
      const database = await openOfflineDatabase(idb);
      if (disposed) {
        database.close();
        return;
      }

      const tx = database.transaction([...OFFLINE_IDB_STORES], "readonly");
      const [indexRows, snapshotRows, recoveryRows] = await Promise.all([
        idbRequest<IdbEnvelope<CharacterSummary[]>[]>(
          tx.objectStore("index").index("scope").getAll(scope),
        ),
        idbRequest<IdbEnvelope<Character>[]>(
          tx.objectStore("snapshots").index("scope").getAll(scope),
        ),
        idbRequest<IdbEnvelope<CharacterRecovery>[]>(
          tx.objectStore("recoveries").index("scope").getAll(scope),
        ),
      ]);

      if (!touchedSummaries && indexRows.length > 0) {
        summariesValue = indexRows[0].value ?? [];
      }
      for (const row of snapshotRows) {
        if (row.value?.id && !touchedSnapshots.has(row.value.id)) {
          snapshotsMap.set(row.value.id, row.value);
        }
      }
      for (const row of recoveryRows) {
        if (row.value?.id && !touchedRecoveries.has(row.value.id)) {
          recoveriesMap.set(row.value.id, row.value);
        }
      }

      await migrateFromLegacyStorage(database);

      db = database;
      if (pendingOps.length > 0) {
        const queued = pendingOps.splice(0, pendingOps.length);
        for (const op of queued) {
          await applyOp(database, op);
        }
      }
    } catch {
      idbFailed = true;
      // Flush any synchronous writes that arrived before IDB failed into fallback storage.
      try {
        const fb = getFallback();
        if (touchedSummaries) fb.putSummaries(summariesValue);
        for (const id of touchedSnapshots) {
          const doc = snapshotsMap.get(id);
          if (doc) fb.putSnapshot(doc);
          else fb.removeSnapshot(id);
        }
        for (const id of touchedRecoveries) {
          const rec = recoveriesMap.get(id);
          if (rec) fb.putRecovery(rec);
          else fb.removeRecovery(id);
        }
      } catch {
        // Fallback storage may also be unavailable; in-memory state remains intact.
      }
    }
  }

  const ready = hydrate();

  return {
    ready,
    snapshots() {
      if (idbFailed) return getFallback().snapshots();
      return [...snapshotsMap.values()];
    },
    putSnapshot(doc) {
      touchedSnapshots.add(doc.id);
      snapshotsMap.set(doc.id, doc);
      if (idbFailed) {
        getFallback().putSnapshot(doc);
        return;
      }
      enqueueOp({
        type: "put",
        store: "snapshots",
        record: { key: scopeKey(doc.id), scope, value: doc },
      });
    },
    removeSnapshot(id) {
      touchedSnapshots.add(id);
      snapshotsMap.delete(id);
      if (idbFailed) {
        getFallback().removeSnapshot(id);
        return;
      }
      enqueueOp({ type: "delete", store: "snapshots", key: scopeKey(id) });
    },
    summaries() {
      if (idbFailed) return getFallback().summaries();
      return summariesValue;
    },
    putSummaries(summaries) {
      touchedSummaries = true;
      summariesValue = summaries;
      if (idbFailed) {
        getFallback().putSummaries(summaries);
        return;
      }
      enqueueOp({
        type: "put",
        store: "index",
        record: { key: scopeKey("all"), scope, value: summaries },
      });
    },
    recoveries() {
      if (idbFailed) return getFallback().recoveries();
      return [...recoveriesMap.values()];
    },
    putRecovery(recovery) {
      touchedRecoveries.add(recovery.id);
      recoveriesMap.set(recovery.id, recovery);
      if (idbFailed) {
        getFallback().putRecovery(recovery);
        return;
      }
      enqueueOp({
        type: "put",
        store: "recoveries",
        record: { key: scopeKey(recovery.id), scope, value: recovery },
      });
    },
    removeRecovery(id) {
      touchedRecoveries.add(id);
      recoveriesMap.delete(id);
      if (idbFailed) {
        getFallback().removeRecovery(id);
        return;
      }
      enqueueOp({ type: "delete", store: "recoveries", key: scopeKey(id) });
    },
    dispose() {
      disposed = true;
      db?.close();
      db = null;
      fallbackStore?.dispose?.();
    },
  };
}

/** Synchronous, atomic per-record writes: edit() persists before the debounce.
 * Each writer uses its own recovery key so two tabs cannot overwrite its edits.
 * No public/table projections belong in this store. Scope must come from Auth.
 * In browser environments with IndexedDB, writes are served synchronously from
 * memory and mirrored asynchronously to IndexedDB (migrating legacy localStorage
 * keys transparently). When explicit `storage` is passed or IndexedDB is
 * unavailable (e.g. Node/Vitest), falls back to cached `localStorage` with
 * cross-tab `storage` event invalidation.
 */
export function createOfflineStore(
  scope: string,
  storage?: StorageLike | (() => StorageLike),
  options?: OfflineStoreOptions,
): CharacterOfflineStore {
  if (!scope) throw new Error("Не задан аккаунт локального хранилища");

  const resolvedStorage: StorageLike | (() => StorageLike) =
    storage ?? (() => globalThis.localStorage);

  // If caller explicitly passed a custom `storage` without requesting IDB,
  // honor that synchronous storage backend directly (preserves unit test mocks).
  const idb: IDBFactory | null =
    options?.indexedDB !== undefined
      ? options.indexedDB
      : storage !== undefined
        ? null
        : typeof globalThis.indexedDB !== "undefined"
          ? globalThis.indexedDB
          : null;

  if (idb) {
    return createIndexedDbBackedStore(scope, idb, resolvedStorage);
  }
  return createStorageBackedStore(scope, resolvedStorage);
}
