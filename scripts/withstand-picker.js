import {
  MODULE_ID,
  getMaxHitDice,
  getWithstandUses
} from "./values.js";

/**
 * Select multiple Hit Dice denominations for Withstand.
 * Does not expend resources or modify the actor.
 */
export async function pickWithstandDice(actor, injury) {
  const pools = actor.system.attributes.hitDice ?? {};
  const cap = Math.max(1, Math.floor(getMaxHitDice(actor) / 2));
  const uses = getWithstandUses(actor);
  const conMod = actor.system.abilities.con.mod ?? 0;
  const stalwart = actor.getFlag(MODULE_ID, "stalwart") === true;

  const dice = ["d4", "d6", "d8", "d10", "d12", "d20"]
    .filter(die =>
      ["d6", "d8", "d10", "d12"].includes(die) ||
      pools[die]?.total > 0
    );

  const selected = Object.fromEntries(
    dice.map(die => [die, 0])
  );

  const totalSelected = () =>
    Object.values(selected).reduce((sum, n) => sum + n, 0);

  const getFormula = () => {
    const minimum = stalwart && conMod > 0
      ? `min${conMod}`
      : "";

    const parts = dice
      .filter(die => selected[die] > 0)
      .map(die => `${selected[die]}${die}${minimum}`);

    if (!parts.length) return "—";

    const sign = conMod > 0
      ? ` + ${conMod}`
      : conMod < 0
        ? ` - ${Math.abs(conMod)}`
        : "";

    return parts.join(" + ") + sign;
  };

  const content = `
    <div class="li-withstand-picker">
      <div class="li-withstand-heading">
        <strong>${game.i18n.localize("LINGERING_INJURIES_A5E.WithstandHitDice")}</strong>
        <span class="li-dice-selected"></span>
      </div>

      <div class="li-withstand-dice-grid">

        ${dice.map(die => `
          <div class="li-withstand-die-wrapper">

            <div class="a5e-hit-die a5e-hit-die--rollable
                        a5e-hit-die--${die}"
                 data-li-die="${die}"
                 role="button"
                 tabindex="0">

              <span class="a5e-hit-die__label">${die}</span>
            </div>

            <span data-li-count="${die}"></span>
          </div>
        `).join("")}
      </div>

      <p class="notes li-withstand-instructions">
        ${game.i18n.localize("LINGERING_INJURIES_A5E.WithstandInstructions")}
      </p>

      <hr>

      <div class="li-withstand-reduction">
        <strong>${game.i18n.localize("LINGERING_INJURIES_A5E.WithstandReduction")}</strong>
        <span class="li-dice-formula"></span>
      </div>

      ${stalwart && conMod > 0 ? `
        <p class="notes">
          ${game.i18n.format(
            "LINGERING_INJURIES_A5E.WithstandStalwart",
            { mod: conMod }
        )}
        </p>
      ` : ""}

      <p class="notes">
        ${game.i18n.format(
          "LINGERING_INJURIES_A5E.WithstandUses",
          { n: uses }
        )}
      </p>
    </div>
  `;

  let result = null;

  await foundry.applications.api.DialogV2.wait({
    window: {
      title: game.i18n.format(
        "LINGERING_INJURIES_A5E.WithstandTitle",
        { name: injury.name }
      )
    },

    content,
    position: { width: 440 },

    buttons: [
      {
        action: "roll",
        label: game.i18n.localize(
          "LINGERING_INJURIES_A5E.WithstandRoll"
        ),
        default: true,
        callback: () => {
          if (!totalSelected()) return;

          result = {
            dice: { ...selected },
            count: totalSelected(),
            formula: getFormula()
          };
        }
      },
      {
        action: "skip",
        label: game.i18n.localize(
          "LINGERING_INJURIES_A5E.WithstandSkip"
        )
      }
    ],

    render: (event, dialog) => {
      const root = dialog.element;

      const refresh = () => {
        const total = totalSelected();

        root.querySelector(".li-dice-selected").textContent =
          game.i18n.format(
            "LINGERING_INJURIES_A5E.WithstandSelected",
            { selected: total, cap }
          );
        root.querySelector(".li-dice-formula").textContent =
          getFormula();

        const rollButton = root.querySelector(
          'button[data-action="roll"]'
        );

        if (rollButton) rollButton.disabled = total === 0;

        for (const die of dice) {
          const available = pools[die]?.current ?? 0;
          const chosen = selected[die];

          const icon = root.querySelector(
            `[data-li-die="${die}"]`
          );

          const counter = root.querySelector(
            `[data-li-count="${die}"]`
          );

          counter.textContent = `${chosen} / ${available}`;

          icon.style.opacity = available ? "1" : "0.3";
          icon.style.cursor = available ? "pointer" : "default";

          icon.classList.toggle("li-die--selected", chosen > 0);
          icon.classList.toggle("li-die--available", available > 0);

          counter.style.color = chosen > 0 ? "#4dc9b0" : "";

          icon.title = game.i18n.format(
            "LINGERING_INJURIES_A5E.DieTooltip",
            { die, chosen, available }
          );
        }
      };

      for (const die of dice) {
        const icon = root.querySelector(
          `[data-li-die="${die}"]`
        );

        const adjust = delta => {
          const available = pools[die]?.current ?? 0;

          if (delta > 0 && totalSelected() >= cap) return;

          selected[die] = Math.max(
            0,
            Math.min(selected[die] + delta, available)
          );

          refresh();
        };

        icon.addEventListener("click", () => adjust(1));

        icon.addEventListener("contextmenu", event => {
          event.preventDefault();
          adjust(-1);
        });

        icon.addEventListener("keydown", event => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            adjust(event.shiftKey ? -1 : 1);
          }
        });
      }

      refresh();
    },

    rejectClose: false
  });

  return result;
}