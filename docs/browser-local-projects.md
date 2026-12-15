# Browser-local projects

Build both entries with `pnpm exec vite build --config browser-project/vite.config.ts` and serve `dist-browser-project/` over HTTPS. During development, `pnpm exec vite --config browser-project/vite.config.ts` serves the same paths on loopback. Neither entry runs Electron, Node or a native app-server in the tab.

## Simple Mode — `/browser-project/simple/`

This page mounts `AppSimpleBrowserProject`, the stock onboarding overlay and `SimpleShell`. It binds one origin-local project (`simple_web`) and thread (`simple_main`) to `BrowserLocalProjectBackend`. The drawer can inspect project files. This chat registers no tools and does not grant the model access to those files.

1. Serve the page with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (included in Vite dev and preview). Use a secure, isolated context with OPFS, IndexedDB, local storage, Web Locks and WebAssembly. Serve the generated WASM with `application/wasm`.
2. Complete onboarding and select the local model. By default, the browser needs the exact pinned Qwen3 1.7B GGUF already in that origin’s wllama cache. The catalog verifies its size and SHA-256. A missing or invalid file does **not** trigger an external download or a cloud model fallback.
3. For a fresh origin, a host with rights to provide the model can build with `--mode authenticated-models` and supply `GET /api/browser-model/<encoded model ID>/<encoded asset key>`. Each parameter is encoded separately with `encodeURIComponent`. The host must authenticate and authorize the exact registered asset on every GET and return the original bytes without a redirect. The static build supplies neither this service nor any weights, credentials or sign-in. The verified cache takes precedence.
4. Type a prompt in the Simple composer. The shared chat streams through the browser Pi session and consumes app-server notifications. Reopening the same project hydrates the transcript through `thread/read` without resending the prompt. Clearing origin storage can remove both history and weights.

`pnpm exec vitest run --config vitest.config.ts tests/browser-project-simple.ui.test.tsx` exercises onboarding, a first turn and restoration using jsdom, simulated browser storage and synthetic model output. It does not establish real model execution, browser compatibility or throughput.

## File editor proof — `/browser-project/`

Project files live in origin-private file system storage under `interpreter-projects/<project-id>` and are subject to quota/eviction. The sample UI can export a bounded JSON backup. The broker validates relative paths and revision conflicts; `applyApprovedEdit` requires explicit approval. The sample suggestion is **deterministic**, not an inference call. `BrowserWorkerHost` runs only a same-origin, versioned worker asset, caps pending calls, and times out requests; project text never becomes worker source. The sample worker demonstrates local state/sequence, not a scientific model. The live preview is an opaque-origin sandboxed frame with no file bridge and a restrictive network CSP. Preview refresh after a save is not Vite hot-module replacement.

This proof does **not** support Node package installation, an arbitrary shell, browser OAuth, a model-backed agent, imported untrusted JavaScript as a tool, scientifically valid simulation, cross-tab atomic writes, or mobile compatibility. Native OIX/Electron/Node do not run unchanged in this tab. No credentials are copied from the installed app. A production visitor-model connector requires documented browser-origin registration, consent, token custody, CORS and entitlement evidence; it must not silently use an operator relay or API billing. Production runtime packages and browser compatibility require independent license and platform testing.

Project-specific simulations and presentation assets belong outside Workstation. A project can provide a pinned same-origin worker implementing an explicit stateful contract, then bind its own UI to these generic file/approval/worker interfaces. Do not put private project code, content, benchmarks or correspondence into this repository.

Verification: `pnpm exec vitest run --config vitest.config.ts src/browser-project/project.vitest.test.ts` and an actual Chromium browser against the static build: edit → approve → iframe refresh → reload persists → local worker sequence increments. Inspect network activity before claiming no operator compute or source upload. The browser requires a secure context for OPFS; loopback development is a secure context exception.
