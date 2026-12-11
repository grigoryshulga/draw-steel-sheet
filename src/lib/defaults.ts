import { normalizeClassMechanics } from "./class-mechanics";
import { normalizeItemEffects } from "./item-effects";
import { normalizeItemAbilityIds } from "./item-ability-ids";
import { CONDITIONS, CONDITION_END_VALUES } from "../data/conditions";
import { emptyNotes } from "../data/notes";
import { classPreset, heroicResourceName } from "../data/classes";
import { DEFAULT_ABILITIES, makeId } from "../data/templates";
import { canonicalCatalogId } from "../data/originals";
import { normalizeDamageTraits } from "./damage-traits";
import type {
  Ability,
  Character,
  CharacterRuntime,
  CharacteristicKey,
  LevelAdvancementRecord,
} from "../types";
import { defaultRuntime } from "./runtime";

const ZERO_CHARACTERISTICS: Record<CharacteristicKey, number> = {
  might: 0,
  agility: 0,
  reason: 0,
  intuition: 0,
  presence: 0,
};

export interface NewCharacterOptions {
  name?: string;
  className?: string;
  ancestry?: string;
  level?: number;
}

export function createCharacter(options: NewCharacterOptions = {}): Character {
  const now = new Date().toISOString();
  const level = clampLevel(options.level ?? 1);
  const preset = options.className ? classPreset(options.className) : undefined;

  const characteristics = { ...ZERO_CHARACTERISTICS };
  if (preset) {
    for (const [key, value] of Object.entries(preset.starting)) {
      characteristics[key as CharacteristicKey] = value as number;
    }
  }

  const maxStamina = preset
    ? preset.staminaBase + preset.staminaPerLevel * (level - 1)
    : 0;
  const maxRecoveries = preset?.recoveries ?? 0;

  return {
    schemaVersion: 1,
    id: makeId(),
    name: options.name?.trim() || "Новый герой",
    ancestry: options.ancestry ?? "",
    className: preset?.name ?? "",
    career: "",
    subclass: "",
    level,
    xp: 0,
    epic: 0,
    victories: 0,
    wealth: "",
    renown: "",

    characteristics,

    stamina: { current: maxStamina, max: maxStamina, temp: 0 },
    recoveries: { current: maxRecoveries, max: maxRecoveries },
    heroicResource: {
      name: heroicResourceName(preset?.name ?? ""),
      current: 0,
      max: 6,
    },
    surges: 0,
    heroTokens: 3,

    size: "1",
    speed: "5",
    stability: "0",
    disengage: "1",

    kit: "",
    weapon: "",
    armor: "",
    equipmentEffects: "",

    conditions: Object.fromEntries(
      CONDITIONS.map((condition) => [
        condition.key,
        { active: false, ends: "save" },
      ]),
    ),
    abilities: DEFAULT_ABILITIES.map((ability) => ({
      ...ability,
      id: makeId(),
    })),
    perks: [],

    skills: [],
    languages: [],
    culture: { environment: "", organization: "", upbringing: "" },
    careerInfo: { benefits: "", details: "", incitingIncident: "" },
    ancestryTraits: "",
    classFeatures: "",
    notes: emptyNotes(),

    inventory: [],
    projects: [],

    createdAt: now,
    updatedAt: now,
  };
}

/** Приводит импортированный или старый документ к актуальной схеме. */
function normalizeConditions(value: unknown): Character["conditions"] {
  const base = Object.fromEntries(
    CONDITIONS.map((condition) => [
      condition.key,
      { active: false, ends: "save" as const },
    ]),
  ) as Character["conditions"];
  if (!value || typeof value !== "object") return base;
  const raw = value as Record<
    string,
    { active?: boolean; ends?: unknown; saveEnds?: unknown }
  >;

  for (const condition of CONDITIONS) {
    const state = raw[condition.key];
    if (!state || typeof state !== "object") continue;
    const ends =
      typeof state.ends === "string" &&
      CONDITION_END_VALUES.has(state.ends as never)
        ? (state.ends as Character["conditions"][string]["ends"])
        : state.saveEnds === true
          ? "save"
          : state.active
            ? "until-removed"
            : "save";
    base[condition.key] = { active: Boolean(state.active), ends };
  }

  return base as Character["conditions"];
}

function normalizeNotes(value: unknown): Character["notes"] {
  const base = emptyNotes();
  if (typeof value === "string") {
    return { ...base, misc: value };
  }
  if (value && typeof value === "object") {
    return { ...base, ...(value as Partial<Character["notes"]>) };
  }
  return base;
}

