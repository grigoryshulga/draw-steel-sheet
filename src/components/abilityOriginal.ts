import { useEffect, useState } from "react";
import { basicActionSource } from "../data/templates";
import { canonicalAbilityId } from "../data/originals";
import type { Ability } from "../types";

const EMPTY_CATALOG: Ability[] = [];
const RULE_FIELDS: readonly (keyof Ability)[] = [
  "name",
  "flavor",
  "actionType",
  "kind",
  "keywords",
  "weaponMode",
  "distance",
  "target",
  "rollCharacteristics",
  "rollBonus",
  "resourceCost",
  "trigger",
  "tiers",
  "effect",
];

interface CatalogIndex {
  byId: Map<string, Ability>;
  byOriginalId: Map<string, Ability[]>;
  byName: Map<string, Ability[]>;
  originals: WeakMap<Ability, Ability | undefined>;
}

const catalogIndices = new WeakMap<Ability[], CatalogIndex>();

function getCatalogIndex(catalog: Ability[]): CatalogIndex {
  let index = catalogIndices.get(catalog);
  if (index) return index;
  const byId = new Map<string, Ability>();
  const byOriginalId = new Map<string, Ability[]>();
  const byName = new Map<string, Ability[]>();
  for (let i = 0; i < catalog.length; i++) {
    const entry = catalog[i];
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
    if (entry.originalId) {
      let bucket = byOriginalId.get(entry.originalId);
      if (!bucket) {
        bucket = [];
        byOriginalId.set(entry.originalId, bucket);
      }
      bucket.push(entry);
    }
    let byNameBucket = byName.get(entry.name);
    if (!byNameBucket) {
      byNameBucket = [];
      byName.set(entry.name, byNameBucket);
    }
    byNameBucket.push(entry);
  }
  index = { byId, byOriginalId, byName, originals: new WeakMap() };
  catalogIndices.set(catalog, index);
  return index;
}

function equalValue(rawA: unknown, rawB: unknown): boolean {
  const a = rawA ?? null;
  const b = rawB ?? null;
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!equalValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  let countA = 0;
  for (const key in objA) {
    if (!Object.prototype.hasOwnProperty.call(objA, key)) continue;
    const valA = objA[key];
    if (valA === undefined) continue;
    countA++;
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    const valB = objB[key];
    if (valB === undefined || !equalValue(valA, valB)) return false;
  }
  let countB = 0;
  for (const key in objB) {
    if (Object.prototype.hasOwnProperty.call(objB, key) && objB[key] !== undefined) {
      countB++;
    }
  }
  return countA === countB;
}

function fieldsMatch(ability: Ability, candidate: Partial<Ability>, skipName = false): boolean {
  for (let i = 0; i < RULE_FIELDS.length; i++) {
    const field = RULE_FIELDS[i];
    if (skipName && field === "name") continue;
    if (!equalValue(ability[field], candidate[field])) return false;
  }
  return true;
}

// Only associate a saved ability with its source when its rule fields still match.
let catalogCache: Ability[] | undefined;
let catalogPromise: Promise<Ability[]> | undefined;

export function useAbilityCatalog(enabled = true): Ability[] {
  const [catalog, setCatalog] = useState<Ability[]>(() =>
    enabled && catalogCache ? catalogCache : EMPTY_CATALOG,
  );
  useEffect(() => {
    if (!enabled) return;
    if (catalogCache) {
      if (catalog !== catalogCache) setCatalog(catalogCache);
      return;
    }
    let active = true;
    catalogPromise ??= import("../data/compendium").then(({ ABILITY_COMPENDIUM }) => {
      catalogCache = ABILITY_COMPENDIUM;
      return ABILITY_COMPENDIUM;
    });
    void catalogPromise
      .then((entries) => {
        if (active) setCatalog(entries);
      })
      .catch(() => {
        catalogPromise = undefined;
      });
    return () => {
      active = false;
    };
  }, [enabled, catalog]);
  return enabled ? (catalogCache ?? catalog) : EMPTY_CATALOG;
}

export function useAbilityOriginal(
  ability: Ability,
  canonical = false,
  enabled = true,
): Ability | undefined {
  const hasCanonicalOriginal = Boolean(canonical && ability.originalDescription?.trim());
  const catalog = useAbilityCatalog(enabled && !hasCanonicalOriginal);
  if (!enabled) return undefined;
  return hasCanonicalOriginal ? ability : findAbilityOriginal(ability, catalog);
}

export function findAbilityOriginal(ability: Ability, catalog: Ability[]): Ability | undefined {
  const index = getCatalogIndex(catalog);
  if (index.originals.has(ability)) return index.originals.get(ability);

  const starter = basicActionSource(ability);
  if (starter && fieldsMatch(ability, starter.template as Partial<Ability>, true)) {
    const result: Ability = {
      ...ability,
      id: starter.id,
      originalName: starter.name,
      originalDescription: starter.description,
    };
    index.originals.set(ability, result);
    return result;
  }

  const id = canonicalAbilityId(ability.id);
  const exact = index.byId.get(id);
  let match: Ability | undefined;
  if (exact) {
    if (fieldsMatch(ability, exact) && exact.originalDescription?.trim()) {
      match = exact;
    }
  } else {
    const candidates = ability.originalId
      ? (index.byOriginalId.get(ability.originalId) ?? EMPTY_CATALOG)
      : (index.byName.get(ability.name) ?? EMPTY_CATALOG);
    for (let i = 0; i < candidates.length; i++) {
      const entry = candidates[i];
      if (!fieldsMatch(ability, entry)) continue;
      if (match) {
        match = undefined;
        break;
      }
      match = entry;
    }
    if (match && !match.originalDescription?.trim()) match = undefined;
  }

  index.originals.set(ability, match);
  return match;
}

/** Resolve names independently of rule text, which may have been edited. */
export function mechanicAbilityName(
  ability: Pick<Ability, "id" | "name" | "originalId"> & { source?: string },
  catalog: Ability[],
): string {
  const starter = basicActionSource(ability);
  if (starter) return starter.name;
  const index = getCatalogIndex(catalog);
  const exact = index.byId.get(canonicalAbilityId(ability.id));
  if (exact) {
    return exact.name === ability.name && exact.originalName ? exact.originalName : ability.name;
  }
  const candidates = ability.originalId
    ? (index.byOriginalId.get(ability.originalId) ?? EMPTY_CATALOG)
    : (index.byName.get(ability.name) ?? EMPTY_CATALOG);
  let match: Ability | undefined;
  for (let i = 0; i < candidates.length; i++) {
    const entry = candidates[i];
    if (entry.name === ability.name && entry.originalName) {
      if (match) return ability.name;
      match = entry;
    }
  }
  return match ? match.originalName! : ability.name;
}
