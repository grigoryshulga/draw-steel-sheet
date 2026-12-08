import {
  ANCESTRY_FEATURE_RULES,
  ancestryTraitIdsFromNames,
  type AncestryFeatureRule,
} from "../data/ancestry-feature-rules";
import { GENERATED_CLASS_FEATURES } from "../data/class-features/skeleton";
import type {
  FeatureAmount,
  FeatureEffect,
  FeatureField,
  FeatureFilter,
  FeatureStat,
} from "../data/class-features/types";
import type { Ability, Character, CharacteristicKey, InventoryItem } from "../types";
import {
  activeClassFeatureEffects,
  classFeatureRegistryVersion,
} from "./class-features";
import { featureConditionMet } from "./feature-conditions";
import { normalizeItemEffects } from "./item-effects";
import { echelon } from "./progression";
import { normalizeFeatureText as normalize } from "./utils";
import { kitByName } from "../data/kits";

/** Условия фич живут в `feature-conditions`; реэкспорт — для существующих потребителей. */
export { featureConditionMet };

export interface FeatureContribution {
  sourceId: string;
  sourceName: string;
  value: number;
}

/** Один активный источник (выбор класса или черта происхождения) со всеми эффектами. */
interface ActiveFeatureSource {
  sourceId: string;
  sourceName: string;
  effects: FeatureEffect[];
}

/** Прибавка до того, как группы замещения оставят одного победителя. */
interface GroupedContribution extends FeatureContribution {
  stackingGroup?: string;
}

type FieldEffect = Extract<FeatureEffect, { kind: "field" }>;

/**
 * Canonical ancestry selection wins whenever `automation.ancestryTraitIds` is an
 * array, including `[]` (an explicit refusal of the legacy names). Without the
 * field the explicit legacy name mapping is used for the current ancestry.
 */
function selectedAncestryIds(
  character: Character,
  automation: NonNullable<Character["automation"]>,
): readonly string[] {
  const canonical = automation.ancestryTraitIds;
  if (Array.isArray(canonical)) {
    return canonical.filter((id): id is string => typeof id === "string");
  }
  return ancestryTraitIdsFromNames(
    character.ancestry,
    automation.ancestryTraits ?? [],
  );
}

const EMPTY_ANCESTRY_RULES: AncestryFeatureRule[] = [];
const EMPTY_STRING_ENTRIES: readonly (readonly [string, string])[] = [];

/**
 * Lazily-built index of ancestry rules by normalized ancestry name.
 * Rebuilt whenever `ANCESTRY_FEATURE_RULES.length` changes (e.g. in tests).
 */
let indexedAncestryLength = -1;
let ancestryRulesByName = new Map<string, AncestryFeatureRule[]>();

function ancestryRulesFor(ancestry: string): AncestryFeatureRule[] {
  if (indexedAncestryLength !== ANCESTRY_FEATURE_RULES.length) {
    ancestryRulesByName = new Map();
    for (const rule of ANCESTRY_FEATURE_RULES) {
      const key = normalize(rule.ancestryName);
      const bucket = ancestryRulesByName.get(key);
      if (bucket) bucket.push(rule);
      else ancestryRulesByName.set(key, [rule]);
    }
    indexedAncestryLength = ANCESTRY_FEATURE_RULES.length;
  }
  return ancestryRulesByName.get(ancestry) ?? EMPTY_ANCESTRY_RULES;
}

function sameList(
  cached: readonly unknown[] | undefined,
  current: readonly unknown[] | undefined,
): boolean {
  if (cached === current) return true;
  if (!cached || !current || cached.length !== current.length) return false;
  for (let i = 0; i < cached.length; i += 1) {
    if (cached[i] !== current[i]) return false;
  }
  return true;
}

interface CachedAncestryRules {
  rulesLength: number;
  enabled: boolean;
  ancestry: string;
  traitIds: readonly unknown[] | undefined;
  traits: readonly unknown[] | undefined;
  value: AncestryFeatureRule[];
}

const ACTIVE_ANCESTRY_CACHE = new WeakMap<Character, CachedAncestryRules>();

