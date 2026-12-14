<!-- release-notes-for: 0.2.281 -->

## What's new

- Replaced third-party Sentry SDKs and unused `@openai/agents`, `exceljs`, and dead UI packages with a zero-dependency, opt-in first-party HTTP error and crash reporting client.
- Moved build-time Tailwind/Vite native compilers out of runtime `app.asar.unpacked` binaries, removed unreferenced static media and Next.js runtime documentation, and stripped redundant bundled `node_modules` from `app.asar` to shrink the installed desktop app even further.
