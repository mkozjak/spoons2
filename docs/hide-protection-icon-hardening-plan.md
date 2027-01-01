# HideProtectionIcon — hardening plan

This document describes the former native C helper. The current Spoon uses
[NoLive](../HideProtectionIcon.spoon2/README.md).

Date: 2026-12-31
Status: **Implemented (JS + helper, Node-verified).** Phase 1
correctness fixes, the Phase 2 native C helper
(`HideProtectionIcon.spoon2/helper.c`, built with `make build`), Phase 3
detection (15 s fast poll + 60 s thorough pass, all-app launch checks),
and Phase 4 policy (`apps: null` default kept) are in place. The helper
verifies writes by re-reading and preserves file mode/ownership; `node
--test` runs 13 JS tests + 7 real-helper tests. **Still open:** `make
build` + the Phase 5 runtime checklist on macOS 27.3+ / Hammerspoon 2 —
keep `start: true` off until that passes.

## What was checked

- `docs/hide-protection-icon-review.md` — verdict, comparison table and
  defects 1–8 against `HideProtectionIcon.spoon2/init.js` at HEAD
  (`958a2e4`).
- `HideProtectionIcon.spoon2/init.js` — `writeTrackedEntries()`
  (`:345`), `enqueue()` (`:399`), `applyHidden()` (`:405`),
  `applySymbol()` (`:421`), `nudge()` (`:456`), `restore()` (`:473`),
  `shutdown()` (`:590`), defaults `restoreOnStop: true` /
  `checkInterval: 15` (`:531–534`).
- `docs/protection-icon-research.md` — upstream survey and the
  decision "Automatic suppression will **not** be implemented"
  (`docs/protection-icon-research.md:118`), which the spoon contradicts.
- `HideProtectionIcon.spoon2/README.md` and root `README.md` — no
  tests, no runtime validation, manual hotkeys only.

## Guiding principle

Safer hider != safe. The review is right that every upstream hider
conceals a security/privacy indicator; the goal here is a **safer
hider**: every write fail-closed, verified by re-read, reversible,
and serialised. Borrow the upstreams' mechanisms, not their whole
apps — a JS spoon has no `CFPreferences` / private-API bindings
(`init.js:19–22`), so anything needing a binding needs a JS shim or a
native helper, and is deferred until a spike proves it.

| Upstream method | Borrowed? | Where |
| --- | --- | --- |
| `CFPreferences` / `PropertyListSerialization` (cfprefsd owns encoding + atomicity) | Spike only | Phase 2 |
| Fail closed on unknown format (`unknownFormat` / `.unsupported`) | Yes | Phase 1 |
| Verify via separate `defaults` process (in-process write can lie) | Yes (already for hidden clients) | Phase 1, 2 |
| Re-read + compare before fast disallow; gate uninstall on restore (disbar `prepareDisallow`) | Yes | Phase 1, 2 |
| Event-driven detection: KVO `DisplayInUseState`, `eventTapAdded`, VNODE watch | Spike only | Phase 3 |
| Trusted/Untrusted allowlist (disbar); `--exclude` (NoLive) | Decide in Phase 0 | Phase 4 |
| Per-file TCC grants instead of Full Disk Access | Document / defer | Phase 4 |
| Fixture / FSM hide->restore tests | Yes | Phase 5 |
| Non-mutating Accessibility overlay (Protectionless) | No — Dynamic Island not covered; tool is itself a client | — |

## Phase 0 — Decide and baseline (doc only, no code)

1. **Default policy:** keep `apps: null` (hide all, incl. Hammerspoon
   itself) for the experiment, or move to a trusted/untrusted list
   (disbar) / `exclude` list (NoLive)? Note: `apps` scopes only the
   Live Activity half; the fallback symbol is global
   (`init.js:409–410`). Decide before Phase 4.
2. **Write strategy gate:** approve Phase 2 spike (backup+verify+
   rollback first, temp+rename vs helper evaluated on a real Mac).
3. **Detection:** keep 15 s poll + wake/agent-launch, or add
   all-app launch debounce + a 60 s thorough pass (Phase 3)?
