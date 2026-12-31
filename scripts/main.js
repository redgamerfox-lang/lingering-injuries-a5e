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
  const proto = CONFIG.Actor.documentClass.prototype;
  const originalRollDeathSave = proto.rollDeathSavingThrow;

  // A5E records death saves from the natural d20. When an injury penalty
  // applies, use the modified total. Natural 1s and 20s are left alone.
  const originalDeathTracking = proto.updateDeathSavingThrowFigures;

  if (typeof originalDeathTracking === "function") {
    proto.updateDeathSavingThrowFigures = async function (roll, ...args) {
      const natural = roll?.dice?.[0]?.total;
      const total = roll?.total;
      const penalty = getDeathSavePenalty(
        getSeverityTotal(this),
        getThreshold(this),
        this.system.attributes?.prof ?? 0,
        this.getFlag(MODULE_ID, "construct") === true
      );

      if (
        !Number.isFinite(natural) || !Number.isFinite(total) ||
        natural === 1 || natural === 20 || penalty <= 0
      ) {
        return originalDeathTracking.call(this, roll, ...args);
      }

      // Stay within 2-19 so a modified total can't act as a natural 1 or 20.
      const result = Math.min(19, Math.max(2, total));
      return originalDeathTracking.call(
        this, { dice: [{ total: result }], total }, ...args
      );
    };
  } else {
    console.warn(`${MODULE_ID} | A5E death save tracking method not found.`);
  }

  proto.rollDeathSavingThrow = function (options = {}) {
    return (...args) => {
      if (typeof originalRollDeathSave !== "function") return;
      const penalty = getDeathSavePenalty(
        getSeverityTotal(this),
        getThreshold(this),
        this.system.attributes?.prof ?? 0,
        this.getFlag(MODULE_ID, "construct") === true
      );

      const merged = penalty > 0
        ? { ...options, situationalMods: (options.situationalMods ?? 0) - penalty }
        : options;

      return originalRollDeathSave.call(this, merged, ...args);
    };
  };
});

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
    const modifiers = originalGetModifiers.call(this);
    const rollData = this.rollData;
    if (!ABILITY_ROLL_TYPES.has(rollData?.type)) return modifiers;

    // Respect the attack dialog toggle, where one exists
    const selected = rollData.selectedAttackBonuses;
    if (Array.isArray(selected) && !selected.includes("liInjury")) return modifiers;

    const actor = this.actor;
    if (!actor) return modifiers;

    const flat = rollData.type === "attack" ? getInjuryBonus(actor, "system.bonuses.attack") : 0;
    const linked = getAbilityLinkedBonus(actor, rollData.ability);
    const bonus = flat + linked;
    if (!bonus) return modifiers;

    const suffix = linked && rollData.ability ? ` (${rollData.ability.toUpperCase()})` : "";
    modifiers.push({
      label: game.i18n.localize("LINGERING_INJURIES_A5E.InjuryAttackBonus") + suffix,
      value: String(bonus)
    });
    return modifiers;
  };

  const RP = game.a5e.managers.RollPreparationManager;
  const originalPrepareAttackRollData = RP.prepareAttackRollData;
  RP.prepareAttackRollData = function (actor, item, rollData, options) {
    const choice = actor?.getFlag?.(MODULE_ID, "finesseAbility");
    const finesse = item?.system?.weaponProperties?.includes("finesse");
    if (finesse && (choice === "str" || choice === "dex")) {
      rollData = { ...rollData, ability: choice };
    }
    const result = originalPrepareAttackRollData.call(this, actor, item, rollData, options);

    // The injury entry is built without ability context, so its formula sums every linked
    // injury; narrow it to the ability this attack actually uses.
    const entry = result?.attackBonuses?.find(([key]) => key === "liInjury");
    if (entry) {
      const flat = getInjuryBonus(actor, "system.bonuses.attack");
      const linked = getAbilityLinkedBonus(actor, result.attackAbility);
      const value = flat + linked;

      if (!value) {
        // Nothing applies for this ability, so don't offer the entry at all
        result.attackBonuses = result.attackBonuses.filter(([key]) => key !== "liInjury");
        result.selectedAttackBonuses = result.selectedAttackBonuses?.filter(key => key !== "liInjury");
      } else {
        entry[1].formula = String(value);
      }
    }

    return result;
  };

  return true;
};