function normalizeAbilities(value: unknown): Ability[] {
  if (!Array.isArray(value)) return [];
  return value.map((raw) => {
    const ability = raw as Partial<Ability> & {
      rollCharacteristics?: CharacteristicKey[];
      preferredCharacteristic?: CharacteristicKey | "";
    };
    const rollCharacteristics = Array.isArray(ability.rollCharacteristics)
      ? ability.rollCharacteristics
      : [];
    const preferred =
      ability.preferredCharacteristic &&
      rollCharacteristics.includes(ability.preferredCharacteristic)
        ? ability.preferredCharacteristic
        : (rollCharacteristics[0] ?? "");
    return {
      ...raw,
      rollCharacteristics,
      preferredCharacteristic: preferred,
    } as Ability;
  });
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeDramaSources(value: unknown): Character["dramaSources"] {
  if (!isObjectRecord(value)) return undefined;
  const hidden = Array.isArray(value.hidden)
    ? [...new Set(value.hidden.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0))]
    : [];
  const note = typeof value.note === "string" ? value.note.trim().slice(0, 1000) : "";
  return hidden.length || note ? { hidden, note } : undefined;
}

function isLevelAdvancementRecord(value: unknown): value is LevelAdvancementRecord {
  if (!isObjectRecord(value)) return false;
  const { fromLevel, toLevel } = value;
  return (
    Number.isSafeInteger(fromLevel) &&
    Number.isSafeInteger(toLevel) &&
    (fromLevel as number) >= 1 &&
    (fromLevel as number) <= 9 &&
    toLevel === (fromLevel as number) + 1 &&
    (toLevel as number) <= 10 &&
    typeof value.className === "string" &&
    typeof value.subclass === "string" &&
    (value.mode === undefined ||
      value.mode === "xp" ||
      value.mode === "milestone") &&
    typeof value.articleId === "string" &&
    isObjectRecord(value.choices) &&
    Object.values(value.choices).every(
      (choice) => Array.isArray(choice) && choice.every((id) => typeof id === "string"),
    ) &&
    typeof value.notes === "string" &&
    typeof value.createdAt === "string" &&
    Number.isFinite(Date.parse(value.createdAt))
  );
}

function cloneAdvancementRecord(
  record: LevelAdvancementRecord,
): LevelAdvancementRecord {
  return {
    fromLevel: record.fromLevel,
    toLevel: record.toLevel,
    className: record.className,
    subclass: record.subclass,
    articleId: record.articleId,
    choices: Object.fromEntries(
      Object.entries(record.choices).map(([key, ids]) => [key, [...ids]]),
    ),
    notes: record.notes,
    createdAt: record.createdAt,
  };
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function normalizeRuntimeMarks(raw: unknown): CharacterRuntime["triggers"] {
  const triggers: CharacterRuntime["triggers"] = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return triggers;
  }
  for (const [featureId, mark] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    if (
      !featureId ||
      mark === null ||
      typeof mark !== "object" ||
      Array.isArray(mark)
    ) {
      continue;
    }
    const source = mark as Record<string, unknown>;
    const normalized: { round?: number; encounter?: number; turn?: number; count?: number } = {};
    const round = positiveInt(source.round);
    const encounter = positiveInt(source.encounter);
    const count = positiveInt(source.count);
    const turn = positiveInt(source.turn);
    if (turn !== undefined) normalized.turn = turn;
    if (round !== undefined) normalized.round = round;
    if (encounter !== undefined) normalized.encounter = encounter;
    if (count !== undefined) normalized.count = count;
    if (Object.keys(normalized).length > 0) triggers[featureId] = normalized;
  }
  return triggers;
}

function normalizeRuntimeResources(raw: unknown): Record<string, number> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === "number" && Number.isFinite(entry[1]),
    ),
  );
}

/**
 * Нормализация сохранённого состояния схватки. Старый лист без поля остаётся
 * без него, а битое значение не ломает загрузку: непонятные числа и записи
 * заменяются безопасными, лишние поля отбрасываются.
 */
