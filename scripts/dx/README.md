# Changed-code checks

CI runs Oxlint on changed JavaScript and TypeScript files in `electron/`,
`preload/`, and `src/`. It also compares added lines to the PR base (or
merge queue base) for the following rules:

- Keep Electron main, preload, and renderer implementation dependencies
  in their own layers. Type-only imports and test fixtures are exempt
  from the import boundary. Shared types and neutral modules can be used
  across layers.
- Use `src/ipc.ts` from the renderer. Do not import host path or filesystem
  helpers into renderer code or use the Electron preload bridge directly.
- Keep raw React `useEffect` in `src/hooks/use…` or `src/hooks/use-…` modules.
  Do not add `as any`, `@ts-ignore`, or `eslint-disable` suppressions.

The boundary check handles literal module specifiers and direct bridge
access; it is a source convention check, not an Electron security boundary.
Existing lines are not rewritten to satisfy the ratchets.

Run from the repository root after committing your proposed changes:

```sh
npm ci --ignore-scripts --prefix scripts/dx
npm --prefix scripts/dx test
node scripts/dx/check.mjs "$(git rev-parse origin/main)"
```