// game.a5e is not populated yet when ready fires, so retry until the class exists
const installWhenAvailable = () => {
  if (installAttackBonusPatch()) return;
  setTimeout(installWhenAvailable, 250);
};

if (game.ready) installWhenAvailable();
else Hooks.once('ready', installWhenAvailable);

/* Finesse weapons may key off STR or DEX; the system only picks DEX when it beats STR, so
   offer the choice explicitly. */
Hooks.on("renderApplicationV2", (app, element) => {
  if (app.constructor.name !== "ActionActivationDialog") return;
  if (element.querySelector(".li-finesse")) return;

  const item = app.data?.itemDocument;
  const actor = app.data?.actorDocument;
  if (!actor || !item?.system?.weaponProperties?.includes("finesse")) return;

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
      refreshFinessePreview(app);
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
 * Create or synchronize the world's injury preset library.
 */
async function seedPresetPack() {
  // Only one active GM should perform synchronization.
  if (game.users.activeGM?.id !== game.user.id) return;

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

function resolveChanges(changes, severity) {
  return (changes ?? []).map(change => {
    let value = evaluateValue(change.value, severity);
    if (change.key === "system.bonuses.ability") value = clampAbilityPenalty(value);
    return { ...change, value: String(value) };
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

function sameList(a = [], b = []) {
  return a.length === b.length && a.every(value => b.includes(value));
}

function sameChanges(a = [], b = []) {
  if (a.length !== b.length) return false;
  return a.every(
    (change, i) =>
      change.key === b[i].key &&
      change.mode === b[i].mode &&
      String(change.value) === String(b[i].value)
  );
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

async function addInjury(actor, { name, severity, damageType = "bludgeoning", effect = "", changes = [], statuses = [], abilityPenalty = false }) {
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

/** Reconciles the actor's ActiveEffects with the injury flags. */
async function syncEffects(actor) {
  const injuries = getInjuries(actor);
  const suppressed = getSuppressedIds(injuries);

  const wanted = new Map();
  for (const injury of injuries) {
    const hasEffect = injury.changes?.length || injury.statuses?.length;
    if (injury.active && !suppressed.has(injury.id) && hasEffect) {
      wanted.set(injury.id, injury);
    }
  }

  const existing = actor.effects.filter(e => e.getFlag(MODULE_ID, "injuryId"));

  const toDelete = existing.filter(e => !wanted.has(e.getFlag(MODULE_ID, "injuryId")));
  if (toDelete.length) {
    await actor.deleteEmbeddedDocuments("ActiveEffect", toDelete.map(e => e.id));
  }

  const toCreate = [];
  const toUpdate = [];

  for (const injury of wanted.values()) {
    const changes = resolveChanges(injury.changes, injury.severity);
    const statuses = injury.statuses ?? [];
    const match = existing.find(e => e.getFlag(MODULE_ID, "injuryId") === injury.id);
    if (!match) {
      toCreate.push({ injury, changes, statuses });
    } else if (match.name !== injury.name || !sameChanges(match.changes, changes) || !sameList(match.statuses, statuses)) {
      toUpdate.push({ _id: match.id, name: injury.name, changes, statuses });
    }
  }

  if (toCreate.length) {
    await actor.createEmbeddedDocuments("ActiveEffect", toCreate.map(({ injury, changes, statuses }) => ({
      name: injury.name,
      img: "icons/svg/aura.svg",
      changes,
      statuses,
      disabled: false,
      flags: { [MODULE_ID]: { injuryId: injury.id } }
    })));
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
    for (const [label, value] of Object.entries(CONFIG.A5E.ACTIVE_EFFECT_MODES)) {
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

    if (!current || JSON.stringify(current) !== JSON.stringify(existing)) {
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

/* A compendium preset dropped on the sheet opens the add dialog prefilled. */
const handlePresetDrop = async (actor, event) => {
  let data;
  try {
    data = JSON.parse(event.dataTransfer?.getData("text/plain") ?? "");
  } catch {
    return;
  }

  if (!data?.uuid?.startsWith(`Compendium.world.${PRESET_PACK}.`)) return;
  if (!canEdit(actor)) return;

  event.preventDefault();
  event.stopPropagation();

  const doc = await fromUuid(data.uuid);
  const preset = doc?.flags?.[MODULE_ID]?.injury;
  if (!preset) return;

  await promptInjuryDialog(actor, null, preset.damageType, {
    ...preset,
    name: doc.name
  });
};

function onRenderSheet(app, element) {
  if (game.system.id !== "a5e") return;

  const actor = app.actor ?? app.document;
  if (!actor || actor.documentName !== "Actor") return;
  if (actor.type !== "character" && actor.type !== "npc") return;

  const root = element instanceof HTMLElement ? element : element?.[0];
  if (!root) return;

  if (!root.dataset.liDrop) {
    root.dataset.liDrop = "1";
    root.addEventListener("drop", event => handlePresetDrop(actor, event), true);
  }

  const bar = buildBar(actor);
  const existing = root.querySelector(`.${BAR_WRAP_CLASS}`);
  const host = root.querySelector("main.a5e-actor-sheet") ?? root;

  if (existing) existing.replaceWith(bar);
  else host.append(bar);
}

/* The dialog's formula preview is computed once at mount, so rebuild it after a switch. */
const refreshFinessePreview = app => {
  const { actorDocument: actor, itemDocument: item, actionId } = app.data ?? {};
  const action = item?.actions?.get(actionId);
  const preview = app.element?.querySelector(".roll-formula-preview");
  if (!actor || !action || !preview) return;

  const choice = actor.getFlag(MODULE_ID, "finesseAbility") ?? "auto";
  const data = game.a5e.managers.RollPreparationManager.prepareAttackRollData(
    actor, item, { attackType: action.attackType, ability: choice === "auto" ? "default" : choice }, {}
  );
  const ability = data.attackAbility;

  const parts = ["1d20"];
  const prof = actor.system.attributes?.prof ?? 0;
  if (prof && action.proficient !== false) {
    parts.push(`+ ${prof}[${game.i18n.localize("LINGERING_INJURIES_A5E.ProficiencyBonus")}]`);
  }
  const mod = actor.system.abilities?.[ability]?.mod ?? 0;
  if (mod) {
    const name = game.i18n.localize(CONFIG.A5E.abilities[ability]);
    parts.push(`${mod > 0 ? "+" : "-"} ${Math.abs(mod)}[${name} Mod]`);
  }
  for (const [key, bonus] of data.attackBonuses ?? []) {
    if (!bonus?.formula || bonus.formula === "0") continue;
    const label = key === "liInjury"
      ? `${game.i18n.localize("LINGERING_INJURIES_A5E.InjuryAttackBonus")} (${ability.toUpperCase()})`
      : bonus.label ?? bonus.defaultLabel ?? "";
    parts.push(`${bonus.formula}[${label}]`);
  }

  preview.textContent = parts.join(" ");
};

Hooks.on("renderActorSheetV2", onRenderSheet);
Hooks.on("a5e.restCompleted", async (_manager, data) => {
  const restType = data?.restType;
  if (restType !== "short" && restType !== "long") return;

  const dialog = [...foundry.applications.instances.values()].find(
    app =>
      app.constructor.name === "GenericConfigDialog" &&
      app.document?.documentName === "Actor"
  );
  const actor = dialog?.document;
  if (!actor) return;

  const max = Math.floor((actor.system.attributes?.prof ?? 0) / 2);
  if (getWithstandUses(actor) === max) return;

  await actor.setFlag(MODULE_ID, "withstandUses", max);
});