function normalizeRuntime(raw: unknown): CharacterRuntime | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return defaultRuntime();
  }
  const source = raw as Record<string, unknown>;
  const turn = source.furyTurn;
  let furyTurn: CharacterRuntime["furyTurn"];
  if (turn && typeof turn === "object" && !Array.isArray(turn)) {
    const { active, peak } = turn as Record<string, unknown>;
    if (typeof active === "boolean" && typeof peak === "number" && Number.isSafeInteger(peak) && peak >= 0 && peak <= 99) {
      furyTurn = { active, peak };
    }
  }
  const shape = source.stormwight;
  let stormwight: CharacterRuntime["stormwight"];
  if (shape && typeof shape === "object" && !Array.isArray(shape)) {
    const { kitId, form, trueSize, hybridSize } = shape as Record<string, unknown>;
    if (typeof kitId === "string" && ["kit.boren", "kit.corven", "kit.raden", "kit.vuken"].includes(kitId)
      && (form === "true" || form === "animal" || form === "hybrid")
      && typeof trueSize === "string" && trueSize.length <= 80
      && (hybridSize === "1S" || hybridSize === "1M")) {
      stormwight = { kitId, form, trueSize, hybridSize };
    }
  }
  const combat = source.tableCombat as Partial<NonNullable<CharacterRuntime["tableCombat"]>> | undefined;
  const combatRound = positiveInt(combat?.round);
  const tableCombat = combat && typeof combat.tableId === "string" && combat.tableId &&
    typeof combat.combatId === "string" && combat.combatId && combatRound !== undefined &&
    (combat.phase === "ready" || combat.phase === "active" || combat.phase === "done")
    ? { tableId: combat.tableId, combatId: combat.combatId, round: combatRound, phase: combat.phase }
    : undefined;
  return {
    round: positiveInt(source.round) ?? 1,
    encounter: positiveInt(source.encounter) ?? 1,
    ...(tableCombat ? { tableCombat } : {}),
    ...(typeof source.combatActive === "boolean" ? { combatActive: source.combatActive } : {}),
    ...(furyTurn ? { furyTurn } : {}),
    ...(stormwight ? { stormwight } : {}),
    ...(positiveInt(source.turn) !== undefined ? { turn: positiveInt(source.turn) } : {}),
    ...(typeof source.turnActive === "boolean" ? { turnActive: source.turnActive } : {}),
    triggers: normalizeRuntimeMarks(source.triggers),
    forms: Array.isArray(source.forms)
      ? source.forms.filter(
          (form): form is string =>
            typeof form === "string" && form.trim() !== "",
        )
      : [],
    resources: normalizeRuntimeResources(source.resources),
  };
}

function normalizeAvatar(value: unknown): Character["avatar"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { url, updatedAt } = value as Record<string, unknown>;
  if (typeof url !== "string" || !url.trim()) return undefined;
  return {
    url: url.trim(),
    updatedAt: typeof updatedAt === "string" ? updatedAt : "",
  };
}

