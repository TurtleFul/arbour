# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.8.1] — 2026-12-07

### Changed
- Updated Docker base image to `oven/bun:1.4.5-debian` (#26).
- Updated GitHub Actions in CI workflow (`actions/cache` v6, `actions/upload-artifact` v7, `actions/download-artifact` v8) (#27).

## [0.8.0] — 2026-12-07

### Added
- **Opt-In REST API (`/api/v1`) & MCP Server (`/mcp`) for AI Agents**:
  - Disabled by default in **Settings → API & MCP**; returns `404` across all API, MCP, and OAuth endpoints until explicitly enabled.
  - **OAuth 2.1 Authentication** (RFC 9728 / RFC 8414 / RFC 7591 / RFC 7009) with PKCE `S256`, dynamic client registration, rotating refresh tokens with replay revocation, a browser consent screen (`/oauth/consent`) supporting Arbour login + 2FA, and revocable client grants in Settings.
  - **Fine-Grained Permission Scopes** (`hosts:read`, `stacks:read`, `stacks:env:read`, `stacks:operate`, `stacks:write`, `stacks:delete`) enforced at both a global server ceiling and per-grant level, with `.env` contents redacted unless `stacks:env:read` is explicitly held.
  - **Multi-Host Support (`HostConnectionPool`)**: REST and MCP calls can inspect and manage stacks across both the local instance and connected remote Arbour hosts.
  - **Thin Streamable HTTP MCP Adapter** delegating directly to `/api/v1`, dynamically filtering exposed tools by the token's granted scopes, and logging all agent-initiated lifecycle events with `trigger: "mcp"` (or `"api"`).
  - Served OpenAPI 3.1 specification at `/api/v1/openapi.json` and added a repeatable E2E smoke test script (`extra/test-mcp-e2e.ts`).
- **3-Layer Multi-Theme Contrast & UI Test Suite**:
  - **Layer 1 (`theme-contrast.test.ts`)**: 97 automated WCAG 2.1 AA (≥ 4.5:1) token contrast and contract checks across all 6 themes.
  - **Layer 2 (`theme-guardrails.test.ts`)**: static checks preventing raw Bootstrap contrast overrides, hardcoded hex colors in component styles, and unpaired `--arbour-bg-header*` backgrounds.
  - **Layer 3 (`bun run test:ui`)**: standalone Playwright + `@axe-core/playwright` audit verifying WCAG AA contrast, checkbox geometry, and horizontal overflow across all 6 themes × 9 routes (54 rendered views).

### Changed
- **Renamed user-facing "Agent" terminology to "Host"** ("Add Host", "Hosts", etc.) to avoid confusion with AI agents while preserving internal `instanceManager` naming, SQLite `agent` table, and Socket.IO wire compatibility with older Arbour instances.
- **Modernized Dropdown Menus**: removed the misaligned top arrow caret, anchored `.dropdown-menu` cleanly below its trigger (`top: 100%`), left-aligned button items, added inset rounded item highlights with a high-contrast danger hover state, and added a subtle entrance transition.

### Fixed
- **Theme Contrast & Accessibility across all 6 themes**:
  - Improved **Dockge Classic** surface separation and muted text contrast (`#8b949e` on `#161b22`), and brought **Arbour**, **Retro**, **Unicorn**, and **Almost One Dark** tokens up to WCAG 2.1 AA across all foreground/background pairs.
  - Added `--arbour-text-on-success` and `--arbour-text-on-info` tokens and wired `.bg-success`, `.bg-info`, and `.bg-dark` in `global.scss`.
  - Fixed unreadable selected/hovered stack items (`StackListItem`), inactive container badges (`Container`), and ghost button hover states (`ContainerLogPage`, `ContainerTerminalPage`, `ProgressTerminal`) on light-body/dark-header themes (**Retro** & **Unicorn**).
  - Replaced `opacity: 0.4` on unmanaged/inactive stack items with `--arbour-text-muted` + dashed border so badges and stack names stay legible.
  - Fixed flexbox checkbox squishing in Settings → API & MCP and the OAuth consent page.

## [0.7.0] — 2026-12-07

### Changed
- **Bottom Slide-Up Activity Drawer**: replaced the permanent inline `ProgressTerminal` accordion on stack and agent maintenance pages with a fixed bottom slide-up drawer that stays hidden when idle and slides up during operations (`Deploy`, `Start`, `Stop`, `Restart`, `Update`, `Down`, `Prune`, `Delete`, etc.).
  - Displays a live status icon (spinner while running, checkmark on success, alert on error) and the active action label.
  - Supports minimizing to a floating corner pill, dismissing via `×`, pausing auto-hide on hover, and staying open (auto-expanding if minimized) when an operation fails so error output is never missed.

### Fixed
- **Progress terminal output reliability:**
  - Kept the activity drawer's `Terminal` mounted and bound across runs (resetting xterm cleanly between actions) and buffered live `terminalWrite` chunks while `terminalJoin` is in flight so fast commands never lose initial or final output.
  - Rebound `Terminal` cleanly when `name` or `endpoint` props change (e.g. when deploying a newly named stack) and persisted the executed command line in the backend terminal buffer for late joiners.
  - Added an explicit completion/failure status line (`✔ Done` / `✖ Exited with code N`) on one-shot `Terminal.exec` commands while keeping full colored TTY progress output.

## [0.6.0] — 2026-12-06

### Security
- **Path traversal protection** in stack operations (`Stack.getStack`, `save`, `delete`, and `importStack`): stack names are now validated against `/^[a-z0-9_-]+$/` and verified to stay within `stacksDir` before any filesystem access.
- **Isolated `jwtSecret` storage**: moved `jwtSecret` to an internal setting type (auto-migrated on startup for existing databases) and blocked it from `getSettings`/`setSettings` so it is never exposed to clients or corrupted on save.
- **Docker CLI hardening**: allowlisted maintenance `artefact` subcommands (`container`, `image`, `network`, `volume`) and rejected CLI flag injection (`-...`) in container, service, network, and image arguments.
- **Frontend XSS & URL hardening**: escaped `importSourceDir` in the import warning dialog, validated `x-arbour.urls` and changelog links to `http:`/`https:` with `rel="noopener noreferrer"`, and sanitized Markdown rendering in Release Notes.
- Added rate limiting to `loginByToken` and wrapped first-run `setup` in a DB transaction.

### Fixed
- **Backend reliability & validation:**
  - `Stack.validate()` now checks `docker compose config --dry-run` exit codes instead of silently passing invalid compose files; `ImageRepository.update()` checks `skopeo` exit codes instead of clearing digests.
  - Replaced broken `notp` reference in 2FA login with a built-in RFC 6238 TOTP verifier and fixed `if / else if` control flow.
  - Fixed `Terminal.exec` string rejections hanging clients (`callbackError` now always invokes callbacks), `Terminal.close()` timer leaks, and `NaN` exit codes on spawn failure.
  - Fixed `AgentManager` reconnect race (`agentLoggedInList` reset on disconnect/remove) and `test()` missing `return` + connection timeout.
  - Fixed `Stack.getStackList(server, true)` cache pollution, `Stack.updateData()` empty-`ps` reset, unmanaged stack `ENOENT` `cwd` errors (`resolveComposeCwd`), and unawaited `sleep(500)` / `updateImageInfos()` calls.
  - Hardened periodic background jobs against unhandled errors and stopped all cron jobs/timers cleanly on graceful shutdown.
  - `StackAutoUpdateManager` now validates cron expressions before saving, uses `{ protect: true }`, and cleans up cron jobs when stacks are deleted.
  - Guarded `AgentMaintenance` against concurrent deletions / null `Containers` and added lowercase `kB` / `TB` byte parsing; rejected unsupported multi-file `importStack`.
- **Frontend reactivity, routing & UX:**
  - Fixed `StackFilter` reactivity in Svelte 5 so stack filtering and dashboard status pills update immediately.
  - Fixed GUI compose editors and "Ignore Update" so changes reliably serialize back to `compose.yaml`.
  - Fixed direct navigation/reload on `/setup` crashing before i18n and Socket.IO initialize.
  - Fixed auth enable/disable race conditions in Security settings and added `{#key}` remounting on dynamic `/terminal`, `/inspect`, `/log`, and `/agent` routes (fixing "Switch to bash/sh").
  - Replaced `crypto.randomUUID()` in toasts and added a clipboard fallback for `copyYAML` so plain HTTP LAN setups work without errors.
  - Fixed `CodeEditor` `$effect` dependency tracking, `bindTerminal` unmount race, `ContainerLogPage` scroll-lock leak + missing `compress` icon, stale `pruneAllAfterUpdate` dialog state, `<dialog>` `.open` guards, socket error handling, and add-agent modal validation/reset.
- **Theme contrast & accessibility:**
  - Fixed illegible "Console is not enabled" heading on dark themes (`--arbour-warning` instead of `--arbour-text-on-warning` on translucent background) and aligned remote console warning text.
  - Fixed `.btn-danger`, `.alert-danger`, `.badge-danger`, `.alert.bg-*`, `.btn-dark`, and toast notifications to use their matching `--arbour-text-on-*` theme tokens; added `--arbour-text-on-header-muted` to Unicorn theme.
- **Common & tooling:**
  - Fixed cross-stack container log collisions (`getContainerLogName` now includes `stackName` and `index`).
  - Fixed `ComposeDocument` comment preservation on edits, falsy label values (`false`/`0`), `envsubstData` sync on mutation, long-syntax sequence substitution, and registry-port / `@sha256:` image parsing.
  - Fixed `parseDockerPort` (IPv6, container ranges, UDP 443, ephemeral ports), `getCryptoRandomInt` 32-bit overflow, `getNested` prototype safety, `compareVersions` prereleases, and multi-listener `AgentSocket`.
  - Fixed `extra/healthcheck.ts` for HTTPS deployments and env edge cases, hardened `extra/reset-password.ts` (piped stdin, empty password rejection, bracketed paste, exit codes), and added `SIGKILL` escalation to `extra/dev.ts`.

### Changed
- Modernized Svelte 5 code per official Svelte 5.60 standards: converted 5 `$derived(() => ...)` functions to `$derived.by(...)`, replaced `<dialog>` boilerplate with a shared `{@attach modal(...)}` attachment, and migrated `class:` directives to `class={[...]}`.
- Added 38 new regression tests (348 total tests passing across 19 test files).

## [0.5.13] — 2026-12-06

### Fixed
- Mobile `/stacks` route returning 404 in Docker builds: unanchored `stacks` in `.gitignore`, `.dockerignore`, and `.dagger/src/index.ts` silently excluded `frontend/src/routes/stacks/+page.svelte` from Git and CI builds. Anchored `/data`, `/stacks`, and `/tmp` and tracked the `/stacks` route.
- Restored the `CI` job name in `.github/workflows/ci.yml` to match `main` branch protection rules.

### Changed
- Tidied `.dockerignore` (excluded `.svelte-kit`, `.dagger`, `.githooks`, `eslint.config.js`, `tsconfig.tsbuildinfo`, `*.tar`) and removed stale Vue/ESLint ignore entries.

## [0.5.12] — 2026-12-06

### Changed
- Migrated frontend to SvelteKit 3 (`@sveltejs/kit` 3.5.0, `@sveltejs/adapter-static` 4.0.1): moved SvelteKit config into `frontend/vite.config.ts` (removing `svelte.config.js`), migrated `$lib/` imports to `#lib/` subpath imports, and migrated `$app/stores` to `$app/state`.
- Updated dependencies across the stack (`bun-pty` 0.6, `croner` 11, `dotenv` 18, `http-graceful-shutdown` 4, `type-fest` 6, `svelte` 5.60, `vite` 8.4, `eslint` 10.16, and others) and bumped Docker/Dagger base images to `oven/bun:1.4.4-debian`.
- Streamlined GitHub Actions CI: switched to `oven-sh/setup-bun` with dependency caching, added `build:frontend` and backend `tsc --noEmit` to PR checks, replaced QEMU `arm64` emulation with native `amd64`/`arm64` matrix builds and manifest merging, stripped unused `node-gyp`/C++ toolchains from Docker and Dagger builds, and migrated Dependabot to native `bun` ecosystem support.

### Fixed
- `bun run reset-password` now masks password input with `*` in interactive terminals instead of echoing clear text, and handles backspace/Ctrl+C properly.
- Fixed nullable field handling in `backend/agent-maintenance.ts` network inspection (`tsc --noEmit`).

## [0.5.6] — 2026-06-24

### Fixed
- Failed stack creation no longer leaves a broken stack behind. A new stack that fails validation, or fails to come up at deploy time (e.g. a host port is already in use), is now rolled back — its folder, files, and any partially-started containers are removed. Existing stacks are never deleted when a re-deploy fails.

### Changed
- Tidied the multi-host stack list: the host header bar and stack cards now align to a single clean column (removed the offset left rail and edge-to-edge header).

### Added
- Tests covering stack creation and deploy failure/rollback paths (`deployStackWithRollback`, atomic `save()` rollback).

## [0.5.5] — 2026-06-24

### Changed
- Major code-quality pass guided by a TypeScript style guide: enabled ESLint `consistent-type-imports`, `ban-ts-comment`, and `no-explicit-any` (warn); replaced every `@ts-ignore` with a described `@ts-expect-error`; removed redundant `export default`s in favour of named exports; tightened `object`/`any` types; and converted `.then()` chains to `async`/`await`. Removed blanket ESLint ignores in favour of documented, scoped exceptions.

### Fixed
- Smaller styling fixes: the `manual` event-log badge now uses a muted accent colour (distinct from the automated triggers), improved terminal-panel contrast, the container resource-usage chevron no longer shifts when toggled, and sticky host headers no longer overlap stacks while scrolling.

## [0.5.4] — 2026-06-24

### Fixed
- Image-update arrow indicator lingered after an auto-update finished — stack state (including the "update available" flag) is now recomputed immediately after an update completes, with a regression test.

### Changed
- Dependabot now also covers the `.dagger` CI module, uses Conventional Commit prefixes, and ignores xterm prerelease churn. A new workflow regenerates `bun.lock` on Dependabot PRs so CI no longer fails on frozen-lockfile mismatches.
- Dependency maintenance (TypeScript 6, `actions/checkout` v7, and others).

## [0.5.3] — 2026-06-24

### Added
- Expanded backend unit tests around image-update detection and stack status, with the decision logic extracted into pure, testable helpers; added `LimitQueue` tests.

## [0.5.2] — 2026-06-24

### Added
- Cron schedule input now tidies itself on blur — e.g. `03***` is reformatted to `0 3 * * *`.

### Changed
- Restyled the stack list: each stack renders as a distinct card, and the multi-host view groups stacks under host headers with per-host stack counts.

### Fixed
- Image-update arrow and other FontAwesome icons rendered at full viewport size (missing inline-SVG sizing); icons now size to the surrounding text.

## [0.5.1] — 2026-06-14

### Changed
- Theme and styling refinements following the Svelte rewrite.

### Fixed
- ESLint `no-useless-assignment` error in the combined-terminal logic that broke the original 0.5.1 release build.

### Added
- Pre-commit hook that runs `bun run lint` so lint errors are caught before they reach CI, plus a `bun run lint:fix` script.

## [0.5.0] — 2026-06-12

## Major Frontend Rewrite

### Changed
I like svelte. I don't mind vue. But I much prefer to work with Svelte. 
So I did use an LLM to help me rewrite the frontend to use Svelte.
This is to make it easier to add new features and maintain the codebase.
I have tested this pretty thuroughly myself, since I do use Arbour a lot, but please report any issues you find. 

### Fixed
- Stack List filter reactivity bug where toggling options didn't immediately update the UI.
- "Double-highlighting" glitch in CodeMirror 6 YAML editor where browser's native selection stacked with the editor's custom selection.
- Terminal clipping issue where top-left characters were cut off by rounded corners.
- Missing "Setup 2FA" button in Security settings page restored, and missing English translation keys for 2FA dialogs added.

### Removed
- Remaining Vue-specific exclusions and build tools from `tsconfig.json`, `eslint.config.js`, and developer documentation.

## [0.4.7] — 2026-06-05

### Added
- Enhanced testing coverage for pipeline execution and deployment workflows.

### Changed
- Dependency maintenance: Updated core packages to latest compatible versions.
- Pipeline optimizations for faster CI feedback loops.

## [0.4.6] — 2026-05-28

### Added
- Unit tests for backend image processing and stack management logic.

### Changed
- Improved log view scrolling performance and memory usage.

### Fixed
- Dependency vulnerability fixes and general maintenance updates.

## [0.4.5] — 2026-05-15

### Changed
- Refined theme color palettes (especially for Retro and Unicorn) to improve accessibility and contrast.

## [0.4.4] — 2026-05-10

### Added
- `CODEOWNERS` file to maintain repository structure and review workflows.

### Fixed
- Responsive wrapping issues for long service titles and action buttons on narrow viewports.

## [0.4.3] — 2026-05-02

### Added
- Copy-to-clipboard button on the YAML editor (visible in view mode only) — icon briefly swaps to a check mark on success.

### Fixed
- Frontend TypeScript errors eliminated — `frontend/tsconfig.json` and `vue-augmentation.d.ts` added so Volar and `vue-tsc` correctly type-check all Vue files.
- `$t`, `$root`, and common socket callback types now properly declared via Vue `ComponentCustomProperties` augmentation.
- Several minor property-name bugs and unused import warnings cleaned up.

## [0.4.2] — 2026-04-30

### Fixed
- Missing test dependency for backend unit tests.

## [0.4.1] — 2026-04-29

### Added
- Initial backend unit test suite covering core service logic.
- Documentation updates to the `README.md`.

### Removed
- Unused legacy dependencies and leftover Vue assets.

## [0.4.0] — 2026-04-28

### Added
- Targeted `stackUpdate` socket event — hot-path operations push a single stack diff instead of rebroadcasting the full list.
- Stack list broadcast skipped when state is unchanged (hash comparison).
- CodeMirror editor lazy-loaded via `defineAsyncComponent`, reducing the initial JS bundle by ~430 KB.
- Docker network list cached with a 60-second TTL.
- Agent reconnect replaced with an event-driven wait.

### Changed
- Stack polling interval relaxed from 10 s to 30 s.
- Settings batch writes consolidated into a single `SELECT` + transaction.
- `completeStackList` filter rebuild debounced to 500 ms.
- xterm pinned to specific beta versions to prevent silent breakage on `bun update`.

### Removed
- `drizzle-kit`, `@actions/github`, `@fortawesome/free-regular-svg-icons` (unused dependencies).
- `vue-tsc` moved from `dependencies` to `devDependencies`.

## [0.3.5] — 2026-04-27

### Added
- Theme-aware AppLogo SVG component — gradient colours follow the active theme via CSS custom properties.

### Changed
- Accent colours (info, danger, warning, maintenance) switched to pastels for better readability on dark backgrounds.
- Button variants (btn-danger, btn-warning, btn-info, btn-normal) now inherit theme accent colours.
- Improved btn-normal contrast so it is distinguishable from its background.

### Fixed
- Logo visibility in light themes (Retro, Unicorn) — darker gradient stops applied for those palettes.

## [0.3.4] — 2026-04-26

### Added
- Four built-in themes: Arbour (default), Dockge Classic, SunDown, Retro, Unicorn.
- Appearance tab in Settings to select and persist the active theme.

### Changed
- General styling cleanup and consistency pass.

## [0.3.3] — 2026-04-25

### Added
- Network inspect modal — click any network badge to view its full Docker inspect output.
- Networks shown as interactive badges alongside volumes and images.
- Additional service lifecycle events captured in the event log.

## [0.3.2] — 2026-04-25

### Added
- Per-service update, recreate, and restart operations.
- Service event history panel — lifecycle events recorded and persisted per container.

### Changed
- Dagger CI pipeline updated; added `verify` script (fmt + typecheck + test in one command).

## [0.3.1] — 2026-04-19

### Fixed
- Auto-update setting now applies immediately when the update-available trigger fires.

## [0.3.0] — 2026-04-19

### Added
- Stack auto-update support — enable per-stack with immediate or scheduled trigger modes.
- Stack importing — adopt existing compose files into Arbour management without moving them.

## [0.2.0] — 2026-04-18

First public release of the Arbour fork. Renamed from Dockge and refocused on long-term maintenance of the homelab compose-manager use case.

### Added
- Docker image published to `ghcr.io/turtleful/arbour` via GitHub Actions on tag push.
- `NOTICE` file preserving Dockge's original MIT attribution.
- `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`.
- Issue and pull request templates.
- Dependabot config for npm, docker, and github-actions.

### Changed
- Relicensed from Apache-2.0 to AGPL-3.0-or-later (Dockge upstream remains MIT; see `NOTICE`).
- Rebranded from Dockge to Arbour throughout: class names (`ArbourServer`, `ArbourSocket`), env vars (`ARBOUR_*`), compose labels (`arbour.*`), CSS variables (`--arbour-*`).
- Runtime switched from Node.js + npm to Bun.
- Database layer switched to `bun:sqlite` + Drizzle ORM.
- CI pipeline rewritten as a Dagger TypeScript module.
- Default Docker image tags: `:latest`, `:X.Y.Z`, `:X.Y`, `:X` on release; `:next` on every push to `main`.

### Removed
- `linux/arm/v7` Docker build (dropped with the Bun migration).
- Broken release scripts (`release-final`, `release-beta`, `mark-as-nightly`) that referenced missing files.
- Obsolete `.vscode/tasks.json` entries (npm-based, pre-Bun).

[0.5.6]: https://github.com/turtleful/arbour/compare/v0.5.5...HEAD
[0.5.5]: https://github.com/turtleful/arbour/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/turtleful/arbour/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/turtleful/arbour/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/turtleful/arbour/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/turtleful/arbour/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/turtleful/arbour/compare/v0.4.7...v0.5.0
[0.4.7]: https://github.com/turtleful/arbour/compare/v0.4.6...v0.4.7
[0.4.6]: https://github.com/turtleful/arbour/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/turtleful/arbour/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/turtleful/arbour/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/turtleful/arbour/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/turtleful/arbour/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/turtleful/arbour/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/turtleful/arbour/compare/v0.3.5...v0.4.0
[0.3.5]: https://github.com/turtleful/arbour/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/turtleful/arbour/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/turtleful/arbour/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/turtleful/arbour/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/turtleful/arbour/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/turtleful/arbour/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/turtleful/arbour/releases/tag/v0.2.0
