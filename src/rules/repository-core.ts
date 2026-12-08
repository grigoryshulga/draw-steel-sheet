import type {
  RuleArticle,
  RuleEntity,
  RuleEntityKind,
  RuleIndexEntry,
  RuleManifest,
  RulePack,
  RuleSearchIndex,
} from "./schema";

export type RuleDataErrorCode =
  | "unknown-article"
  | "unknown-entity"
  | "pack-not-found"
  | "pack-failed"
  | "invalid-pack"
  | "search-failed"
  | "invalid-search-index";

/** Ошибка данных правил: код позволяет интерфейсу отличить «нет статьи» от сбоя загрузки. */
export class RuleDataError extends Error {
  readonly code: RuleDataErrorCode;
  readonly ruleId?: string;
  readonly packId?: string;
  readonly reason?: unknown;

  constructor(
    code: RuleDataErrorCode,
    message: string,
    details: { ruleId?: string; packId?: string; reason?: unknown } = {},
  ) {
    super(message);
    this.name = "RuleDataError";
    this.code = code;
    this.ruleId = details.ruleId;
    this.packId = details.packId;
    this.reason = details.reason;
  }
}

export type RulePackLoader = (packId: string) => Promise<RulePack>;
export type RuleSearchLoader = () => Promise<RuleSearchIndex>;
export type RuleMaliceLoader = (groupSlug: string) => Promise<RulePack | null>;
export type RuleEntityIndexLoader = () => Promise<
  Record<string, ManifestEntityTarget>
>;

export interface RuleRepositoryOptions {
  manifest: RuleManifest;
  loadPack: RulePackLoader;
  /** Optional self-contained article delivery, avoiding a full chapter request. */
  loadArticlePack?: (articleId: string) => Promise<RulePack>;
  /** Optional shared Malice delivery keyed by monster groupSlug. */
  loadMalicePack?: RuleMaliceLoader;
  /** Optional lazy entity→article/pack index (keeps navigation.json compact). */
  loadEntityIndex?: RuleEntityIndexLoader;
  /** Загружает полный поисковый корпус; вызывается только при первом поиске. */
  loadSearchIndex: RuleSearchLoader;
  /** Загружает английский поисковый корпус через общий кеш и валидацию. */
  loadEnglishSearchIndex?: RuleSearchLoader;
  /** Предел LRU-кеша загруженных статей (по умолчанию 60). */
  maxCachedArticles?: number;
  /** Предел LRU-кеша загруженных пакетов (по умолчанию 12). */
  maxCachedPacks?: number;
}

export interface LoadedRuleArticle {
  article: RuleArticle;
  entities: Record<string, RuleEntity>;
}

export interface RuleRepository {
  readonly ruleIndex: readonly RuleIndexEntry[];
  loadRuleArticle(id: string): Promise<LoadedRuleArticle>;
  loadRuleEntity(id: string): Promise<RuleEntity>;
  loadRuleSearchIndex(locale?: "ru" | "en"): Promise<RuleSearchIndex>;
}

export interface RuleLocationLike {
  articleId: string;
  chapter: string;
  group: string;
}

interface IndexedPack {
  pack: RulePack;
  articlesById: Map<string, RuleArticle>;
  entitiesById: Map<string, RuleEntity>;
}

interface ManifestEntityTarget {
  packId: string;
  kind: RuleEntityKind;
  articleId?: string;
}

const DEFAULT_MAX_CACHED_ARTICLES = 60;
const DEFAULT_MAX_CACHED_PACKS = 12;

