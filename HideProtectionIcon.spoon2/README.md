# HideProtectionIcon

Hide the macOS 27.3+ System & App Protection Override menu bar icon in
Hammerspoon 2, combining the techniques from
[stephenrobles/Protectionless](https://github.com/stephenrobles/Protectionless)
and [stuible/disbar](https://github.com/stuible/disbar):

1. `APIUsageLiveActivityHiddenClients` in `com.apple.universalaccess` hides the
   Live Activity pill (and the Dynamic Island form) for every app using the
   override.
2. `AXVisualSupportAgent`'s entry in Control Center's `trackedApplications`
   (`isAllowed=false`) and its own `NSStatusItem VisibleCC Item-0` flag hide
   the plain fallback symbol shown when the pill is gone.

Build the native helper first (on the Mac that runs Hammerspoon 2):

```sh
cd HideProtectionIcon.spoon2 && make build
```

All plist writes go through `helper.c` (CoreFoundation `CFPropertyList` /
`CFPreferences`, temp file + rename, preserving the file's mode and
ownership). The helper verifies each write by re-reading the file and
comparing the parsed entries before reporting success. The JS side only
parses for reads, and write paths use strict (fail-closed) reads; lenient
reads are only for `spoon.status()`.
Then add this to your Hammerspoon 2 `init.js` and reload the config:

```js
hs.spoons.use("HideProtectionIcon", {
    path: "/absolute/path/to/HideProtectionIcon.spoon2",
    start: true
}).catch(error => console.error(error.message))
```

Default hotkeys (configurable via the Spoon's `bindings`/`defaultHotkeys`):

| Hotkey | Action |
| --- | --- |
| ⌘⌥P | Toggle the icon |
| ⌘⌥⇧P | Hide the icon |
| ⌘⌥⇧H | Show the icon |

The Spoon re-checks on a 15-second fast poll plus a 60-second thorough
pass (strict `DisplayInUseState` rescan; set `checkInterval` to `0` to
disable both), and nudges the fallback symbol on wake and on MenuBarAgent / agent launch,
since it only drops when MenuBarAgent sees it go from allowed to not allowed.
Stopping the Spoon restores the previous values unless `restoreOnStop` is
disabled. Use `spoon.status()` from the Hammerspoon console to inspect the
current state.

## Policy

- **Default scope: `apps: null` (hide all).** Every client in
  `DisplayInUseState` — including Hammerspoon itself — is hidden. Setting
  `apps` to a list scopes only the Live Activity half; the fallback
  symbol (`trackedApplications` / `VisibleCC`) is always global.
- **Permissions:** JS has no TCC API, so the spoon uses the Hammerspoon
  process's access to `~/Library/...`. Do not promise Full Disk Access is
  unneeded until a native helper with per-file grants exists.
- **Auto-start gate:** keep `start: true` off until the Phase 5 runtime
  checklist passes on macOS 27.3+ / Hammerspoon 2; use the hotkeys or
  `spoon.hide()` until then.
