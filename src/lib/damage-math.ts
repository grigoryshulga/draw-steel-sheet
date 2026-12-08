export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export interface ApplyDamageResult {
  stamina: number;
  temp: number;
  absorbed: number;
}

/** Входящий урон сначала съедает временную выносливость. */
export function applyDamage(
  stamina: number,
  temp: number,
  amount: number,
): ApplyDamageResult {
  const damage = Math.max(0, Math.floor(amount));
  const absorbed = Math.min(Math.max(0, temp), damage);
  return {
    temp: Math.max(0, temp) - absorbed,
    stamina: stamina - (damage - absorbed),
    absorbed,
  };
}