/** Ancestry rules of the current ancestry only; unknown, foreign and duplicate IDs drop out. */
function activeAncestryRules(character: Character): AncestryFeatureRule[] {
  const automation = character.automation;
  const enabled = Boolean(automation?.enabled);
  const rawAncestry = character.ancestry ?? "";
  const canonical = Array.isArray(automation?.ancestryTraitIds)
    ? automation.ancestryTraitIds
    : undefined;
  const legacyTraits = canonical !== undefined ? undefined : automation?.ancestryTraits;
  const rulesLength = ANCESTRY_FEATURE_RULES.length;

  const cached = ACTIVE_ANCESTRY_CACHE.get(character);
  if (
    cached &&
    cached.rulesLength === rulesLength &&
    cached.enabled === enabled &&
    cached.ancestry === rawAncestry &&
    sameList(cached.traitIds, canonical) &&
    (canonical !== undefined || sameList(cached.traits, legacyTraits))
  ) {
    return cached.value;
  }

  let value: AncestryFeatureRule[];
  if (!enabled || !automation) {
    value = EMPTY_ANCESTRY_RULES;
  } else {
    const ancestry = normalize(rawAncestry);
    if (!ancestry) {
      value = EMPTY_ANCESTRY_RULES;
    } else {
      const ids = new Set(selectedAncestryIds(character, automation));
      if (!ids.size) {
        value = EMPTY_ANCESTRY_RULES;
      } else {
        const candidates = ancestryRulesFor(ancestry);
        value = candidates.filter((rule) => ids.has(rule.id));
      }
    }
  }

  ACTIVE_ANCESTRY_CACHE.set(character, {
    rulesLength,
    enabled,
    ancestry: rawAncestry,
    traitIds: canonical ? [...canonical] : undefined,
    traits: legacyTraits ? [...legacyTraits] : undefined,
    value,
  });
  return value;
}

/** Fast deterministic deduplication key for equipped inventory items with effects. */
function itemIdentityKey(
  item: { name: string; category: string; notes: string },
  effects: readonly { field: string; value: number }[],
): string {
  const sorted =
    effects.length > 1
      ? [...effects].sort((a, b) =>
          a.field < b.field ? -1 : a.field > b.field ? 1 : a.value - b.value,
        )
      : effects;
  const name = item.name ?? "";
  const category = item.category ?? "";
  const notes = item.notes ?? "";
  let key = `${name.length}:${name}\0${category.length}:${category}\0${notes.length}:${notes}`;
  for (let i = 0; i < sorted.length; i += 1) {
    key += `\0${sorted[i].field}=${sorted[i].value}`;
  }
  return key;
}

interface InventoryItemStamp {
  item: InventoryItem;
  equipped: boolean;
  qty: number;
  name: string;
  category: string;
  notes: string;
  effects: InventoryItem["effects"];
  effectsLen: number;
}

function snapshotInventory(
  inventory: readonly InventoryItem[] | undefined,
): InventoryItemStamp[] | undefined {
  if (!inventory?.length) return undefined;
  const stamps: InventoryItemStamp[] = new Array(inventory.length);
  for (let i = 0; i < inventory.length; i += 1) {
    const item = inventory[i];
    stamps[i] = {
      item,
      equipped: item.equipped,
      qty: item.qty,
      name: item.name,
      category: item.category,
      notes: item.notes,
      effects: item.effects,
      effectsLen: Array.isArray(item.effects) ? item.effects.length : -1,
    };
  }
  return stamps;
}

function sameInventory(
  cachedRef: readonly InventoryItem[] | undefined,
  cachedStamps: InventoryItemStamp[] | undefined,
  current: readonly InventoryItem[] | undefined,
): boolean {
  if (cachedRef !== current) return false;
  const len = current?.length ?? 0;
  if (!len) return cachedStamps === undefined;
  if (!cachedStamps || cachedStamps.length !== len || !current) return false;
  for (let i = 0; i < len; i += 1) {
    const stamp = cachedStamps[i];
    const item = current[i];
    if (
      stamp.item !== item ||
      stamp.equipped !== item.equipped ||
      stamp.qty !== item.qty ||
      stamp.effects !== item.effects ||
      stamp.effectsLen !== (Array.isArray(item.effects) ? item.effects.length : -1) ||
      (stamp.effectsLen > 0 &&
        (stamp.name !== item.name ||
          stamp.category !== item.category ||
          stamp.notes !== item.notes))
    ) {
      return false;
    }
  }
  return true;
}

