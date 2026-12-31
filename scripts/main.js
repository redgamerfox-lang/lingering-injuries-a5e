// scripts/main.js
import {
  MODULE_ID,
  getThreshold,
  getSeverityTotal,
  getBand,
  getDeathSavePenalty,
  getMaxHitDice,
  getWithstandUses,
} from "./values.js";

import { EFFECT_KEYS } from "./effect-keys.js";
import { pickWithstandDice } from "./withstand-picker.js";

/* ==========================================
   A5E version-specific compatibility fixes

   Only enable workarounds for system versions
   where the affected behavior is confirmed.
   Re-evaluate when updating A5E compatibility.
   ========================================== */

const A5E_WORKAROUNDS = {
  deathProficiency: ["1.5.5"],
  deathTracking: ["1.5.5"],
  overlappingConditions: ["1.5.5"]
};

function needsA5EWorkaround(key) {
  return game.system.id === "a5e" &&
    A5E_WORKAROUNDS[key]?.includes(game.system.version) === true;
}

Hooks.once("init", () => {
  game.settings.register(MODULE_ID, "playersCanEdit", {
    name: "LINGERING_INJURIES_A5E.SettingPlayersEdit",
    hint: "LINGERING_INJURIES_A5E.SettingPlayersEditHint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });
  game.settings.register(MODULE_ID, "presetHash", {
    scope: "world",
    config: false,
    type: String,
    default: ""
  });
  // Tracks built-in injury presets without overwriting GM customizations.
  game.settings.register(MODULE_ID, "presetRegistry", {
    scope: "world",
    config: false,
    type: String,
    default: "[]"
  });
  // Track completed legacy injury migrations per world.
  game.settings.register(MODULE_ID, "injuryMigrationVersion", {
    scope: "world",
    config: false,
    type: Number,
    default: 0
  });
  // Track legacy unlinked token migrations independently.
  game.settings.register(MODULE_ID, "tokenMigrationVersion", {
    scope: "world",
    config: false,
    type: Number,
    default: 0
  });
  // Apply lingering injury penalties to death saving throws.
  const proto = CONFIG.Actor.documentClass.prototype;
  const originalRollDeathSave = proto.rollDeathSavingThrow;

  if (typeof originalRollDeathSave === "function") {
    proto.rollDeathSavingThrow = async function (options = {}) {
      const penalty = getDeathSavePenalty(
        getSeverityTotal(this),
        getThreshold(this),
        this.system.attributes?.prof ?? 0,
        this.getFlag(MODULE_ID, "construct") === true
      );

      const merged = { ...options };

      if (penalty > 0) {
        const existing = String(options.situationalMods ?? "").trim();

        merged.situationalMods = existing
          ? `(${existing}) - ${penalty}`
          : `-${penalty}`;
      }

      return originalRollDeathSave.call(this, merged);
    };
  } else {
    console.warn(
      `${MODULE_ID} | A5E death saving throw method not found. Injury penalties could not be installed.`
    );
  }

  /**
   * A5E 1.5.5 compatibility correction.
   *
   * A5E ordinarily checks the natural d20 result when
   * recording death saving throw successes and failures.
   *
   * Use the modified total when an injury penalty applies,
   * while leaving natural 1s and 20s to A5E.
   */
  const originalDeathTracking = proto.updateDeathSavingThrowFigures;

  if (
    needsA5EWorkaround("deathTracking") &&
    typeof originalDeathTracking === "function"
  ) {
    proto.updateDeathSavingThrowFigures = async function (roll, ...args) {
      const natural = roll?.dice?.[0]?.total;
      const total = roll?.total;

      // Preserve A5E's normal behavior for unexpected roll data.
      if (!Number.isFinite(natural) || !Number.isFinite(total)) {
        return originalDeathTracking.call(this, roll, ...args);
      }

      // Natural 1s and 20s retain all native A5E consequences.
      if (natural === 1 || natural === 20) {
        return originalDeathTracking.call(this, roll, ...args);
      }

      const penalty = getDeathSavePenalty(
        getSeverityTotal(this),
        getThreshold(this),
        this.system.attributes?.prof ?? 0,
        this.getFlag(MODULE_ID, "construct") === true
      );

      // Do not interfere with unpenalized death saving throws.
      if (penalty <= 0) {
        return originalDeathTracking.call(this, roll, ...args);
      }

      const threshold = this.getFlag(
        "a5e",
        "deathSaveThreshold"
      ) || 10;

      const naturalSuccess = natural >= threshold;
      const modifiedSuccess = total >= threshold;

      // Let A5E handle the result whenever it already agrees
      // with the modified roll calculation.
      if (naturalSuccess === modifiedSuccess) {
        return originalDeathTracking.call(this, roll, ...args);
      }

      const death = this.system.attributes.death;
      const outcome = modifiedSuccess ? "success" : "failure";

      // Record exactly one corrected success or failure.
      await this.update({
        [`system.attributes.death.${outcome}`]:
          death[outcome] + 1
      });
    };
  }
});

/**
 * A5E 1.5.5 compatibility workaround.
 *
 * Death saving throw proficiency defaults to true in this
 * system version. Remove the default proficiency modifier
 * without permanently modifying the actor.
 *
 * Re-evaluate when updating the supported A5E version.
 */
function correctDeathSaveProficiency(actor, rollData, modifiers) {
  if (!needsA5EWorkaround("deathProficiency")) return modifiers;

  // Never affect ordinary saving throws or other roll types.
  if (rollData?.type !== "savingThrow") return modifiers;
  if (rollData.saveType !== "death") return modifiers;

  if (!actor || !Array.isArray(modifiers)) return modifiers;

  const death = actor.system.attributes?.death;
  const prof = actor.system.attributes?.prof;

  // Nothing to correct if proficiency is already disabled.
  if (death?.proficient !== true) return modifiers;
  if (!Number.isFinite(prof) || prof <= 0) return modifiers;

  // Preserve an explicit Active Effect proficiency override
  // where Foundry identifies one in the actor's overrides.
  if (
    actor.overrides?.system?.attributes?.death?.proficient === true
  ) {
    return modifiers;
  }

  const proficiencyLabel = game.i18n.localize(
    "A5E.proficiency.bonus"
  );

  // A5E 1.5.5 supplies the proficiency modifier first.
  const first = modifiers[0];

  if (
    first?.label !== proficiencyLabel ||
    first?.value !== prof
  ) {
    return modifiers;
  }

  // Remove only the identified proficiency modifier.
  return modifiers.slice(1);
}

/* Injuries can carry a system.bonuses.attack change. A5E builds one roll term per
   modifier and stamps its label onto that term's flavour, so the injury is listed as a
   real attack bonus (giving it a toggle in the roll dialog) but kept out of the aggregated
   attack-bonus formula, and added as its own term instead. */
const installAttackBonusPatch = () => {
  const MM = game.a5e?.managers?.ModifierManager;
  if (!MM) return false;
  if (MM.prototype.__liAttackPatched) return true;
  MM.prototype.__liAttackPatched = true;

  // Reach BonusesManager through a throwaway, unpersisted document
  const probe = new CONFIG.Actor.documentClass({ name: '__li_probe', type: 'character' });
  const bonuses = Object.getPrototypeOf(probe.BonusesManager);

  const originalPrepareAttackBonuses = bonuses.prepareAttackBonuses;
  bonuses.prepareAttackBonuses = function (item, attackType) {
    const actor = item?.actor ?? item?.parent;
    if (actor?.system?.bonuses) {
      const bonus =
        getInjuryBonus(actor, "system.bonuses.attack") +
        getInjuryBonus(actor, "system.bonuses.ability");
      actor.system.bonuses.attacks ??= {};
      if (bonus) {
        actor.system.bonuses.attacks.liInjury = {
          label: game.i18n.localize('LINGERING_INJURIES_A5E.InjuryAttackBonus'),
          formula: String(bonus),
          context: { attackTypes: Object.keys(CONFIG.A5E.attackTypes), spellLevels: [] }
        };
      } else {
        delete actor.system.bonuses.attacks.liInjury;
      }
    }
    return originalPrepareAttackBonuses.call(this, item, attackType);
  };

  // Keep the injury out of the aggregated formula, since it gets its own term below
  const originalGetSelectedBonusesFormula = bonuses.getSelectedBonusesFormula;
  bonuses.getSelectedBonusesFormula = function (type, selected) {
    if (type === 'attacks' && Array.isArray(selected)) {
      selected = selected.filter(key => key !== 'liInjury');
    }
    return originalGetSelectedBonusesFormula.call(this, type, selected);
  };

  bonuses.getAttackBonusFormula = function (item, attackType) {
    return this.prepareAttackBonuses(item, attackType)
      .filter(([key]) => key !== 'liInjury')
      .map(([, bonus]) => bonus.formula)
      .join(' + ')
      .trim();
  };

  const ABILITY_ROLL_TYPES = new Set(["attack", "savingThrow", "abilityCheck", "skillCheck"]);

  const originalGetModifiers = MM.prototype.getModifiers;

  MM.prototype.getModifiers = function () {
    const actor = this.actor;
    let rollData = this.rollData;

    // Respect manual STR/DEX selection for finesse weapon attacks.
    if (
      actor &&
      rollData?.type === "attack" &&
      ["meleeWeaponAttack", "rangedWeaponAttack"].includes(rollData.attackType) &&
      ["str", "dex"].includes(rollData.ability) &&
      rollData.item?.system?.weaponProperties?.includes?.("finesse")
    ) {
      const choice = actor.getFlag(MODULE_ID, "finesseAbility");

      if (choice === "str" || choice === "dex") {
        rollData = {
          ...rollData,
          ability: choice
        };
      }
    }

    // Use A5E's original modifier calculations with the chosen ability.
    // A separate manager avoids modifying the original roll data.
    const manager = rollData === this.rollData
      ? this
      : new MM(actor, rollData);

    let modifiers = originalGetModifiers.call(manager);

    // Correct unintended default death save proficiency
    // in affected A5E versions.
    modifiers = correctDeathSaveProficiency(
      actor,
      rollData,
      modifiers
    );

    if (!actor || !ABILITY_ROLL_TYPES.has(rollData?.type)) {
      return modifiers;
    }

    // Respect the injury checkbox on attack rolls.
    const selected = rollData.selectedAttackBonuses;

    if (
      rollData.type === "attack" &&
      Array.isArray(selected) &&
      !selected.includes("liInjury")
    ) {
      return modifiers;
    }

    // Calculate general and ability-specific injury modifiers.
    const flat = rollData.type === "attack"
      ? getInjuryBonus(actor, "system.bonuses.attack")
      : 0;

    const linked = getAbilityLinkedBonus(actor, rollData.ability);
    const bonus = flat + linked;

    if (!bonus) return modifiers;

    const suffix = linked && rollData.ability
      ? ` (${rollData.ability.toUpperCase()})`
      : "";

    modifiers.push({
      label: game.i18n.localize(
        "LINGERING_INJURIES_A5E.InjuryAttackBonus"
      ) + suffix,
      value: String(bonus)
    });

    return modifiers;
  };

  return true;
};

// Allow A5E time to initialize its ModifierManager.
// Stop retrying if the expected API remains unavailable.
const installWhenAvailable = () => {
  const maxRetries = 20;
  const interval = 250;
  let retries = 0;

  const attempt = () => {
    if (installAttackBonusPatch()) return;

    if (retries >= maxRetries) {
      console.warn(
        `${MODULE_ID} | Unable to install attack bonus integration. ` +
        "A5E ModifierManager unavailable after initialization."
      );
      return;
    }

    retries++;
    setTimeout(attempt, interval);
  };

  attempt();
};

if (game.ready) installWhenAvailable();
else Hooks.once('ready', installWhenAvailable);

// Install injury-related damage calculations.
if (game.ready) installInjuryDamagePatch();
else Hooks.once("ready", installInjuryDamagePatch);

/* Finesse weapons may key off STR or DEX.
   Identify A5E attack dialogs by their roll data rather than
   constructor names, which may be minified in production. */
Hooks.on("renderApplicationV2", (app, element) => {
  if (game.system.id !== "a5e") return;

  const actor = app.data?.actorDocument;
  const item = app.data?.itemDocument;
  const attack = app.data?.options?.rollState?.config?.attackRoll;

  // Only process an A5E activation dialog containing an attack.
  if (!actor || !item || !attack) return;

  // Only offer the selector for finesse weapons.
  if (!item.system?.weaponProperties?.includes?.("finesse")) return;

  // Prevent duplicate controls when the dialog rerenders.
  if (element.querySelector(".li-finesse")) return;

  const current = actor.getFlag(MODULE_ID, "finesseAbility") ?? "auto";
  const wrap = document.createElement("div");
  wrap.className = "li-finesse";

  const label = document.createElement("span");
  label.className = "li-finesse__label";
  label.textContent = game.i18n.localize("LINGERING_INJURIES_A5E.FinesseAbility");
  wrap.append(label);

  for (const value of ["auto", "str", "dex"]) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "li-finesse__btn";
    if (value === current) button.classList.add("li-finesse__btn--active");
    button.textContent = value === "auto"
      ? game.i18n.localize("LINGERING_INJURIES_A5E.Auto")
      : value.toUpperCase();
    button.addEventListener("click", async () => {
      await actor.setFlag(MODULE_ID, "finesseAbility", value);
      for (const other of wrap.querySelectorAll(".li-finesse__btn")) {
        other.classList.toggle("li-finesse__btn--active", other === button);
      }
      await refreshFinessePreview(app);
    });
    wrap.append(button);
  }

  element.querySelector("form")?.prepend(wrap);
});

/* ==========================================================
   Injury Preset Compendium
   Foundry V14 / A5E 1.5.5

   Synchronizes built-in presets without deleting or replacing
   GM-created or locally modified injury presets.
   ========================================================== */

const PRESET_PACK = "lingering-injuries-presets";

// Developer diagnostic: enable to preview preset synchronization
// without committing preset changes or running injury migrations.
const PRESET_SYNC_PREVIEW = false;

/**
 * Build the reusable injury data stored on a preset Item.
 */
function buildPresetData(preset) {
  return {
    severity: preset.severity ?? 1,
    damageType: preset.damageType ?? "bludgeoning",
    effect: preset.effect ?? "",
    changes: preset.changes ?? [],
    statuses: preset.statuses ?? [],
    abilityPenalty: preset.abilityPenalty === true
  };
}

/**
 * Produce a consistent representation of preset contents.
 * Object property order does not affect the comparison.
 */
function presetSnapshot(name, injury) {
  return JSON.stringify({ name, injury }, (key, value) => {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      return Object.fromEntries(
        Object.entries(value).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0
        )
      );
    }

    return value;
  });
}