export function normalizeCharacter(input: Partial<Character>): Character {
  const base = createCharacter({
    name: input.name,
    className: input.className,
    ancestry: input.ancestry,
    level: input.level,
  });

  const {
    advancements: rawAdvancements,
    xpThreshold: rawXpThreshold,
    avatar: rawAvatar,
    damageTraits: rawDamageTraits,
    classMechanics: rawClassMechanics,
    damageModifier: rawDamageModifier,
    favoriteAbilityIds: rawFavoriteAbilities,
    dramaSources: rawDramaSources,
    ...inputWithoutAdvancements
  } = input as Partial<Character> & {
    advancements?: unknown;
    xpThreshold?: unknown;
    avatar?: unknown;
    damageTraits?: unknown;
    damageModifier?: unknown;
  };
  const favoriteAbilityIds = Array.isArray(rawFavoriteAbilities)
    ? [...new Set(rawFavoriteAbilities.filter((id): id is string => typeof id === "string" && id.trim().length > 0))]
    : [];
  const normalizedAvatar = normalizeAvatar(rawAvatar);
  const normalizedDamageTraits = normalizeDamageTraits(rawDamageTraits);
  const dramaSources = normalizeDramaSources(rawDramaSources);
  const threshold = rawXpThreshold && typeof rawXpThreshold === "object" && !Array.isArray(rawXpThreshold)
    ? rawXpThreshold as Record<string, unknown> : undefined;
  const normalizedThreshold = threshold && Number.isSafeInteger(threshold.level) &&
    (threshold.level as number) >= 2 && (threshold.level as number) <= 10 &&
    Number.isSafeInteger(threshold.value) && (threshold.value as number) >= 0 &&
    (threshold.value as number) <= 999999
    ? { level: threshold.level as number, value: threshold.value as number } : undefined;
  const normalizedAdvancements = Array.isArray(rawAdvancements) &&
    rawAdvancements.every(isLevelAdvancementRecord)
    ? rawAdvancements.map(cloneAdvancementRecord)
    : undefined;

  const rawAutomation = input.automation;
  const rawRuntime = (input as { runtime?: unknown }).runtime;
  const normalizedRuntime = normalizeRuntime(rawRuntime);
  const {
    classFeatureSelections: _rawSelections,
    ancestryFeatureSelections: _rawAncestrySelections,
    ancestryTraitIds: _rawAncestryTraitIds,
    equipment: _rawEquipment,
    kitBonusSelections: _rawKitBonusSelections,
    ...automationWithoutSelections
  } = rawAutomation ?? {};
  const normalizedKitBonusSelections =
    rawAutomation?.kitBonusSelections &&
    typeof rawAutomation.kitBonusSelections === "object" &&
    !Array.isArray(rawAutomation.kitBonusSelections) &&
    Object.values(rawAutomation.kitBonusSelections).every((value) => typeof value === "string")
      ? { ...rawAutomation.kitBonusSelections }
      : undefined;
  const hasFeatureSelections =
    rawAutomation !== undefined &&
    Object.prototype.hasOwnProperty.call(
      rawAutomation,
      "classFeatureSelections",
    );
  const normalizedSelections =
    hasFeatureSelections &&
    rawAutomation?.classFeatureSelections &&
    typeof rawAutomation.classFeatureSelections === "object" &&
    !Array.isArray(rawAutomation.classFeatureSelections) &&
    Object.values(rawAutomation.classFeatureSelections).every(
      (value) => typeof value === "string",
    )
      ? { ...rawAutomation.classFeatureSelections }
      : undefined;
  const hasAncestrySelections =
    rawAutomation !== undefined &&
    Object.prototype.hasOwnProperty.call(
      rawAutomation,
      "ancestryFeatureSelections",
    );
  const normalizedAncestrySelections =
    hasAncestrySelections &&
    rawAutomation?.ancestryFeatureSelections &&
    typeof rawAutomation.ancestryFeatureSelections === "object" &&
    !Array.isArray(rawAutomation.ancestryFeatureSelections) &&
    Object.values(rawAutomation.ancestryFeatureSelections).every(
      (value) => typeof value === "string",
    )
      ? { ...rawAutomation.ancestryFeatureSelections }
      : undefined;
  const normalizedAncestryTraitIds = Array.isArray(
    rawAutomation?.ancestryTraitIds,
  ) && rawAutomation.ancestryTraitIds.every((id) => typeof id === "string")
    ? [...rawAutomation.ancestryTraitIds]
    : undefined;
  const rawEquipment = rawAutomation?.equipment;
  const normalizedEquipment =
    rawEquipment !== null &&
    typeof rawEquipment === "object" &&
    !Array.isArray(rawEquipment) &&
    ["lightArmor", "lightWeapon"].every(
      (key) =>
        !(key in rawEquipment) ||
        typeof (rawEquipment as Record<string, unknown>)[key] === "boolean",
    )
      ? {
          ...(rawEquipment as Record<string, unknown>),
          lightArmor:
            (rawEquipment as Record<string, unknown>).lightArmor === true,
          lightWeapon:
            (rawEquipment as Record<string, unknown>).lightWeapon === true,
        }
      : undefined;

  return {
    ...base,
    ...inputWithoutAdvancements,
    ...(Number.isSafeInteger(rawDamageModifier) ? { damageModifier: rawDamageModifier as number } : {}),
    ...(normalizedAvatar ? { avatar: normalizedAvatar } : {}),
    ...(normalizedThreshold ? { xpThreshold: normalizedThreshold } : {}),
    schemaVersion: 1,
    id: input.id || base.id,
    characteristics: {
      ...base.characteristics,
      ...(input.characteristics ?? {}),
    },
    stamina: { ...base.stamina, ...(input.stamina ?? {}) },
    recoveries: { ...base.recoveries, ...(input.recoveries ?? {}) },
    heroicResource: {
      ...base.heroicResource,
      ...(input.heroicResource ?? {}),
      name: heroicResourceName(input.className ?? base.className),
    },
    ...(dramaSources ? { dramaSources } : {}),
    culture: { ...base.culture, ...(input.culture ?? {}) },
    careerInfo: { ...base.careerInfo, ...(input.careerInfo ?? {}) },
    conditions: normalizeConditions(
      (input as unknown as { conditions?: unknown }).conditions,
    ),
    abilities: Array.isArray(input.abilities)
      ? normalizeAbilities(input.abilities)
      : base.abilities,
    ...(favoriteAbilityIds.length ? { favoriteAbilityIds } : {}),
    perks: Array.isArray(input.perks) ? input.perks : [],
    inventory: (Array.isArray(input.inventory) ? input.inventory : []).map(
      (item) => ({
        ...item,
        ...(item.catalogId ? { catalogId: canonicalCatalogId(item.catalogId) } : {}),
        ...(item.effects !== undefined ? { effects: normalizeItemEffects(item.effects) } : {}),
        ...(item.abilityIds !== undefined ? { abilityIds: normalizeItemAbilityIds(item.abilityIds) } : {}),
      }),
    ),
    projects: (Array.isArray(input.projects) ? input.projects : []).map(
      (item) =>
        item.catalogId
          ? { ...item, catalogId: canonicalCatalogId(item.catalogId) }
          : item,
    ),
    skills: Array.isArray(input.skills) ? input.skills : [],
    languages: Array.isArray(input.languages) ? input.languages : [],
    notes: normalizeNotes((input as unknown as { notes?: unknown }).notes),
    ...(normalizedAdvancements
      ? { advancements: normalizedAdvancements }
      : {}),
    ...(normalizedDamageTraits.length > 0
      ? { damageTraits: normalizedDamageTraits }
      : {}),
    ...(normalizedRuntime ? { runtime: normalizedRuntime } : {}),
    ...(rawClassMechanics !== undefined ? { classMechanics: normalizeClassMechanics(rawClassMechanics) } : {}),
    ...(rawAutomation
      ? {
          automation: {
            ...automationWithoutSelections,
            ancestryTraits: Array.isArray(rawAutomation.ancestryTraits)
              ? [...rawAutomation.ancestryTraits]
              : [],
            ...(normalizedKitBonusSelections
              ? { kitBonusSelections: normalizedKitBonusSelections }
              : {}),
            ...(hasFeatureSelections && normalizedSelections
              ? { classFeatureSelections: normalizedSelections }
              : {}),
            ...(hasAncestrySelections && normalizedAncestrySelections
              ? { ancestryFeatureSelections: normalizedAncestrySelections }
              : {}),
            ...(normalizedAncestryTraitIds
              ? { ancestryTraitIds: normalizedAncestryTraitIds }
              : {}),
            ...(normalizedEquipment
              ? { equipment: normalizedEquipment }
              : {}),
          },
        }
      : {}),
  } as Character;
}

