#!/usr/bin/env node
/**
 * Детерминированная сборка доставки правил.
 *
 * Читает ТОЛЬКО каноническое дерево `content/rules/**` (статьи + сущности) и
 * пишет `src/generated/rules/manifest.json`, ленивый поисковый корпус
 * `src/generated/rules/search.json` и пакеты
 * `src/generated/rules/packs/<packId>.json`. Устаревшие generated JSON не
 * читаются и не изменяются.
 */
import { readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  RULE_KINDS,
  compareStrings,
  headingId,
  jsonText,
  normalizeSearchText,
  packIdForArticle,
  readJson,
  walkJson,
  writeJsonText,
} from "./lib/common.mjs";
import { compileCreatureTree } from "./lib/printed-creature.mjs";
import { decorateRulesPack } from "./lib/originals.mjs";
import { prepareDirectorContent, directorIndexMetadata, isAppendedMaliceRef } from "./lib/director-content.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const KIND_SET = new Set(RULE_KINDS);

function parseArgs(argv) {
  const options = { check: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") options.check = true;
    else if (arg === "--root" || arg === "--content" || arg === "--out") {
      const value = argv[index + 1];
      if (!value) throw new Error(`Не указано значение для ${arg}`);
      options[arg.slice(2)] = value;
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`Неизвестный аргумент: ${arg}`);
    }
  }
  return options;
}

function usage() {
  console.log(`Использование: node scripts/content/build-rules.mjs [опции]

Опции:
  --root <dir>     корень репозитория
  --content <dir>  каноническое дерево (по умолчанию content/rules)
  --out <dir>      каталог доставки (по умолчанию src/generated/rules)
  --check          сравнить с уже собранными файлами, ничего не писать`);
}

function fail(message) {
  throw new Error(`Ошибка канонических правил: ${message}`);
}

function assertString(value, label) {
  if (typeof value !== "string") fail(`${label}: ожидалась строка`);
}

function validateArticle(article, file) {
  assertString(article?.id, `${file}: id`);
  assertString(article.title, `${file}: title`);
  assertString(article.chapter, `${file}: chapter`);
  assertString(article.group, `${file}: group`);
  assertString(article.path, `${file}: path`);
  if (!Array.isArray(article.blocks)) fail(`${file}: blocks должен быть массивом`);
  article.blocks.forEach((block, index) => {
    if (block?.type === "markdown") {
      assertString(block.text, `${file}: blocks[${index}].text`);
      return;
    }
    if (block?.type === "entity") {
      assertString(block.ref, `${file}: blocks[${index}].ref`);
      return;
    }
    fail(`${file}: blocks[${index}] имеет неизвестный тип`);
  });
}

function validateEntity(entity, file) {
  assertString(entity?.id, `${file}: id`);
  if (!KIND_SET.has(entity.kind)) fail(`${file}: неизвестный kind ${entity.kind}`);
  assertString(entity.name, `${file}: name`);
  assertString(entity.markdown, `${file}: markdown`);
  if (!entity.markdown.trim()) fail(`${file}: пустой markdown`);
  if (!entity.source || typeof entity.source !== "object") {
    fail(`${file}: source обязателен`);
  }
  assertString(entity.source.articleId, `${file}: source.articleId`);
  assertString(entity.source.path, `${file}: source.path`);
  if (entity.ability !== undefined && typeof entity.ability !== "object") {
    fail(`${file}: ability должен быть объектом`);
  }
}

// Keep generated delivery payloads compact on disk and over the network.
function deliveryPackText(pack) {
  return JSON.stringify(pack) + "\n";
}

function renderArticle(article, entities, { excludeAppendedMalice = false } = {}) {
  return article.blocks
    .map((block) => {
      if (block.type === "markdown") return block.text;
      const entity = entities.get(block.ref);
      if (!entity) return "";
      if (excludeAppendedMalice && isAppendedMaliceRef(article, entity)) return "";
      return entity.markdown;
    })
    .join("");
}