/**
 * Historical descriptions retained for compatibility with
 * existing injuries and unregistered V13 presets.
 */
const LEGACY_EFFECT_DESCRIPTIONS = new Map([
  [
    "Bludgeoning Injury (Crusher)",
    {
      damageType: "bludgeoning",
      original: "As long as a creature that is not a construct, ooze, plant or undead has this Injury, it suffers a penalty to Wisdom ability checks, Wisdom saving throws and Wisdom-based attack and damage rolls equal to half of this Injury’s Severity (maximum penalty of -5, minimum of -1). Additionally, whenever the creature takes damage while it has less than half its maximum number of hit points, it must succeed on a Constitution saving throw (DC = this Injury’s severity plus half the amount of damage it takes) or be stunned until the beginning of its next turn..",
      from: "next turn..",
      to: "next turn."
    }
  ],
  [
    "Force Injury (Telekinetic)",
    {
      damageType: "force",
      original: "As long as a creature that is not a construct or plant has this Injury, it suffers a penalty to Intelligence ability checks, Intelligence saving throws and Intelligence-based attack rolls equal to half of this Injury’s Severity (maximum penalty of -5, minimum of -1) and it has disadvantage on Constitution saving throws it makes to maintain concentration.",
      from: "Intelligence-based attack rolls",
      to: "Intelligence-based attack and damage rolls"
    }
  ]
]);

/**
 * Recognize exact historical descriptions without rewriting
 * custom injury text or changing stored actor data.
 */
function canonicalInjuryDescription(text) {
  for (const legacy of LEGACY_EFFECT_DESCRIPTIONS.values()) {
    if (text === legacy.original) {
      return text.replace(legacy.from, legacy.to);
    }
  }

  return text;
}

/**
 * Known historical built-in preset definitions.
 * Only exact matches qualify for automatic adoption
 * and correction during legacy world migration.
 */
const LEGACY_PRESET_SNAPSHOTS = new Map([
  [
    "Spine (Grappler)",
    presetSnapshot("Spine (Grappler)", {
      severity: 1,
      damageType: "bludgeoning",
      effect: "The creature is stunned, but it can still move and speak. Additionally, its walking speed becomes 5 if it is not already lower and it can't benefit from any bonuses to its speed. If this Injury is not removed within 3 days of gaining it, the creature becomes paralyzed until it is removed.",
      changes: [
        {
          key: "system.attributes.movement.walk.distance",
          mode: 3,
          value: "5"
        }
      ],
      statuses: ["stunned"],
      abilityPenalty: false
    })
  ]
]);

// Recognize unchanged historical ability-linked presets.
for (const [name, legacy] of LEGACY_EFFECT_DESCRIPTIONS) {
  LEGACY_PRESET_SNAPSHOTS.set(
    name,
    presetSnapshot(name, {
      severity: 1,
      damageType: legacy.damageType,
      effect: legacy.original,
      changes: [{
        key: "system.bonuses.ability",
        mode: 2,
        value: "-min(max(floor(@severity/2), 1), 5)"
      }],
      statuses: [],
      abilityPenalty: true
    })
  );
}

/**
 * Identify legacy injuries potentially affected by the
 * V13 ability penalty creation bug.
 */
function findLegacyAbilityPenalties(presets, actors = game.actors) {
  const candidates = [];

  for (const actor of actors) {
    if (!["character", "npc"].includes(actor.type)) continue;

    const injuries = getInjuries(actor);

    for (const injury of injuries) {
      if (injury.abilityPenalty !== false) continue;

      const preset = presets.find(p =>
        p.name === injury.name &&
        p.abilityPenalty === true
      );

      if (!preset) continue;

      const expected = buildPresetData(preset);
      const current = buildPresetData(injury);
      current.effect = canonicalInjuryDescription(current.effect);

      // Severity and activation state are actor-specific.
      // Compare the remaining mechanical definition.
      expected.severity = current.severity;
      expected.abilityPenalty = false;

      if (
        presetSnapshot(injury.name, current) !==
        presetSnapshot(preset.name, expected)
      ) continue;

      candidates.push({
        actor,
        injury
      });
    }
  }

  return candidates;
}

/**
 * Build a non-destructive migration plan for legacy injuries.
 * Only recognized built-in definitions are eligible.
 */
function buildLegacyMigrationPlan(presets, selected, actors = game.actors) {
  const plan = [];

  for (const actor of actors) {
    if (!["character", "npc"].includes(actor.type)) continue;

    const injuries = foundry.utils.deepClone(
      actor.getFlag(MODULE_ID, "injuries") ?? []
    );

    if (!injuries.length) continue;

    const affectedIds = new Set();

    for (const injury of injuries) {
      const preset = presets.find(p => p.name === injury.name);
      if (!preset) continue;

      const expected = buildPresetData(preset);
      const current = buildPresetData(injury);
      current.effect = canonicalInjuryDescription(current.effect);

      // Ignore individually assigned severity.
      current.severity = expected.severity;

      const snapshot = presetSnapshot(injury.name, current);
      const incoming = presetSnapshot(preset.name, expected);

      // Restore GM-approved ability penalties.
      const approved = selected.some(entry =>
        entry.actor.uuid === actor.uuid &&
        entry.injury.id === injury.id &&
        presetSnapshot(entry.injury.name, entry.injury) ===
          presetSnapshot(injury.name, injury)
      );

      if (
        approved &&
        expected.abilityPenalty &&
        injury.abilityPenalty === false &&
        snapshot === presetSnapshot(preset.name, {
          ...expected,
          abilityPenalty: false
        })
      ) {
        injury.abilityPenalty = true;
        affectedIds.add(injury.id);
      }

      // Correct exact historical Spine definitions.
      const legacy = LEGACY_PRESET_SNAPSHOTS.get(
        preset.presetId ?? preset.name
      );

      if (
        preset.name === "Spine (Grappler)" &&
        legacy &&
        snapshot === legacy
      ) {
        injury.changes = foundry.utils.deepClone(expected.changes);
        affectedIds.add(injury.id);
      }

      // Reconcile native condition mechanics for recognized
      // built-in injuries without touching custom definitions.
      if (
        expected.statuses.length &&
        (snapshot === incoming || snapshot === legacy)
      ) {
        affectedIds.add(injury.id);
      }
    }

    if (affectedIds.size) {
      plan.push({
        actor,
        injuries,
        affectedIds
      });
    }
  }

  return plan;
}

/**
 * Ask the GM which legacy ability penalties to restore.
 * Returns selected candidates, or null if postponed.
 */
async function reviewLegacyAbilityPenalties(candidates) {
  if (!candidates.length) return [];

  const esc = foundry.utils.escapeHTML;

  const groups = new Map();

  candidates.forEach((entry, index) => {
    const uuid = entry.actor.uuid;

    if (!groups.has(uuid)) {
      const actor = entry.actor;
      const token = actor.token;

      const displayName = actor.isToken && token
        ? `${token.parent.name} — ${token.name} (${token.id.slice(-6)})`
        : actor.name;

      groups.set(uuid, {
        name: displayName,
        entries: []
      });
    }

    groups.get(uuid).entries.push({
      injury: entry.injury,
      index
    });
  });

  const content = `
    <div class="li-migration">
      <p>${game.i18n.localize(
        "LINGERING_INJURIES_A5E.MigrationDescription"
      )}</p>

      <p>${game.i18n.localize(
        "LINGERING_INJURIES_A5E.MigrationInstructions"
      )}</p>

      <p>${game.i18n.localize(
        "LINGERING_INJURIES_A5E.MigrationAutomatic"
      )}</p>

      <hr>

      ${[...groups.values()].map(group => `
        <fieldset>
          <legend>${esc(group.name)}</legend>

          ${group.entries.map(({ injury, index }) => `
            <label class="li-migration__entry">
              <input type="checkbox"
                     name="restore"
                     value="${index}"
                     checked>
              <span>
                ${esc(injury.name)} — ${game.i18n.format(
                  "LINGERING_INJURIES_A5E.MigrationSeverity",
                  { n: Number(injury.severity) }
                )}
              </span>
            </label>
          `).join("")}
        </fieldset>
      `).join("")}
    </div>
  `;

  return foundry.applications.api.DialogV2.wait({
    window: {
      title: game.i18n.localize("LINGERING_INJURIES_A5E.MigrationTitle")
    },
    content,
    position: { width: 500 },
    buttons: [
      {
        action: "apply",
        label: game.i18n.localize("LINGERING_INJURIES_A5E.MigrationApply"),
        icon: "fa-solid fa-check",
        callback: (event, button) => {
          const selected = button.form.querySelectorAll(
            'input[name="restore"]:checked'
          );

          return [...selected].map(input =>
            candidates[Number(input.value)]
          );
        }
      },
      {
        action: "later",
        label: game.i18n.localize("LINGERING_INJURIES_A5E.MigrationLater"),
        icon: "fa-solid fa-clock",
        callback: () => null
      }
    ],
    rejectClose: false
  });
}

/**
 * Legacy injury migration version.
 * Increment only when introducing a new migration.
 */
const INJURY_MIGRATION_VERSION = 1;

/**
 * Identify unlinked tokens with independently stored
 * injury data, including tokens on inactive scenes.
 *
 * Avoid initializing synthetic actors unnecessarily.
 */
function getLegacyInjuryTokens() {
  const tokens = [];

  for (const scene of game.scenes) {
    for (const token of scene.tokens) {
      if (token.actorLink) continue;

      const flags = token.toObject().delta?.flags?.[MODULE_ID];

      if (!flags) continue;

      const hasInjuries =
        Array.isArray(flags.injuries) &&
        flags.injuries.length > 0;

      const hasPending =
        flags.pendingInjuryMigration != null;

      if (!hasInjuries && !hasPending) continue;

      // Orphaned tokens cannot be migrated automatically.
      if (!game.actors.has(token.actorId)) continue;

      tokens.push(token);
    }
  }

  return tokens;
}