interface CachedFeatureSources {
  registryVersion: number;
  classFeaturesLength: number;
  ancestryRulesLength: number;
  enabled: boolean;
  ancestryRules: AncestryFeatureRule[];
  className: string;
  level: number;
  subclass: string;
  kit: string;
  automationRef: Character["automation"];
  selectionsRef: Record<string, string> | undefined;
  inventoryRef: readonly InventoryItem[] | undefined;
  inventoryStamps: InventoryItemStamp[] | undefined;
  value: ActiveFeatureSource[];
}

interface CharacterSourceSlots {
  standard?: CachedFeatureSources;
  withOff?: CachedFeatureSources;
}

const ACTIVE_SOURCES_CACHE = new WeakMap<Character, CharacterSourceSlots>();

/**
 * Выборы класса, черты происхождения и особенности нового реестра в одном проходе;
 * каждый источник входит не больше одного раза. Порядок детерминирован:
 * особенности реестра добавляются в конце и уже отсортированы по `id`.
 *
 * `includeClassFeatureEffects` обходит гейт авторасчёта: это нужно только
 * показу (панель листа показывает особенности всегда, а расчёт — нет).
 */
function activeFeatureSources(
  character: Character,
  includeClassFeatureEffects = false,
): ActiveFeatureSource[] {
  const enabled = Boolean(character.automation?.enabled);
  const ancestryRules = activeAncestryRules(character);
  const registryVersion = classFeatureRegistryVersion();
  const classFeaturesLength = GENERATED_CLASS_FEATURES.length;
  const ancestryRulesLength = ANCESTRY_FEATURE_RULES.length;
  const className = character.className ?? "";
  const level = character.level;
  const subclass = character.subclass ?? "";
  const kit = character.kit ?? "";
  const automationRef = character.automation;
  const selectionsRef = automationRef?.classFeatureSelections;
  const inventoryRef = enabled ? character.inventory : undefined;

  let slots = ACTIVE_SOURCES_CACHE.get(character);
  const cached = includeClassFeatureEffects ? slots?.withOff : slots?.standard;
  if (
    cached &&
    cached.registryVersion === registryVersion &&
    cached.classFeaturesLength === classFeaturesLength &&
    cached.ancestryRulesLength === ancestryRulesLength &&
    cached.enabled === enabled &&
    cached.ancestryRules === ancestryRules &&
    cached.className === className &&
    cached.level === level &&
    cached.subclass === subclass &&
    cached.kit === kit &&
    cached.automationRef === automationRef &&
    cached.selectionsRef === selectionsRef &&
    (!enabled || sameInventory(cached.inventoryRef, cached.inventoryStamps, inventoryRef))
  ) {
    return cached.value;
  }

  const sources: ActiveFeatureSource[] = [];
  for (const rule of ancestryRules) {
    sources.push({
      sourceId: rule.id,
      sourceName: rule.name,
      effects: Array.isArray(rule.effects) ? rule.effects : [],
    });
  }

  // Классовые особенности дают эффекты только при включённом авторасчёте,
  // как и остальные источники; показ фич на листе от флага не зависит.
  if (enabled || includeClassFeatureEffects) {
    if (enabled && inventoryRef?.length) {
      const seenItems = new Set<string>();
      for (const item of inventoryRef) {
        if (!item.equipped || !(item.qty > 0) || !Array.isArray(item.effects) || !item.effects.length) {
          continue;
        }
        const effects = normalizeItemEffects(item.effects);
        if (!effects.length) continue;
        const identity = itemIdentityKey(item, effects);
        if (seenItems.has(identity)) continue;
        seenItems.add(identity);
        sources.push({
          sourceId: `item:${item.id}`,
          sourceName: item.name,
          effects: effects.map((effect) => ({ kind: "field", ...effect })),
        });
      }
    }

    const seen = new Set(sources.map((source) => source.sourceId));
    for (const feature of activeClassFeatureEffects(character)) {
      if (seen.has(feature.sourceId)) continue;
      seen.add(feature.sourceId);
      sources.push(feature);
    }
  }

  const entry: CachedFeatureSources = {
    registryVersion: classFeatureRegistryVersion(),
    classFeaturesLength: GENERATED_CLASS_FEATURES.length,
    ancestryRulesLength,
    enabled,
    ancestryRules,
    className,
    level,
    subclass,
    kit,
    automationRef,
    selectionsRef,
    inventoryRef,
    inventoryStamps: enabled ? snapshotInventory(inventoryRef) : undefined,
    value: sources,
  };
  if (!slots) {
    slots = {};
    ACTIVE_SOURCES_CACHE.set(character, slots);
  }
  if (includeClassFeatureEffects) slots.withOff = entry;
  else slots.standard = entry;

  return sources;
}

