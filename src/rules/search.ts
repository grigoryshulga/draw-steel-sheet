import type { RuleIndexEntry, RuleSearchIndex } from "./schema";

/** Нижний регистр для русской письменности и «ё» → «е»: общий контракт поиска. */
function foldCase(text: string): string {
  return text.toLocaleLowerCase("ru").replace(/ё/g, "е");
}

/**
 * Нормализует поисковый запрос и заголовки: регистр, «ё» и лишние пробелы.
 * Для текста корпуса используется `foldCase`: он не меняет длину строки,
 * поэтому найденная позиция остаётся пригодной для вырезки исходного текста.
 */
export function normalizeSearchText(text: string): string {
  return foldCase(text).replace(/\s+/g, " ").trim();
}

export interface RuleSearchOptions {
  chapter?: string;
  group?: string;
  bookmarks?: readonly string[];
  onlyBookmarks?: boolean;
}

export interface RuleSearchMatch {
  entry: RuleIndexEntry;
  score: number;
  excerpt: string;
}

export interface RuleSearcher {
  search(query: string, options?: RuleSearchOptions): RuleSearchMatch[];
}

const EXCERPT_BEFORE = 55;
const EXCERPT_LENGTH = 200;
const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const WORD_ONLY_RE = /^[\p{L}\p{N}]+$/u;

interface SearchDocumentState {
  entry: RuleIndexEntry;
  /** Текст в исходном регистре: из него строится фрагмент выдачи. */
  text: string;
  /** Текст без регистра и «ё»: по нему ищется совпадение. */
  folded: string;
  title: string;
  group: string;
}

function addToMapList<K>(map: Map<K, number[]>, key: K, value: number): void {
  let list = map.get(key);
  if (!list) {
    list = [value];
    map.set(key, list);
  } else if (list[list.length - 1] !== value) {
    list.push(value);
  }
}

/**
 * Собирает поисковик поверх уже загруженного манифеста и ленивого корпуса.
 * Инвертированный индекс токенов и n-грамм (2/3-граммы по словарю уникальных
 * токенов) ускоряет поиск на каждом нажатии клавиши, сохраняя точную семантику
 * подстрочного поиска и ранжирования для русского («ё» → «е») и английского.
 */