/** Точно повторяет `codex-index.generated.json`, включая хвостовые пробелы. */
function manifestHeadings(text) {
  const headings = [];
  for (const match of text.matchAll(/^(#{1,6})\s+(.+)$/gm)) {
    headings.push({
      id: headingId(match[2]),
      title: match[2],
      level: match[1].length,
    });
  }
  return headings;
}

/** Номер уровня из заголовка «N-й Уровень …»; устойчив к id вроде 0899-10. */
function levelNumber(article) {
  const match = /^(\d+)-й/.exec(article.title);
  return match ? Number(match[1]) : Number.NaN;
}

/** Порядок статей-уровней: по номеру из заголовка, нечитаемые — в конец по id. */
function compareLevelArticles(a, b) {
  const la = levelNumber(a);
  const lb = levelNumber(b);
  const aOk = Number.isFinite(la);
  const bOk = Number.isFinite(lb);
  if (aOk && bOk && la !== lb) return la - lb;
  if (aOk !== bOk) return aOk ? -1 : 1;
  return compareStrings(a.id, b.id);
}

/**
 * Редакционная политика чтения: какие главы образуют части «Читать» и какие
 * обзорные статьи остаются в чтении, когда глава целиком уходит в Справочник.
 * Главы задаются номером, статьи — каноническим ID: сборка падает, если
 * чего-то не хватает, поэтому политика не может молча разойтись с данными.
 */
const READING_PARTS = [
  {
    id: "how-to-play",
    title: "Как играть",
    chapters: ["01", "02", "12", "13", "14"],
  },
  {
    id: "creating-hero",
    title: "Создание героя",
    chapters: ["03", "04", "05", "07", "11"],
    extras: [
      { id: "classes", title: "Классы", articleIds: ["0701"] },
      { id: "kits", title: "Комплекты", articleIds: ["0901", "0902"] },
      { id: "perks", title: "Перки", articleIds: ["1001"] },
    ],
  },
  { id: "downtime", title: "Между боями", chapters: ["15", "17"] },
  { id: "for-director", title: "Ведущему", chapters: ["20", "21"] },
];

/** Секции Справочника: вторые точки входа к тем же статьям и сущностям. */
const REFERENCE_SECTIONS = [
  { id: "classes", title: "Классы", kind: "classes" },
  {
    id: "ancestries",
    title: "Происхождения",
    kind: "articles",
    chapter: "04",
    entityKind: "ancestry",
  },
  {
    id: "careers",
    title: "Карьеры",
    kind: "articles",
    chapter: "06",
    entityKind: "career",
  },
  {
    id: "kits",
    title: "Комплекты",
    kind: "articles",
    chapter: "09",
    entityKind: "kit",
  },
  {
    id: "perks",
    title: "Перки",
    kind: "articles",
    chapter: "10",
    entityKind: "perk",
  },
  { id: "treasures", title: "Сокровища", kind: "catalog", catalogKind: "treasure" },
  { id: "titles", title: "Титулы", kind: "catalog", catalogKind: "title" },
  { id: "projects", title: "Проекты", kind: "catalog", catalogKind: "project" },
  { id: "glossary", title: "Глоссарий", kind: "glossary" },
];

/** Каталоги потребителя и соответствующие им виды сущностей. */
const CATALOG_ENTITY_KINDS = {
  treasure: "item",
  title: "title",
  project: "project",
};

/** Главы, чьи статьи доступны только через каталоги Справочника. */
const CATALOG_CHAPTER_NUMBERS = ["16", "18", "19"];

/**
 * Собирает читательскую навигацию: части чтения, секции Справочника и
 * лендинги классов. Всё выводится из канонического дерева; политика задана
 * константами выше и валидируется, поэтому UI не содержит номеров глав.
 */
export function buildReadingStructure({ articles, articleById, entities, entityById, fail }) {
  const chapterNames = [...new Set(articles.map((article) => article.chapter))].sort(
    compareStrings,
  );
  const chapterByNumber = new Map(
    chapterNames.map((name) => [name.split(".")[0], name]),
  );
  const requireChapter = (number, label) => {
    const name = chapterByNumber.get(number);
    if (!name) fail(`${label}: глава ${number} не найдена в каноническом дереве`);
    return name;
  };

  const parts = READING_PARTS.map((part) => ({
    id: part.id,
    title: part.title,
    chapters: part.chapters.map((number) =>
      requireChapter(number, `часть ${part.id}`),
    ),
    extras: (part.extras ?? []).map((extra) => {
      for (const id of extra.articleIds) {
        if (!articleById.has(id)) {
          fail(`часть ${part.id}, раздел ${extra.id}: статья ${id} не найдена`);
        }
      }
      return { id: extra.id, title: extra.title, articleIds: [...extra.articleIds] };
    }),
  }));
  const directorChapters = ['22', '23', '24', '25'].flatMap(number => chapterByNumber.has(number) ? [chapterByNumber.get(number)] : []);
  const directorPart = parts.find(part => part.id === "for-director");
  directorPart.chapters.splice(directorPart.chapters.indexOf(requireChapter("21", "часть for-director")), 0, ...directorChapters);

  // Лендинги классов: статьи главы 08 по группе = русскому имени класса.
  const classChapterPrefix = "08.";
  const levelArticlesByGroup = new Map();
  for (const article of articles) {
    if (!article.chapter.startsWith(classChapterPrefix)) continue;
    const list = levelArticlesByGroup.get(article.group) ?? [];
    list.push(article);
    levelArticlesByGroup.set(article.group, list);
  }
  const classEntities = entities
    .filter((entity) => entity.kind === "class")
    .sort((a, b) => compareStrings(a.id, b.id));
  const classLandings = [];
  for (const classEntity of classEntities) {
    const levels = [...(levelArticlesByGroup.get(classEntity.name) ?? [])].sort(
      compareLevelArticles,
    );
    if (levels.length === 0) {
      fail(`класс ${classEntity.id}: нет статей-уровней в главе 08`);
    }
    const levelIds = new Set(levels.map((article) => article.id));
    const features = entities
      .filter(
        (entity) =>
          entity.kind === "feature" && levelIds.has(entity.source.articleId),
      )
      .map((entity) => entity.id)
      .sort(compareStrings);
    const abilities = entities
      .filter(
        (entity) =>
          entity.kind === "ability" && levelIds.has(entity.source.articleId),
      )
      .map((entity) => entity.id)
      .sort(compareStrings);
    classLandings.push({
      classId: classEntity.id,
      slug: classEntity.id.slice("class.".length),
      name: classEntity.name,
      levelArticleIds: levels.map((article) => article.id),
      featureIds: features,
      abilityIds: abilities,
    });
  }
  const assignedLevelIds = new Set(
    classLandings.flatMap((landing) => landing.levelArticleIds),
  );
  for (const [group, list] of levelArticlesByGroup) {
    if (list.some((article) => !assignedLevelIds.has(article.id))) {
      fail(
        `глава 08, группа «${group}»: статьи без сущности класса (нет лендинга)`,
      );
    }
  }

  const reference = REFERENCE_SECTIONS.map((section) => {
    if (section.kind === "articles") {
      const chapter = requireChapter(section.chapter, `справочник ${section.id}`);
      const prefix = `${chapter.split(".")[0]}.`;
      const items = articles
        .filter(
          (article) =>
            article.chapter.startsWith(prefix) &&
            article.blocks.some(
              (block) =>
                block.type === "entity" &&
                entityById.get(block.ref)?.kind === section.entityKind,
            ),
        )
        .sort((a, b) => compareStrings(a.id, b.id))
        .map((article) => article.id);
      if (items.length === 0) {
        fail(`справочник ${section.id}: в главе ${chapter} нет статей с сущностями «${section.entityKind}»`);
      }
      return { id: section.id, title: section.title, kind: "articles", items };
    }
    if (section.kind === "catalog") {
      const entityKind = CATALOG_ENTITY_KINDS[section.catalogKind];
      return {
        id: section.id,
        title: section.title,
        kind: "catalog",
        catalogKind: section.catalogKind,
        count: entities.filter((entity) => entity.kind === entityKind).length,
      };
    }
    if (section.kind === "classes") {
      return {
        id: section.id,
        title: section.title,
        kind: "classes",
        count: classLandings.length,
      };
    }
    return { id: section.id, title: section.title, kind: "glossary" };
  });
  for (const [id, title, kind] of [['monsters', 'Монстры', 'monster'], ['retainers', 'Помощники', 'retainer'], ['terrain', 'Местность', 'terrain']]) {
    const items = articles.filter(article => article.blocks.some(block => block.type === 'entity' && entityById.get(block.ref)?.kind === kind)).map(article => article.id);
    if (items.length) reference.push({ id, title, kind: 'articles', items });
  }

  // Каждая статья должна быть достижима: из чтения, из Справочника или из
  // главы-источника каталога. Иначе оглавление молча потеряет материал.
  const reachable = new Set();
  const markChapter = (name) => {
    for (const article of articles) {
      if (article.chapter === name) reachable.add(article.id);
    }
  };
  for (const part of parts) {
    part.chapters.forEach(markChapter);
    for (const extra of part.extras) {
      for (const id of extra.articleIds) reachable.add(id);
    }
  }
  for (const section of reference) {
    for (const id of section.items ?? []) reachable.add(id);
  }
  for (const landing of classLandings) {
    for (const id of landing.levelArticleIds) reachable.add(id);
  }
  for (const number of CATALOG_CHAPTER_NUMBERS) {
    const name = chapterByNumber.get(number);
    if (name) markChapter(name);
  }
  const unreachable = articles
    .filter((article) => !reachable.has(article.id))
    .map((article) => article.id);
  if (unreachable.length > 0) {
    fail(`статьи вне навигации: ${unreachable.join(", ")}`);
  }

  return { parts, reference, classLandings };
}

export function buildRules({
  root = REPO_ROOT,
  contentDir = path.join(root, "content/rules"),
  outDir = path.join(root, "src/generated/rules"),
  check = false,
} = {}) {
  const articleFiles = walkJson(path.join(contentDir, "articles"));
  const entityFiles = walkJson(path.join(contentDir, "entities"));
  if (articleFiles.length === 0) {
    fail(`в ${path.relative(root, contentDir)} нет статей`);
  }

  const articles = [];
  const articleById = new Map();
  for (const file of articleFiles) {
    let article;
    try {
      article = readJson(file);
    } catch (error) {
      fail(`${path.relative(root, file)}: ${error.message}`);
    }
    validateArticle(article, path.relative(root, file));
    if (articleById.has(article.id)) {
      fail(`повторяющийся ID статьи ${article.id}`);
    }
    articleById.set(article.id, article);
    articles.push(article);
  }

  const entities = [];
  const entityById = new Map();
  for (const file of entityFiles) {
    let entity;
    try {
      entity = readJson(file);
    } catch (error) {
      fail(`${path.relative(root, file)}: ${error.message}`);
    }
    validateEntity(entity, path.relative(root, file));
    if (entityById.has(entity.id)) {
      fail(`повторяющийся ID сущности ${entity.id}`);
    }
    const sourceArticle = articleById.get(entity.source.articleId);
    if (!sourceArticle) {
      fail(
        `${path.relative(root, file)}: source.articleId ${entity.source.articleId} не существует`,
      );
    }
    if (sourceArticle.path !== entity.source.path) {
      fail(
        `${path.relative(root, file)}: source.path не совпадает со статьёй ${sourceArticle.id}`,
      );
    }
    entityById.set(entity.id, entity);
    entities.push(entity);
  }

  // Editorial English is separate from source originals and does not change IDs.
  const editionFile = path.join(root, "content/english-editions.json");
  if (existsSync(editionFile) && path.resolve(contentDir) === path.join(root, "content/rules")) {
    const edition = readJson(editionFile);
    for (const [id, translated] of Object.entries(edition.entities ?? {})) {
      const entity = entityById.get(id);
      if (!entity || typeof translated.name !== "string" || !translated.name.trim() || typeof translated.text !== "string" || !translated.text.trim()) fail(`некорректный английский перевод сущности ${id}`);
      entity.englishEdition = translated;
    }
    for (const [id, translated] of Object.entries(edition.articles ?? {})) {
      const article = articleById.get(id);
      if (!article || typeof translated.title !== "string" || !translated.title.trim() || !Array.isArray(translated.blocks)) fail(`некорректный английский перевод статьи ${id}`);
      for (const block of translated.blocks) {
        if (block.type === "markdown" && typeof block.text === "string") continue;
        if (block.type === "entity" && entityById.has(block.ref)) continue;
        fail(`некорректный блок английского перевода ${id}`);
      }
      article.englishEdition = translated;
    }
  }

  const referenced = new Set();
  for (const article of articles) {
    for (const block of article.blocks) {
      if (block.type !== "entity") continue;
      referenced.add(block.ref);
      if (!entityById.has(block.ref)) {
        fail(`статья ${article.id} ссылается на неизвестную сущность ${block.ref}`);
      }
    }
  }

  const unreferenced = entities
    .filter((entity) => !referenced.has(entity.id))
    .map((entity) => entity.id)
    .sort(compareStrings);

  prepareDirectorContent(articles, entities);

  const articlePack = new Map();
  for (const article of articles) {
    articlePack.set(article.id, packIdForArticle(article));
  }

  const packArticles = new Map();
  const packEntities = new Map();
  const manifestArticles = [];
  const searchArticles = [];

  for (const article of [...articles].sort((a, b) => compareStrings(a.id, b.id))) {
    const packId = articlePack.get(article.id);
    const rendered = renderArticle(article, entityById, { excludeAppendedMalice: true });
    const headings = manifestHeadings(rendered);
    // Текст в исходном регистре: из него строятся фрагменты выдачи. Манифест
    // содержит только навигацию, поэтому полная проза не грузится при чтении.
    const searchSource = `${article.title} ${article.group} ${article.director ? `${article.originalName ?? ''} ` : ''}${rendered}`
      .replace(/\s+/g, " ")
      .trim();
    const entry = {
      id: article.id,
      title: article.title,
      chapter: article.chapter,
      group: article.group,
      path: article.path,
      packId,
      headings,
      hasText: normalizeSearchText(searchSource).length > 0,
      ...(article.director ? { director: directorIndexMetadata(article) } : {}),
    };
    manifestArticles.push(entry);
    searchArticles.push({ id: article.id, text: searchSource });
    const list = packArticles.get(packId) ?? [];
    list.push(article);
    packArticles.set(packId, list);
  }

  for (const entity of [...entities].sort((a, b) => compareStrings(a.id, b.id))) {
    const packId = articlePack.get(entity.source.articleId);
    const list = packEntities.get(packId) ?? [];
    list.push(entity);
    packEntities.set(packId, list);
  }

  const packIds = [...new Set([...packArticles.keys(), ...packEntities.keys()])].sort(
    compareStrings,
  );
  const packs = new Map();
  for (const packId of packIds) {
    packs.set(packId, {
      schemaVersion: 1,
      articles: [...(packArticles.get(packId) ?? [])].sort((a, b) =>
        compareStrings(a.id, b.id),
      ),
      entities: [...(packEntities.get(packId) ?? [])].sort((a, b) =>
        compareStrings(a.id, b.id),
      ),
    });
  }

  for (const pack of packs.values()) {
    decorateRulesPack(pack);
    for (const entity of pack.entities) {
      if (!entity.director || !["monster", "retainer", "monster-feature"].includes(entity.kind)) continue;
      const english = entity.englishEdition?.text || entity.originalDescription;
      entity.printedCreature = {
        ru: compileCreatureTree(entity.markdown, "ru"),
        ...(english && { en: compileCreatureTree(english, "en") }),
      };
    }
  }

  const deliveryEntities = new Map([...packs.values()].flatMap((pack) =>
    pack.entities.map((entity) => [entity.id, entity])));
  const articleEntitiesByArticleId = new Map();
  const deliveredInOwnArticle = new Set();

  for (const pack of packs.values()) {
    for (const article of pack.articles) {
      const refs = new Set([...article.blocks, ...(article.englishEdition?.blocks ?? [])].filter((block) => block.type === "entity").map((block) => block.ref));
      for (const ref of refs) {
        for (const signature of deliveryEntities.get(ref)?.englishSignatures ?? []) refs.add(signature.ref);
      }
      const articleEntities = [...refs]
        .map((id) => deliveryEntities.get(id))
        .filter((entity) => !isAppendedMaliceRef(article, entity));
      if (articleEntities.some((entity) => !entity)) throw new Error(`Missing article entity: ${article.id}`);
      articleEntitiesByArticleId.set(article.id, articleEntities);
      for (const entity of articleEntities) {
        if (entity.source.articleId === article.id) deliveredInOwnArticle.add(entity.id);
      }
    }
  }

  const manifestEntityMap = {};
  for (const entity of [...entities].sort((a, b) => compareStrings(a.id, b.id))) {
    manifestEntityMap[entity.id] = {
      packId: articlePack.get(entity.source.articleId),
      kind: entity.kind,
      ...(deliveredInOwnArticle.has(entity.id)
        ? { articleId: entity.source.articleId }
        : {}),
    };
  }

  const reading = buildReadingStructure({
    articles,
    articleById,
    entities,
    entityById,
    fail,
  });

  const manifest = {
    schemaVersion: 1,
    articles: manifestArticles,
    entities: manifestEntityMap,
    parts: reading.parts,
    reference: reading.reference,
    classLandings: reading.classLandings,
  };

  const searchIndex = {
    schemaVersion: 1,
    articles: searchArticles,
  };

  const expected = new Map();
  expected.set(path.join(outDir, "manifest.json"), jsonText(manifest));
  // Heading anchors are deterministic; avoid shipping both title and its long
  // Cyrillic slug in the initial navigation bundle. Keep the full manifest for
  // tooling and validate runtime reconstruction against it.
  expected.set(path.join(outDir, "navigation.json"), JSON.stringify({
    ...manifest,
    entities: {},
    articles: manifest.articles.map(entry => ({
      ...entry, headings: entry.headings.map(({ title, level }) => ({ title, level })),
    })),
  }) + "\n");
  // Entity → article/pack map is only needed on demand (loadRuleEntity / cross-pack refs).
  expected.set(path.join(outDir, "entity-index.json"), JSON.stringify(manifestEntityMap) + "\n");
  expected.set(path.join(outDir, "search.json"), JSON.stringify(searchIndex) + "\n");
  // Separate lazy lookup keeps English titles out of the initial navigation bundle.
  const englishTitles = Object.fromEntries([...packs.values()]
    .flatMap((pack) => pack.articles)
    .filter((article) => (article.englishEdition?.title ?? article.originalName)?.trim())
    .sort((a, b) => compareStrings(a.id, b.id))
    .map((article) => [article.id, article.englishEdition?.title ?? article.originalName]));
  expected.set(path.join(outDir, "english-titles.json"), jsonText(englishTitles));
  // Article excerpts can be shorter than the translated chapter. Index each
  // referenced entity as well, keeping the same article IDs for result links.
  const englishSearch = [...articles].sort((a, b) => compareStrings(a.id, b.id)).map(article => {
    const passages = new Set();
    const blocks = article.englishEdition?.blocks ?? article.blocks;
    if (article.englishEdition?.title) passages.add(article.englishEdition.title);
    for (const block of blocks) if (block.type === "markdown") {
      if (article.englishEdition) passages.add(block.text);
      else if (block.originalText) passages.add(block.originalText);
    }
    for (const rule of [article, ...blocks.flatMap(block => {
      if (block.type !== "entity") return [];
      const entity = entityById.get(block.ref);
      if (isAppendedMaliceRef(article, entity)) return [];
      return [entity];
    })]) {
      if (rule?.englishEdition?.name) passages.add(rule.englishEdition.name);
      if (rule?.englishEdition?.text) passages.add(rule.englishEdition.text);
      if (rule?.originalName) passages.add(rule.originalName);
      if (rule?.originalDescription) passages.add(rule.originalDescription);
    }
    return { id: article.id, text: [...passages].join(" ").replace(/\s+/g, " ").trim() };
  });
  expected.set(path.join(outDir, "search-en.json"), JSON.stringify({ schemaVersion: 1, articles: englishSearch }) + "\n");

  // Only emit packs for entities that are not delivered in any article shard
  // (e.g. class aggregates and unreferenced entities). All article-backed
  // entities are loaded from their article shard directly.
  const emittedPackIds = [];
  for (const [packId, pack] of [...packs.entries()].sort((a, b) =>
    compareStrings(a[0], b[0]),
  )) {
    const standaloneEntities = pack.entities.filter(
      (entity) => !deliveredInOwnArticle.has(entity.id),
    );
    if (standaloneEntities.length === 0) continue;
    emittedPackIds.push(packId);
    expected.set(
      path.join(outDir, "packs", `${packId}.json`),
      deliveryPackText({
        schemaVersion: 1,
        articles: [],
        entities: standaloneEntities,
      }),
    );
  }

  // Emit shared group Malice entities once per groupSlug instead of inlining
  // them into every monster statblock article.
  const maliceByGroup = new Map();
  for (const entity of deliveryEntities.values()) {
    if (
      entity.kind !== "monster-feature"
      || !entity.director?.groupSlug
      || !entity.id.includes("malice")
    ) {
      continue;
    }
    const list = maliceByGroup.get(entity.director.groupSlug) ?? [];
    list.push(entity);
    maliceByGroup.set(entity.director.groupSlug, list);
  }
  for (const [groupSlug, groupEntities] of [...maliceByGroup.entries()].sort((a, b) =>
    compareStrings(a[0], b[0]),
  )) {
    expected.set(
      path.join(outDir, "malice", `${groupSlug}.json`),
      deliveryPackText({
        schemaVersion: 1,
        articles: [],
        entities: [...groupEntities].sort((a, b) => compareStrings(a.id, b.id)),
      }),
    );
  }

  // A reader needs one article and its referenced entities, not an entire chapter.
  // Reuse decorated pack records so original text and identifiers remain identical.
  for (const pack of packs.values()) {
    for (const article of pack.articles) {
      const articleEntities = articleEntitiesByArticleId.get(article.id) ?? [];
      // Avoid duplicating originalDescription on the article wrapper when a
      // compiled creature entity in the same payload already carries it verbatim.
      const articleOrig = article.originalDescription?.trim();
      const duplicateCreatureOriginal = Boolean(
        articleOrig
        && articleEntities.some(
          (entity) =>
            entity.printedCreature
            && entity.originalDescription?.trim() === articleOrig,
        ),
      );
      let deliveryArticle = article;
      if (duplicateCreatureOriginal) {
        const { originalDescription: _dup, ...rest } = article;
        deliveryArticle = rest;
      }
      expected.set(
        path.join(outDir, "articles", `${article.id}.json`),
        deliveryPackText({
          schemaVersion: 1,
          articles: [deliveryArticle],
          entities: articleEntities,
        }),
      );
    }
  }

  const differences = [];
  if (check) {
    const actualFiles = walkJson(outDir);
    const actual = new Set(actualFiles);
    for (const [file, text] of expected) {
      if (!actual.has(file)) {
        differences.push(`отсутствует ${path.relative(root, file)}`);
        continue;
      }
      let current = "";
      try {
        current = readFileSync(file, "utf8");
      } catch {
        current = "";
      }
      if (current !== text) {
        differences.push(`отличается ${path.relative(root, file)}`);
      }
    }
    for (const file of actualFiles) {
      if (!expected.has(file)) {
        differences.push(`лишний ${path.relative(root, file)}`);
      }
    }
    differences.sort(compareStrings);
  } else {
    for (const sub of ["packs", "articles", "malice"]) {
      const directory = path.join(outDir, sub);
      try {
        for (const entry of readdirSync(directory)) {
          const full = path.join(directory, entry);
          if (entry.endsWith(".json") && !expected.has(full)) {
            rmSync(full, { force: true });
          }
        }
      } catch {
        /* каталога ещё нет — writeJsonText создаст его */
      }
    }
    for (const [file, text] of expected) {
      writeJsonText(file, text);
    }
  }

  const stats = {
    articles: articles.length,
    entities: entities.length,
    packs: emittedPackIds.length,
    classes: reading.classLandings.length,
    unreferenced,
    bytes: [...expected.values()].reduce(
      (sum, text) => sum + Buffer.byteLength(text, "utf8"),
      0,
    ),
    searchBytes: Buffer.byteLength(
      expected.get(path.join(outDir, "search.json")),
      "utf8",
    ),
  };

  return {
    manifest,
    packs,
    stats,
    expected,
    differences,
    ok: differences.length === 0,
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }
  const root = path.resolve(options.root ?? REPO_ROOT);
  const contentDir = path.resolve(
    options.content ?? path.join(root, "content/rules"),
  );
  const outDir = path.resolve(
    options.out ?? path.join(root, "src/generated/rules"),
  );
  const result = buildRules({
    root,
    contentDir,
    outDir,
    check: options.check,
  });
  console.log("=== build-rules ===");
  console.log(`Статей:       ${result.stats.articles}`);
  console.log(`Сущностей:    ${result.stats.entities}`);
  console.log(`Пакетов:      ${result.stats.packs}`);
  console.log(`Классов:      ${result.stats.classes} лендингов`);
  console.log(`Размер:       ${(result.stats.bytes / 1024).toFixed(1)} КБ`);
  console.log(
    `Поиск:        ${(result.stats.searchBytes / 1024).toFixed(1)} КБ (лениво)`,
  );
  if (result.stats.unreferenced.length > 0) {
    console.log(
      `Без ссылок:   ${result.stats.unreferenced.length} (${result.stats.unreferenced
        .slice(0, 5)
        .join(", ")}${result.stats.unreferenced.length > 5 ? "…" : ""})`,
    );
  }
  if (options.check) {
    if (result.ok) {
      console.log("Проверка:     собранные файлы совпадают с каноническими.");
    } else {
      console.log(`Расхождения: ${result.differences.length}`);
      for (const difference of result.differences.slice(0, 20)) {
        console.log(`  - ${difference}`);
      }
      if (result.differences.length > 20) {
        console.log(`  … ещё ${result.differences.length - 20}`);
      }
      process.exitCode = 1;
    }
  } else {
    console.log(`Каталог:      ${path.relative(root, outDir)}`);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
