# TrackpadGestures

| Gesture | Default action |
| --- | --- |
| Command + two-finger swipe up | Send ⌘↓ to jump to the bottom in apps that support it. |
| Command + two-finger swipe down | Send ⌘↑ to jump to the top in apps that support it. |
| Three-finger swipe right | Show the previous tab. |
| Three-finger swipe left | Show the next tab. |
| Three-finger swipe up | Cycle through the frontmost app's visible, standard, non-minimized windows. The cycle follows window ID order and wraps at the end. |
| Three-finger click and swipe up | Invoke the frontmost app's enabled **Close Tab** menu item. You can release the click before swiping while keeping all three fingers on the trackpad. |

With the default tab bindings, pause for about 150 ms after a horizontal swipe,
then swipe left or right again with the same three fingers still touching. Lift your fingers
between window-cycling swipes. macOS can also handle a plain three-finger swipe. If Mission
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
Build the helper above when migrating. The Spoon restarts its helper automatically
after system wake by default. It stops the helper on reload or quit. You can also call
`hs.spoons.TrackpadGestures.stop()` manually.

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
            swipeRight: "previousTab",
            swipeLeft: "nextTab",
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
| `gestures.swipeRight` | `"previousTab"` | Action triggered by the right swipe. |
| `gestures.swipeLeft` | `"nextTab"` | Action triggered by the left swipe. |
| `previousTabMenuTitles`, `nextTabMenuTitles` | Common English tab menu titles | Menu labels tried in order. Override these lists for other apps or languages, or supply a custom action for apps without a tab menu command. |
| `closeTabMenuTitle` | `"Close Tab"` | Menu label used by the built-in close action. Set this for a localized menu. |
| `helperPath` | `trackpad` inside the Spoon | Path to an executable built from this version's source. |
| `consumeClick` | `true` | Suppress the three-finger click and drag while the click gesture is enabled. Set to `false` to pass them through to the app. |
| `restartOnWake` | `true` | Restart the gesture helper one second after system wake. Set to `false` to disable. |
| `commandScroll` | `true` | Enable Command + two-finger swipes. |
| `middleClick` | `false` | Turn a three-finger tap or physical click into a middle click. |
| `consumeScroll` | `true` | Suppress scrolling during any enabled three-finger gesture, including the remaining phase and momentum events of a suppressed horizontal scroll. |
| `swipeSeconds` | `0.65` | Time to cross the movement threshold after a swipe begins. |
| `clickSwipeSeconds` | `0.65` | Time to cross the movement threshold after a physical click. |
| `minimumDistance` | `0.1` | Minimum displacement per finger as a fraction of trackpad width or height. |
| `verticalRatio` | `1.5` | Minimum ratio of movement along the swipe axis to sideways drift per finger. The name is retained for existing configs. |
| `clickFreshness` | `0.10` | Maximum age in seconds of the contact frame at the click. |

The helper uses macOS's private MultitouchSupport framework. If the Hammerspoon
console reports that it could not create the click event tap, check Accessibility
and Input Monitoring in System Settings.

### Safari tab switching

Safari uses **Window → Show Previous Tab** and **Window → Show Next Tab**
directly. The configurable menu title lists apply to other apps.

### Three-finger middle click

Add `middleClick: true` to the Spoon's `config` and reload Hammerspoon.
Tap with three fingers, or physically click and lift all three fingers, to send
a native middle click at the pointer. The app decides what a middle click does.

| Action | How to use it |
| --- | --- |
| Close a tab | Middle-click the tab in the tab bar of an app that supports it. |
| Open a link in a background tab | Middle-click the link in a browser that supports it. |
| Paste selected text in macOS Terminal | Select the text, then middle-click in Terminal to paste it at the prompt. |

A tap must finish within 300 ms with little finger movement. A physical click
waits until the button is released and all three fingers lift, so you can still
swipe up to close a tab after releasing the button. If you have enabled the
click-swipe binding and set `consumeClick: false`, only the tap produces a middle
click and physical clicks continue to pass through.

The middle-button event posting code was adapted from
[MiddleClick's TouchHandler.swift](https://github.com/artginzburg/MiddleClick/blob/main/MiddleClick/TouchHandler.swift)
by artginzburg and contributors, licensed under
[GPL-3.0](LICENSE.MiddleClick).
