# MODE-1: The `mode` setting and per-mode state file

```yaml
slice: s4-mode
repository: sequeless-factory
door: two-way
exposure: preview
rollback: "Revert the PR."
checks:
  - id: MODE-1-A1
    says: "Settings accept mode `gcp` (the default) or `local`, reject any other value, and each mode maps to its own SQLite file path under the state directory."
    kind: test
    targets: [factory/test/core/mode.test.ts, factory/test/core/settings.test.ts]
```

## Why

S4 local mode runs the factory on one computer, without GCP, Tailscale or a
webhook. The settings file selects the mode: `gcp` (the default) or `local`.
Each mode keeps its own SQLite file, so a local run never reads or writes the
GCP instance's state. This item adds only the setting and the path rule. The
wiring that reads the mode (no receiver, no hourly comparison, loopback page)
is ORCH-4.

## What

- `Settings` gains one required, non-owner field `mode: FactoryMode`, where
  `FactoryMode` is `"gcp" | "local"`. The schema accepts exactly those two
  strings and rejects any other value (wrong case, empty string, non-string)
  with a `SettingsError` naming `mode`.
- The committed defaults in `factory/config/settings.json` carry `"mode": "gcp"`.
  A local run sets `"mode": "local"` in `settings.local.json` (never committed),
  like every other owner value.
- `dbFileForMode(stateDir, mode)` returns the SQLite file for the mode:
  `stateDir/gcp/factory.db` for `gcp`, and `stateDir/local/factory.db` for
  `local`. The two paths are always different, for the same `stateDir`.

## Limits

- Pure: the helper does no I/O and mutates nothing. It is one `join`, so a
  trailing slash on `stateDir` changes nothing.
- This item wires nothing. `main.ts` still opens `stateDir/factory.db`; ORCH-4
  switches it to `dbFileForMode`. Until then, a `local` setting changes no
  behaviour except the value that `loadSettings` returns.
- No new owner value is required. `mode` is a default, not a secret.

## Rollback

Revert the PR. No other item is merged before it.

## Formal spec

S4 has no OpenJML or TLA+ file. These invariants are checked by the unit tests.

### Files

`src/core/settings.ts`. Imports in tests use no file extension.

```ts
export type FactoryMode = "gcp" | "local";

export type Settings = {
  // ...existing fields...
  mode: FactoryMode;
};

/** The SQLite file for one mode, inside `stateDir`. Pure: no I/O. */
export function dbFileForMode(stateDir: string, mode: FactoryMode): string;
```

Invariants:

1. `resolveSettings` accepts `"gcp"` and `"local"` for `mode`, returns the value
   on the frozen result, and the committed `settings.json` carries `"mode": "gcp"`.
2. Any other `mode` value (`"GCP"`, `"local "`, `""`, `1`, `null`) throws
   `SettingsError` whose issues name `mode`.
3. `dbFileForMode(dir, "gcp")` is `join(dir, "gcp", "factory.db")` and
   `dbFileForMode(dir, "local")` is `join(dir, "local", "factory.db")`. The two
   results differ, and a trailing slash on `dir` gives the same result as without.
4. Every other settings rule is unchanged: owner values are still required only
   when live, unknown keys still throw, and inputs are never mutated.