/**
 * Чистое сложение бонусов характеристик: сохранённая запись не меняется,
 * эффекты других видов игнорируются.
 */
export function applyCharacteristicEffects(
  base: Record<CharacteristicKey, number>,
  effects: readonly FeatureEffect[],
): Record<CharacteristicKey, number> {
  const result = { ...base };
  for (const effect of effects) {
    if (effect.kind !== "characteristic") continue;
    const value = Number.isFinite(effect.value) ? effect.value : 0;
    const current = result[effect.key];
    result[effect.key] = (typeof current === "number" ? current : 0) + value;
  }
  return result;
}

interface CachedEffectiveCharacteristics {
  sources: ActiveFeatureSource[];
  might: number;
  agility: number;
  reason: number;
  intuition: number;
  presence: number;
  value: Record<CharacteristicKey, number>;
}

const EFFECTIVE_CHARACTERISTICS_CACHE = new WeakMap<
  Character,
  CachedEffectiveCharacteristics
>();

/** Сумма прибавок активных источников к одной характеристике. */
export function featureCharacteristicBonus(
  character: Character,
  key: CharacteristicKey,
): number {
  let total = 0;
  for (const source of activeFeatureSources(character)) {
    for (const effect of source.effects) {
      if (
        effect.kind === "characteristic" &&
        effect.key === key &&
        Number.isFinite(effect.value)
      ) {
        total += effect.value;
      }
    }
  }
  return total;
}

/** Named characteristic effects use the same active sources as effectiveCharacteristics. */
export function featureCharacteristicContributions(
  character: Character,
  key: CharacteristicKey,
): FeatureContribution[] {
  return activeFeatureSources(character).flatMap((source) => {
    const value = source.effects.reduce((total, effect) =>
      total + (effect.kind === "characteristic" && effect.key === key && Number.isFinite(effect.value) ? effect.value : 0), 0);
    return value ? [{ sourceId: source.sourceId, sourceName: source.sourceName, value }] : [];
  });
}

/**
 * Характеристики, по которым считаются пороги тиров, потенциал и формулы урона:
 * сохранённые значения плюс бонусы активных фич (только при `automation.enabled`).
 * Сохранённая запись не меняется.
 */
export function effectiveCharacteristics(
  character: Character,
): Record<CharacteristicKey, number> {
  const sources = activeFeatureSources(character);
  const base = character.characteristics;
  const cached = EFFECTIVE_CHARACTERISTICS_CACHE.get(character);
  if (
    cached &&
    cached.sources === sources &&
    cached.might === base.might &&
    cached.agility === base.agility &&
    cached.reason === base.reason &&
    cached.intuition === base.intuition &&
    cached.presence === base.presence
  ) {
    return { ...cached.value };
  }

  const value = { ...base };
  for (let i = 0; i < sources.length; i += 1) {
    const effects = sources[i].effects;
    for (let j = 0; j < effects.length; j += 1) {
      const effect = effects[j];
      if (effect.kind !== "characteristic") continue;
      const bonus = Number.isFinite(effect.value) ? effect.value : 0;
      const current = value[effect.key];
      value[effect.key] = (typeof current === "number" ? current : 0) + bonus;
    }
  }

  EFFECTIVE_CHARACTERISTICS_CACHE.set(character, {
    sources,
    might: base.might,
    agility: base.agility,
    reason: base.reason,
    intuition: base.intuition,
    presence: base.presence,
    value,
  });
  return { ...value };
}

