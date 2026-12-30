# TrackpadGestures

| Gesture | Default action |
| --- | --- |
| Three-finger swipe up | Cycle through the frontmost app's visible, standard, non-minimized windows. The cycle follows window ID order and wraps at the end. |
| Three-finger click and swipe up | Invoke the frontmost app's enabled **Close Tab** menu item. You can release the click before swiping while keeping all three fingers on the trackpad. |

Each gesture runs once per stroke. Lift your fingers and swipe again to advance
to the next window. macOS can also handle a plain three-finger swipe. If Mission
Control opens during the gesture, change its gesture in System Settings →
Trackpad → More Gestures.

## Setup

Build the updated helper on the Mac that runs Hammerspoon 2. Run this from
`TrackpadGestures.spoon2`:

```sh
make build
```

The Makefile builds `trackpad` with `xcrun clang` and links ApplicationServices.

Replace the previous gesture block or Spoon call in `init.js`:

```js
hs.spoons.use("TrackpadGestures", {
    path: "/absolute/path/to/TrackpadGestures.spoon2",
    start: true
}).catch(error => console.error(error.message))
```

The previous `ThreeFingerCloseTab` executable uses the earlier event protocol.
Build the helper above when migrating. The Spoon stops its helper on reload or
quit. You can also call `hs.spoons.TrackpadGestures.stop()` manually.

## Configuration

Pass overrides using `hs.spoons.use()`'s `config` option. Supplying `gestures`
replaces the full binding map. Each entry takes a built-in action name, a
callback that receives the frontmost `HSApplication`, or `false` to disable it.

```js
hs.spoons.use("TrackpadGestures", {
    path: "/absolute/path/to/TrackpadGestures.spoon2",
    config: {
        gestures: {
            clickSwipeUp: "closeTab",
            swipeUp: app => {
                if (app.bundleID !== "com.apple.finder") {
                    hs.spoons.TrackpadGestures.actions.cycleWindows(app)
                }
            }
        },
        swipeSeconds: 0.8
    },
    start: true
}).catch(error => console.error(error.message))
```

| Config property | Default | Effect |
| --- | --- | --- |
| `gestures.clickSwipeUp` | `"closeTab"` | Action triggered by the click and swipe. |
| `gestures.swipeUp` | `"cycleWindows"` | Action triggered by the plain swipe. |
| `closeTabMenuTitle` | `"Close Tab"` | Menu label used by the built-in close action. Set this for a localized menu. |
| `helperPath` | `trackpad` inside the Spoon | Path to an executable built from this version's source. |
| `consumeClick` | `true` | Suppress the three-finger click and drag while the click gesture is enabled. Set to `false` to pass them through to the app. |
| `consumeScroll` | `true` | Suppress scrolling during the three-finger click-and-swipe stroke. |
| `swipeSeconds` | `0.65` | Time to cross the movement threshold after three contacts land. |
| `clickSwipeSeconds` | `0.65` | Time to cross the movement threshold after a physical click. |
| `minimumDistance` | `0.12` | Minimum upward displacement per finger as a fraction of trackpad height. |
| `verticalRatio` | `1.5` | Minimum ratio of vertical to horizontal displacement per finger. |
| `clickFreshness` | `0.10` | Maximum age in seconds of the contact frame at the click. |

The helper uses macOS's private MultitouchSupport framework. If the Hammerspoon
console reports that it could not create the click event tap, check Accessibility
and Input Monitoring in System Settings.