/**
 * Resume interrupted legacy effect synchronization.
 * Pending IDs are saved alongside corrected injury flags.
 */
async function resumePendingInjuryMigration(actor) {
  const pending = actor.getFlag(
    MODULE_ID,
    "pendingInjuryMigration"
  );

  if (pending == null) return;

  if (
    !Array.isArray(pending) ||
    pending.some(id => typeof id !== "string" || !id)
  ) {
    throw new Error(
      `Invalid pending injury migration: ${actor.name}`
    );
  }

  if (!game.user.isActiveGM) {
    throw new Error("Active GM changed during migration.");
  }

  await syncEffects(actor, new Set(pending));

  await actor.unsetFlag(
    MODULE_ID,
    "pendingInjuryMigration"
  );
}

/**
 * Perform legacy injury corrections once per world.
 */
async function migrateLegacyInjuries(
  presets,
  actors = game.actors.contents,
  versionSetting = "injuryMigrationVersion"
) {
  if (!game.user.isActiveGM) return;

  if (
    game.settings.get(MODULE_ID, versionSetting) >=
    INJURY_MIGRATION_VERSION
  ) return;

  const migratedIds = new Set();

  // Complete interrupted migrations and track recovered injuries.
  for (const actor of actors) {
    if (!["character", "npc"].includes(actor.type)) continue;

    const pending = actor.getFlag(
      MODULE_ID,
      "pendingInjuryMigration"
    );

    await resumePendingInjuryMigration(actor);

    for (const id of pending ?? []) {
      migratedIds.add(`${actor.uuid}:${id}`);
    }
  }

  const candidates = findLegacyAbilityPenalties(presets, actors);

  const selected = candidates.length
    ? await reviewLegacyAbilityPenalties(candidates)
    : [];

  // Closing the dialog or choosing Later postpones migration.
  if (!Array.isArray(selected)) return;

  if (!game.user.isActiveGM) return;

  const plan = buildLegacyMigrationPlan(presets, selected, actors);

  const snapshots = new Map(
    plan.map(({ actor }) => [
      actor.uuid,
      JSON.stringify(actor.getFlag(MODULE_ID, "injuries") ?? [])
    ])
  );
  
  for (const entry of plan) {
    const { actor, injuries, affectedIds } = entry;

    if (!game.user.isActiveGM) {
      throw new Error("Active GM changed during migration.");
    }

    const current = actor.getFlag(MODULE_ID, "injuries") ?? [];

    // Prevent overwriting changes made during migration.
    if (JSON.stringify(current) !== snapshots.get(actor.uuid)) {
      throw new Error(`Injuries changed during migration: ${actor.name}`);
    }

    // Save pending effect IDs and corrected injury data
    // in the same actor update.
    const updates = {
      [`flags.${MODULE_ID}.pendingInjuryMigration`]:
        [...affectedIds]
    };

    if (!foundry.utils.equals(current, injuries)) {
      updates[`flags.${MODULE_ID}.injuries`] = injuries;
    }

    const updated = await actor.update(updates);

    if (!updated) {
      throw new Error(
        `Unable to save migration data for ${actor.name}`
      );
    }

    // Clear the pending flag only after synchronization succeeds.
    await resumePendingInjuryMigration(actor);

    for (const id of affectedIds) {
      migratedIds.add(`${actor.uuid}:${id}`);
    }
  }

  // Never mark an incomplete migration as finished.
  const unfinished = actors.some(actor =>
    actor.getFlag(MODULE_ID, "pendingInjuryMigration") != null
  );

  if (unfinished || !game.user.isActiveGM) {
    throw new Error("Legacy injury migration incomplete.");
  }

  // Record completion only after every operation succeeds.
  await game.settings.set(
    MODULE_ID,
    versionSetting,
    INJURY_MIGRATION_VERSION
  );

  const migrated = migratedIds.size;

  if (migrated > 0) {
    refreshWindows();

    ui.notifications.info(
      migrated === 1
        ? game.i18n.localize(
            "LINGERING_INJURIES_A5E.MigrationCompleteOne"
          )
        : game.i18n.format(
            "LINGERING_INJURIES_A5E.MigrationComplete",
            { n: migrated }
          )
    );
  }
}

/**
 * Create or synchronize the world's injury preset library.
 */
async function seedPresetPack() {
  // Only one active GM should perform synchronization.
  if (!game.user.isActiveGM) return;

  try {
    const path = foundry.utils.getRoute(
      `modules/${MODULE_ID}/data/injuries.json`
    );

    const response = await fetch(path);

    if (!response.ok) {
      throw new Error(
        `Unable to load injuries.json (HTTP ${response.status}).`
      );
    }

    const presets = await response.json();

    if (!Array.isArray(presets) || !presets.length) {
      throw new Error("The injury preset file is empty or invalid.");
    }

    // Validate all incoming definitions before writing anything.
    const keys = new Set();

    for (const preset of presets) {
      if (
        typeof preset?.name !== "string" ||
        !preset.name.trim()
      ) {
        throw new Error("An injury preset is missing its name.");
      }

      const key = preset.presetId ?? preset.name;

      if (
        typeof key !== "string" ||
        !key.trim() ||
        keys.has(key)
      ) {
        throw new Error(`Invalid or duplicate preset ID: ${key}`);
      }

      if (
        (preset.changes != null && !Array.isArray(preset.changes)) ||
        (preset.statuses != null && !Array.isArray(preset.statuses))
      ) {
        throw new Error(`Invalid preset data: ${preset.name}`);
      }

      keys.add(key);
    }

    // Migrate world actors and independent token injuries.
    if (!PRESET_SYNC_PREVIEW) {
      try {
        await migrateLegacyInjuries(presets);

        // Process tokens only after world actor migration
        // is complete, avoiding inherited pending flags.
        const worldComplete =
          game.settings.get(MODULE_ID, "injuryMigrationVersion") >=
          INJURY_MIGRATION_VERSION;

        const tokensPending =
          game.settings.get(MODULE_ID, "tokenMigrationVersion") <
          INJURY_MIGRATION_VERSION;

        if (worldComplete && tokensPending && game.user.isActiveGM) {
          const actors = getLegacyInjuryTokens().map(token => {
            const actor = token.actor;

            if (
              !actor?.isToken ||
              actor.token?.uuid !== token.uuid
            ) {
              throw new Error(
                `Unable to resolve synthetic actor: ${token.uuid}`
              );
            }

            return actor;
          });

          await migrateLegacyInjuries(
            presets,
            actors,
            "tokenMigrationVersion"
          );
        }
      } catch (error) {
        console.error(
          `${MODULE_ID} | Legacy injury migration failed:`,
          error
        );

        ui.notifications.error(
          game.i18n.localize("LINGERING_INJURIES_A5E.MigrationFailed")
        );
      }
    }
    
    let pack = game.packs.get(`world.${PRESET_PACK}`);

    const saved = JSON.parse(
      game.settings.get(MODULE_ID, "presetRegistry")
    );

    if (
      !Array.isArray(saved) ||
      saved.some(entry =>
        typeof entry?.key !== "string" ||
        typeof entry?.id !== "string" ||
        typeof entry?.baseline !== "string"
      ) ||
      new Set(saved.map(entry => entry.key)).size !== saved.length ||
      new Set(saved.map(entry => entry.id)).size !== saved.length
    ) {
      throw new Error("The injury preset registry is invalid.");
    }

    // A missing pack requires a fresh registration.
    const registry = new Map(
      (pack ? saved : []).map(entry => [entry.key, entry])
    );

    if (!pack) {
      if (PRESET_SYNC_PREVIEW) {
        console.log(
          `${MODULE_ID} | Would create injury compendium ` +
          `with ${presets.length} presets.`
        );
        return;
      }

      pack = await foundry.documents.collections
        .CompendiumCollection.createCompendium({
          name: PRESET_PACK,
          label: game.i18n.localize(
            "LINGERING_INJURIES_A5E.PresetPackLabel"
          ),
          type: "Item",
          package: "world"
        });
    }

    if (pack.documentName !== "Item") {
      throw new Error("The injury compendium is not an Item pack.");
    }

    if (pack.locked) {
      console.warn(
        `${MODULE_ID} | Injury compendium is locked. ` +
        "Preset synchronization skipped."
      );
      return;
    }

    const documents = await pack.getDocuments();

    const registeredIds = new Set(
      [...registry.values()].map(entry => entry.id)
    );

    const report = [];

    for (const preset of presets) {
      const key = preset.presetId ?? preset.name;
      const injury = buildPresetData(preset);
      const incoming = presetSnapshot(preset.name, injury);

      // Recognize exact historical built-in definitions
      // before normal registry synchronization.
      const legacySnapshot = LEGACY_PRESET_SNAPSHOTS.get(key);

      if (!registry.has(key) && legacySnapshot) {
        const candidates = documents.filter(doc =>
          !registeredIds.has(doc.id) &&
          doc.name === preset.name
        );

        if (candidates.length === 1) {
          const candidate = candidates[0];

          if (
            candidate.type === "object" &&
            candidate.getFlag(MODULE_ID, "customPreset") !== true &&
            presetSnapshot(
              candidate.name,
              candidate.getFlag(MODULE_ID, "injury")
            ) === legacySnapshot
          ) {
            registry.set(key, {
              key,
              id: candidate.id,
              baseline: legacySnapshot
            });

            registeredIds.add(candidate.id);
          }
        }
      }

      const entry = registry.get(key);

      // Previously registered built-in preset.
      if (entry) {
        const doc = documents.find(d => d.id === entry.id);

        if (!doc) {
          report.push({
            Preset: preset.name,
            Action: "Preserve deletion"
          });
          continue;
        }

        const current = presetSnapshot(
          doc.name,
          doc.getFlag(MODULE_ID, "injury")
        );

        if (current === incoming) {
          entry.baseline = incoming;

          report.push({
            Preset: preset.name,
            Action: "Unchanged"
          });
          continue;
        }

        if (current !== entry.baseline) {
          report.push({
            Preset: preset.name,
            Action: "Preserve GM modifications"
          });
          continue;
        }

        // Only update an unchanged built-in document.
        if (!PRESET_SYNC_PREVIEW) {
          await doc.update({
            name: preset.name,
            [`flags.${MODULE_ID}.injury`]: injury
          });

          entry.baseline = incoming;
        }

        report.push({
          Preset: preset.name,
          Action: "Update built-in"
        });
        continue;
      }

      // First migration from an older module version.
      const matches = documents.filter(doc =>
        !registeredIds.has(doc.id) &&
        doc.name === preset.name
      );

      if (matches.length > 0) {
        const doc = matches[0];

        const identical =
          matches.length === 1 &&
          doc.type === "object" &&
          doc.getFlag(MODULE_ID, "customPreset") !== true &&
          presetSnapshot(
            doc.name,
            doc.getFlag(MODULE_ID, "injury")
          ) === incoming;

        if (identical) {
          registry.set(key, {
            key,
            id: doc.id,
            baseline: incoming
          });

          registeredIds.add(doc.id);

          report.push({
            Preset: preset.name,
            Action: "Adopt existing preset"
          });
        } else {
          report.push({
            Preset: preset.name,
            Action: "Preserve unregistered preset"
          });
        }

        continue;
      }

      // No matching document exists. Create a new built-in.
      if (!PRESET_SYNC_PREVIEW) {
        const [created] = await CONFIG.Item.documentClass
          .createDocuments([{
            name: preset.name,
            type: "object",
            img: "icons/svg/aura.svg",
            flags: {
              [MODULE_ID]: {
                injury
              }
            }
          }], {
            pack: pack.collection
          });

        if (!created) {
          throw new Error(
            `Unable to create preset: ${preset.name}`
          );
        }

        registry.set(key, {
          key,
          id: created.id,
          baseline: incoming
        });

        registeredIds.add(created.id);
        documents.push(created);
      }

      report.push({
        Preset: preset.name,
        Action: "Create built-in"
      });
    }

    if (PRESET_SYNC_PREVIEW) {
      console.groupCollapsed(
        `${MODULE_ID} | Preset synchronization (PREVIEW ONLY)`
      );

      console.table(report);

      const totals = {};

      for (const row of report) {
        totals[row.Action] = (totals[row.Action] ?? 0) + 1;
      }

      console.table(totals);
      console.log("Registered built-in presets:", registry.size);
      console.groupEnd();
    }

    // Do not persist anything while preview mode is enabled.
    if (PRESET_SYNC_PREVIEW) return;

    const updated = JSON.stringify([...registry.values()]);

    if (updated !== game.settings.get(MODULE_ID, "presetRegistry")) {
      await game.settings.set(
        MODULE_ID,
        "presetRegistry",
        updated
      );
    }

  } catch (error) {
    console.error(
      `${MODULE_ID} | Injury preset synchronization failed:`,
      error
    );

    ui.notifications.error(
      game.i18n.localize("LINGERING_INJURIES_A5E.PresetSyncFailed")
    );
  }
}