/** Значение эффекта: число как есть, характеристика или уровень героя. */
export function resolveFeatureAmount(
  character: Character,
  amount: FeatureAmount,
): number {
  if (typeof amount === "number") {
    return Number.isFinite(amount) ? amount : 0;
  }
  if ("characteristic" in amount) {
    const value = character.characteristics?.[amount.characteristic];
    return typeof value === "number" ? value : 0;
  }
  return typeof character.level === "number" ? character.level : 0;
}

/**
 * Итоговое число эффекта: показатель (характеристика, уровень или число),
 * плюс поправка на эшелон, затем предел. Одно правило для движка и панели:
 * лист не должен считать то же число второй раз по-своему.
 */
export function resolveFeatureValue(
  character: Character,
  effect: {
    value: FeatureAmount;
    perEchelon?: number;
    perLevel?: number;
    cap?: number;
  },
): number {
  const base = resolveFeatureAmount(character, effect.value);
  const level = typeof character.level === "number" ? character.level : 0;
  const scaled =
    base + (effect.perEchelon ?? 0) * echelon(character.level) +
    (effect.perLevel ?? 0) * level;
  return effect.cap === undefined ? scaled : Math.min(scaled, effect.cap);
}

function normalizedKeywords(keywords: readonly string[]): Set<string> {
  return new Set(
    keywords
      .filter((keyword): keyword is string => typeof keyword === "string")
      .map(normalize),
  );
}

function matchesAllKeywords(ability: Ability, required: string[]): boolean {
  const available = normalizedKeywords(ability.keywords ?? []);
  const needed = required.filter((keyword) => typeof keyword === "string");
  return needed.every((keyword) => available.has(normalize(keyword)));
}

/** Фильтр способности; без способности проходят только пустые фильтры. */
function matchesFilter(ability: Ability | undefined, filter?: FeatureFilter): boolean {
  if (!filter) return true;
  if (filter.powerRoll && (!ability || !hasRollCharacteristics(ability))) return false;
  if (filter.keywords?.length) {
    if (!ability || !matchesAllKeywords(ability, filter.keywords)) return false;
  }
  if (filter.mode && ability?.weaponMode !== filter.mode) return false;
  return true;
}

function hasRollCharacteristics(ability: Ability): boolean {
  return (
    Array.isArray(ability.rollCharacteristics) &&
    ability.rollCharacteristics.length > 0
  );
}

function hasDamageFormula(ability: Ability): boolean {
  return (
    Array.isArray(ability.tiers) &&
    ability.tiers.some(
      (tier) => typeof tier?.damage === "string" && tier.damage.trim() !== "",
    )
  );
}

/** A rolled-flat formula such as "3" or "3 + Р" — never a dice expression. */
function hasNumericDamageFormula(ability: Ability): boolean {
  return (
    Array.isArray(ability.tiers) &&
    ability.tiers.some(
      (tier) =>
        typeof tier?.damage === "string" &&
        tier.damage.trim() !== "" &&
        !/\d+\s*d\s*\d+/i.test(tier.damage),
    )
  );
}

/**
 * Damage modifiers apply only to abilities with a damage formula and either a
 * power roll or, for an explicit `rolledOnly: false` effect, a numeric printed
 * damage formula. The caller still decides which tiers are damage tiers.
 */
function rolledDamageAllows(ability: Ability | undefined, effect: FieldEffect): boolean {
  if (!ability || !hasDamageFormula(ability)) return false;
  const rolled = hasRollCharacteristics(ability);
  if (!rolled && !hasNumericDamageFormula(ability)) return false;
  if (effect.rolledOnly !== false && !rolled) return false;
  return true;
}

function fieldEffectValue(
  character: Character,
  effect: FieldEffect,
): number {
  return resolveFeatureValue(character, effect);
}

