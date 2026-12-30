# Lingering Injuries A5e

A Foundry Virtual Tabletop module for tracking and managing lingering injuries in Level Up: Advanced 5th Edition (A5E).

Developed by **R. Foxblood**.

## Overview

Lingering Injuries introduces an injury management system for player characters and NPCs, allowing injuries to persist independently of ordinary hit point damage.

The module provides an integrated character sheet tracker, individual injury management, configurable mechanical effects, injury reduction through Hit Dice expenditure, and a library of reusable injury presets.

It is designed to support a separate homebrew injury ruleset. The full rules are not included in this repository.

## Compatibility

| Module Version | Foundry VTT | A5E System |
|---|---|---|
| 0.2.0 | V14 (verified 14.371) | 1.5.5 |
| 0.1.4 | V13 (verified 13.351) | 1.1.14 |

The V13 and V14 implementations are maintained separately.

This module requires the Level Up: Advanced 5th Edition system. It is not compatible with Foundry's standard Dungeons & Dragons 5th Edition system.

## Features

### Character Sheet Integration

- Integrated injury tracker for character and NPC sheets.
- Visual representation of accumulated injury severity.
- Automatically calculated injury thresholds.
- Threshold override support.
- Severity-dependent warning indicators.
- Death saving throw penalty display.
- Remaining Withstand use indicators.
- Integration with the selected A5E character sheet theme.

### Injury Management

- Create, edit and remove individual injuries.
- Organize injuries by damage type.
- Adjust injury severity directly from the management panel.
- Enable or disable individual mechanical effects.
- Automatically suppress duplicate effects in favor of the highest-severity injury.
- Maintain independent injuries on unlinked NPC tokens.

### Mechanical Effects

- Severity-dependent Active Effect calculations.
- Configurable Active Effect properties.
- Ability-linked penalties to applicable checks, saving throws, attacks and damage rolls.
- Manual Strength and Dexterity selection for finesse weapon attacks.
- Injury penalty selection during supported attack rolls.
- Death saving throw integration.
- Native A5E condition integration.

### Withstand

- Reduce injury severity by expending available Hit Dice.
- Select multiple Hit Die denominations in a single attempt.
- Support multiclass characters and manually managed Hit Dice.
- Automatic Hit Dice expenditure without restoring hit points.
- Live reduction formula preview.
- Automatic Withstand use recovery following short and long rests.
- Chat reporting of injury severity reductions.
- Multiplayer routing to an active owning player, with GM fallback.

### Character Configuration

- Custom injury threshold overrides.
- Hardy Adventurer support.
- Stalwart support.
- Construct-specific injury handling.

### Injury Presets

- Automatically generated world compendium containing 36 built-in injury presets.
- Drag-and-drop preset application.
- GM-created custom presets.
- Non-destructive synchronization of built-in presets.
- Protection of recognized GM modifications and custom presets.

### Multiplayer Support

- Configurable player editing permissions.
- Actor ownership enforcement.
- Live injury management window synchronization.
- Protection against outdated injury editor submissions.

## Installation

Install the appropriate module version for your Foundry VTT generation.

### Foundry V14

Manifest URL:

```text
https://raw.githubusercontent.com/redgamerfox-lang/lingering-injuries-a5e/v14/module.json
```

### Installation Instructions

1. Open the Foundry VTT Setup screen.
2. Navigate to Add-on Modules.
3. Select Install Module.
4. Paste the appropriate manifest URL into the Manifest URL field.
5. Select Install.
6. Launch an A5E game world.
7. Enable Lingering Injuries A5e through Manage Modules.

A GM must enter the world to initialize the injury preset compendium.

## Usage

### Managing Injuries

Click the injury tracker on a character or NPC sheet to open the injury management panel.

Select a damage type to view its associated injuries or create a new injury. Each injury can contain a source, severity, description and optional mechanical effects.

### Applying Presets

Open the **Lingering Injuries (Presets)** world compendium and drag an injury preset onto a character or NPC sheet.

The injury editor will populate with the preset's existing configuration, allowing adjustments before saving.

### Creating Custom Presets

GMs can use **Save as Preset** in the injury editor to create reusable injury configurations.

The preset compendium must be unlocked when saving custom presets.

### Configuring Character Settings

Open the settings section of the injury management panel to configure individual character options and injury threshold overrides.

### Player Permissions

The **Players Can Edit Injuries** world setting determines whether players can manage injuries and injury-related settings on actors they own.

Withstand prompts remain available to eligible owning players independently of this setting.

## Upgrading Existing Worlds

Always create a complete world backup before upgrading Foundry VTT, A5E or Lingering Injuries.

Version 0.2.0 includes migration support for recognized legacy injury definitions, including independently stored injuries on unlinked tokens.

When necessary, the active GM will be prompted to review legacy ability penalties that may require restoration.

The migration process is designed to preserve existing injury records, individual severity values, custom descriptions and recognized GM customizations.

This module does not migrate unrelated A5E character data, spells, equipment, features or campaign compendiums.

Follow the A5E system's own migration instructions when upgrading between Foundry generations.

## Known Limitations and Constraints

- The module supplements a homebrew ruleset and does not automate every associated rule.
- Injury assignment and initial severity remain subject to GM adjudication.
- Certain injury consequences, recovery requirements, conditional effects and narrative restrictions require manual management.
- Duplicate effect suppression is based on normalized injury descriptions, not injury names.
- Custom Active Effect formulas are intended primarily for numerical properties. Complex structured effect definitions are not fully supported by the injury editor.
- Ability-linked damage penalties require a recognizable ability modifier reference in the damage formula.
- Some compatibility workarounds are restricted to specifically tested A5E system versions.
- Compatibility with third-party modules that modify character sheets, Active Effects, rests or roll workflows is not guaranteed.
- World compendium initialization and synchronization require an active GM and an accessible, unlocked preset compendium.
- Automated migration cannot reliably determine the original intent of every manually customized injury.

## Development Status

This module is currently maintained as a personal development project.

Broader distribution and publication of the accompanying homebrew rules are planned for a later date.

## Credits

**Author:** R. Foxblood

Designed for use with Foundry Virtual Tabletop and Level Up: Advanced 5th Edition.

This is an independent, unofficial project and is not affiliated with or endorsed by the respective publishers.

## License

Released under the MIT License. See the LICENSE file for details.