4. **Auto-start:** `start: true` stays off until Phase 1–2 pass on
   macOS 27.3+ / Hammerspoon 2 (review Recommendation 1).
5. **Permissions:** accept Hammerspoon-process access to
   `~/Library/...` for now, or require a native helper for per-file
   TCC grants later?

Baseline to capture before any change: synthetic fixture plists for
`trackedApplications` (incl. duplicate `AXVisualSupportAgent` pairs)
and `DisplayInUseState`, saved under Phase 5, so every phase can be
re-run against the same inputs.

**Exit criteria:** decisions recorded in this plan; no behaviour
change; `node --check HideProtectionIcon.spoon2/init.js` still passes.

## Phase 1 — Correctness fixes (small, reviewable, test-first)

Each fix maps to a review defect; each gets a failing test first.

1. **Serialise `nudge()`.** Handlers call `nudge()` directly
   (`init.js:559, 569`), bypassing `enqueue()` (`:399`), so it races
   the 15 s `check()` read-modify-write. Route both handlers through
   `enqueue()` (keep the `nudging` guard inside the enqueued fn).
   *Upstream analog:* disbar re-reads/compares before its fast
   disallow. *Test:* wake during a slow `check()` — no interleaved
   read-modify-write.
2. **Fix `applySymbol()` early return.** When `VisibleCC Item-0` is
   already `false` it returns (`init.js:425`) and never checks
   `trackedApplications`. Remove the early return; always ensure
   `isAllowed=false`, recording the visible-flag backup only once.
   *Test:* flag false + `isAllowed=true` -> hide completes.
3. **Check every `writeTrackedEntries()` result.** It already
   re-reads and compares (`init.js:360–362`) but returns a bool
   callers ignore (`:439, 462–467, 483–500`). Make it throw on
   mismatch / parse failure; `applySymbol`/`nudge`/`restore` abort
   and warn instead of proceeding. *Upstream analog:* separate-
   `defaults` verification (`writeHiddenClients`, `:274–278`).
4. **Keep backups until verified.** `restore()` clears
   `BACKUP_ITEM`/`BACKUP_ACTIVITIES` unconditionally
   (`:503, 515`), destroying the undo record on a failed write.
   Clear only after the corresponding write verifies; on failure
   keep the backup so `restore()` is retryable. Fix duplicate-pair
   handling the same pass: replacement uses `findIndex` and
   overwrites the *first* match each time (`:492–498`) — track
   consumed pair indices instead, so duplicate
   `AXVisualSupportAgent` pairs are restored 1:1.
5. **Fail closed on silent `[]` fallbacks.** `readHiddenClients()`,
   `readTrackedEntries()`, `getDisplayClients()` return `[]` on any
   error, degrading `applyHidden()` to Hammerspoon-only. Split
   lenient reads (for `status()`) from strict reads used on write
   paths: parse failure throws / aborts rather than guessing.
   `applyHidden(thorough)` (`:405`) currently ignores `thorough` —
   wire it: thorough = strict reads + full rescan; fast = lenient.
   *Upstream analog:* fail closed on unknown formats.
6. **Make `shutdown()` awaitable.** It calls `stop()` without
   awaiting (`:590–591`); a crash/hard kill leaves hidden state.
   Return the `stop()` promise from `shutdown()` and update
   `init.d.ts` (`shutdown(): Promise<void>`). Callers that cannot
   await still work (fire-and-forget, but the promise exists).

**Status: done.** All Phase 1 tests green (`node --test
HideProtectionIcon.spoon2/tests/init.test.js`, 13 tests); `node --check`
passes; defaults/hotkeys unchanged. `nudge()` goes through `enqueue()`;
`applySymbol()` no longer early-returns; every helper write is exit-code
checked; backups are cleared only after a verified write; strict reads
fail closed on write paths (lenient only for `status()`); `shutdown()`
always returns a promise. The `checkPending` wedge (early return skipping
the `finally` reset) is fixed, and `restore()` clears `BACKUP_APPLIED`
only on full success.

## Phase 2 — Atomic / CFPreferences-equivalent write (spike, real Mac)