if (game.ready) seedPresetPack();
else Hooks.once("ready", seedPresetPack);

/**
 * Save an injury as an independent, GM-created world preset.
 * Does not modify the originating actor or injury.
 */
async function saveCustomPreset(preset) {
  if (!game.user.isGM) return false;

  try {
    const pack = game.packs.get(`world.${PRESET_PACK}`);

    if (!pack || pack.documentName !== "Item") {
      ui.notifications.error(
        game.i18n.localize("LINGERING_INJURIES_A5E.PresetPackMissing")
      );
      return false;
    }

    if (pack.locked) {
      ui.notifications.warn(
        game.i18n.localize("LINGERING_INJURIES_A5E.PresetPackLocked")
      );
      return false;
    }

    const originalName = preset.name?.trim();

    if (!originalName) {
      ui.notifications.warn(
        game.i18n.localize("LINGERING_INJURIES_A5E.PresetNameRequired")
      );
      return false;
    }

    // Avoid overwriting or duplicating existing preset names.
    const index = await pack.getIndex();

    const names = new Set(
      Array.from(index.values()).map(entry =>
        entry.name.trim().toLowerCase()
      )
    );

    let name = originalName;

    if (names.has(name.toLowerCase())) {
      const suffix = game.i18n.localize(
        "LINGERING_INJURIES_A5E.CustomSuffix"
      );

      name = `${originalName} (${suffix})`;

      let number = 2;

      while (names.has(name.toLowerCase())) {
        name = `${originalName} (${suffix} ${number})`;
        number++;
      }
    }

    // Retain reusable injury information only.
    const injury = foundry.utils.deepClone(
      buildPresetData(preset)
    );

    const [created] = await CONFIG.Item.documentClass.createDocuments(
      [{
        name,
        type: "object",
        img: "icons/svg/aura.svg",
        flags: {
          [MODULE_ID]: {
            customPreset: true,
            injury
          }
        }
      }],
      { pack: pack.collection }
    );

    if (!created) {
      throw new Error("The custom preset could not be created.");
    }

    ui.notifications.info(
      game.i18n.format("LINGERING_INJURIES_A5E.PresetSaved", { name })
    );

    return true;

  } catch (error) {
    console.error(
      `${MODULE_ID} | Failed to save custom injury preset:`,
      error
    );

    ui.notifications.error(
      game.i18n.localize("LINGERING_INJURIES_A5E.PresetSaveFailed")
    );

    return false;
  }
}

const PANEL_CLASS = "li-injuries";
const BAR_CLASS = "li-bar";
const BAR_WRAP_CLASS = "li-bar-wrap";
const BAND_WARNINGS = {
  over: "LINGERING_INJURIES_A5E.WarnOver",
  double: "LINGERING_INJURIES_A5E.WarnDouble",
  triple: "LINGERING_INJURIES_A5E.WarnTriple"
};

const openWindows = new Set();
const expandState = new Map();
const injuriesWindows = new Map();
function refreshWindows() {
  for (const refresh of openWindows) refresh();
}

function getInjuries(actor) {
  const stored = actor.getFlag(MODULE_ID, "injuries") ?? [];
  // Entries predating damage types default to bludgeoning.
  return stored.map(injury => ({ damageType: "bludgeoning", ...injury }));
}

/** Ids whose effect is suppressed because a higher-severity injury has the same effect. */
function getSuppressedIds(injuries) {
  const groups = new Map();
  for (const injury of injuries) {
    const key = canonicalInjuryDescription(injury.effect ?? "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(injury);
  }

  const suppressed = new Set();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Highest severity wins; id breaks ties so the result is stable.
    const sorted = [...group].sort(
      (a, b) => b.severity - a.severity || a.id.localeCompare(b.id)
    );
    for (const injury of sorted.slice(1)) suppressed.add(injury.id);
  }
  return suppressed;
}

/**
 * Translate A5E's legacy numerical injury modes into the
 * string-based Active Effect change types used by Foundry V14.
 *
 * Injury presets and actor flags retain their original format.
 */
const INJURY_EFFECT_TYPES = Object.freeze({
  0: "custom",
  1: "multiply",
  2: "add",
  3: "subtract",
  4: "downgrade",
  5: "upgrade",
  6: "override",
  7: "conditional"
});

/* Effect values may reference the injury's own severity, e.g. "-@severity". This resolves
   at sync time, because effects are evaluated against the actor, which has no per-injury
   notion of severity. */
const SEVERITY_TOKEN = /@severity/gi;

function resolveSeverity(value, severity) {
  return String(value ?? "").replace(SEVERITY_TOKEN, String(Number(severity) || 0));
}

/* Values may be formulas, e.g. "-floor(@severity/2)", so evaluate rather than parse. */
function evaluateValue(value, severity) {
  const resolved = resolveSeverity(value, severity);
  if (!resolved) return 0;

  try {
    const total = Roll.safeEval(resolved);
    return Number.isFinite(total) ? total : 0;
  } catch {
    return Number(resolved) || 0;
  }
}

/**
 * Resolve injury formulas and generate Foundry V14-compatible
 * Active Effect changes without modifying stored injury data.
 */
function resolveChanges(changes, severity) {
  return (changes ?? []).map(change => {
    let value = evaluateValue(change.value, severity);

    if (change.key === "system.bonuses.ability") {
      value = clampAbilityPenalty(value);
    }

    const type = change.type ?? INJURY_EFFECT_TYPES[change.mode];

    if (!type) {
      throw new Error(
        `${MODULE_ID} | Unknown Active Effect mode: ${change.mode} ` +
        `for key: ${change.key}`
      );
    }

    return {
      key: change.key,
      type,
      value: String(value),
      phase: change.phase ?? "initial",
      priority: change.priority ??
        CONFIG.ActiveEffect.documentClass.CHANGE_TYPES[type]?.defaultPriority ??
        null
    };
  });
}

function getInjuryBonus(actor, key) {
  const injuries = getInjuries(actor);
  const suppressed = getSuppressedIds(injuries);

  let total = 0;
  for (const injury of injuries) {
    if (!injury.active || suppressed.has(injury.id)) continue;
    for (const change of injury.changes ?? []) {
      if (change.key === key) {
        total += evaluateValue(change.value, injury.severity);
      }
    }
  }
  return total;
}

/* Damage types whose penalties are linked to one ability by feat-driven rules. Injuries of
   other types carry their penalties directly, without an ability gate. */
const ABILITY_BY_DAMAGE = {
  bludgeoning: "wis",
  fire: "dex",
  lightning: "str",
  force: "int",
  psychic: "cha"
};

const ABILITY_PENALTY_MIN = 1;
const ABILITY_PENALTY_MAX = 5;

function clampAbilityPenalty(value) {
  const magnitude = Math.min(Math.max(Math.abs(value), ABILITY_PENALTY_MIN), ABILITY_PENALTY_MAX);
  return value > 0 ? magnitude : -magnitude;
}

function getAbilityLinkedBonus(actor, ability) {
  if (!ability) return 0;

  const injuries = getInjuries(actor);
  const suppressed = getSuppressedIds(injuries);

  let total = 0;
  for (const injury of injuries) {
    if (!injury.active || suppressed.has(injury.id)) continue;
    if (!injury.abilityPenalty) continue;
    if (ABILITY_BY_DAMAGE[injury.damageType] !== ability) continue;
    for (const change of injury.changes ?? []) {
      if (change.key === "system.bonuses.ability") {
        total += clampAbilityPenalty(evaluateValue(change.value, injury.severity));
      }
    }
  }
  return total;
}

/**
 * Identify the ability referenced by an A5E damage formula.
 * Does not modify the original weapon or spell.
 */
function getDamageAbility(actor, item, formula, attackAbility) {
  if (!formula || typeof formula !== "string") return null;

  // Finesse weapons: respect the player's selected ability.
  if (/@finesse\.mod\b/i.test(formula)) {
    const choice = actor.getFlag(MODULE_ID, "finesseAbility");

    if (choice === "str" || choice === "dex") {
      return choice;
    }

    if (attackAbility === "str" || attackAbility === "dex") {
      return attackAbility;
    }

    const str = actor.system.abilities?.str?.mod ?? 0;
    const dex = actor.system.abilities?.dex?.mod ?? 0;

    return dex > str ? "dex" : "str";
  }

  // Explicit ability modifier references.
  const match = formula.match(
    /@(?:abilities\.)?(str|dex|con|int|wis|cha)(?:\.check)?\.mod\b/i
  );

  if (match) return match[1].toLowerCase();

  // Spellcasting modifier references.
  if (/@(?:spell|spellcasting)\.mod\b/i.test(formula)) {
    const book = actor.spellBooks?.get?.(item?.system?.spellBook);
    const ability = book?.config?.ability;

    if (
      ["str", "dex", "con", "int", "wis", "cha"].includes(ability)
    ) {
      return ability;
    }

    return actor.system.attributes?.spellcasting || "int";
  }

  // No identified ability modifier: leave damage alone.
  return null;
}

/**
 * Enforce a minimum of 1 damage on an injury-penalized roll.
 * Preserve the original evaluated dice and A5E roll class.
 */
function enforceMinimumDamage(roll) {
  if (!roll || !Number.isFinite(roll.total)) return roll;

  // No correction is necessary.
  if (roll.total >= 1) return roll;

  const correction = 1 - roll.total;

  try {
    // Construct an evaluated numerical adjustment.
    const adjustment = new Roll(
      `0 + ${correction}[${game.i18n.localize("LINGERING_INJURIES_A5E.MinimumDamage")}]`
    ).evaluateSync();

    // Rebuild the roll without rerolling its original dice.
    const corrected = roll.constructor.fromTerms(
      [
        ...roll.terms,
        ...adjustment.terms.slice(1)
      ],
      { ...roll.options }
    );

    // Verify that reconstruction produced the intended result.
    if (corrected.total !== 1) {
      console.warn(
        `${MODULE_ID} | Unexpected minimum damage result.`,
        { original: roll.total, corrected: corrected.total }
      );

      return roll;
    }

    return corrected;

  } catch (error) {
    console.error(
      `${MODULE_ID} | Minimum damage correction failed:`,
      error
    );

    return roll;
  }
}

/**
 * Install ability-linked injury damage adjustments.
 * Targets A5E 1.5.5's post-dialog roll preparation.
 */
