// scripts/values.js
// Pure helpers. No DOM, no side effects — just derived numbers.

export const MODULE_ID = "lingering-injuries-a5e";

const clamp = (n, min, max) => Math.min(Math.max(n, min), max);

/** Raw derived threshold, ignoring any override. */
export function getDerivedThreshold(actor) {
  const con = actor.system.abilities?.con?.value ?? 10;
  const hardy = actor.getFlag(MODULE_ID, "hardyThreshold") === true;
  const construct = actor.getFlag(MODULE_ID, "construct") === true;

  // Use A5E's prepared character level, respecting class automation.
  // Fall back to the original calculation if it is unavailable.
  let rank;

  if (actor.type === "npc") {
    rank = Number(actor.system.details?.cr) || 0;
  } else if (Number.isFinite(actor.levels?.character)) {
    rank = actor.levels.character;
  } else {
    const classLevels = (actor.items ?? [])
      .filter(item => item.type === "class")
      .reduce(
        (sum, item) => sum + (Number(item.system.classLevels) || 0),
        0
      );

    rank = Math.max(
      Number(actor.system.details?.level) || 0,
      classLevels
    );
  }

  const fatigue = actor.system.attributes?.fatigue ?? 0;
  const contribution = hardy ? Math.floor(rank) : Math.floor(rank / 2);
  const base = Math.max(con + contribution - fatigue, 1);

  return construct ? base * 2 : base;
}

/** The GM's override if set, otherwise the derived value. */
export function getThreshold(actor) {
  const override = actor.getFlag(MODULE_ID, "thresholdOverride");
  if (Number.isFinite(override)) return Math.max(override, 1);
  return getDerivedThreshold(actor);
}

/** Combined severity of every injury on the actor. Constructs ignore poison and psychic. */
export function getSeverityTotal(actor) {
  const construct = actor.getFlag(MODULE_ID, "construct") === true;
  const injuries = actor.getFlag(MODULE_ID, "injuries") ?? [];

  return injuries.reduce((sum, injury) => {
    if (construct && (injury.damageType === "poison" || injury.damageType === "psychic")) {
      return sum;
    }
    return sum + (Number(injury.severity) || 0);
  }, 0);
}

/** Which threshold band the total lands in. Constructs die when exceeding twice the threshold. */
export function getBand(total, threshold, construct = false) {
  if (total > threshold * (construct ? 2 : 3)) return "triple";
  if (total > threshold * 2) return "double";
  if (total > threshold) return "over";
  return "safe";
}

/** Death save penalty: ⌊(total − threshold) ÷ prof⌋, clamped 0 to −5. */
export function getDeathSavePenalty(total, threshold, prof, construct = false) {
  if (construct || total <= threshold || !prof) return 0;
  return clamp(Math.floor((total - threshold) / prof), 0, 5);
}

/** Total hit dice the actor has, across every die type. */
export function getMaxHitDice(actor) {
  const pools = actor.system.attributes?.hitDice ?? {};
  return Object.values(pools).reduce((sum, pool) => sum + (Number(pool?.total) || 0), 0);
}

/**
 * Remaining Withstand uses, limited to the current maximum.
 * An absent flag means all uses are available.
 * Unlinked tokens may explicitly store "full" to override
 * an exhausted value inherited from their base actor.
 */
export function getWithstandUses(actor) {
  const prof = actor.system.attributes?.prof ?? 0;
  const max = Math.max(Math.floor(prof / 2), 0);
  const stored = actor.getFlag(MODULE_ID, "withstandUses");

  if (stored == null || stored === "full") return max;

  return Number.isFinite(stored)
    ? clamp(stored, 0, max)
    : max;
}