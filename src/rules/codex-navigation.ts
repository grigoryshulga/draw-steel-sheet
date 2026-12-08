import { searchText } from "../lib/codex";
import { ruleIndex, ruleReading } from "./repository";
import type { RuleClassLanding, RuleIndexEntry, RuleReadingPart, RuleReferenceSection } from "./schema";

/**
 * Навигационный индекс Кодекса поверх манифеста правил.
 *
 * Сам манифест читает репозиторий (`src/rules/repository.ts`): здесь остаётся
 * только то, что нужно для ссылок и оглавления — ID, название, глава, группа,
 * путь, заголовки и признак наличия текста. Проза статьи в навигацию не
 * попадает: её отдаёт `loadRuleArticle` отдельным ленивым пакетом.
 */
export type CodexArticle = RuleIndexEntry;
export const codexIndex: readonly CodexArticle[] = ruleIndex;
/** Book reading excludes creature and terrain sheets, which belong in Reference. */
export const bookIndex: readonly CodexArticle[] = ruleIndex.filter(entry => !entry.director?.glossaryId && !["statblock", "dynamic-terrain"].includes(entry.director?.recordType ?? ""));

/** Части чтения «Читать» из манифеста. */
export const readingParts: readonly RuleReadingPart[] = ruleReading.parts;

const chapterNumberByName = new Map<string, number>();
{
  let number = 1;
  for (const part of readingParts) {
    for (const chapter of part.chapters) {
      if (!chapterNumberByName.has(chapter)) {
        chapterNumberByName.set(chapter, number);
      }
      number += 1;
    }
  }
}

/** Display order is editorial; stored chapter names and article URLs stay stable. */
export function bookChapterNumber(chapter: string): number | undefined {
  return chapterNumberByName.get(chapter);
}

/** Секции Справочника из манифеста. */
export const referenceSections: readonly RuleReferenceSection[] =
  ruleReading.reference;

/** Лендинги классов из манифеста. */
export const classLandings: readonly RuleClassLanding[] =
  ruleReading.classLandings;

/** Куда ведёт ссылка на статью-уровень класса: лендинг + якорь уровня. */
export interface ClassLandingTarget {
  slug: string;
  name: string;
  level: number;
}

const landingBySlug = new Map(classLandings.map((landing) => [landing.slug, landing] as const));
const landingByArticle = new Map<string, ClassLandingTarget>();
for (const landing of classLandings) {
  landing.levelArticleIds.forEach((articleId, index) => {
    landingByArticle.set(articleId, {
      slug: landing.slug,
      name: landing.name,
      level: index + 1,
    });
  });
}

export function classLandingBySlug(slug: string): RuleClassLanding | undefined {
  return landingBySlug.get(slug);
}

/** Статья-уровень класса открывается якорем на лендинге класса. */
export function classLandingForArticle(articleId: string): ClassLandingTarget | undefined {
  return landingByArticle.get(articleId);
}

export function classLandingHref(slug: string, level?: number): string {
  return `#/reference/class/${slug}${level ? `#level-${level}` : ""}`;
}

/** Адрес материала, который открывается вне читалки Кодекса. */
export function codexArticleRedirect(entry: CodexArticle): string | undefined {
  const { director, id } = entry;
  if (director && ["statblock", "dynamic-terrain"].includes(director.recordType)) {
    return `#/catalog/${director.section}/${id}`;
  }
  if (director?.glossaryId) return `#/catalog/glossary#term-${director.glossaryId}`;
  const landing = classLandingForArticle(id);
  if (landing) return classLandingHref(landing.slug, landing.level);
}

const entryById = new Map<string, CodexArticle>(
  ruleIndex.map((entry) => [entry.id, entry] as const),
);
const articleIdByTitle = new Map<string, string>();
for (const entry of codexIndex) {
  const key = searchText(entry.title);
  if (!articleIdByTitle.has(key)) articleIdByTitle.set(key, entry.id);
}

export function codexArticleHref(articleId: string): string {
  const entry = entryById.get(articleId);
  return (entry && codexArticleRedirect(entry)) ?? `#/codex/${articleId}`;
}

/** Ссылка на статью по её точному названию; иначе — общий каталог Кодекса. */
export function codexLink(title: string): string {
  const articleId = articleIdByTitle.get(searchText(title));
  return articleId ? codexArticleHref(articleId) : "#/codex";
}
