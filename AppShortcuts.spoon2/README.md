# AppShortcuts

System-wide and app-specific keyboard shortcuts for Hammerspoon 2.

## Arrow keys

Press **⌥H** or **⌥L** to move one word backward or forward
(**⌥←** or **⌥→**). Press **⌥J** or **⌥K** for **↓** or **↑**.
Holding a shortcut repeats it. In SSH and tmux, word movement depends on
how your terminal and remote application handle Option + Left/Right.

## Terminal

Press **⌘⇧H** or **⌘⇧L** in Terminal to move the selected tab one position
left or right. At either end of the tab bar, the shortcut leaves the tab in place.
Other apps receive the keys as usual.

## Setup

Build the arrow remapper on your Mac from the repository root:

```sh
make -C AppShortcuts.spoon2
```

Add this to your Hammerspoon 2 `init.js` and reload the config:

```js
hs.spoons.use("AppShortcuts", {
    path: "/absolute/path/to/AppShortcuts.spoon2",
    start: true
}).catch(error => console.error(error.message))
```

Grant Hammerspoon Accessibility and Input Monitoring access in System Settings
if macOS prompts for them. The Spoon uses Terminal's accessibility tab frames
and sends a short mouse drag to Terminal. Open a window with several tabs and
a visible tab bar to try it. If the keys do nothing, check the Hammerspoon
console for event tap errors or whether Terminal has Secure Keyboard Entry enabled.
If the physical arrows work in your SSH/tmux pane, try the Option shortcuts
in the same pane after building the helper and reloading Hammerspoon.