Highest risk, review defect 1: `writeTrackedEntries()` re-encodes
the whole Control Center plist and writes it in place with
`hs.fs.withFile(..., "w")` (`:345–362`) — no temp file, no backup.

Options, evaluated in order:

- **B. Backup + verify + rollback (do first).** Copy the original
  bytes to a same-directory backup before truncating; after the
  write, re-read, parse and compare; on mismatch restore the
  backup and throw. Preserves inode/permissions/ownership, and
  turns a crash mid-write from data loss into a recoverable state.
  *Cons:* brief non-atomic window for external readers; internal
  races are closed by Phase 1 (queue), external races only by
  verify+retry-once.
- **A. Temp file + rename.** Write to a temp file in the same
  directory (same filesystem), copy mode/owner from the original,
  then rename over it. Atomic for readers; but the rename drops
  the original inode, so it is only safe if `hs.fs` (or a helper)
  can preserve permissions/ownership and no daemon caches the
  inode. *Spike question:* does Hammerspoon 2 JS expose a rename
  primitive, and does `cfprefsd` notice the inode change?
- **C. `defaults` / `plutil` subprocess.** Cannot address the nested
  `trackedApplications` pairs — `defaults` only edits top-level
  keys. Rejected as a direct fix; useful only as a verify step.
- **D. Native helper (pure C, `trackpad.c` style).** Small C
  executable called via `hs.task`. `CFPreferences*` /
  `CFPropertyList*` are C APIs in CoreFoundation, and private *C*
  functions (e.g. `_AXAPIUsageSetLiveActivityHiddenForClient`) can
  be reached with `dlopen`/`dlsym` — exactly as
  `TrackpadGestures.spoon2/trackpad.c:259-269` loads the private
  `MultitouchSupport` framework. No Objective-C runtime is needed;
  an Objective-C `.m` file is only needed for private Objective-C
  classes / Foundation convenience. JS cannot call native code
  in-process (no `dlopen` bridge from JavaScriptCore), so the helper
  is a separate executable spawned with `hs.task`, like
  `TrackpadGestures`' `trackpad` (`Makefile`, `init.js:91`). For
  `trackedApplications` the helper must still read-modify-write the
  nested pair array: `CFPreferencesSetValue` sets top-level keys
  only, and this value is a nested binary-plist blob inside the
  group-container plist — but the helper can do so with
  `CFPropertyList*` plus temp+rename, keeping cfprefsd/encoding
  out of JS entirely. Private symbols must be `dlsym`-checked and
  fall back to the `defaults` path if missing (no stable private
  ABI). *Deferred* unless A/B fail live testing.

**Status: done (option D).** The helper uses `CFPropertyList*` +
temp file + `fsync` + rename for `trackedApplications` and
`CFPreferences` for hidden clients — no JS binary-plist encoding on
persistent write paths (only `restore()`'s transient pairs file is
JS-encoded). `save_entries()` verifies by re-reading and comparing
entries, `write_atomic()` preserves mode/ownership, and odd-length /
non-dictionary entries fail closed. `make build` compiles it on the
Mac; `node --test HideProtectionIcon.spoon2/tests/helper.test.js`
(7 tests) runs the real binary against a CoreFoundation shim here.
Option B (backup+verify in JS) was subsumed by the helper's re-read
verification. Preserve unknown top-level keys —
`writeTrackedEntries()` already re-encodes the parsed root with
only `trackedApplications` replaced (`:356`), and that must stay.

**Exit criteria:** crash mid-write leaves a recoverable backup;
verify mismatch retries once then fails (no loop); permissions
unchanged; fixture round-trip preserves unknown keys.

## Phase 3 — Event-driven detection (spike, keep the poll as fallback)

Current: 15 s poll + wake / `MenuBarAgent` / `AXVisualSupportAgent`
launch (`:551–576`). Upstreams watch `DisplayInUseState` (KVO),
`eventTapAdded`, VNODE changes, and lock/unlock (NoLive FSMs,
disbar log watcher).

1. **All-app launch debounce (cheap, available API).** *Done:* any
   `didLaunch` now runs a debounced thorough `check()` (coalesced via
   `checkPending`); only `MenuBarAgent`/`AXVisualSupportAgent`
   launches nudge. Catches new override clients without waiting
   for the poll.