function installInjuryDamagePatch() {
  const RSM = game.a5e?.managers?.RollStateManager;

  if (!RSM) {
    console.warn(
      `${MODULE_ID} | RollStateManager unavailable.`
    );
    return;
  }

  const proto = RSM.prototype;

  if (proto.__liDamagePatched) return;

  // Track injury modifiers belonging to individual activations.
  const injuryDamageLabels = new WeakMap();

  const originalWorkflow = proto.startWorkflow;
  const originalPrepare = proto._preparePostDialogState;

  if (typeof originalWorkflow !== "function") {
    console.warn(
      `${MODULE_ID} | A5E roll workflow method unavailable.`
    );
    return;
  }

  if (typeof originalPrepare !== "function") {
    console.warn(
      `${MODULE_ID} | Damage preparation method unavailable.`
    );
    return;
  }

  proto._preparePostDialogState = function (data) {
    const state = originalPrepare.call(this, data);

    const actor = state?.actor;
    const item = state?.item;

    if (!actor || !item || !Array.isArray(state.rolls)) {
      return state;
    }

    const attackAbility =
      this.state?.config?.attackRoll?.ability;

    // Only inspect attack rolls that were actually submitted.
    const attackTerms = state.attack?.terms ?? [];

    const injuryLabel = game.i18n.localize(
      "LINGERING_INJURIES_A5E.InjuryAttackBonus"
    );

    // Identify whether our injury modifier was included
    // in the submitted attack calculation.
    const injuryIncluded = attackTerms.some(term => {
      const flavor = term?.options?.flavor ?? "";

      return flavor === injuryLabel ||
        flavor.startsWith(`${injuryLabel} (`);
    });

    // Avoid applying the same ability penalty repeatedly
    // to multiple damage components in one activation.
    const penalizedAbilities = new Set();
    const appliedLabels = new Set();

    state.rolls = state.rolls.map(roll => {
      if (roll?.type !== "damage") return roll;

      const originalFormula = roll.formula ?? "";

      const ability = getDamageAbility(
        actor,
        item,
        originalFormula,
        attackAbility
      );

      if (!ability) return roll;

      let formula = originalFormula;

      // Replace automatic finesse selection with the
      // actual ability chosen for this damage roll.
      if (/@finesse\.mod\b/i.test(formula)) {
        formula = formula.replace(
          /@finesse\.mod\b/gi,
          `@${ability}.mod`
        );
      }

      const linked = getAbilityLinkedBonus(actor, ability);

      // Respect the attack's injury selection where the
      // attack uses the same injury-linked ability.
      const attackUsesAbility =
        state.attack &&
        (ability === attackAbility ||
          /@finesse\.mod\b/i.test(originalFormula));

      const applyPenalty =
        linked < 0 &&
        !penalizedAbilities.has(ability) &&
        (!attackUsesAbility || injuryIncluded);

      if (applyPenalty) {
        const label = `${injuryLabel} (${ability.toUpperCase()})`;

        formula += ` - ${Math.abs(linked)}[${label}]`;

        penalizedAbilities.add(ability);
        appliedLabels.add(label);
      }

      if (formula === originalFormula) return roll;

      // Create a temporary roll definition.
      // Do not modify the weapon's stored damage formula.
      const adjusted = Object.create(roll);

      Object.defineProperty(adjusted, "formula", {
        value: formula,
        configurable: true,
        enumerable: true
      });

      return adjusted;
    });

    // Remember the injury penalties for this activation.
    if (appliedLabels.size > 0) {
      injuryDamageLabels.set(data, appliedLabels);
    }

    return state;
  };

  // Apply the minimum only after A5E has prepared its
  // ordinary and critical damage rolls.
  proto.startWorkflow = async function (data, ...args) {
    try {
      const result = await originalWorkflow.call(
        this,
        data,
        ...args
      );

      const labels = injuryDamageLabels.get(data);

      // No injury penalties were applied to this activation.
      if (!labels?.size || !Array.isArray(result?.rolls)) {
        return result;
      }

      for (const entry of result.rolls) {
        if (entry?.type !== "damage") continue;

        // Only process damage containing our injury modifier.
        const hasInjuryPenalty = entry.roll?.terms?.some(
          term => labels.has(term?.options?.flavor)
        );

        if (!hasInjuryPenalty) continue;

        // Correct ordinary damage.
        entry.roll = enforceMinimumDamage(entry.roll);

        // Correct critical damage independently.
        if (entry.critRoll) {
          entry.critRoll = enforceMinimumDamage(entry.critRoll);
        }
      }

      return result;

    } finally {
      // Discard temporary information after this activation.
      injuryDamageLabels.delete(data);
    }
  };

  proto.__liDamagePatched = true;

}

function sameList(a = [], b = []) {
  const first = new Set(a ?? []);
  const second = new Set(b ?? []);

  return first.size === second.size &&
    [...first].every(value => second.has(value));
}

function sameChanges(a = [], b = []) {
  if (a.length !== b.length) return false;

  return a.every((change, i) => {
    const other = b[i];

    return change.key === other.key &&
      change.type === other.type &&
      String(change.value) === String(other.value) &&
      (change.phase ?? "initial") === (other.phase ?? "initial") &&
      (change.priority ?? null) === (other.priority ?? null);
  });
}

function canEdit(actor) {
  if (game.user.isGM) return true;
  return actor.isOwner && game.settings.get(MODULE_ID, "playersCanEdit");
}

/** Persist injuries, reconcile effects, and refresh an open window. */
async function commit(actor, injuries) {
  await actor.setFlag(MODULE_ID, "injuries", injuries);
  await syncEffects(actor);
  refreshWindows();
}

async function addInjury(actor, {
  name,
  severity,
  damageType = "bludgeoning",
  effect = "",
  changes = [],
  statuses = [],
  abilityPenalty = false
}) {
  const injuries = foundry.utils.deepClone(getInjuries(actor));
  const injury = {
    id: foundry.utils.randomID(),
    name,
    severity,
    damageType,
    effect,
    changes,
    statuses,
    active: true,
    abilityPenalty: abilityPenalty === true,
  };
  injuries.push(injury);
  await commit(actor, injuries);
  return injury;
}

async function updateInjury(actor, id, changes) {
  const injuries = foundry.utils.deepClone(getInjuries(actor));
  const index = injuries.findIndex(i => i.id === id);
  if (index === -1) return;
  injuries[index] = { ...injuries[index], ...changes };
  await commit(actor, injuries);
}

async function removeInjury(actor, id) {
  const injuries = foundry.utils.deepClone(getInjuries(actor)).filter(i => i.id !== id);
  await commit(actor, injuries);
}

async function adjustSeverity(actor, injury, delta) {
  const next = injury.severity + delta;
  // Rules: an injury is removed when its severity reaches 0.
  if (next <= 0) return removeInjury(actor, injury.id);
  await updateInjury(actor, injury.id, { severity: next });
}

/**
 * Retrieve native A5E condition mechanics without copying
 * the condition's fixed ID or document references.
 */
async function getInjuryConditionData(statuses = []) {
  const changes = [];
  let img = "icons/svg/aura.svg";
  let showIcon;
  let found = false;

  for (const status of statuses) {
    if (!CONFIG.statusEffects.some(s => s.id === status)) continue;

    const native = await CONFIG.ActiveEffect.documentClass
      .fromStatusEffect(status);

    const data = native.toObject();

    if (!found) {
      img = data.img ?? img;
      showIcon = data.showIcon;
      found = true;
    }

    for (const change of data.system?.changes ?? []) {
      changes.push({
        ...change,
        priority: change.priority ??
          CONFIG.ActiveEffect.documentClass
            .CHANGE_TYPES[change.type]?.defaultPriority ??
          null
      });
    }
  }

  return { changes, img, showIcon, found };
}

/** Reconciles the actor's ActiveEffects with the injury flags. */
async function syncEffects(actor, onlyIds = null) {
  const injuries = getInjuries(actor);
  const suppressed = getSuppressedIds(injuries);

  const wanted = new Map();
  for (const injury of injuries) {
    if (onlyIds && !onlyIds.has(injury.id)) continue;
    const hasEffect = injury.changes?.length || injury.statuses?.length;
    if (injury.active && !suppressed.has(injury.id) && hasEffect) {
      wanted.set(injury.id, injury);
    }
  }

  const existing = actor.effects.filter(e => {
    const id = e.getFlag(MODULE_ID, "injuryId");
    return id && (!onlyIds || onlyIds.has(id));
  });

  const toDelete = existing.filter(e => !wanted.has(e.getFlag(MODULE_ID, "injuryId")));
  if (toDelete.length) {
    // Prevent A5E 1.5.5 from removing independently
    // applied Incapacitated conditions.
    if (needsA5EWorkaround("overlappingConditions")) {
      for (const effect of toDelete) {
        if (!effect.statuses.has("stunned")) continue;

        const independent = actor.effects.some(e =>
          e.id !== effect.id &&
          e.statuses.has("incapacitated") &&
          e.getFlag("a5e", "source") !== "stunned"
        );

        if (independent || effect.statuses.has("incapacitated")) {
          await effect.update({ statuses: [] });
        }
      }
    }

    await actor.deleteEmbeddedDocuments(
      "ActiveEffect",
      toDelete.map(e => e.id)
    );
  }

  const toCreate = [];
  const toUpdate = [];

  for (const injury of wanted.values()) {
    const statuses = [...(injury.statuses ?? [])];
    const native = await getInjuryConditionData(statuses);

    const changes = [
      ...resolveChanges(injury.changes, injury.severity),
      ...native.changes
    ];

    const match = existing.find(
      e => e.getFlag(MODULE_ID, "injuryId") === injury.id
    );

    // Preserve the combined status configuration used
    // to avoid A5E's duplicate subcondition handling.
    if (
      needsA5EWorkaround("overlappingConditions") &&
      statuses.includes("stunned") &&
      !statuses.includes("incapacitated") &&
      (
        match?.statuses.has("incapacitated") ||
        (!match && actor.statuses.has("incapacitated"))
      )
    ) {
      statuses.push("incapacitated");
    }

    const conditionData = native.found
      ? {
          img: native.img,
          showIcon: native.showIcon,
          transfer: false
        }
      : {};

    if (!match) {
      toCreate.push({
        name: injury.name,
        img: "icons/svg/aura.svg",
        ...conditionData,
        system: {
          changes,
          ...(native.found ? { effectType: "condition" } : {})
        },
        statuses,
        disabled: false,
        flags: {
          [MODULE_ID]: { injuryId: injury.id }
        }
      });
    } else if (
      match.name !== injury.name ||
      !sameChanges(match.system?.changes ?? [], changes) ||
      !sameList(match.statuses, statuses) ||
      (native.found && (
        match.img !== native.img ||
        match.showIcon !== native.showIcon ||
        match.transfer !== false ||
        match.system?.effectType !== "condition"
      ))
    ) {
      toUpdate.push({
        _id: match.id,
        name: injury.name,
        ...conditionData,
        "system.changes": changes,
        ...(native.found
          ? { "system.effectType": "condition" }
          : {}),
        statuses
      });
    }
  }

  if (toCreate.length) {
    const deferred = new Map();

    for (const data of toCreate) {
      if (
        needsA5EWorkaround("overlappingConditions") &&
        data.statuses.includes("stunned") &&
        data.statuses.includes("incapacitated")
      ) {
        deferred.set(
          data.flags[MODULE_ID].injuryId,
          data.statuses
        );

        data.statuses = [];
      }
    }

    const created = await actor.createEmbeddedDocuments(
      "ActiveEffect",
      toCreate
    );

    // Apply overlapping statuses after creation to bypass
    // A5E's automatic subcondition creation.
    for (const effect of created) {
      const injuryId = effect.getFlag(MODULE_ID, "injuryId");
      const statuses = deferred.get(injuryId);

      if (statuses) {
        await effect.update({ statuses });
      }
    }
  }

  if (toUpdate.length) {
    await actor.updateEmbeddedDocuments("ActiveEffect", toUpdate);
  }
}

async function toggleInjury(actor, injury) {
  await updateInjury(actor, injury.id, { active: !injury.active });
}

/**
 * Route Withstand to an active player owner,
 * falling back to the initiating GM.
 */
async function requestWithstand(actor, injury) {
  if (!injury || getWithstandUses(actor) <= 0) return;

  // Players creating their own injuries resolve them locally.
  if (!game.user.isGM) {
    if (actor.isOwner) await withstandInjury(actor, injury);
    return;
  }

  const owners = game.users.filter(user =>
    user.active &&
    !user.isGM &&
    actor.testUserPermission(
      user,
      CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER
    )
  );

  // Prefer the player assigned to this character.
  const recipient =
    owners.find(user => user.character?.id === actor.id) ??
    owners[0];

  // No active player owner: the GM handles Withstand.
  if (!recipient) {
    await withstandInjury(actor, injury);
    return;
  }

  game.socket.emit(`module.${MODULE_ID}`, {
    action: "requestWithstand",
    recipientId: recipient.id,
    actorUuid: actor.uuid,
    injuryId: injury.id
  });
}

/**
 * Receive Withstand requests on the intended player's client.
 */
Hooks.once("ready", () => {
  game.socket.on(`module.${MODULE_ID}`, async data => {
    if (data?.action !== "requestWithstand") return;
    if (data.recipientId !== game.user.id) return;
    if (game.user.isGM) return;

    try {
      const actor = await foundry.utils.fromUuid(data.actorUuid);

      if (!actor || actor.documentName !== "Actor") return;
      if (!actor.isOwner) return;
      if (getWithstandUses(actor) <= 0) return;

      const injury = getInjuries(actor)
        .find(i => i.id === data.injuryId);

      if (!injury) return;

      await withstandInjury(actor, injury);
    } catch (error) {
      console.error(
        `${MODULE_ID} | Withstand request failed:`,
        error
      );
    }
  });
});

