# Hammerspoon 2 Spoons

Small add-ons that make everyday Mac actions quicker.

## Available Spoons

| Spoon | What it does |
| --- | --- |
| [TrackpadGestures](TrackpadGestures.spoon2/README.md) | Open web links in Safari, switch tabs, cycle windows, and close tabs with customizable gestures. |
| [AppShortcuts](AppShortcuts.spoon2/README.md) | App-specific keyboard shortcuts, including tab reordering in Terminal. |

Each Spoon lives in a top-level `<Name>.spoon2` directory. Open its README for setup and configuration.

## Add a Spoon

Create a `<Name>.spoon2` directory with an `init.js` entry point, an `init.d.ts` declaration for the public API, and a `spoon.json` manifest whose `name` matches the directory name without the extension.
