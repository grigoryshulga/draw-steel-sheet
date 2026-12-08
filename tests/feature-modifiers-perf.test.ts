import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ANCESTRY_FEATURE_RULES } from "../src/data/ancestry-feature-rules";
import { FEATURE_MECHANICS } from "../src/data/class-features/mechanics";
import { GENERATED_CLASS_FEATURES } from "../src/data/class-features/skeleton";
import type { FeatureEffect } from "../src/data/class-features/types";
import { invalidateClassFeatureRegistry } from "../src/lib/class-features";
import {
  applyDamage as mathApplyDamage,
  clamp as mathClamp,
} from "../src/lib/damage-math";
import { createCharacter } from "../src/lib/defaults";
import {
  effectiveCharacteristics,
  featureCharacteristicBonus,
  featureDamageImmunities,
  featureStatBonus,
  featureStatContributions,
} from "../src/lib/feature-modifiers";
import {
  applyDamage as rulesApplyDamage,
  clamp as rulesClamp,
  evaluateAbilityDamage,
  evaluateDamage,
  surgeDamage,
  surgeDamageTotal,
} from "../src/lib/rules";
import type { Ability, Character, InventoryItem } from "../src/types";

const TEST_FEATURE_ID = "fury.feature.1.perf-cache-test";
const TEST_ANCESTRY_RULE_ID = "test.ancestry.perf-cache-rule";

function makeHero(overrides: Partial<Character> = {}): Character {
  const hero = createCharacter({
    className: "Цензор",
    ancestry: "Дварф",
    level: 8,
  });
  hero.subclass = "Идеал";
  hero.characteristics = {
    might: 3,
    agility: 1,
    reason: 0,
    intuition: 2,
    presence: 2,
  };
  hero.automation = {
    enabled: true,
    adjustments: {},
    ancestryTraits: [],
    ancestryTraitIds: ["feature.trait.dwarf.grounded"],
    classFeatureSelections: { "censor.domain": "Солнце" },
  };
  return { ...hero, ...overrides };
}

function makeAbility(overrides: Partial<Ability> = {}): Ability {
  return {
    id: "perf-ability",
    name: "Тестовый удар",
    flavor: "",
    actionType: "main",
    kind: "signature",
    keywords: ["Оружие", "Ближний", "Дальний"],
    distance: "Ближний 1 или дальний 5",
    target: "Одно существо",
    rollCharacteristics: ["might"],
    preferredCharacteristic: "might",
    rollBonus: 0,
    resourceCost: 0,
    trigger: "",
    tiers: [
      { damage: "4 + M или P", effect: "" },
      { damage: "7 + M или P", effect: "" },
      { damage: "10 + M или P", effect: "" },
    ],
    effect: "",
    source: "",
    notes: "",
    ...overrides,
  };
}

function withTemporaryClassFeature<T>(
  className: string,
  effects: FeatureEffect[],
  run: () => T,
): T {
  GENERATED_CLASS_FEATURES.push({
    id: TEST_FEATURE_ID,
    className,
    level: 1,
    name: "Тестовая особенность кэша",
    articleId: "test",
    description: "",
  });
  FEATURE_MECHANICS[TEST_FEATURE_ID] = { kinds: ["bonus"], effects };
  invalidateClassFeatureRegistry();
  try {
    return run();
  } finally {
    const index = GENERATED_CLASS_FEATURES.findIndex(
      (feature) => feature.id === TEST_FEATURE_ID,
    );
    if (index >= 0) GENERATED_CLASS_FEATURES.splice(index, 1);
    delete FEATURE_MECHANICS[TEST_FEATURE_ID];
    invalidateClassFeatureRegistry();
  }
}

