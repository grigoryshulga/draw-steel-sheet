import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { CATALOG, GLOSSARY, plainSummary } from "../src/data/library";
import { READING_CATALOG, READING_GLOSSARY } from "../src/rules/consumer-reading";
import { REFERENCE_PREVIEW } from "../src/rules/consumer-reference-preview";
import { CANONICAL_LEVEL_UP_RULES } from "../src/rules/consumer-level-up";
import { LEVEL_UP_GRANTS } from "../src/rules/consumer-level-up-grants";
import type { RuleManifest, RulePack } from "../src/rules/schema";
import { CANONICAL_BUILDER_DATA } from "../src/rules/consumer-builder";
import { CANONICAL_KITS } from "../src/rules/consumer-kits";

const read = (name: string) => JSON.parse(readFileSync(path.join("src/generated/rules", name), "utf8"));

describe("compact reading delivery", () => {
  it("preserves every link target and the exact tooltip text", () => {
    expect(READING_CATALOG).toEqual(CATALOG.map(({ id, kind, name, articleId, heading }) => ({ id, kind, name, articleId, heading })));
    expect(READING_GLOSSARY).toEqual(GLOSSARY.map(({ id, name, english, markdown }) => ({ id, name, english, summary: plainSummary(markdown) })));
  });

  it("preserves the reference list and search fields without builder choices", () => {
    expect(REFERENCE_PREVIEW.ancestries).toEqual(CANONICAL_BUILDER_DATA.ancestries.map(({ articleId, name, summary, signature, originalName, originalId }) => ({ articleId, name, summary, signature, originalName, originalId })));
    expect(REFERENCE_PREVIEW.careers).toEqual(CANONICAL_BUILDER_DATA.careers.map(({ articleId, name, benefits, originalName, originalId }) => ({ articleId, name, benefits, originalName, originalId })));
    expect(REFERENCE_PREVIEW.classes).toEqual(CANONICAL_BUILDER_DATA.classes.map(({ name, summary, basics, originalName, originalId }) => ({ name, summary, basics, originalName, originalId })));
    expect(REFERENCE_PREVIEW.kits).toEqual(CANONICAL_KITS.flatMap((kit) => [kit, ...(kit.variants ?? [])]).map((kit) => ({
      id: kit.id, name: kit.name, summary: kit.summary, equipment: kit.equipment,
      signatureAbility: kit.signatureAbility, familyId: kit.familyId ?? "",
      animalForm: kit.animalForm ?? "", storm: kit.storm ?? "", damageType: kit.damageType ?? "", originalName: kit.originalName ?? "", originalId: kit.originalId ?? "",
    })));
    expect(REFERENCE_PREVIEW.kits.every((kit) => !("growingFerocity" in kit) && !("originalDescription" in kit))).toBe(true);
  });

  it("keeps all subclass grant identities without unrelated level-up data", () => {
    expect(LEVEL_UP_GRANTS).toEqual(CANONICAL_LEVEL_UP_RULES.map(({ className, level, grantedAbilities }) =>
      ({ className, level, ...(grantedAbilities ? { grantedAbilities } : {}) })));
  });

  it("ships each complete article with its own entities, shared Malice, and compact unreferenced packs", () => {
    const manifest = read("manifest.json") as RuleManifest;
    const maliceByGroup = new Map<string, Map<string, unknown>>();
    for (const file of readdirSync("src/generated/rules/malice").filter((name) => name.endsWith(".json"))) {
      const pack = read(`malice/${file}`) as RulePack;
      maliceByGroup.set(file.replace(/\.json$/, ""), new Map(pack.entities.map((entity) => [entity.id, entity])));
    }
    const packFiles = readdirSync("src/generated/rules/packs").filter((name) => name.endsWith(".json"));
    const packEntities = new Map<string, Set<string>>();
    for (const file of packFiles) {
      const pack = read(`packs/${file}`) as RulePack;
      packEntities.set(file.replace(/\.json$/, ""), new Set(pack.entities.map((entity) => entity.id)));
    }
    for (const entry of manifest.articles) {
      const single = read(`articles/${entry.id}.json`) as RulePack;
      expect(single.articles, entry.id).toHaveLength(1);
      const article = single.articles[0];
      expect(article.id, entry.id).toBe(entry.id);
      const localIds = new Set(single.entities.map((entity) => entity.id));
      const refs = [...new Set([...article.blocks, ...(article.englishEdition?.blocks ?? [])].filter((block) => block.type === "entity").map((block) => block.ref))];
      const groupMalice = article.director?.groupSlug ? maliceByGroup.get(article.director.groupSlug) : undefined;
      for (const ref of refs) {
        const resolved = localIds.has(ref) || Boolean(groupMalice?.has(ref));
        expect(resolved, `${entry.id} -> ${ref}`).toBe(true);
      }
    }
    for (const [id, target] of Object.entries(manifest.entities) as [string, { packId: string; articleId?: string }][]) {
      if (target.articleId) {
        expect(existsSync(path.join("src/generated/rules/articles", `${target.articleId}.json`)), id).toBe(true);
      } else {
        expect(packEntities.get(target.packId)?.has(id), id).toBe(true);
      }
    }
  });
});