const COMPACT_STRIPPED_ABILITY_KEYS = new Set<string>([
  "originalDescription",
  "originalId",
  "originalName",
  "originalCoverage",
  "legacyId",
  "className",
  "level",
  "sourceKind",
]);

function compactAbilityForStorage(ability: Ability): Ability {
  const source = ability as unknown as Record<string, unknown>;
  const compacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (COMPACT_STRIPPED_ABILITY_KEYS.has(key)) continue;
    compacted[key] = value;
  }
  return compacted as unknown as Ability;
}

/**
 * Готовит документ героя к компактному сохранению без мутации объекта в памяти:
 * убирает дублируемые из каталога поля способностей, пустые состояния по умолчанию
 * и избыточные названия черт происхождения при наличии канонических `ancestryTraitIds`.
 * Результат полностью совместим с `normalizeCharacter()` и RPC `character_save`.
 */
export function compactCharacterForStorage(
  character: Character,
): Partial<Character> &
  Pick<
    Character,
    | "schemaVersion"
    | "id"
    | "name"
    | "className"
    | "ancestry"
    | "level"
    | "createdAt"
    | "updatedAt"
  > {
  const compactConditions: Character["conditions"] = {};
  if (character.conditions && typeof character.conditions === "object") {
    for (const [key, state] of Object.entries(character.conditions)) {
      if (!state || typeof state !== "object") continue;
      if (!state.active && state.ends === "save") continue;
      compactConditions[key] = { active: state.active, ends: state.ends };
    }
  }

  let compactAutomation: Record<string, unknown> | undefined;
  if (character.automation) {
    const hasCanonicalTraitIds =
      Array.isArray(character.automation.ancestryTraitIds) &&
      character.automation.ancestryTraitIds.length > 0;
    if (hasCanonicalTraitIds) {
      const { ancestryTraits: _redundant, ...rest } = character.automation;
      compactAutomation = { ...rest };
    } else {
      compactAutomation = { ...character.automation };
    }
  }

  return {
    ...character,
    schemaVersion: 1,
    conditions: compactConditions,
    abilities: Array.isArray(character.abilities)
      ? character.abilities.map(compactAbilityForStorage)
      : [],
    ...(compactAutomation
      ? { automation: compactAutomation as Character["automation"] }
      : {}),
  };
}

export function clampLevel(level: number): number {
  if (!Number.isFinite(level)) return 1;
  return Math.min(10, Math.max(1, Math.round(level)));
}