function touchLru<K, V>(cache: Map<K, V>, key: K, value: V, maxSize: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function getLru<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function validatePack(packId: string, pack: RulePack): RulePack {
  if (
    !pack ||
    pack.schemaVersion !== 1 ||
    !Array.isArray(pack.articles) ||
    !Array.isArray(pack.entities)
  ) {
    throw new RuleDataError(
      "invalid-pack",
      `Пакет правил «${packId}» имеет неподдерживаемый формат.`,
      { packId },
    );
  }
  return pack;
}

/**
 * Проверяет, что ленивый корпус покрывает индекс ровно один раз: иначе поиск
 * молча терял бы статьи или показывал чужие идентификаторы.
 */
function validateSearchIndex(
  manifest: RuleManifest,
  index: RuleSearchIndex,
): RuleSearchIndex {
  const invalid = (reason: unknown) =>
    new RuleDataError(
      "invalid-search-index",
      "Поисковый индекс правил имеет неподдерживаемый формат.",
      { reason },
    );
  if (
    !index ||
    index.schemaVersion !== 1 ||
    !Array.isArray(index.articles)
  ) {
    throw invalid("schema");
  }
  const known = new Set(manifest.articles.map((entry) => entry.id));
  const seen = new Set<string>();
  for (const document of index.articles) {
    if (
      !document ||
      typeof document.id !== "string" ||
      typeof document.text !== "string"
    ) {
      throw invalid("document");
    }
    if (seen.has(document.id)) {
      throw invalid(`duplicate ${document.id}`);
    }
    if (!known.has(document.id)) {
      throw invalid(`unknown ${document.id}`);
    }
    seen.add(document.id);
  }
  const missing = manifest.articles.filter((entry) => !seen.has(entry.id));
  if (missing.length > 0) {
    throw invalid(`missing ${missing[0].id}`);
  }
  return index;
}

/**
 * Создаёт репозиторий поверх индекса, ленивых пакетов и ленивого поискового
 * корпуса. Загрузчики внедряются, чтобы поведение кеша и повторов проверялось
 * без сборки данных.
 */
export function createRuleRepository({
  manifest,
  loadPack,
  loadArticlePack,
  loadMalicePack,
  loadEntityIndex,
  loadSearchIndex,
  loadEnglishSearchIndex,
  maxCachedArticles = DEFAULT_MAX_CACHED_ARTICLES,
  maxCachedPacks = DEFAULT_MAX_CACHED_PACKS,
}: RuleRepositoryOptions): RuleRepository {
  const entriesById = new Map(
    manifest.articles.map((entry) => [entry.id, entry] as const),
  );
  const packPromises = new Map<string, Promise<IndexedPack>>();
  const articlePromises = new Map<string, Promise<LoadedRuleArticle>>();
  const malicePromises = new Map<string, Promise<RulePack | null>>();
  const entitiesById = new Map<string, RuleEntity>();
  const searchPromises = new Map<"ru" | "en", Promise<RuleSearchIndex>>();
  let entityIndexPromise: Promise<
    Record<string, ManifestEntityTarget | undefined>
  > | null = null;

  function getEntityIndex(): Promise<
    Record<string, ManifestEntityTarget | undefined>
  > {
    const inline = manifest.entities as Record<
      string,
      ManifestEntityTarget | undefined
    >;
    if (Object.keys(inline).length > 0 || !loadEntityIndex) {
      return Promise.resolve(inline);
    }
    if (!entityIndexPromise) {
      entityIndexPromise = Promise.resolve()
        .then(() => loadEntityIndex())
        .catch((error: unknown) => {
          entityIndexPromise = null;
          throw error;
        });
    }
    return entityIndexPromise;
  }

  const ruleIndex: readonly RuleIndexEntry[] = Object.freeze([
    ...manifest.articles,
  ]);

  function indexPack(packId: string, raw: RulePack): IndexedPack {
    const pack = validatePack(packId, raw);
    const articlesById = new Map<string, RuleArticle>();
    for (const article of pack.articles) {
      articlesById.set(article.id, article);
    }
    const packEntitiesById = new Map<string, RuleEntity>();
    for (const entity of pack.entities) {
      packEntitiesById.set(entity.id, entity);
      entitiesById.set(entity.id, entity);
    }
    return { pack, articlesById, entitiesById: packEntitiesById };
  }

  function loadPackOnce(packId: string): Promise<IndexedPack> {
    const cached = getLru(packPromises, packId);
    if (cached) return cached;
    let pending: Promise<IndexedPack>;
    try {
      pending = Promise.resolve(loadPack(packId)).then((pack) =>
        indexPack(packId, pack),
      );
    } catch (error) {
      pending = Promise.reject(error);
    }
    const tracked = pending.catch((error: unknown) => {
      // Неудачная загрузка не кешируется: следующий запрос должен её повторить.
      packPromises.delete(packId);
      if (error instanceof RuleDataError) throw error;
      throw new RuleDataError(
        "pack-failed",
        `Не удалось загрузить пакет правил «${packId}».`,
        { packId, reason: error },
      );
    });
    touchLru(packPromises, packId, tracked, maxCachedPacks);
    return tracked;
  }

  function loadMaliceOnce(groupSlug: string): Promise<RulePack | null> {
    if (!loadMalicePack) return Promise.resolve(null);
    const cached = malicePromises.get(groupSlug);
    if (cached) return cached;
    const packId = `malice:${groupSlug}`;
    let pending: Promise<RulePack | null>;
    try {
      pending = Promise.resolve(loadMalicePack(groupSlug)).then((pack) => {
        if (!pack) return null;
        const validated = validatePack(packId, pack);
        for (const entity of validated.entities) {
          entitiesById.set(entity.id, entity);
        }
        return validated;
      });
    } catch (error) {
      pending = Promise.reject(error);
    }
    const tracked = pending.catch((error: unknown) => {
      malicePromises.delete(groupSlug);
      if (error instanceof RuleDataError) throw error;
      throw new RuleDataError(
        "pack-failed",
        `Не удалось загрузить правила Раздора «${groupSlug}».`,
        { packId, reason: error },
      );
    });
    malicePromises.set(groupSlug, tracked);
    return tracked;
  }

  async function fetchArticleShard(
    id: string,
    packId: string,
  ): Promise<IndexedPack> {
    if (!loadArticlePack) {
      return loadPackOnce(packId);
    }
    try {
      return indexPack(packId, await loadArticlePack(id));
    } catch (reason) {
      if (reason instanceof RuleDataError) throw reason;
      throw new RuleDataError(
        "pack-failed",
        `Не удалось загрузить статью «${id}».`,
        { ruleId: id, packId, reason },
      );
    }
  }

  async function fetchArticle(id: string): Promise<LoadedRuleArticle> {
    const entry = entriesById.get(id);
    if (!entry) {
      throw new RuleDataError(
        "unknown-article",
        `Статья правил «${id}» не найдена.`,
        { ruleId: id },
      );
    }

    const maliceGroup =
      loadMalicePack &&
      entry.director?.section === "monsters" &&
      entry.director.recordType === "statblock"
        ? entry.director.groupSlug
        : undefined;
    const malicePromise = maliceGroup ? loadMaliceOnce(maliceGroup) : undefined;

    let indexed: IndexedPack;
    let article: RuleArticle | undefined;
    // Reuse an in-flight or cached chapter pack if it actually contains the article.
    // Entity-only packs (e.g. class aggregates) have empty articles[] and fall back
    // to the standalone article shard.
    if (loadArticlePack && !packPromises.has(entry.packId)) {
      indexed = await fetchArticleShard(id, entry.packId);
      article = indexed.articlesById.get(id);
    } else {
      indexed = await loadPackOnce(entry.packId);
      article = indexed.articlesById.get(id);
      if (!article && loadArticlePack) {
        indexed = await fetchArticleShard(id, entry.packId);
        article = indexed.articlesById.get(id);
      }
    }

    if (!article) {
      throw new RuleDataError(
        "unknown-article",
        `Статья «${id}» отсутствует в пакете «${entry.packId}».`,
        { ruleId: id, packId: entry.packId },
      );
    }

    const entities: Record<string, RuleEntity> = {};
    for (const entity of indexed.pack.entities) {
      entities[entity.id] = entity;
      entitiesById.set(entity.id, entity);
    }

    if (malicePromise) {
      await malicePromise;
    }

    const referencedIds = new Set<string>();
    for (const block of article.blocks) {
      if (block.type === "entity") referencedIds.add(block.ref);
    }
    if (article.englishEdition) {
      for (const block of article.englishEdition.blocks) {
        if (block.type === "entity") referencedIds.add(block.ref);
      }
    }

    const missingByPack = new Map<string, Set<string>>();
    const missingByArticle = new Map<string, Set<string>>();
    const missingMaliceGroups = new Set<string>();
    const unresolvedRefs: string[] = [];

    for (const ref of referencedIds) {
      if (entities[ref]) continue;
      const cached = entitiesById.get(ref);
      if (cached) {
        entities[ref] = cached;
        continue;
      }
      unresolvedRefs.push(ref);
    }

    if (unresolvedRefs.length > 0) {
      const manifestEntities = await getEntityIndex();
      for (const ref of unresolvedRefs) {
        const target = manifestEntities[ref];
        if (!target) continue;
        if (
          target.kind === "monster-feature" &&
          loadMalicePack &&
          article.director?.groupSlug &&
          article.director.groupSlug !== maliceGroup
        ) {
          missingMaliceGroups.add(article.director.groupSlug);
          continue;
        }
        if (
          target.articleId &&
          target.articleId !== id &&
          loadArticlePack &&
          !packPromises.has(target.packId)
        ) {
          let ids = missingByArticle.get(target.articleId);
          if (!ids) {
            ids = new Set<string>();
            missingByArticle.set(target.articleId, ids);
          }
          ids.add(ref);
          continue;
        }
        if (target.packId === entry.packId) continue;
        let ids = missingByPack.get(target.packId);
        if (!ids) {
          ids = new Set<string>();
          missingByPack.set(target.packId, ids);
        }
        ids.add(ref);
      }
    }

    if (
      missingMaliceGroups.size > 0 ||
      missingByArticle.size > 0 ||
      missingByPack.size > 0
    ) {
      await Promise.all([
        ...[...missingMaliceGroups].map((group) => loadMaliceOnce(group)),
        ...[...missingByArticle].map(async ([articleId, ids]) => {
          const targetEntry = entriesById.get(articleId);
          const relatedPack = await fetchArticleShard(
            articleId,
            targetEntry?.packId ?? entry.packId,
          );
          for (const ref of ids) {
            const entity = relatedPack.entitiesById.get(ref);
            if (entity) entities[ref] = entity;
          }
        }),
        ...[...missingByPack].map(async ([packId, ids]) => {
          const relatedPack = await loadPackOnce(packId);
          for (const ref of ids) {
            const entity = relatedPack.entitiesById.get(ref);
            if (entity) entities[ref] = entity;
          }
        }),
      ]);
      for (const ref of referencedIds) {
        if (entities[ref]) continue;
        const cached = entitiesById.get(ref);
        if (cached) entities[ref] = cached;
      }
    }

    return { article, entities };
  }

  function loadRuleArticle(id: string): Promise<LoadedRuleArticle> {
    const cached = getLru(articlePromises, id);
    if (cached) return cached;
    const tracked = fetchArticle(id).catch((error: unknown) => {
      articlePromises.delete(id);
      throw error;
    });
    touchLru(articlePromises, id, tracked, maxCachedArticles);
    return tracked;
  }

  async function loadRuleEntity(id: string): Promise<RuleEntity> {
    const cached = entitiesById.get(id);
    if (cached) return cached;
    const inline = manifest.entities as Record<
      string,
      ManifestEntityTarget | undefined
    >;
    const target =
      inline[id] ??
      (Object.keys(inline).length === 0
        ? (await getEntityIndex())[id]
        : undefined);
    if (!target) {
      throw new RuleDataError(
        "unknown-entity",
        `Сущность правил «${id}» не найдена.`,
        { ruleId: id },
      );
    }
    if (
      target.articleId &&
      loadArticlePack &&
      !packPromises.has(target.packId)
    ) {
      const loaded = await loadRuleArticle(target.articleId);
      const fromArticle = loaded.entities[id] ?? entitiesById.get(id);
      if (fromArticle) return fromArticle;
    }
    const indexed = await loadPackOnce(target.packId);
    const entity = indexed.entitiesById.get(id);
    if (!entity) {
      throw new RuleDataError(
        "unknown-entity",
        `Сущность «${id}» отсутствует в пакете «${target.packId}».`,
        { ruleId: id, packId: target.packId },
      );
    }
    entitiesById.set(id, entity);
    return entity;
  }

  function loadRuleSearchIndex(
    locale: "ru" | "en" = "ru",
  ): Promise<RuleSearchIndex> {
    const key: "ru" | "en" = locale === "en" && loadEnglishSearchIndex ? "en" : "ru";
    const existing = searchPromises.get(key);
    if (existing) return existing;
    const loader = key === "en" ? loadEnglishSearchIndex! : loadSearchIndex;
    let pending: Promise<RuleSearchIndex>;
    try {
      pending = Promise.resolve(loader()).then((index) =>
        validateSearchIndex(manifest, index),
      );
    } catch (error) {
      pending = Promise.reject(error);
    }
    const tracked = pending.catch((error: unknown) => {
      // Сбой поиска не кешируется: повторная попытка должна снова сходить за данными.
      if (searchPromises.get(key) === tracked) searchPromises.delete(key);
      if (error instanceof RuleDataError) throw error;
      throw new RuleDataError(
        "search-failed",
        "Не удалось загрузить поисковый индекс правил.",
        { reason: error },
      );
    });
    searchPromises.set(key, tracked);
    return tracked;
  }

  return {
    ruleIndex,
    loadRuleArticle,
    loadRuleEntity,
    loadRuleSearchIndex,
  };
}

/**
 * Старые ссылки на главу или раздел открывают первую непустую статью,
 * а ссылка на статью имеет приоритет. Совместимо с прежним resolveCodexArticle.
 */
export function resolveRuleIndexEntry(
  index: readonly RuleIndexEntry[],
  location: RuleLocationLike,
): RuleIndexEntry | undefined {
  if (location.articleId) {
    return index.find((entry) => entry.id === location.articleId);
  }
  if (!location.chapter) return undefined;
  const entries = index.filter(
    (entry) =>
      entry.chapter === location.chapter &&
      (!location.group || entry.group === location.group),
  );
  return entries.find((entry) => entry.hasText) ?? entries[0];
}
