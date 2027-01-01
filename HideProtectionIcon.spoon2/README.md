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

The helper uses CoreFoundation to read and write the preferences and to
snapshot the Control Center entries in their original plist types. The
spoon records recovery data in Hammerspoon preferences before making changes.
For a manual test, load the spoon with monitoring off:

```js
hs.spoons.use("HideProtectionIcon", {
    path: "/absolute/path/to/HideProtectionIcon.spoon2",
    start: false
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
Use `hs.spoons.HideProtectionIcon.hide()` for a one-time test.
`show()` stops monitoring and verifies the restore before clearing its
backups. If a preference cannot be restored, `show()` rejects and keeps
the backup for that preference so it can be retried. Run `show()` before
removing the spoon. The `restorePending` field from `status()` indicates
that recovery records are still present. Stopping or shutting down also attempts restore
when `restoreOnStop` is enabled. Rebuild the helper when updating.

To inspect the current state from the Hammerspoon console, call the
logging methods through `console` so they retain their native receiver.

```js
hs.spoons.HideProtectionIcon.status()
    .then(status => console.log(status))
    .catch(error => console.error(error.stack || error.message || String(error)))
```

## Policy

- **Default scope: `apps: null` (hide all).** Every client in
  `DisplayInUseState` — including Hammerspoon itself — is hidden. Setting
  `apps` to a list scopes only the Live Activity half; the fallback
  symbol (`trackedApplications` / `VisibleCC`) is always global.
- **Permissions:** The native helper uses the access macOS grants to
  Hammerspoon. On macOS 27.3.1, a denied write to the current-host
  `com.apple.universalaccess` preferences can appear as a synchronization
  failure after `hidden-add` writes. The system log identifies it as
  `deny(1) user-preference-write com.apple.universalaccess`. When policy
  denies this access, `hide()` cannot complete. The spoon has no per-file
  permission prompt.
- **Auto-start gate:** keep `start: true` off until the Phase 5 runtime
  checklist passes on macOS 27.3+ / Hammerspoon 2; use the hotkeys or
  `spoon.hide()` until then.
