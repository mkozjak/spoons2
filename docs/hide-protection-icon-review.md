# HideProtectionIcon — review findings

Date: 2026-12-31
Scope: commit `9e32b30` ("Add Protectionless spoon to hide the Protection
Override icon"), as renamed by HEAD `958a2e4` ("Rename Protectionless spoon
to HideProtectionIcon").

## Verdict

**Do not run with `start: true`, and do not recommend generally.** The spoon
implements the same preference hack as the upstream projects (see below),
but it is the least safe implementation of the four reviewed: it rewrites a
shared binary plist in place with a hand-written codec, ignores several
write results, and has no tests or macOS 27.3+/Hammerspoon 2 runtime
validation. All three upstream implementations are materially safer as
implementations, but "safer hider" is not the same as safe: every
implementation, including this one, conceals a security/privacy indicator.
This also contradicts the decision recorded in
`docs/protection-icon-research.md` ("Automatic suppression will **not** be
implemented"), which the commit does not update.

## Method and limits

- Local code was reviewed statically at HEAD. `node --check` passes on
  `HideProtectionIcon.spoon2/init.js`, but that verifies syntax only.
- Upstream projects were re-fetched from their `main` branches via
  `codeload.github.com` on 2026-12-31 and their sources inspected
  (not release tags; not an exhaustive security audit).
  This supersedes the README/top-level-listing-only survey recorded in
  `docs/protection-icon-research.md`.
- No macOS 27.3+/Hammerspoon 2 runtime was available, so plist
  round-tripping, restore behaviour, and `MenuBarAgent` interaction were
  not exercised live.

## Commit under review

`9e32b30` added, in 5 files / 673 insertions:

- `Protectionless.spoon2/init.js` (611 lines), `init.d.ts`, `spoon.json`,
  `README.md`
- a catalog row in the root `README.md`

HEAD `958a2e4` only renames `Protectionless` to `HideProtectionIcon`
(directory, `spoon.json` name, log prefix, and the backup-key prefix) and
changes nothing else in `init.js`. All findings below therefore apply to
both revisions; line numbers refer to the current
`HideProtectionIcon.spoon2/init.js`.

## What the spoon does

It hides the macOS 27.3+ System & App Protection Override indicator by
editing system preference state, not by drawing an overlay:

1. **Live Activity pill:** enumerate `DisplayInUseState` clients
   (`clients` + `usage`, `bundle:`/`path:` identity keys) and add them to
   `APIUsageLiveActivityHiddenClients` in `com.apple.universalaccess`
   (`applyHidden()`, `init.js:405`).
2. **Fallback symbol:** set `AXVisualSupportAgent`'s
   `NSStatusItem VisibleCC Item-0` flag to `false` and flip its
   `trackedApplications` entry in the Control Center shared-container
   plist to `isAllowed=false` (`applySymbol()`, `init.js:421`).
3. **Re-apply:** every 15 seconds by default (`checkInterval: 15`,
   `init.js:534`), plus a "nudge" (toggle `isAllowed` true, wait 1.5 s,
   set false) on wake and on `MenuBarAgent`/`AXVisualSupportAgent`
   launch, because the menu bar only reacts to a transition
   (`nudge()`, `init.js:456`).

Defaults: `apps: null` (hide all), `restoreOnStop: true`
(`init.js:531-534`).

## Comparison with upstream projects

Yes — they do essentially the same thing. All four attack the same
two-part indicator (Live Activity pill + persistent fallback symbol)
through the same two stores and keys. The differences are host,
granularity, write mechanism, detection, and robustness:

| Aspect | This spoon | Protectionless (stephenrobles) | disbar (stuible) | NoLive (syscl) |
| --- | --- | --- | --- | --- |
| Form | Hammerspoon 2 JS spoon, hotkeys/`status()`, no UI | Standalone Swift GUI app (Sparkle) | Standalone Swift GUI app (DMG/Homebrew) | Rust + Objective-C CLI + `LaunchAgent` daemon |
| Policy | Hide all by default; `apps` scopes only the Live Activity half (`init.js:409-410`) | Settings method: hide all; plus a non-mutating Accessibility overlay (`CoverWindow`/`IconFinder`) | None / Menu Bar Icon / Live Activity, for All Apps or only Untrusted Apps, with a Trusted Apps list | `hide`/`show` per client ID; `--exclude` can hide other menu-bar icons |
| Write path | `/usr/bin/defaults` for simple keys; hand-written binary-plist parser/encoder + direct `hs.fs` write for `trackedApplications` (`init.js:345-360`) | `CFPreferences` + `PropertyListSerialization`; private `_AXAPIUsageSetLiveActivityHiddenForClient` first, verified via a separate `defaults export`, with `notify_post` fallback (`OverrideSettings.swift`) | `CFPreferences` + `PropertyListSerialization`, private AX API for hidden clients, `defaults` subprocess only to verify persisted state (`ControlCenterAllowlist.swift`, `ProtectionOverrideManager.swift`) | In-process `CFPreferences` via `src/macos_bridge.m`; zero `defaults` subprocesses |
| Detection | 15 s poll + wake/agent-launch only (`init.js:551-576`) | 2 s check loop, 60 s thorough pass, back-off nudge schedule (`IconSwitch.swift`) | KVO on `DisplayInUseState`, `eventTapAdded`, unified-log watcher, wake signals, 15 s verify timer | KVO, `eventTapAdded` + `CGGetEventTapList`, app-launch notifications, VNODE watch, lock/unlock pre-arming FSM (`allowlist_fsm.rs`, `live_sweep_fsm.rs`) |
| Restore | On clean `stop()` only (`init.js:586`); see defects below | On quit; force-quit leaves changes (upstream README, "Known limits") | Restore-gated uninstall: `Uninstaller.restore()` must succeed before the app is trashed, keeping saved settings on failure | `uninstall` restores allowlist/Live Activities; restore resets the agent entry to defaults (removes `isAllowed=false`, sets the VisibleCC flag) rather than restoring an exact prior backup |
| Tests | None | `ProtectionlessTests/` incl. `SettingsFilesTests` running hide→restore against temporary fixture files | `Tests/MenuBarPacing.swift` (~1,570 lines) incl. restore and interrupted-flip tests | Extensive Rust `#[test]` suites for both FSMs (`allowlist_fsm.rs`, `live_sweep_fsm.rs`) |

Attribution note: Protectionless itself credits disbar for the
preference-based method and NoLive for single-file access; this spoon
credits Protectionless and disbar only.

## Safety findings — this spoon

### Positive

- No network access, no code download/eval, no sudo. `defaults` is
  spawned with an argv array, not a shell (`init.js:261-265`).
- Backups are kept in Hammerspoon's own user-defaults suite, not in the
  edited stores (`init.js:31-36`), and `restoreOnStop` defaults to true.
- Most read-modify-write work is serialised through `enqueue()`
  (`init.js:399`), and odd-length `trackedApplications` data fails
  closed with an error (`init.js:431`).

### Defects

1. **Highest risk — in-place binary-plist rewrite with unchecked results.**
   `writeTrackedEntries()` (`init.js:345-362`) re-encodes the entire
   Control Center plist with a custom codec and writes it in place
   (`hs.fs.withFile(..., "w")`); there is no temp file + rename and no
   file backup. Callers ignore its boolean return: `applySymbol()`
   (`init.js:439`), `nudge()` (`init.js:462-467`), and `restore()`
   (`init.js:483-500`) proceed as if the write succeeded.
2. **Restore can destroy its own backups.** `restore()` clears
   `BACKUP_ITEM` / `BACKUP_ACTIVITIES` unconditionally after attempting
   writes (`init.js:503, 515`), so a failed write can lose the record
   needed to undo it. Its multi-pair replacement always overwrites the
   *first* matching entry (`findIndex`, `init.js:492-498`), clobbering
   duplicate `AXVisualSupportAgent` pairs.
3. **`nudge()` bypasses the queue.** It is called directly from the
   wake/app-launch handlers (`init.js:559, 569`), not via `enqueue()`,
   so it can race a 15 s `check()` read-modify-write on the same plist.
4. **Shutdown is fire-and-forget.** `shutdown()` calls `stop()` without
   awaiting it (`init.js:590-591`); a crash or hard kill leaves the
   hidden state persisted with no restore attempt.
5. **Incomplete hide in one common case.** `applySymbol()` returns
   immediately when `VisibleCC Item-0` is already `false`
   (`init.js:425`), skipping `trackedApplications` entirely.
6. **Silent fallbacks hide only Hammerspoon.** `readHiddenClients()`,
   `readTrackedEntries()`, and `getDisplayClients()` return `[]` on any
   error, so a parse failure degrades `applyHidden()` to hiding only
   Hammerspoon itself rather than failing visibly. The `thorough`
   parameter of `applyHidden()` (`init.js:405`) is accepted but unused.
7. **Blanket concealment by default.** `apps: null` hides every
   override client including Hammerspoon itself, every 15 seconds.
   The `apps` option scopes only the Live Activity half.
8. **No per-file grant flow and no tests.** The spoon relies on the
   Hammerspoon process's access to `~/Library/...` rather than the
   per-file TCC grants the upstreams request, and the spoon directory
   contains no tests.

## Why the upstreams are safer (implementation-wise)

- They write through `CFPreferences`/`PropertyListSerialization`, so
  `cfprefsd` owns encoding and atomicity, and they fail closed on
  unknown formats (`unknownFormat` / `.unsupported`) instead of
  guessing with a custom codec.
- They verify writes from a separate `defaults` process, because an
  in-process write can report success while `cfprefsd` silently
  rejects it — a pitfall this spoon only partially mitigates.
- disbar additionally re-reads and compares before its fast
  disallow (`prepareDisallow`) and gates uninstall on a successful
  restore; Protectionless and NoLive have fixture/FSM test suites
  proving hide → restore cycles that this spoon lacks.

## Recommendation

1. Do not auto-start this spoon; do not present it as a safe
   alternative to the upstream apps. If retained at all, treat it as a
   manual experiment: `checkInterval: 0`, a narrow `apps` list,
   `restoreOnStop: true`, a prior backup of
   `~/Library/Group Containers/group.com.apple.controlcenter/Library/Preferences/group.com.apple.controlcenter.plist`
   and `~/Library/Preferences/com.apple.universalaccess.plist`, and a
   clean `stop()`/`show()` to restore.
2. Before any general use: route `nudge()` through `enqueue()`, check
   every `writeTrackedEntries()` result (and only clear backups after a
   verified write), make `shutdown()` awaitable, fix the
   `VisibleCC Item-0 == false` early return, and replace the direct
   file write with an atomic write or `CFPreferences`-equivalent path.
3. Record an explicit decision overriding
   `docs/protection-icon-research.md` if suppression is to remain a
   supported use case, including the accepted rationale for concealing
   the indicator.
