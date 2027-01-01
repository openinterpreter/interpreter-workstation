# Interpreter Workstation

Workstation is the desktop client for the pinned Open Interpreter (OIX)
app server. The engine owns model discovery, harness selection and execution.
See [the app-server contract](docs/oix-app-server-contract.md).

## Where things live

- `src/` is the shared desktop and browser renderer. Use `src/ipc.ts` for
  both hosts. [IPC](docs/agent-ipc.md) covers the preload and server bridges.
- `electron/` owns native windows and IPC. `server/` runs tools and checks
  permissions. Resolve paths in the workspace and enforce the calling
  agent's access on every tool path. See [paths](docs/agent-paths.md) and
  [tools](docs/agent-tools.md).
- `apps/interpreter-extension` and `submodules/interpreter-cua` are pinned
  submodules. The website ships separately.

## Computer API

Expose capabilities through `computer`. With no arguments it lists them.
`computer <capability>` prints the guide. Actions take plain flags.
Each skill in `resources/codex-skills/` owns its guide in `SKILL.md` and
its permission and platform details in `capability.json`. Keep host tools
out of the engine's prompts. See [capabilities](docs/capabilities.md).

## Build and test

Use Node from `.nvmrc`, pnpm 9, Bun and stable Rust. Initialize the pinned
submodules, then run `pnpm install`. The [source build](README.md#build-from-source)
lists the platform downloads. Use `pnpm dev` for development. For a local
build, run `pnpm run build` then `pnpm start`.

Run the test for the changed behavior once. Examples from the root:

- Server logic: `bun test ./server/approvalManager.test.ts`.
- Renderer: `pnpm run test:vitest src/ipc.unavailable.vitest.test.ts`.
- Electron startup: `pnpm run test:e2e:smoke`. This builds the app.
- Shared types or IPC contracts: `pnpm typecheck`.

[Testing](docs/agent-testing.md) covers the other suites, including voice.
`pnpm test` runs the unit, Vitest and Electron CI suites together.

## Shipping

The default `product.json` works without a hosted account.
[Distribution overlays](docs/distributions.md) set branding and endpoints
for the same app. They must not gate local features.

[Desktop release preparation](.github/desktop-release/README.md) builds
unsigned candidates only. [Official releases](docs/releases.md) use the
reviewed main commit, pinned runtime and submodules, and separate signing
and publication steps.