/** Open the mixed Hit Dice Withstand selector. */
async function withstandInjury(actor, injury) {
  if (getWithstandUses(actor) <= 0) {
    ui.notifications.warn(
      game.i18n.localize("LINGERING_INJURIES_A5E.NoWithstandUses")
    );
    return;
  }

  const pools = actor.system.attributes.hitDice ?? {};

  if (!Object.values(pools).some(pool => pool.current > 0)) {
    ui.notifications.warn(
      game.i18n.localize("LINGERING_INJURIES_A5E.NoHitDice")
    );
    return;
  }

  const picked = await pickWithstandDice(actor, injury);

  if (!picked) return;

  await applyWithstand(actor, injury, picked);
}

/**
 * Prepare Hit Dice expenditure across multiple die sizes
 * and classes without modifying the actor yet.
 */
function prepareHitDiceExpenditure(actor, dice) {
  const automated =
    actor.type === "character" &&
    actor.classAutomationFlags?.hitDice === true;

  const pools = actor.system.attributes.hitDice ?? {};
  const classes = Object.values(actor.classes ?? {});

  const actorUpdates = {};
  const classUpdates = [];

  for (const [die, count] of Object.entries(dice)) {
    if (!Number.isInteger(count) || count < 0) return null;
    if (count === 0) continue;

    const pool = pools[die];

    if (!pool || pool.current < count) return null;

    // NPCs and manually managed characters.
    if (!automated) {
      actorUpdates[`system.attributes.hitDice.${die}.current`] =
        pool.current - count;

      continue;
    }

    // Automated characters, including multiclass characters.
    const dieSize = Number.parseInt(die.slice(1), 10);
    let remaining = count;

    for (const cls of classes) {
      if (remaining <= 0) break;

      const hitDice = cls.hitDice;

      if (!hitDice || Number(hitDice.size) !== dieSize) continue;

      const available = hitDice.current ?? 0;
      if (available <= 0) continue;

      const amount = Math.min(remaining, available);

      classUpdates.push({
        _id: cls.id,
        "system.hp.hitDiceUsed":
          (cls.system.hp.hitDiceUsed ?? 0) + amount
      });

      remaining -= amount;
    }

    if (remaining > 0) return null;
  }

  return { actorUpdates, classUpdates };
}

/**
 * Resolve a mixed Hit Dice Withstand attempt.
 */
async function applyWithstand(actor, injury, picked) {
  const uses = getWithstandUses(actor);
  const cap = Math.max(1, Math.floor(getMaxHitDice(actor) / 2));

  const count = Object.values(picked.dice)
    .reduce((sum, n) => sum + n, 0);

  if (uses <= 0 || count < 1 || count > cap) {
    ui.notifications.warn(
      game.i18n.localize("LINGERING_INJURIES_A5E.WithstandInvalid")
    );
    return;
  }

  const expenditure = prepareHitDiceExpenditure(
    actor,
    picked.dice
  );

  if (!expenditure) {
    ui.notifications.warn(
      game.i18n.localize("LINGERING_INJURIES_A5E.NoHitDice")
    );
    return;
  }

  // Use the formula generated by the selector.
  const roll = await new Roll(picked.formula).evaluate();

  const injuries = foundry.utils.deepClone(getInjuries(actor));
  const current = injuries.find(i => i.id === injury.id);

  if (!current) return;

  const previous = current.severity;
  const rolledReduction = Math.max(roll.total, 0);
  const next = Math.max(previous - rolledReduction, 1);
  const reduction = previous - next;

  current.severity = next;

  // Commit Hit Dice expenditure, injury severity and
  // remaining Withstand uses in a single actor update.
  const updates = {
    ...expenditure.actorUpdates,
    [`flags.${MODULE_ID}.injuries`]: injuries,
    [`flags.${MODULE_ID}.withstandUses`]: uses - 1
  };

  // Include embedded Class Item updates for characters
  // using automated Hit Dice management.
  if (expenditure.classUpdates.length) {
    updates.items = expenditure.classUpdates;
  }

  try {
    const updated = await actor.update(updates);

    if (!updated) {
      throw new Error("Actor update was rejected.");
    }

    // Verify automated Hit Dice expenditure.
    for (const change of expenditure.classUpdates) {
      const cls = actor.items.get(change._id);

      if (
        cls?.system.hp.hitDiceUsed !==
        change["system.hp.hitDiceUsed"]
      ) {
        throw new Error("Class Hit Dice expenditure mismatch.");
      }
    }

    // Verify manual Hit Dice expenditure.
    for (const [key, value] of Object.entries(
      expenditure.actorUpdates
    )) {
      if (foundry.utils.getProperty(actor, key) !== value) {
        throw new Error("Manual Hit Dice expenditure mismatch.");
      }
    }

    // Verify injury severity and remaining uses.
    const saved = getInjuries(actor)
      .find(i => i.id === injury.id);

    if (
      saved?.severity !== next ||
      actor.getFlag(MODULE_ID, "withstandUses") !== uses - 1
    ) {
      throw new Error("Withstand resource verification failed.");
    }

  } catch (error) {
    console.error(`${MODULE_ID} | Withstand update failed:`, error);

    ui.notifications.error(
      game.i18n.localize("LINGERING_INJURIES_A5E.WithstandIncomplete")
    );

    return;
  }

  await syncEffects(actor);
  refreshWindows();

  await roll.toMessage({
    speaker: ChatMessage.getSpeaker({ actor }),
    flavor: game.i18n.format(
      "LINGERING_INJURIES_A5E.WithstandFlavor",
      {
        name: current.name,
        reduction,
        from: previous,
        to: next
      }
    )
  });
}

function buildRow(actor, injury, editable, suppressed) {
  const row = document.createElement("li");
  row.className = "li-injuries__row";
  row.style.setProperty("--tint", CONFIG.A5E.damageColors?.[injury.damageType] ?? "#888");

  const sev = document.createElement("span");
  sev.className = "li-injuries__sev";
  sev.textContent = injury.severity;

  const name = document.createElement("span");
  name.className = "li-injuries__name";
  name.textContent = injury.name;

  const makeButton = (label, titleKey, handler) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "li-injuries__btn";
    button.textContent = label;
    button.title = game.i18n.localize(titleKey);
    button.addEventListener("click", handler);
    return button;
  };

  const top = document.createElement("span");
  top.className = "li-injuries__top";
  top.append(name, sev);
  row.append(top);

  if (injury.effect && !suppressed) {
    const effect = document.createElement("p");
    effect.className = "li-injuries__effect";
    effect.textContent = injury.effect;
    row.append(effect);
  }

  if (suppressed) {
    row.classList.add("li-injuries__row--suppressed");
    const note = document.createElement("span");
    note.className = "li-injuries__suppressed";
    note.textContent = game.i18n.localize("LINGERING_INJURIES_A5E.Suppressed");
    row.append(note);
  }

  if (editable) {
    const controls = document.createElement("span");
    controls.className = "li-injuries__controls";

    const buttons = [
      makeButton("−", "LINGERING_INJURIES_A5E.Lower", () => adjustSeverity(actor, injury, -1)),
      makeButton("+", "LINGERING_INJURIES_A5E.Raise", () => adjustSeverity(actor, injury, 1)),
      injury.changes?.length || injury.statuses?.length
        ? makeButton(
            injury.active ? "◉" : "○",
            injury.active
              ? "LINGERING_INJURIES_A5E.Deactivate"
              : "LINGERING_INJURIES_A5E.Activate",
            () => toggleInjury(actor, injury)
          )
        : null,
      makeButton("✎", "LINGERING_INJURIES_A5E.Edit", () => promptInjuryDialog(actor, injury)),
      makeButton("✕", "LINGERING_INJURIES_A5E.Delete", () => removeInjury(actor, injury.id))
    ].filter(Boolean);

    controls.append(...buttons);
    row.append(controls);
  }

  return row;
}

function attachSuggest(input) {
  const panel = document.createElement("div");
  panel.className = "li-suggest";
  const show = on => panel.style.setProperty("display", on ? "block" : "none", "important");
  show(false);
  document.body.append(panel);

  const fill = () => {
    const query = input.value.trim().toLowerCase();
    panel.replaceChildren();

    const matches = ["system.bonuses.attack", "system.bonuses.ability", ...EFFECT_KEYS]
      .filter(key => !query || key.toLowerCase().includes(query))
      .slice(0, 60);
    if (!matches.length) {
      show(false);
      return;
    }

    for (const key of matches) {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "li-suggest__item";
      option.textContent = key;
      option.addEventListener("mousedown", event => {
        event.preventDefault();
        input.value = key;
        show(false);
      });
      panel.append(option);
    }
    const rect = input.getBoundingClientRect();
    panel.style.left = `${rect.left}px`;
    panel.style.top = `${rect.bottom + 2}px`;
    panel.style.width = `${rect.width}px`;
    panel.style.maxHeight = `${Math.max(80, Math.min(220, window.innerHeight - rect.bottom - 16))}px`;
    show(true);
  };

  input.addEventListener("focus", fill);
  input.addEventListener("input", fill);
  input.addEventListener("blur", () => { show(false); });
  input.closest(".li-window")?.addEventListener("scroll", () => { show(false); });

  return panel;
}

/**
 * Injury-specific dialog that prevents accidental loss of
 * entered information when the Injury Source is missing.
 */
class InjuryEditorDialog extends foundry.applications.api.DialogV2 {
  async _onSubmit(target, event) {
    const action = target?.dataset?.action;

    // Cancel should always remain available.
    if (action !== "cancel") {
      const source = this.element.querySelector('input[name="name"]');

      if (source && !source.value.trim()) {
        event?.preventDefault();

        ui.notifications.warn(
          game.i18n.localize("LINGERING_INJURIES_A5E.InjurySourceRequired")
        );

        source.focus();
        source.select();

        return this;
      }
    }

    return super._onSubmit(target, event);
  }
}

