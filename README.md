# Hammerspoon 2 Spoons

Small add-ons that make everyday Mac actions quicker.

## Available Spoons

| Spoon | What it does |
| --- | --- |
| [TrackpadGestures](TrackpadGestures.spoon2/README.md) | Switch tabs, cycle windows, and close tabs with customizable gestures. |
| [AppShortcuts](AppShortcuts.spoon2/README.md) | System-wide Option + H/L word movement, Option + J/K vertical arrows, and Terminal tab reordering. |
| [HideProtectionIcon](HideProtectionIcon.spoon2/README.md) | Hide the macOS System & App Protection Override menu bar icon. |

Each Spoon lives in a top-level `<Name>.spoon2` directory. Open its README for setup and configuration.

## Add a Spoon

Create a `<Name>.spoon2` directory with an `init.js` entry point, an `init.d.ts` declaration for the public API, and a `spoon.json` manifest whose `name` matches the directory name without the extension.
