# Changelog

Notable changes to Lingering Injuries A5e are documented here.

## 0.2.1

- Fixed an error that stopped older injuries matching a built-in preset from migrating.

## [0.2.0] — 2026-12-30

### Compatibility

- Updated minimum Foundry VTT compatibility to Version 14.
- Verified against Foundry VTT 14.371.
- Updated minimum A5E system compatibility to 1.5.5.
- Migrated mechanical effects to Foundry's Active Effects V2 structure.
- Updated integration with A5E's character sheets, roll managers and rest workflows.
- Updated the injury editor's Active Effect property suggestions.

### Added

- Mixed Hit Dice selection for Withstand attempts.
- Multiclass Hit Dice expenditure across multiple classes and denominations.
- Multiplayer Withstand prompt routing with GM fallback.
- GM-created injury presets.
- Non-destructive preset synchronization.
- Legacy injury migration with GM confirmation for ambiguous ability penalties.
- Interrupted migration recovery.
- Independent legacy migration for unlinked NPC tokens.
- Automatic recognition of known historical built-in preset definitions.
- Live multiplayer injury management window synchronization.
- Protection against outdated injury editor submissions.
- Native A5E condition mechanics and condition icons.
- Minimum damage enforcement for injury-penalized damage rolls.

### Changed

- Redesigned the Withstand dialog to more closely resemble A5E's native Hit Dice interface.
- Updated injury management tiles with damage-type illumination.
- Improved injury list readability.
- Updated character sheet tracker styling to inherit the selected A5E theme.
- Consolidated Hit Dice expenditure and injury reduction into a single actor update.
- Updated character level calculations to use A5E's prepared character data.
- Improved localization coverage.
- Consolidated version-specific A5E compatibility workarounds.
- Reduced unnecessary developer console output.
- Limited initialization retries when expected A5E APIs are unavailable.

### Fixed

- Corrected legacy Active Effect operation mappings.
- Corrected Spine (Grappler) walking speed reduction.
- Corrected ability penalty settings being lost during injury creation.
- Restored finesse weapon ability selection.
- Corrected ability-linked damage penalty application, including Intelligence-based damage.
- Corrected injury reduction reporting in chat.
- Corrected Withstand expenditure for automated and manually managed Hit Dice.
- Corrected Withstand use recovery following rests.
- Corrected inherited Withstand use values on unlinked tokens.
- Corrected injury window conflicts between unlinked tokens sharing a base actor.
- Corrected missing injury source names when applying presets.
- Prevented blank injury source submissions from discarding entered information.
- Corrected selected preset descriptions while preserving historical duplicate suppression compatibility.
- Improved preservation of independently applied overlapping conditions.

### A5E 1.5.5 Compatibility Workarounds

- Prevented unintended default proficiency bonuses on death saving throws.
- Corrected death saving throw tracking to account for injury penalties while preserving natural 1 and natural 20 behavior.
- Addressed overlapping Stunned and Incapacitated condition handling for injury-generated effects.

### Migration Notes

- Existing injuries continue to use the original module ID and actor flag storage.
- Recognized legacy injury definitions are migrated without requiring manual recreation.
- Existing custom presets and recognized GM modifications are preserved.
- Migration support is limited to Lingering Injuries data and does not repair unrelated A5E system or campaign data.
- A complete world backup is strongly recommended before upgrading.

## 0.1.5

- Added the compact Withstand picker with mixed Hit Dice.
- Withstand prompts now go to the owning player, with the GM as fallback.
- Injury windows update live, and unlinked tokens get separate windows.
- Added Save as Preset and damage-colored tile glow.
- Preset updates no longer delete custom presets.
- Injury penalties now count toward death save success and failure.
- The editor now requires an Injury Source and blocks outdated saves.
- Fixed Spine (Grappler), lost "Penalize All" settings and missing preset names.

## [0.1.4]

Legacy Foundry V13 release.

- Foundry VTT 13.351 compatibility.
- A5E 1.1.14 compatibility.
- Character and NPC injury tracking.
- Severity and threshold calculations.
- Configurable injury effects.
- Withstand mechanics.
- Injury preset compendium.
- Character-specific injury settings.