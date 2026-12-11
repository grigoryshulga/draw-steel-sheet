import type { RuleIndexEntry, RuleSearchIndex } from "./schema";
import {
  createRuleSearcher,
  type RuleSearcher,
  type RuleSearchMatch,
  type RuleSearchOptions,
} from "./search";

type WorkerRequest =
  | { type: "init"; index: readonly RuleIndexEntry[]; searchIndex: RuleSearchIndex }
  | { type: "search"; requestId: number; query: string; options?: RuleSearchOptions };

type WorkerResponse =
  | { type: "result"; requestId: number; matches: RuleSearchMatch[] }
  | { type: "error"; requestId: number; message: string };

interface DedicatedWorkerScopeLike {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerResponse): void;
}

const isWorkerScope =
  typeof self !== "undefined" &&
  typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== "undefined" &&
  self instanceof (globalThis as unknown as { WorkerGlobalScope: new () => unknown }).WorkerGlobalScope;

if (isWorkerScope) {
  const scope = self as unknown as DedicatedWorkerScopeLike;
  let searcher: RuleSearcher | null = null;
  scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
    const message = event.data;
    if (message.type === "init") {
      searcher = createRuleSearcher(message.index, message.searchIndex);
      return;
    }
    if (message.type === "search") {
      try {
        const matches = searcher ? searcher.search(message.query, message.options) : [];
        scope.postMessage({ type: "result", requestId: message.requestId, matches });
      } catch (error) {
        scope.postMessage({
          type: "error",
          requestId: message.requestId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };
}

export interface AsyncRuleSearcher {
  search(query: string, options?: RuleSearchOptions): Promise<RuleSearchMatch[]>;
  dispose(): void;
}

/**
 * Offloads rule search indexing and querying to a Web Worker when available,
 * with a transparent synchronous fallback for Node, Vitest, and SSR.
 */
export function createAsyncRuleSearcher(
  index: readonly RuleIndexEntry[],
  searchIndex: RuleSearchIndex,
): AsyncRuleSearcher {
  if (typeof Worker !== "undefined") {
    try {
      const worker = new Worker(new URL("./search-worker.ts", import.meta.url), {
        type: "module",
      });
      const pending = new Map<
        number,
        { resolve: (matches: RuleSearchMatch[]) => void; reject: (error: Error) => void }
      >();
      let nextId = 0;
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const message = event.data;
        const entry = pending.get(message.requestId);
        if (!entry) return;
        pending.delete(message.requestId);
        if (message.type === "result") entry.resolve(message.matches);
        else entry.reject(new Error(message.message));
      };
      worker.postMessage({ type: "init", index, searchIndex } satisfies WorkerRequest);
      return {
        search(query: string, options?: RuleSearchOptions): Promise<RuleSearchMatch[]> {
          const requestId = ++nextId;
          return new Promise<RuleSearchMatch[]>((resolve, reject) => {
            pending.set(requestId, { resolve, reject });
            worker.postMessage({
              type: "search",
              requestId,
              query,
              options,
            } satisfies WorkerRequest);
          });
        },
        dispose(): void {
          worker.terminate();
          for (const entry of pending.values()) {
            entry.reject(new Error("Search worker disposed"));
          }
          pending.clear();
        },
      };
    } catch {
      // Fall back to synchronous indexed searcher below.
    }
  }

  const syncSearcher = createRuleSearcher(index, searchIndex);
  return {
    search(query: string, options?: RuleSearchOptions): Promise<RuleSearchMatch[]> {
      return Promise.resolve(syncSearcher.search(query, options));
    },
    dispose(): void {
      // No background resources to release.
    },
  };
}
