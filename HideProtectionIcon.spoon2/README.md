# HideProtectionIcon

Hide the macOS 27.3+ System & App Protection Override Live Activity and fallback
menu bar icon. The Spoon exposes NoLive's native background agent through
Hammerspoon configuration and commands.

## Upgrade from the old Spoon

Before switching, run `show()` in the old version and confirm that its
`status().restorePending` is false. If you already updated with recovery data
present, load the previous version from commit `98ed1c9`, build its helper, and
run its `show()` before loading this version. Remove the old `helperPath`,
`checkInterval`, and `apps` settings.

If you already installed NoLive independently, uninstall its LaunchAgent using
that installation before starting the Spoon. Both use the same LaunchAgent.

## Build and configure

On the target Mac, install the Apple Command Line Tools and a current Rust
toolchain, then run `make build` inside this Spoon. This builds and ad hoc signs
the bundled NoLive.app from the versioned source.

```js
hs.spoons.use("HideProtectionIcon", {
    path: "/absolute/path/to/HideProtectionIcon.spoon2",
    start: false,
    config: {
        exclude: [], // Additional menu bar icons to hide, by bundle ID or executable path.
        verbose: false,
        restoreOnStop: true
    }
}).then(() => console.log("HideProtectionIcon loaded"))
  .catch(error => console.error(error.message))
```

Once loaded, enter this in the Hammerspoon console and approve any scoped
permission prompts:

```js
hs.spoons.HideProtectionIcon.grant().then(() => hs.spoons.HideProtectionIcon.status()).then(status => console.log(status)).catch(error => console.error(error.message))
```

With both access checks reporting `true`, enter:

```js
hs.spoons.HideProtectionIcon.hide().catch(error => console.error(error.message))
```

Once both grants work, set `start: true` to launch the agent when the Spoon
loads. `noLivePath` defaults to the bundled executable. If overriding it, use a
build of this Spoon's vendored NoLive so `show()` has verified restore behavior.
Run `show()` before moving the executable, changing daemon options, or
removing the Spoon.

Both `start()` and `hide()` start monitoring all Protection Override clients.
NoLive's `exclude` setting adds menu bar icons to hide. It has no per-client
Protection Override monitor setting. `status()` includes access checks,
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