async function promptInjuryDialog(actor, existing = null, defaultType = null, preset = null) {
  const esc = foundry.utils.escapeHTML;

  const damageType = existing?.damageType ?? preset?.damageType ?? defaultType ?? "bludgeoning";
  const ability = ABILITY_BY_DAMAGE[damageType];

  const content = `
    <div class="form-group">
      <label>
        ${game.i18n.localize("LINGERING_INJURIES_A5E.FieldName")}
        <span class="li-required" title="${esc(
          game.i18n.localize("LINGERING_INJURIES_A5E.Required")
        )}">*</span>
      </label>
      <input type="text" name="name"
        value="${esc(existing?.name ?? preset?.name ?? "")}"
        aria-required="true"
        autofocus>
    </div>
    <div class="form-group">
      <label>${game.i18n.localize("LINGERING_INJURIES_A5E.FieldSeverity")}</label>
      <input type="number" name="severity" value="${existing?.severity ?? preset?.severity ?? 1}" min="1" step="1">
    </div>
    <div class="form-group">
      <label>${game.i18n.localize("LINGERING_INJURIES_A5E.FieldEffect")}</label>
      <textarea name="effect" rows="3">${esc(existing?.effect ?? preset?.effect ?? "")}</textarea>
    </div>
    ${ability ? `
    <div class="form-group">
      <label class="li-ability-toggle">
        <input type="checkbox" name="abilityPenalty" ${(existing?.abilityPenalty ?? preset?.abilityPenalty) ? "checked" : ""}>
        ${game.i18n.format("LINGERING_INJURIES_A5E.PenalizeAll", {
          ability: game.i18n.localize(CONFIG.A5E.abilities[ability])
        })}
      </label>
    </div>` : ""}
    <section class="li-changes-section">
      <h4>${game.i18n.localize("LINGERING_INJURIES_A5E.FieldChanges")}</h4>
      <div class="li-changes"></div>
      <button type="button" class="li-changes-add">
        ${game.i18n.localize("LINGERING_INJURIES_A5E.AddChange")}
      </button>
    </section>
  `;

  const collect = form => {
    const changes = [];
    for (const row of form.querySelectorAll(".li-change")) {
      const key = row.querySelector("[name=key]").value.trim();
      const value = row.querySelector("[name=value]").value.trim();
      const mode = parseInt(row.querySelector("[name=mode]").value, 10);
      if (key && value) changes.push({ key, mode, value });
    }

    const abilityPenalty = form.elements.abilityPenalty?.checked ?? false;
    if (abilityPenalty && !changes.some(c => c.key === "system.bonuses.ability")) {
      changes.push({ key: "system.bonuses.ability", mode: 2, value: "-min(max(floor(@severity/2), 1), 5)" });
    }

    return {
      name: form.elements.name.value.trim(),
      severity: Math.max(parseInt(form.elements.severity.value, 10) || 1, 1),
      damageType,
      effect: form.elements.effect.value.trim(),
      statuses: existing?.statuses ?? preset?.statuses ?? [],
      changes,
      abilityPenalty
    };
  };

  let settle;
  const done = new Promise(resolve => { settle = resolve; });

  const dialog = new InjuryEditorDialog({
    window: {
      title: game.i18n.format(
        existing ? "LINGERING_INJURIES_A5E.EditTitle" : "LINGERING_INJURIES_A5E.AddTitle",
        { type: CONFIG.A5E.damageTypes[existing?.damageType ?? defaultType] ?? "" }
      )
    },
    content,
    position: { width: 440 },
    buttons: [
      {
        action: "save",
        label: game.i18n.localize("LINGERING_INJURIES_A5E.Save"),
        default: true,
        callback: (event, button) => settle(collect(button.form))
      },

      // Only GMs may create reusable compendium presets.
      ...(game.user.isGM ? [
        {
          action: "savePreset",
          label: game.i18n.localize("LINGERING_INJURIES_A5E.SaveAsPreset"),
          icon: "fa-solid fa-book",
          callback: (event, button) => {
            settle({
              ...collect(button.form),
              saveAsPreset: true
            });
          }
        }
      ] : []),

      {
        action: "cancel",
        label: game.i18n.localize("LINGERING_INJURIES_A5E.Cancel"),
        callback: () => settle(null)
      }
    ],
    rejectClose: false
  });

  await dialog.render({ force: true });

  const panels = new Set();

  const originalClose = dialog.close.bind(dialog);
  dialog.close = (...args) => {
    for (const panel of panels) panel.remove();
    settle(null);
    return originalClose(...args);
  };

  const list = dialog.element.querySelector(".li-changes");

  const addRow = (change = {}) => {
    const row = document.createElement("div");
    row.className = "li-change";

    const key = document.createElement("input");
    key.name = "key";
    key.type = "text";
    key.placeholder = "system.attributes.ac.value";
    key.value = change.key ?? "";
    const panel = attachSuggest(key);
    panels.add(panel);

    const mode = document.createElement("select");
    mode.name = "mode";
    for (const [label, value] of Object.entries(CONFIG.A5E.ACTIVE_EFFECT_TYPES)) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label.charAt(0) + label.slice(1).toLowerCase();
      if (value === (change.mode ?? 2)) option.selected = true;
      mode.append(option);
    }

    const value = document.createElement("input");
    value.name = "value";
    value.type = "text";
    value.placeholder = "-@severity";
    value.title = game.i18n.localize("LINGERING_INJURIES_A5E.ValueHint");
    value.value = change.value ?? "";

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "li-injuries__btn li-change__remove";
    remove.textContent = "✕";
    remove.addEventListener("click", () => {
      panel.remove();
      row.remove();
    });

    row.append(key, mode, value, remove);
    list.append(row);
  };

  const initial = existing?.changes?.length ? existing.changes : preset?.changes?.length ? preset.changes : [{}];
  initial.forEach(addRow);

  dialog.element.querySelector(".li-changes-add")
    .addEventListener("click", () => addRow());

  const abilityBox = dialog.element.querySelector("[name=abilityPenalty]");
  if (abilityBox) {
    const severityInput = dialog.element.querySelector("[name=severity]");
    const hint = document.createElement("p");
    hint.className = "li-ability-penalty";
    abilityBox.closest(".form-group").after(hint);

    const refresh = () => {
      if (!abilityBox.checked) {
        hint.textContent = "";
        return;
      }

      const row = [...dialog.element.querySelectorAll(".li-change")]
        .find(r => r.querySelector("[name=key]")?.value.trim() === "system.bonuses.ability");
      const raw = row?.querySelector("[name=value]")?.value.trim() || "-floor(@severity/2)";
      const severity = Math.max(parseInt(severityInput.value, 10) || 1, 1);
      const penalty = clampAbilityPenalty(evaluateValue(raw, severity));

      hint.textContent = game.i18n.format("LINGERING_INJURIES_A5E.PenaltyPreview", {
        n: Math.abs(penalty)
      });
    };

    abilityBox.addEventListener("change", refresh);
    dialog.element.addEventListener("input", refresh);
    refresh();
  }

  const result = await done;

  if (!result) return;

  // Editing permissions may have changed while the
  // injury editor was open.
  if (!canEdit(actor)) {
    ui.notifications.warn(
      game.i18n.localize(
        "LINGERING_INJURIES_A5E.EditPermissionChanged"
      )
    );
    return;
  }

  // Prevent an outdated editor from overwriting an
  // injury modified or removed by another client.
  if (existing && !result.saveAsPreset) {
    const current = getInjuries(actor)
      .find(i => i.id === existing.id);

    if (!current || !foundry.utils.equals(current, existing)) {
      ui.notifications.warn(
        game.i18n.localize(
          "LINGERING_INJURIES_A5E.InjuryChanged"
        )
      );

      refreshWindows();
      return;
    }
  }

  // Save a reusable preset without changing the actor.
  if (result.saveAsPreset) {
    await saveCustomPreset(result);
    return;
  }

  if (!result.name) return;

  if (existing) {
    await updateInjury(actor, existing.id, result);
    return;
  }

  const created = await addInjury(actor, result);

  if (created) {
    await requestWithstand(actor, created);
  }
}

function buildTile(actor, type, label, count, editable) {
  const active = expandState.get(actor.uuid) === type;

  const tile = document.createElement("div");
  tile.className =
    "li-tile" +
    (count ? " li-tile--filled" : "") +
    (active ? " li-tile--active" : "");
  tile.style.setProperty("--tint", CONFIG.A5E.damageColors?.[type] ?? "#888");
  tile.style.setProperty("--icon", `url("../assets/damage/${type}.svg")`);
  tile.title = game.i18n.format("LINGERING_INJURIES_A5E.ShowOfType", { type: label });

  const icon = document.createElement("span");
  icon.className = "li-tile__icon";
  tile.append(icon);

  if (count) {
    const badge = document.createElement("span");
    badge.className = "li-tile__count";
    badge.textContent = count;
    tile.append(badge);
  }

  if (editable) {
    const add = document.createElement("button");
    add.type = "button";
    add.className = "li-tile__btn li-tile__add";
    add.textContent = "+";
    add.title = game.i18n.format("LINGERING_INJURIES_A5E.AddOfType", { type: label });
    add.addEventListener("click", event => {
      event.stopPropagation();
      promptInjuryDialog(actor, null, type);
    });
    tile.append(add);
  }

  tile.addEventListener("click", () => {
    expandState.set(actor.uuid, active ? null : type);
    refreshWindows();
  });

  return tile;
}

function buildCogTile(actor) {
  const active = expandState.get(actor.uuid) === "settings";
  const tile = document.createElement("div");
  tile.className = "li-tile li-tile--cog" + (active ? " li-tile--active" : "");
  tile.style.setProperty("--icon", `url("../assets/damage/cog.svg")`);

  const icon = document.createElement("span");
  icon.className = "li-tile__icon";
  icon.title = game.i18n.localize("LINGERING_INJURIES_A5E.Settings");
  tile.append(icon);

  tile.addEventListener("click", () => {
    expandState.set(actor.uuid, active ? null : "settings");
    refreshWindows();
  });

  return tile;
}

function buildSettings(actor, editable) {
  const wrap = document.createElement("div");
  wrap.className = "li-settings";

  if (!editable) {
    wrap.textContent = game.i18n.localize("LINGERING_INJURIES_A5E.SettingsGmOnly");
    return wrap;
  }

  const override = actor.getFlag(MODULE_ID, "thresholdOverride");
  const hasOverride = Number.isFinite(override);

  const field = document.createElement("div");
  field.className = "li-injuries__threshold";

  const label = document.createElement("label");
  label.textContent = game.i18n.localize("LINGERING_INJURIES_A5E.ThresholdOverride");

  const input = document.createElement("input");
  input.type = "number";
  input.min = "1";
  input.step = "1";
  input.value = hasOverride ? override : "";
  input.placeholder = game.i18n.localize(
    "LINGERING_INJURIES_A5E.ThresholdAuto"
  );
  input.title = game.i18n.localize("LINGERING_INJURIES_A5E.ThresholdOverrideHint");
  input.addEventListener("change", async () => {
    const value = parseInt(input.value, 10);
    await actor.setFlag(MODULE_ID, "thresholdOverride", Number.isFinite(value) ? value : null);
  });

  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "li-injuries__btn";
  reset.textContent = "↺";
  reset.title = game.i18n.localize("LINGERING_INJURIES_A5E.ResetThreshold");
  reset.addEventListener("click", () => actor.setFlag(MODULE_ID, "thresholdOverride", null));

  field.append(label, input, reset);
  wrap.append(field);

  const addCheck = (labelKey, flagKey) => {
    const field = document.createElement("label");
    field.className = "li-settings__check";

    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = actor.getFlag(MODULE_ID, flagKey) === true;
    box.addEventListener("change", () => actor.setFlag(MODULE_ID, flagKey, box.checked));

    field.append(box, game.i18n.localize(labelKey));
    wrap.append(field);
  };

  addCheck("LINGERING_INJURIES_A5E.Hardy", "hardyThreshold");
  addCheck("LINGERING_INJURIES_A5E.Stalwart", "stalwart");
  addCheck("LINGERING_INJURIES_A5E.Construct", "construct");

  return wrap;
}

function buildExpand(actor, editable, injuries, suppressed) {
  const host = document.createElement("div");
  host.className = "li-expand";

  const state = expandState.get(actor.uuid);
  if (!state) return host;

  host.classList.add("li-expand--open");

  const content = document.createElement("div");
  content.className = "li-expand__body";

  if (state === "settings") {
    content.append(buildSettings(actor, editable));
    host.append(buildCogTile(actor), content);
    return host;
  }

  const ofType = injuries.filter(injury => injury.damageType === state);
  host.append(buildTile(actor, state, CONFIG.A5E.damageTypes[state], ofType.length, editable));
  
  const listHeader = document.createElement("div");
  listHeader.className = "li-expand__header";
  listHeader.style.setProperty("--tint", CONFIG.A5E.damageColors?.[state] ?? "#888");

  const headerName = document.createElement("span");
  headerName.textContent = game.i18n.format("LINGERING_INJURIES_A5E.ListHeader", {
    type: CONFIG.A5E.damageTypes[state]
  });

  const headerMeta = document.createElement("span");
  headerMeta.textContent = game.i18n.localize("LINGERING_INJURIES_A5E.SeverityLabel");

  listHeader.append(headerName, headerMeta);
  content.append(listHeader);

  if (!ofType.length) {
    const empty = document.createElement("p");
    empty.className = "li-injuries__empty";
    empty.textContent = game.i18n.format("LINGERING_INJURIES_A5E.None", {
      type: CONFIG.A5E.damageTypes[state]
    });
    content.append(empty);
  } else {
    const list = document.createElement("ul");
    list.className = "li-injuries__list";
    for (const injury of ofType) {
      list.append(buildRow(actor, injury, editable, suppressed.has(injury.id)));
    }
    content.append(list);
  }

  host.append(content);
  return host;
}

function buildPanel(actor) {
  const editable = canEdit(actor);
  const injuries = getInjuries(actor);
  const suppressed = getSuppressedIds(injuries);

  const section = document.createElement("section");
  section.className = PANEL_CLASS;

  const grid = document.createElement("div");
  grid.className = "li-grid";

  const state = expandState.get(actor.uuid);

  for (const [type, label] of Object.entries(CONFIG.A5E.damageTypes)) {
    if (type === state) continue;
    const count = injuries.filter(injury => injury.damageType === type).length;
    grid.append(buildTile(actor, type, label, count, editable));
  }

  if (state !== "settings") grid.append(buildCogTile(actor));
  section.append(buildExpand(actor, editable, injuries, suppressed));
  section.append(grid);

  return section;
}

