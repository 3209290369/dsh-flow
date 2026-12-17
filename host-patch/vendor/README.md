# Vendored `@electron/asar`

This directory contains a minimal runtime subset of `@electron/asar` 4.3.4 and its production dependencies, bundled so the host patch can work even when the optional `@electron/asar` dependency was not installed in the plugin directory.

- `@electron/asar` 4.3.4 — MIT — https://github.com/electron/asar
- `glob` 14.0.9 — ISC
- `minimatch` 11.0.13 — BlueOak-1.0.0
- `@isaacs/nonrecursive-glob-match` 1.1.0 — BlueOak-1.0.0
- `brace-expansion` 5.1.4 — MIT
- `balanced-match` 4.0.4 — MIT
- `path-scurry` 3.0.3 — BlueOak-1.0.0
- `lru-cache` 11.6.0 — BlueOak-1.0.0
- `minipass` 7.1.3 — ISC

Only runtime JavaScript files, `package.json`, and license files are included. The resolver in `reapply-host-patch.mjs` prefers an explicitly configured module, a normally installed dependency, this bundled copy, then DSH/global/npm npx cache locations.