export function createRuleSearcher(
  index: readonly RuleIndexEntry[],
  searchIndex: RuleSearchIndex,
): RuleSearcher {
  const entryById = new Map(index.map((entry) => [entry.id, entry] as const));
  const seen = new Set<string>();
  const documents: SearchDocumentState[] = [];
  for (const document of searchIndex.articles) {
    if (seen.has(document.id)) continue;
    const entry = entryById.get(document.id);
    if (!entry) continue;
    seen.add(document.id);
    documents.push({
      entry,
      text: document.text,
      folded: foldCase(document.text),
      title: normalizeSearchText(entry.title),
      group: normalizeSearchText(entry.group),
    });
  }
  // Порядок выдачи без запроса повторяет порядок манифеста.
  const documentsById = new Map(
    documents.map((document) => [document.entry.id, document] as const),
  );
  const ordered = index.flatMap((entry) => {
    const document = documentsById.get(entry.id);
    return document ? [document] : [];
  });

  // Token inverted index: token -> sorted ascending doc indices.
  const vocabulary: string[] = [];
  const tokenIds = new Map<string, number>();
  const tokenDocs: number[][] = [];

  for (let docIdx = 0; docIdx < ordered.length; docIdx += 1) {
    const folded = ordered[docIdx].folded;
    TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TOKEN_RE.exec(folded)) !== null) {
      const token = match[0];
      let tid = tokenIds.get(token);
      if (tid === undefined) {
        tid = vocabulary.length;
        vocabulary.push(token);
        tokenIds.set(token, tid);
        tokenDocs.push([docIdx]);
      } else {
        const docs = tokenDocs[tid];
        if (docs[docs.length - 1] !== docIdx) {
          docs.push(docIdx);
        }
      }
    }
  }

  // Bigram & trigram index over unique vocabulary tokens (small: ~30K tokens)
  // so arbitrary substring & prefix queries resolve without scanning corpus text.
  const bigramTokens = new Map<string, number[]>();
  const trigramTokens = new Map<string, number[]>();
  for (let tid = 0; tid < vocabulary.length; tid += 1) {
    const token = vocabulary[tid];
    const len = token.length;
    if (len >= 2) {
      for (let i = 0; i <= len - 2; i += 1) {
        addToMapList(bigramTokens, token.slice(i, i + 2), tid);
      }
    }
    if (len >= 3) {
      for (let i = 0; i <= len - 3; i += 1) {
        addToMapList(trigramTokens, token.slice(i, i + 3), tid);
      }
    }
  }

  // Reusable epoch stamp array for O(1) dedup/union without Set allocations.
  const docStamp = new Uint32Array(ordered.length);
  let epoch = 0;
  function nextEpoch(): number {
    epoch += 1;
    if (epoch === 0xffffffff) {
      docStamp.fill(0);
      epoch = 1;
    }
    return epoch;
  }

  function unionTokenDocs(tids: readonly number[]): number[] {
    if (tids.length === 0) return [];
    if (tids.length === 1) return tokenDocs[tids[0]];
    const mark = nextEpoch();
    const result: number[] = [];
    for (let i = 0; i < tids.length; i += 1) {
      const docs = tokenDocs[tids[i]];
      for (let j = 0; j < docs.length; j += 1) {
        const docIdx = docs[j];
        if (docStamp[docIdx] !== mark) {
          docStamp[docIdx] = mark;
          result.push(docIdx);
        }
      }
    }
    result.sort((a, b) => a - b);
    return result;
  }

  function candidateDocsForWord(word: string): number[] | null {
    if (!WORD_ONLY_RE.test(word) || word.length < 2) return null;
    if (word.length === 2) {
      const tids = bigramTokens.get(word);
      return tids ? unionTokenDocs(tids) : [];
    }
    // Choose the rarest trigram among start, end, and middle of the word.
    let best: number[] | undefined = trigramTokens.get(word.slice(0, 3));
    if (!best) return [];
    if (word.length > 3) {
      const tail = trigramTokens.get(word.slice(word.length - 3));
      if (!tail) return [];
      if (tail.length < best.length) best = tail;
      if (word.length > 5) {
        const midPos = (word.length - 3) >> 1;
        const mid = trigramTokens.get(word.slice(midPos, midPos + 3));
        if (!mid) return [];
        if (mid.length < best.length) best = mid;
      }
    }
    const matchingTids: number[] = [];
    for (let i = 0; i < best.length; i += 1) {
      const tid = best[i];
      if (vocabulary[tid].includes(word)) {
        matchingTids.push(tid);
      }
    }
    return unionTokenDocs(matchingTids);
  }

  function intersectSorted(a: readonly number[], b: readonly number[]): number[] {
    const out: number[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const da = a[i];
      const db = b[j];
      if (da === db) {
        out.push(da);
        i += 1;
        j += 1;
      } else if (da < db) {
        i += 1;
      } else {
        j += 1;
      }
    }
    return out;
  }

  function relevance(document: SearchDocumentState, needle: string): number {
    return (
      (document.title === needle
        ? 10
        : document.title.includes(needle)
          ? 5
          : 0) + (document.group.includes(needle) ? 2 : 0)
    );
  }

  function excerpt(document: SearchDocumentState, needle: string): string {
    const firstWord = needle.split(" ")[0] ?? "";
    const match = firstWord ? document.folded.indexOf(firstWord) : -1;
    const start = Math.max(0, match - EXCERPT_BEFORE);
    const text = document.text
      .slice(start, start + EXCERPT_LENGTH)
      .replace(/\s+/g, " ")
      .replace(/[#*>_`|]/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .trim();
    return start > 0 ? `…${text}` : text;
  }

  function search(
    query: string,
    options: RuleSearchOptions = {},
  ): RuleSearchMatch[] {
    const needle = normalizeSearchText(query);
    if (!needle) return [];
    const words = needle.split(" ").filter(Boolean);
    const bookmarkSet = options.bookmarks
      ? new Set(options.bookmarks)
      : undefined;

    const postingLists: number[][] = [];
    const fallbackWords: string[] = [];
    for (const word of words) {
      const docs = candidateDocsForWord(word);
      if (docs === null) {
        fallbackWords.push(word);
      } else {
        if (docs.length === 0) return [];
        postingLists.push(docs);
      }
    }

    let candidates: number[] | null = null;
    if (postingLists.length > 0) {
      postingLists.sort((a, b) => a.length - b.length);
      candidates = postingLists[0];
      for (let i = 1; i < postingLists.length; i += 1) {
        candidates = intersectSorted(candidates, postingLists[i]);
        if (candidates.length === 0) return [];
      }
    }

    const matches: RuleSearchMatch[] = [];
    const consider = (document: SearchDocumentState) => {
      const { entry } = document;
      if (options.chapter && entry.chapter !== options.chapter) return;
      if (options.group && entry.group !== options.group) return;
      if (options.onlyBookmarks && !bookmarkSet?.has(entry.id)) return;
      for (let i = 0; i < fallbackWords.length; i += 1) {
        if (!document.folded.includes(fallbackWords[i])) return;
      }
      matches.push({
        entry,
        score: relevance(document, needle),
        excerpt: excerpt(document, needle),
      });
    };

    if (candidates !== null) {
      for (let i = 0; i < candidates.length; i += 1) {
        consider(ordered[candidates[i]]);
      }
    } else {
      for (let i = 0; i < ordered.length; i += 1) {
        consider(ordered[i]);
      }
    }

    return matches.sort((a, b) => b.score - a.score);
  }

  return { search };
}

export interface SearchSequencer {
  /** Начинает новую попытку и возвращает её токен. */
  begin(): number;
  /** Только последняя попытка считается актуальной. */
  isCurrent(token: number): boolean;
}

/**
 * Защита от устаревших ответов: поздний ответ на прежний запрос не должен
 * перезаписать более новый. Используется представлением Кодекса.
 */
export function createSearchSequencer(): SearchSequencer {
  let current = 0;
  return {
    begin() {
      current += 1;
      return current;
    },
    isCurrent(token: number) {
      return token === current;
    },
  };
}