async function openInjuriesWindow(actor) {
  const alreadyOpen = injuriesWindows.get(actor.uuid);
  if (alreadyOpen?.rendered) {
    alreadyOpen.bringToFront();
    return;
  }
  
  const dialog = new foundry.applications.api.DialogV2({
    window: {
      title: game.i18n.format("LINGERING_INJURIES_A5E.WindowTitle", { name: actor.name }),
      resizable: true
    },
    content: `<div class="li-window"></div>`,
    position: { width: 750, height: 290 },
    buttons: [
      { action: "close", label: game.i18n.localize("LINGERING_INJURIES_A5E.Close") }
    ]
  });

  await dialog.render({ force: true });

  dialog.setPosition({ width: 750, height: 290 });

  injuriesWindows.set(actor.uuid, dialog);

  const container = dialog.element.querySelector(".li-window");

  const headerEl = dialog.element.querySelector(".window-header");
  const fit = () => {
    if (!dialog.element) return;

    const next = dialog.element.clientHeight - (headerEl?.offsetHeight ?? 0) - 12;
    if (Math.abs(container.clientHeight - next) > 1) {
      container.style.height = `${next}px`;
    }
  };

  // Keep a reference so the observer can be disconnected on close.
  const observer = new ResizeObserver(() => {
    requestAnimationFrame(fit);
  });

  observer.observe(dialog.element);
  fit();

  const refresh = () => {
    if (!container.isConnected) {
      openWindows.delete(refresh);
      return;
    }

    container.replaceChildren(buildPanel(actor));
  };

  // Refresh this window when injury data changes on any client.
  const actorUpdateHook = Hooks.on("updateActor", (updated, changes) => {
    if (updated.uuid !== actor.uuid) return;
    if (!changes.flags?.[MODULE_ID]) return;

    refresh();
  });

  // Clean up this window's references when Foundry closes it.
  dialog.addEventListener("close", () => {
    Hooks.off("updateActor", actorUpdateHook);
    observer.disconnect();
    openWindows.delete(refresh);

    if (injuriesWindows.get(actor.uuid) === dialog) {
      injuriesWindows.delete(actor.uuid);
    }
  }, { once: true });

  openWindows.add(refresh);
  refresh();
}

function buildBar(actor) {
  const construct = actor.getFlag(MODULE_ID, "construct") === true;
  const threshold = getThreshold(actor);
  const total = getSeverityTotal(actor);
  const band = getBand(total, threshold, construct);
  const penalty = getDeathSavePenalty(total, threshold, actor.system.attributes?.prof ?? 0, construct);
  const filled = Math.min(total, threshold);
  let valueTone = "green";
  if (total >= threshold) valueTone = "yellow";
  if (total >= threshold * 2) valueTone = "orange";
  if (total >= threshold * 3) valueTone = "red";

  let valueText = threshold;
  if (total > threshold) valueText = threshold * 2;
  if (total > threshold * 2) valueText = threshold * 3;

  const injuries = getInjuries(actor);
  const count = injuries.length;

  let statusClass = "normal";
  let statusText = game.i18n.localize("LINGERING_INJURIES_A5E.StatusNormal");

  if (total > 0) {
    if (BAND_WARNINGS[band]) {
      statusClass = band;
      statusText = game.i18n.localize(BAND_WARNINGS[band]);
    } else {
      statusClass = "injured";
      statusText = game.i18n.localize("LINGERING_INJURIES_A5E.StatusInjured");
    }
  }
  
  const wrap = document.createElement("div");
  wrap.className = BAR_WRAP_CLASS;

  const bar = document.createElement("div");
  bar.className = `${BAR_CLASS} ${BAR_CLASS}--${band}`;
  bar.tabIndex = 0;
  bar.setAttribute("role", "button");
  bar.title = game.i18n.localize("LINGERING_INJURIES_A5E.OpenPanel");

  const label = document.createElement("span");
  label.className = "li-bar__label";
  label.textContent = game.i18n.localize("LINGERING_INJURIES_A5E.Label");

  const totalEl = document.createElement("span");
  totalEl.className = "li-bar__total";
  totalEl.textContent = count;

  const header = document.createElement("div");
  header.className = "li-bar__header";
  header.append(label, totalEl);

  const body = document.createElement("div");
  body.className = "li-bar__body";
  if (band === "triple") {
    body.classList.add("li-bar__body--dead");
    const skull = document.createElement("img");
    skull.className = "li-bar__skull";
    skull.src = "icons/svg/skull.svg";
    skull.alt = game.i18n.localize("LINGERING_INJURIES_A5E.WarnTriple");
    body.append(skull);
  } else {
    const overflow = total - threshold;
    const doubleOverflow = total - threshold * 2;

    for (let i = 1; i <= threshold; i++) {
      const pip = document.createElement("span");
      let pipClass = "li-bar__pip";

      if (i <= filled) {
        if (i <= doubleOverflow) pipClass += " li-bar__pip--red";
        else if (i <= overflow) pipClass += " li-bar__pip--orange";
        else pipClass += " li-bar__pip--yellow";
      }

      pip.className = pipClass;
      body.append(pip);
    }
  }

  const valueEl = document.createElement("span");
  valueEl.className = `li-bar__value li-bar__value--${valueTone}`;
  valueEl.textContent = valueText;
  valueEl.title = game.i18n.localize("LINGERING_INJURIES_A5E.ThresholdTooltip");

  bar.addEventListener("click", () => openInjuriesWindow(actor));
  bar.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      bar.click();
    }
  });

  const statusLabel = document.createElement("span");
  statusLabel.className = "li-bar__status-label";
  statusLabel.textContent = game.i18n.localize("LINGERING_INJURIES_A5E.Status");
  header.append(statusLabel);

  const status = document.createElement("span");
  status.className = `li-bar__status li-bar__status--${statusClass}`;
  status.textContent = statusText;
  header.append(status);

  const penaltyLabel = document.createElement("span");
  penaltyLabel.className = "li-bar__penalty-label";
  penaltyLabel.textContent = game.i18n.localize("LINGERING_INJURIES_A5E.PenaltyLabel");
  header.append(penaltyLabel);

  const penaltyEl = document.createElement("span");
  penaltyEl.className = "li-bar__penalty" + (penalty > 0 ? " li-bar__penalty--active" : "");
  penaltyEl.textContent = penalty > 0
    ? game.i18n.format("LINGERING_INJURIES_A5E.PenaltyValue", { n: penalty })
    : game.i18n.localize("LINGERING_INJURIES_A5E.PenaltyNone");
  header.append(penaltyEl);
  
  const usesLabel = document.createElement("span");
  usesLabel.className = "li-bar__penalty-label";
  usesLabel.textContent = game.i18n.localize("LINGERING_INJURIES_A5E.WithstandShort");
  header.append(usesLabel);

  const uses = getWithstandUses(actor);
  const maxUses = Math.floor((actor.system.attributes?.prof ?? 0) / 2);
  const usesEl = document.createElement("span");
  usesEl.className = "li-bar__uses";
  const usesTitle = game.i18n.format("LINGERING_INJURIES_A5E.WithstandTooltip", { uses, max: maxUses });
  usesLabel.title = usesTitle;
  usesEl.title = usesTitle;
  for (let i = 0; i < maxUses; i++) {
    const spent = i >= uses;
    const bone = document.createElement("i");
    bone.className = `fa-solid ${spent ? "fa-bone-break" : "fa-bone"} li-bar__bone${spent ? " li-bar__bone--spent" : ""}`;
    usesEl.append(bone);
  }
  header.append(usesEl);

  const severityBox = document.createElement("span");
  severityBox.className = `li-bar__severity-box li-bar__severity-box--${statusClass}`;

  const severityEl = document.createElement("span");
  severityEl.className = "li-bar__severity";
  severityEl.textContent = total;
  severityBox.title = game.i18n.localize("LINGERING_INJURIES_A5E.TotalTooltip");

  severityBox.append(severityEl);
  header.append(severityBox);

  bar.append(header, body, valueEl);

  wrap.append(bar);

  if (BAND_WARNINGS[band]) wrap.classList.add(`${BAR_WRAP_CLASS}--${band}`);

  return wrap;
}

/**
 * Retrieve a dropped injury preset and open the injury editor.
 */
async function handlePresetDrop(actor, uuid) {
  const doc = await foundry.utils.fromUuid(uuid);
  const preset = doc?.flags?.[MODULE_ID]?.injury;

  if (!preset) {
    console.warn(`${MODULE_ID} | Injury preset not found: ${uuid}`);
    return;
  }

  // The preset name belongs to the compendium Item,
  // rather than the injury flag stored on that Item.
  const injuryData = {
    ...preset,
    name: doc.name
  };

  await promptInjuryDialog(
    actor,
    null,
    injuryData.damageType,
    injuryData
  );
}

/**
 * Intercept injury compendium drops before A5E treats
 * the preset as an ordinary inventory Item.
 */
Hooks.on("dropActorSheetData", (actor, sheet, data) => {
  if (game.system.id !== "a5e") return;
  if (!["character", "npc"].includes(actor?.type)) return;

  const uuid = data?.uuid;

  if (
    typeof uuid !== "string" ||
    !uuid.startsWith(`Compendium.world.${PRESET_PACK}.`)
  ) return;

  // Injury presets must never become ordinary inventory Items.
  if (!canEdit(actor)) return false;

  handlePresetDrop(actor, uuid).catch(error => {
    console.error(`${MODULE_ID} | Failed to load injury preset:`, error);
    ui.notifications.error(game.i18n.localize("LINGERING_INJURIES_A5E.PresetLoadFailed"));
  });

  return false;
});

function onRenderSheet(app, element) {
  if (game.system.id !== "a5e") return;

  const actor = app.actor ?? app.document;
  if (!actor || actor.documentName !== "Actor") return;
  if (actor.type !== "character" && actor.type !== "npc") return;

  const root = element instanceof HTMLElement ? element : element?.[0];
  if (!root) return;

  const bar = buildBar(actor);
  const existing = root.querySelector(`.${BAR_WRAP_CLASS}`);
  const host = root.querySelector("main.a5e-actor-sheet") ?? root;

  if (existing) existing.replaceWith(bar);
  else host.append(bar);
}

/**
 * Ask A5E's reactive attack dialog to rebuild its own formula
 * and submitted dice terms after changing finesse ability.
 */
const refreshFinessePreview = async app => {
  const input = app.element?.querySelector(
    'input[id$="-situational-mod"]'
  );

  if (!input) {
    console.warn(
      `${MODULE_ID} | Attack situational modifier input not found.`
    );
    return;
  }

  // Preserve any situational modifier entered by the player.
  const original = input.value;

  // Temporarily change the input to trigger A5E's reactive
  // formula calculation, then restore its original contents.
  input.value = original.trim() ? `${original} ` : "0";

  input.dispatchEvent(
    new Event("input", { bubbles: true })
  );

  await Promise.resolve();

  if (!input.isConnected) return;

  input.value = original;

  input.dispatchEvent(
    new Event("input", { bubbles: true })
  );
};

Hooks.on("renderActorSheetV2", onRenderSheet);

/**
 * Restore Withstand uses after an A5E short or long rest.
 * A5E 1.5.5 supplies the rest information inside data
 * and identifies the resting actor through the chat speaker.
 */
Hooks.on("a5e.restCompleted", async (_manager, result) => {
  const restType = result?.data?.restType;

  if (restType !== "short" && restType !== "long") return;

  const speaker = result?.message?.speaker;

  if (!speaker) {
    console.warn(
      `${MODULE_ID} | Rest completed without a chat speaker.`
    );
    return;
  }

  const actor = foundry.documents.ChatMessage.getSpeakerActor(speaker);

  if (!actor) {
    console.warn(
      `${MODULE_ID} | Could not identify the resting actor.`
    );
    return;
  }

  if (!actor.isOwner) return;

  const stored = actor.getFlag(MODULE_ID, "withstandUses");

  if (actor.isToken) {
    // Unlinked tokens must override any exhausted value
    // inherited from their base actor.
    if (stored === "full") return;

    await actor.setFlag(MODULE_ID, "withstandUses", "full");
  } else {
    // Ordinary actors derive their maximum from proficiency
    // whenever no expenditure flag is stored.
    if (stored == null) return;

    await actor.unsetFlag(MODULE_ID, "withstandUses");
  }

  refreshWindows();
});