# Hammerspoon 2 Spoons

Each Spoon lives in a top-level `<Name>.spoon2` directory.

```text
Example.spoon2/
├── init.js       # Runtime entry point that exports the Spoon
├── init.d.ts     # TypeScript declaration for the exported API
└── spoon.json    # Spoon metadata
```

To add a Spoon, copy `Example.spoon2` to a new directory ending in
`.spoon2`. Set the manifest's `name` to the directory name without the
extension. Add the Spoon's behavior in `init.js` and update `init.d.ts`
when its public API changes.