/** Один эффект подходит под поле, фильтр, условия и правила способности. */
function fieldEffectValueIfActive(
  effect: FeatureEffect,
  character: Character,
  field: FeatureField,
  ability?: Ability,
): number | undefined {
  if (effect.kind !== "field" || effect.field !== field) return undefined;

  // Расстояние дальнобойных бонусов не действует на выбранный ближний режим.
  if (field === "distance" && ability?.weaponMode === "melee") return undefined;
  if (field === "rolledDamage" && !rolledDamageAllows(ability, effect)) return undefined;
  if (!matchesFilter(ability, effect.filter)) return undefined;
  if (!featureConditionMet(character, effect.when)) return undefined;

  return fieldEffectValue(character, effect);
}

/**
 * Effects in one stacking group never add up: only the highest value is kept and
 * the winning source is the one shown. Equal values keep the deterministic first.
 */
function applyStackingGroups(
  contributions: readonly GroupedContribution[],
): FeatureContribution[] {
  const winnerByGroup = new Map<string, number>();
  contributions.forEach((contribution, index) => {
    const group = contribution.stackingGroup;
    if (!group) return;
    const winner = winnerByGroup.get(group);
    if (winner === undefined || contribution.value > contributions[winner].value) {
      winnerByGroup.set(group, index);
    }
  });

  const kept: FeatureContribution[] = [];
  contributions.forEach((contribution, index) => {
    const group = contribution.stackingGroup;
    if (group && winnerByGroup.get(group) !== index) return;
    kept.push({
      sourceId: contribution.sourceId,
      sourceName: contribution.sourceName,
      value: contribution.value,
    });
  });
  return kept;
}

function collectFieldContributions(
  sources: readonly ActiveFeatureSource[],
  character: Character,
  field: FeatureField,
  ability?: Ability,
): FeatureContribution[] {
  const contributions: GroupedContribution[] = [];
  for (const source of sources) {
    for (const effect of source.effects) {
      const value = fieldEffectValueIfActive(effect, character, field, ability);
      if (value === undefined) continue;
      contributions.push({
        sourceId: source.sourceId,
        sourceName: source.sourceName,
        value,
        stackingGroup: effect.kind === "field" ? effect.stackingGroup : undefined,
      });
    }
  }
  return applyStackingGroups(contributions);
}

/**
 * Чистый расчёт по готовому списку эффектов: без источников, `automation.enabled`
 * и без обращения к выбору фич. Источник в прибавках остаётся пустым.
 */
export function fieldEffectContributions(
  effects: readonly FeatureEffect[],
  character: Character,
  field: FeatureField,
  ability?: Ability,
): FeatureContribution[] {
  return collectFieldContributions(
    [{ sourceId: "", sourceName: "", effects: [...effects] }],
    character,
    field,
    ability,
  );
}

/** Прибавки активных источников героя (выборы класса и черты происхождения). */
export function featureFieldContributions(
  character: Character,
  field: FeatureField,
  ability?: Ability,
): FeatureContribution[] {
  return collectFieldContributions(
    activeFeatureSources(character),
    character,
    field,
    ability,
  );
}

/** Сумма прибавок активных источников по одному полю. */
export function featureFieldBonus(
  character: Character,
  field: FeatureField,
  ability?: Ability,
): number {
  return featureFieldContributions(character, field, ability).reduce(
    (total, contribution) => total + contribution.value,
    0,
  );
}

export function featureStatContributions(
  character: Character,
  stat: FeatureStat,
): FeatureContribution[] {
  return featureFieldContributions(character, stat);
}

/** Sum of all active feature effects for one stat; saved maxima and adjustments stay untouched. */
export function featureStatBonus(character: Character, stat: FeatureStat): number {
  return featureFieldBonus(character, stat);
}

/** Иммунитет к урону, который даёт активная особенность. */
export interface FeatureDamageImmunity {
  sourceId: string;
  sourceName: string;
  types: string[];
  value: number;
}