describe("feature-modifiers caching and invalidation", () => {
  it("returns identical results on repeated calls and isolates returned copies from mutation", () => {
    const hero = makeHero();
    const firstChars = effectiveCharacteristics(hero);
    const secondChars = effectiveCharacteristics(hero);
    expect(secondChars).toEqual(firstChars);
    expect(firstChars).not.toBe(hero.characteristics);

    // Mutating the caller's object must never poison the cache.
    firstChars.might = 999;
    expect(effectiveCharacteristics(hero).might).toBe(3);

    const firstImmunities = featureDamageImmunities(hero);
    const secondImmunities = featureDamageImmunities(hero);
    expect(secondImmunities).toEqual(firstImmunities);
    expect(firstImmunities).toHaveLength(1);
    expect(firstImmunities[0]).toMatchObject({
      types: ["огонь"],
      value: 8,
    });

    // Mutating the returned array or types list must never poison the cache.
    firstImmunities[0].types.push("холод");
    firstImmunities.push({
      sourceId: "fake",
      sourceName: "Fake",
      types: ["яд"],
      value: 99,
    });
    expect(featureDamageImmunities(hero)).toEqual([
      expect.objectContaining({ types: ["огонь"], value: 8 }),
    ]);

    expect(featureStatBonus(hero, "stability")).toBe(1);
    expect(featureStatBonus(hero, "stability")).toBe(1);

    const strike = makeAbility();
    const dmg1 = evaluateAbilityDamage(strike, 2, hero, 2, true);
    const dmg2 = evaluateAbilityDamage(strike, 2, hero, 2, true);
    expect(dmg2).toEqual(dmg1);
    expect(dmg1.values).toEqual([15 + 6]); // 7 + 3 (M) + 5 (Sun) + 2*3 (surges)
  });

  it("updates cleanly across new character references for inventory, automation, characteristics and class changes", () => {
    const base = makeHero();
    expect(featureStatBonus(base, "stamina")).toBe(0);
    expect(featureStatBonus(base, "stability")).toBe(1);
    expect(featureDamageImmunities(base)).toHaveLength(1);

    // 1. Inventory change with order-independent deduplication.
    const itemA: InventoryItem = {
      id: "ring-1",
      name: "Кольцо стойкости",
      category: "treasure",
      qty: 1,
      notes: "тест",
      equipped: true,
      effects: [
        { field: "speed", value: 1 },
        { field: "stamina", value: 4 },
      ],
    };
    const itemADupReordered: InventoryItem = {
      ...itemA,
      id: "ring-2",
      effects: [
        { field: "stamina", value: 4 },
        { field: "speed", value: 1 },
      ],
    };
    const itemDistinct: InventoryItem = {
      ...itemA,
      id: "cloak-1",
      name: "Плащ стойкости",
      effects: [{ field: "stamina", value: 3 }],
    };

    const withItems: Character = {
      ...base,
      inventory: [itemA, itemADupReordered, itemDistinct],
    };
    expect(featureStatBonus(withItems, "stamina")).toBe(7); // 4 (deduped) + 3
    expect(featureStatBonus(withItems, "speed")).toBe(1); // deduped
    expect(featureStatContributions(withItems, "stamina")).toEqual([
      { sourceId: "item:ring-1", sourceName: "Кольцо стойкости", value: 4 },
      { sourceId: "item:cloak-1", sourceName: "Плащ стойкости", value: 3 },
    ]);

    // Unequipping one item updates immediately on a new reference.
    const unequipped: Character = {
      ...withItems,
      inventory: withItems.inventory.map((entry) =>
        entry.id === "cloak-1" ? { ...entry, equipped: false } : entry,
      ),
    };
    expect(featureStatBonus(unequipped, "stamina")).toBe(4);

    // 2. Automation toggle.
    const disabled: Character = {
      ...withItems,
      automation: { ...withItems.automation!, enabled: false },
    };
    expect(featureStatBonus(disabled, "stamina")).toBe(0);
    expect(featureStatBonus(disabled, "stability")).toBe(0);
    expect(featureDamageImmunities(disabled)).toEqual([]);
    expect(
      featureDamageImmunities(disabled, { includeWhenAutomationOff: true }),
    ).toEqual([expect.objectContaining({ types: ["огонь"], value: 8 })]);

    // 3. Characteristic edit.
    const stronger: Character = {
      ...base,
      characteristics: { ...base.characteristics, might: 5 },
    };
    expect(effectiveCharacteristics(stronger).might).toBe(5);
    expect(surgeDamage(stronger)).toBe(5);
    expect(surgeDamageTotal(stronger, 0)).toBe(0);
    expect(surgeDamageTotal(stronger, 2)).toBe(10);
    expect(evaluateDamage("4 + M или P", stronger).values).toEqual([9]);

    // 4. Class change.
    const changedClass: Character = {
      ...base,
      className: "Неистовый",
      subclass: "Берсерк",
      level: 10,
      automation: {
        ...base.automation!,
        classFeatureSelections: { "fury.aspect": "Берсерк" },
      },
    };
    const furyImmunities = featureDamageImmunities(changedClass);
    expect(furyImmunities).toHaveLength(1);
    expect(furyImmunities[0].value).toBe(6); // 2 × Might (3)
  });

  it("handles in-place mutations on the same character reference safely", () => {
    const hero = makeHero();
    expect(effectiveCharacteristics(hero).might).toBe(3);
    expect(featureDamageImmunities(hero)).toHaveLength(1);

    hero.characteristics.might = 5;
    expect(effectiveCharacteristics(hero).might).toBe(5);

    hero.automation = { ...hero.automation!, enabled: false };
    expect(featureStatBonus(hero, "stability")).toBe(0);
    expect(featureDamageImmunities(hero)).toEqual([]);
    expect(
      featureDamageImmunities(hero, { includeWhenAutomationOff: true }),
    ).toHaveLength(1);
  });

  it("invalidates all caches cleanly when invalidateClassFeatureRegistry() is called", () => {
    const hero = createCharacter({ className: "Неистовый", level: 1 });
    hero.characteristics.might = 2;
    hero.automation = {
      enabled: true,
      adjustments: {},
      ancestryTraits: [],
    };

    // Prime all caches on this exact character instance before registry change.
    expect(effectiveCharacteristics(hero).might).toBe(2);
    expect(featureCharacteristicBonus(hero, "might")).toBe(0);
    expect(featureStatBonus(hero, "stamina")).toBe(0);
    expect(featureDamageImmunities(hero)).toEqual([]);

    withTemporaryClassFeature(
      "Неистовый",
      [
        { kind: "characteristic", key: "might", value: 2 },
        { kind: "field", field: "stamina", value: 5 },
        { kind: "damageImmunity", types: ["холод"], value: 7 },
      ],
      () => {
        expect(effectiveCharacteristics(hero).might).toBe(4);
        expect(featureCharacteristicBonus(hero, "might")).toBe(2);
        expect(featureStatBonus(hero, "stamina")).toBe(5);
        expect(featureDamageImmunities(hero)).toEqual([
          expect.objectContaining({
            sourceId: TEST_FEATURE_ID,
            types: ["холод"],
            value: 7,
          }),
        ]);
      },
    );

    // After cleanup + invalidateClassFeatureRegistry(), the same reference sees base values again.
    expect(effectiveCharacteristics(hero).might).toBe(2);
    expect(featureCharacteristicBonus(hero, "might")).toBe(0);
    expect(featureStatBonus(hero, "stamina")).toBe(0);
    expect(featureDamageImmunities(hero)).toEqual([]);
  });

  it("rebuilds ancestry index when ANCESTRY_FEATURE_RULES changes", () => {
    const hero = createCharacter({ ancestry: "Дварф" });
    hero.automation = {
      enabled: true,
      adjustments: {},
      ancestryTraits: [],
      ancestryTraitIds: [TEST_ANCESTRY_RULE_ID],
    };

    expect(featureStatBonus(hero, "disengage")).toBe(0);

    ANCESTRY_FEATURE_RULES.push({
      id: TEST_ANCESTRY_RULE_ID,
      name: "Тестовый отход",
      ancestryName: "Дварф",
      description: "",
      effects: [{ kind: "field", field: "disengage", value: 3 }],
    });
    try {
      expect(featureStatBonus(hero, "disengage")).toBe(3);
    } finally {
      const idx = ANCESTRY_FEATURE_RULES.findIndex(
        (rule) => rule.id === TEST_ANCESTRY_RULE_ID,
      );
      if (idx >= 0) ANCESTRY_FEATURE_RULES.splice(idx, 1);
    }

    expect(featureStatBonus(hero, "disengage")).toBe(0);
  });
});

describe("damage-math extraction and scenes import boundary", () => {
  it("re-exports clamp and applyDamage from rules.ts identically to damage-math.ts", () => {
    expect(rulesClamp).toBe(mathClamp);
    expect(rulesApplyDamage).toBe(mathApplyDamage);
    expect(mathClamp(5, 1, 3)).toBe(3);
    expect(mathApplyDamage(20, 4, 7)).toEqual({
      stamina: 17,
      temp: 0,
      absorbed: 4,
    });
  });

  it("ensures src/lib/tables/scenes.ts does not import ../rules", () => {
    const scenesPath = path.resolve(process.cwd(), "src/lib/tables/scenes.ts");
    const source = readFileSync(scenesPath, "utf8");
    expect(source).not.toMatch(/from\s+["']\.\.\/rules["']/);
    expect(source).toMatch(/from\s+["']\.\.\/damage-math["']/);
  });
});