2. **Thorough pass.** Use the Phase 1 `thorough` flag properly:
   fast checks (lenient) on the 15 s timer, a strict thorough pass
   (full `DisplayInUseState` rescan, strict reads, verify both
   stores) every 60 s — mirroring Protectionless 2 s / 60 s.
3. **KVO / VNODE spike.** Check whether Hammerspoon 2 JS exposes a
   distributed-notification / KVO hook; if not, drop the idea and
   keep poll + launch. Do not add FSEvents/VNODE watching unless
   the spike shows the poll misses real changes.

**Exit criteria:** new client hidden within one debounce, not 15 s;
poll remains as fallback; no extra writes when nothing changed.

## Phase 4 — Policy and permissions

1. **Scope the default.** Decide `apps: null` vs trusted/untrusted
   vs `exclude` (Phase 0). If `apps` is set, log the hidden client
   list on apply so blanket hiding is auditable; document that the
   fallback symbol is always global.
2. **Per-file TCC grants.** Upstreams request scoped grants;
   Hammerspoon 2 JS has no TCC API, so the spoon uses the
   Hammerspoon process's access. Document as a known limit in the
   README; only a Phase 2-D helper would fix it. Do not promise
   Full Disk Access is unneeded until then.
3. **Auto-start gate.** `start: true` only after Phase 1–3 pass
   the runtime checklist; until then hotkeys / manual `hide()` only.

**Exit criteria:** README states the default, the symbol-global
caveat, and the TCC limit; decision recorded in this plan.

## Phase 5 — Tests and runtime validation

No tests exist today; `node --check` verifies syntax only (review
"Method and limits"). Borrow the upstreams' suites, at spoon scale:

- **Unit (Node, no deps):** `node --test` with an `hs` stub
  (`fs`, `task`, `userdefaults`, `timer`, `power`, `application`,
  `appinfo`). Codec round-trips (dict/array/string/bool/int/real/
  date/data/uid, unknown type throws), Phase 1 fixes, Phase 2
  backup+verify+rollback, duplicate-pair restore, interrupted
  nudge flip, `thorough` strict vs lenient reads.
- **Integration:** hide -> restore cycles against fixture plists
  in a temp dir (Protectionless `SettingsFilesTests` style); a
  crash-mid-write case (Phase 2 B) proving the backup is used.
- **Runtime checklist (manual, macOS 27.3+ / Hammerspoon 2):**
  live plist round-trip, `MenuBarAgent` wake nudge, `kill -9` /
  force-quit Hammerspoon leaves hidden state (expected until
  clean `stop()`), `cfprefsd` rejection, TCC prompt behaviour.
  Record pass/fail in this plan before `start: true`.
- **Docs:** update `docs/protection-icon-research.md` with an
  explicit decision overriding "Automatic suppression will **not**
  be implemented" plus the accepted rationale for concealing the
  indicator (review Recommendation 3); update
  `HideProtectionIcon.spoon2/README.md` with the Phase 4 policy.

**Exit criteria:** all Node tests green; runtime checklist signed
off on a real Mac; docs and `init.d.ts` match the shipped code.

## Sequencing

```
Phase 0 (decisions) -> Phase 1 (correctness + tests)
                    -> Phase 2 spike (atomic write, real Mac)
                    -> Phase 3 (detection) -> Phase 4 (policy)
                    -> Phase 5 (tests + runtime sign-off)
```

Approve Phase 0 + Phase 1 first; review the Phase 2 spike result
before committing to any native helper. Do not start Phase 3–4
until Phase 1 is green — event-driven detection on top of a racy
write path would hide the bugs Phase 1 fixes.

## Open questions for approval

1. Default policy: hide-all, trusted list, or `exclude` list?
2. Is backup+verify+rollback (Phase 2 B) enough, or should the
   temp+rename spike (A) be required before any `start: true`?
3. Accept Hammerspoon-process access for now, or want a native
   helper for per-file TCC grants?
4. Keep 15 s poll + add 60 s thorough pass, or all-app launch
   debounce alone?
5. Any Phase 1 fix to drop? (All six are review-recommended.)
