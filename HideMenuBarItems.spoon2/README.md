# HideMenuBarItems

Hide selected menu bar items, including the optional System & App Protection
Override indicator, on macOS 27.3+. The Spoon exposes NoLive's native background agent through
Hammerspoon configuration and commands.

## Build and configure

If you manage NoLive independently, uninstall its LaunchAgent before starting
the Spoon. Both use the same LaunchAgent.

On the target Mac, install the Apple Command Line Tools and a current Rust
toolchain, then run `make build` inside this Spoon. This builds and ad hoc signs
the bundled NoLive.app from the versioned source.

```js
hs.spoons.use("HideMenuBarItems", {
    path: "/absolute/path/to/HideMenuBarItems.spoon2",
    start: false,
    config: {
        exclude: ["com.docker.docker", "com.apple.accessibility.AXVisualSupportAgent"],
        verbose: false,
        restoreOnStop: true
    }
}).then(() => console.log("HideMenuBarItems loaded"))
  .catch(error => console.error(error.message))
```

Once loaded, enter this in the Hammerspoon console and approve any scoped
permission prompts:

```js
hs.spoons.HideMenuBarItems.grant().then(() => hs.spoons.HideMenuBarItems.status()).then(status => console.log(status)).catch(error => console.error(error.message))
```

With both access checks reporting `true`, enter:

```js
hs.spoons.HideMenuBarItems.hide().catch(error => console.error(error.message))
```

Once both grants work, set `start: true` to launch the agent when the Spoon
loads. `noLivePath` defaults to the bundled executable. If overriding it, use a
build of this Spoon's vendored NoLive so `show()` has verified restore behavior.
Changes to `exclude` and `verbose` take effect on the next `start()` or
`hide()`. The Spoon restores removed menu bar exclusions before restarting
NoLive. Changes to ordinary items keep Protection Override settings applied
when the indicator stays in the list. With `start: true`, reloading Hammerspoon applies the changes.
Run `show()` before moving the executable or removing the Spoon.

List bundle IDs or absolute executable paths in `exclude`. Add
`com.apple.accessibility.AXVisualSupportAgent` to hide both forms of the
Protection Override indicator. Omit it for regular menu bar items only.
The default list is empty. `status()` includes access checks,
observed hidden clients, and LaunchAgent state under `noLive`.

`show()` stops monitoring and asks NoLive to restore defaults for the
Control Center entries it manages and re-enable newly hidden Live Activities.
Live Activities already hidden at startup are preserved.
A failed restore keeps the recovery information so `show()` can be retried after
fixing access. `stop()` and Hammerspoon shutdown also restore by default.
With `restoreOnStop: false`, they pause the agent and retain settings for a
later restart or `show()`.

| Hotkey | Action |
| --- | --- |
| ⌘⌥P | Toggle NoLive |
| ⌘⌥⇧P | Hide and monitor |
| ⌘⌥⇧H | Stop and restore |

## NoLive source and attribution

The bundled [NoLive source](nolive) comes from syscl and the NoLive Contributors,
at [upstream commit b3cea18](https://github.com/syscl/NoLive/tree/b3cea18f7d094f54bb4cd14b0232ddb959bd004f).
See its [GPL-3.0-only license](nolive/LICENSE) and [required notice](nolive/NOTICE).
Local changes select the invoked app bundle and verify restoration before
discarding the LaunchAgent configuration.

## Verify on the target Mac

With auto-start off, run `grant()` and confirm both
`status().noLive.live_activity_writable` and
`status().noLive.controlcenter_access` are true. Run `hide()` and check both
indicator forms with an active Protection Override client. Repeat after wake
and after starting another client. Run `show()` and confirm the LaunchAgent
is removed and the indicator returns. If the console reports a restore failure,
keep the build in place, run `grant()` again, and retry `show()`.
