# CI boundary

Nini owns S1-12. `ci.yml` runs on pull requests, pushes to `main`, and manual
dispatch. It installs the locked dependency graph with the pinned toolchain
(Node.js from `.node-version`, pnpm from `package.json` `packageManager`) and
runs `pnpm check`: strict type checks, lint, offline protocol/domain tests
(including negative cases), and the build.

The workflow uses no secrets, model credentials, payment keys, wallets, RPC, or
live services, and has read-only repository permissions. Third-party actions
are pinned to full commit SHAs; update the SHA and its version comment together.

Not yet in CI: PostgreSQL integration (S2-12), browser tests (S5-11), and opt-in
live smoke tests (S7-06). `pnpm audit` is not a CI gate because new registry
advisories can fail unrelated changes; run it locally before releases.
