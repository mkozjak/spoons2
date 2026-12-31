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

Add this to your Hammerspoon 2 `init.js` and reload the config:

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

The Spoon re-checks every 15 seconds (set `checkInterval` to `0` to disable)
and nudges the fallback symbol on wake and on MenuBarAgent / agent launch,
since it only drops when MenuBarAgent sees it go from allowed to not allowed.
Stopping the Spoon restores the previous values unless `restoreOnStop` is
disabled. Use `spoon.status()` from the Hammerspoon console to inspect the
current state.