/** Настройки расчёта иммунитетов: по умолчанию считает только при авторасчёте. */
export interface DamageImmunityOptions {
  /**
   * Показ на листе: панель показывает иммунитеты активных фич и при
   * выключенном авторасчёте, не меняя сохранённых значений персонажа.
   */
  includeWhenAutomationOff?: boolean;
}

function snapshotStringRecord(
  record: Record<string, string> | undefined,
): readonly (readonly [string, string])[] {
  if (!record || typeof record !== "object") return EMPTY_STRING_ENTRIES;
  const keys = Object.keys(record);
  if (!keys.length) return EMPTY_STRING_ENTRIES;
  const entries: [string, string][] = new Array(keys.length);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    entries[i] = [key, record[key]];
  }
  return entries;
}

function sameStringRecord(
  cached: readonly (readonly [string, string])[],
  current: Record<string, string> | undefined,
): boolean {
  if (!current || typeof current !== "object") return cached.length === 0;
  let count = 0;
  for (const key in current) {
    if (Object.prototype.hasOwnProperty.call(current, key)) count += 1;
  }
  if (count !== cached.length) return false;
  for (let i = 0; i < cached.length; i += 1) {
    if (current[cached[i][0]] !== cached[i][1]) return false;
  }
  return true;
}

function cloneImmunities(
  immunities: readonly FeatureDamageImmunity[],
): FeatureDamageImmunity[] {
  return immunities.map((entry) => ({
    sourceId: entry.sourceId,
    sourceName: entry.sourceName,
    types: [...entry.types],
    value: entry.value,
  }));
}

interface CachedDamageImmunities {
  sources: ActiveFeatureSource[];
  level: number;
  className: string;
  subclass: string;
  kit: string;
  secondaryKit: string | undefined;
  might: number;
  agility: number;
  reason: number;
  intuition: number;
  presence: number;
  lightArmor: boolean;
  lightWeapon: boolean;
  selections: readonly (readonly [string, string])[];
  resourceName: string | undefined;
  resourceCurrent: number | undefined;
  runtimeRef: Character["runtime"];
  formsRef: readonly string[] | undefined;
  formsLen: number;
  runtimeResourcesRef: Record<string, number> | undefined;
  furyTurnRef: NonNullable<Character["runtime"]>["furyTurn"];
  furyActive: boolean | undefined;
  furyPeak: number | undefined;
  value: FeatureDamageImmunity[];
}

interface CharacterImmunitySlots {
  standard?: CachedDamageImmunities;
  withOff?: CachedDamageImmunities;
}

const DAMAGE_IMMUNITIES_CACHE = new WeakMap<Character, CharacterImmunitySlots>();

/**
 * Иммунитеты к урону активных источников: значение — показатель из эффекта,
 * умноженный на `multiplier`. Итог берётся по каждому типу урона («увеличивается
 * до», а не «добавляется»): перекрывающиеся наборы типов не дают двух строк на
 * один тип. Типы с одинаковым итогом и источником собираются в одну запись.
 */
export function featureDamageImmunities(
  character: Character,
  options: DamageImmunityOptions = {},
): FeatureDamageImmunity[] {
  const includeOff = options.includeWhenAutomationOff === true;
  const sources = activeFeatureSources(character, includeOff);
  const base = character.characteristics;
  const level = character.level;
  const className = character.className ?? "";
  const subclass = character.subclass ?? "";
  const kit = character.kit ?? "";
  const secondaryKit = character.secondaryKit;
  const lightArmor = character.automation?.equipment?.lightArmor === true;
  const lightWeapon = character.automation?.equipment?.lightWeapon === true;
  const selections = character.automation?.classFeatureSelections;
  const resourceName = character.heroicResource?.name;
  const resourceCurrent = character.heroicResource?.current;
  const runtimeRef = character.runtime;
  const formsRef = runtimeRef?.forms;
  const formsLen = Array.isArray(formsRef) ? formsRef.length : -1;
  const runtimeResourcesRef = runtimeRef?.resources;
  const furyTurnRef = runtimeRef?.furyTurn;
  const furyActive = furyTurnRef?.active;
  const furyPeak = furyTurnRef?.peak;

  let slots = DAMAGE_IMMUNITIES_CACHE.get(character);
  const cached = includeOff ? slots?.withOff : slots?.standard;
  if (
    cached &&
    cached.sources === sources &&
    cached.level === level &&
    cached.className === className &&
    cached.subclass === subclass &&
    cached.kit === kit &&
    cached.secondaryKit === secondaryKit &&
    cached.might === base.might &&
    cached.agility === base.agility &&
    cached.reason === base.reason &&
    cached.intuition === base.intuition &&
    cached.presence === base.presence &&
    cached.lightArmor === lightArmor &&
    cached.lightWeapon === lightWeapon &&
    cached.resourceName === resourceName &&
    cached.resourceCurrent === resourceCurrent &&
    cached.runtimeRef === runtimeRef &&
    cached.formsRef === formsRef &&
    cached.formsLen === formsLen &&
    cached.runtimeResourcesRef === runtimeResourcesRef &&
    cached.furyTurnRef === furyTurnRef &&
    cached.furyActive === furyActive &&
    cached.furyPeak === furyPeak &&
    sameStringRecord(cached.selections, selections)
  ) {
    return cached.value.length ? cloneImmunities(cached.value) : [];
  }

  const best = new Map<
    string,
    { type: string; value: number; sourceId: string; sourceName: string }
  >();
  for (const source of sources) {
    for (const effect of source.effects) {
      if (effect.kind !== "damageImmunity") continue;
      if (!featureConditionMet(character, effect.when)) continue;
      const value =
        resolveFeatureValue(character, effect) * (effect.multiplier ?? 1);
      for (const printedType of effect.types) {
        const type = printedType === "Первозданный шторм"
          ? kitByName(character.kit)?.damageType ?? printedType
          : printedType;
        const key = normalize(type);
        const current = best.get(key);
        // Равные значения оставляют первый источник: порядок детерминирован.
        if (current && current.value >= value) continue;
        best.set(key, {
          type,
          value,
          sourceId: source.sourceId,
          sourceName: source.sourceName,
        });
      }
    }
  }

  const grouped = new Map<string, FeatureDamageImmunity>();
  for (const entry of best.values()) {
    const key = `${entry.sourceId}|${entry.value}`;
    const group = grouped.get(key);
    if (group) group.types.push(entry.type);
    else {
      grouped.set(key, {
        sourceId: entry.sourceId,
        sourceName: entry.sourceName,
        types: [entry.type],
        value: entry.value,
      });
    }
  }
  const value = [...grouped.values()];

  const cacheEntry: CachedDamageImmunities = {
    sources,
    level,
    className,
    subclass,
    kit,
    secondaryKit,
    might: base.might,
    agility: base.agility,
    reason: base.reason,
    intuition: base.intuition,
    presence: base.presence,
    lightArmor,
    lightWeapon,
    selections: snapshotStringRecord(selections),
    resourceName,
    resourceCurrent,
    runtimeRef,
    formsRef,
    formsLen,
    runtimeResourcesRef,
    furyTurnRef,
    furyActive,
    furyPeak,
    value,
  };
  if (!slots) {
    slots = {};
    DAMAGE_IMMUNITIES_CACHE.set(character, slots);
  }
  if (includeOff) slots.withOff = cacheEntry;
  else slots.standard = cacheEntry;

  return value.length ? cloneImmunities(value) : [];
}

export function featureAbilityDamageContributions(
  ability: Ability,
  character: Character,
): FeatureContribution[] {
  return featureFieldContributions(character, "rolledDamage", ability);
}

export function featureAbilityDamageBonus(
  ability: Ability,
  character: Character,
): number {
  return featureFieldBonus(character, "rolledDamage", ability);
}

/**
 * Ranged distance modifiers never apply to a selected melee mode, even when the
 * ability still lists the ranged keyword from its dual-mode print.
 */
export function featureAbilityDistanceContributions(
  ability: Ability,
  character: Character,
): FeatureContribution[] {
  return featureFieldContributions(character, "distance", ability);
}

export function featureAbilityDistanceBonus(
  ability: Ability,
  character: Character,
): number {
  return featureFieldBonus(character, "distance", ability);
}
