# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.12.0] — 2026-12-31

Adds **notifications and alerting** with native **`ntfy`** and **Generic Webhook** support, live Docker container crash and healthcheck monitoring, hub-centralized multi-host alert forwarding, per-stack muting, and scoped REST API & MCP endpoints.

### Added

- **Notifications settings page (`Settings → Notifications`)**:
    - Added a master enable toggle, configurable per-container alert cooldown (in minutes, default `5`), and individual toggles for 9 alert categories: **container crashed / OOM killed**, **container unhealthy**, **container recovered**, **stack / container up & down**, **image update available**, **automated update succeeded**, **automated update failed**, **Arbour self-update**, and **remote host offline & online**.
    - Added native **`ntfy`** provider configuration (server URL supporting self-hosted HTTP/HTTPS servers, topic, None / Access Token Bearer / Basic authentication, automatic severity-based or fixed priority, emoji tags, optional Arbour click-back base URL, and **Send Test** button).
    - Added **Generic Webhook** provider configuration (URL, optional `Authorization` header, custom headers, optional HMAC-SHA256 signing via `X-Arbour-Signature-256`, structured JSON payload, and **Send Test** button).
    - Secrets (tokens, passwords, `Authorization` headers, and signing secrets) are redacted from logs and masked on read (`hasToken`, `hasPassword`, `hasAuthHeader`, `hasSigningSecret`), with preserve-unless-changed and explicit clear semantics.
- **Live Docker event monitoring (`backend/notifications/docker-event-monitor.ts`)**:
    - Monitors `docker events` for all Docker Compose stacks visible in Arbour (both Arbour-managed and unmanaged stacks) while ignoring standalone/ephemeral containers.
    - Detects unexpected non-zero exits, OOM kills (deduped against the trailing `die` event), `unhealthy` transitions, `healthy` recoveries, and external container starts/stops.
    - Automatically suppresses false crash and up/down alerts during intentional Arbour actions and skips manual UI clicks for update and lifecycle notifications.
- **Per-stack notification muting (`0005_stack_notifications.sql`, `ComposePage.svelte`)**:
    - Added a **Mute notifications for this stack** toggle on each stack page (for both managed and unmanaged stacks), automatically hidden when global notifications are disabled.
- **Hub-centralized multi-host alerting (`backend/host-connection-pool.ts`, `backend/notifications/notification-manager.ts`)**:
    - Remote Arbour hosts forward notification events to the hub over authenticated Socket.IO connections; the hub dispatches alerts tagged with the originating host name and monitors remote hosts for sustained offline/online transitions (with a 15-second offline grace period).
- **Notifications REST API & MCP tools (`backend/routers/api-router.ts`, `backend/routers/mcp-router.ts`)**:
    - Added `notifications:read` and `notifications:write` OAuth scopes.
    - Added `/api/v1/notifications/settings`, `/api/v1/notifications/test`, `/api/v1/hosts/:host/stacks/:name/notifications`, OpenAPI documentation, and corresponding MCP tools (`get_notification_settings`, `update_notification_settings`, `test_notification`, `get_stack_notification_settings`, `set_stack_notification_settings`).
- **Notification & realistic self-update tests**:
    - Added unit tests (`backend/__tests__/notifications.test.ts`), Socket.IO & multi-host integration tests (`backend/__tests__/notifications-integration.test.ts`), REST API/MCP scope & masking tests (`backend/__tests__/api-mcp.test.ts`), and Playwright E2E + 6-theme WCAG AA audit coverage (`e2e/notifications.pw.ts`, `e2e/theme-audit.pw.ts`).
    - Hardened self-update spawn tests to enforce real `cwd` checks and added real-Docker `launchSelfUpdate` coverage (`backend/__tests__/self-update-docker.test.ts`).

## [0.11.2] — 2026-12-22

### Fixed

- **Self-update pull inside container (`backend/self-update.ts`)**:
    - Fixed `ENOENT: no such file or directory, posix_spawn 'docker'` when triggering a self-update from inside the Arbour container by pulling the configured image directly via `docker pull <imageRef>` instead of passing the host's `workingDir` as `cwd` to `docker compose pull`.

## [0.11.1] — 2026-12-22

### Changed

- **Settings → About self-update UI (`frontend/src/lib/components/settings/SelfUpdate.svelte`)**:
    - Aligned the Arbour Auto-Update controls with the stack auto-update UI pattern using inline radio buttons (`Disabled` / `Immediate` / `Scheduled`), a `monospace` cron schedule input with `onblur` normalization, and matching card/button styling instead of a native `<select>` dropdown.

## [0.11.0] — 2026-12-22

Adds **safe Arbour self-updating** across the main instance and all connected hosts, with automatic image + SQLite database rollback if a new release fails health checks, and hides Arbour's own Compose stack from normal stack management.

### Added

- **Safe Arbour self-update with automatic rollback (`backend/self-update.ts`, `backend/index.ts`)**:
    - Added `--self-update-helper` mode to the `/app/arbour` binary so self-updates spawn a detached, self-removing (`--rm`) helper container from Arbour's own known-good image (zero external helper image downloads).
    - Pulls the new image while Arbour is healthy, pins the current image locally (`arbour-rollback:<project>-<service>`), snapshots SQLite via `VACUUM INTO` (`arbour.db.pre-update.bak`), and verifies the new container passes `/app/arbour --healthcheck` within a 90-second window (fast-failing on exit, crash-loop, or unhealthy status).
    - Automatically stops a broken update, restores the SQLite backup, re-tags the pinned previous image, recreates with `--pull never`, verifies rollback health, and suppresses auto-updates for the failed digest to prevent boot loops.
- **Multi-host self-update orchestration (`backend/self-update-manager.ts`)**:
    - Always updates the **main instance first**; once main restarts healthy, resumes rolling out updates sequentially to all online connected hosts.
    - If the main instance rolls back, the pending rollout to connected hosts is immediately aborted so agents are never exposed to a broken build.
- **Settings → About self-update controls (`frontend/src/lib/components/settings/SelfUpdate.svelte`)**:
    - Added an **Arbour Auto-Update** toggle (On / Off) with **Immediate** and **Scheduled** (5-field cron) modes, an **Update Now** button, per-host version/status list, and rollback alert banner.
- **Comprehensive self-update test suite**:
    - Added unit tests (`backend/__tests__/self-update.test.ts`, `backend/__tests__/self-update-manager.test.ts`), real-Docker upgrade/crash-rollback/unhealthy-rollback tests (`backend/__tests__/self-update-docker.test.ts`), Socket.IO integration tests, and Playwright E2E persistence tests (532 unit/integration tests + 7 Playwright E2E specs).

### Changed

- **Arbour hidden from the stack list (`backend/stack.ts`)**:
    - Each Arbour instance (main and remote agents) detects its own Docker Compose project at startup, filters itself out of `Stack.getStackList()`, and blocks direct stack-level mutations on itself so users cannot accidentally stop or delete Arbour from inside Arbour.

## [0.10.1] — 2026-12-22

### Fixed

- **Unified & locked stack/service update cycle (`backend/stack.ts`)**:
    - Unified `update`, `updateHeadless`, `updateService`, `updateServiceHeadless`, and `autoUpdateService` onto shared locked pipelines (`Stack.withStackLock`) and wrapped all remaining mutating stack/service lifecycle methods so concurrent manual and automatic updates cannot collide with Docker Compose container name conflicts.
    - Raised `autoUpdateService` `pull` (`300s`) and `up` (`180s`) timeouts to match headless updates instead of inheriting the 60-second default timeout.
    - Logged `success: false` service events when manual UI or API/MCP stack/service actions fail.

## [0.10.0] — 2026-12-19

A platform modernization release upgrading Arbour to **Bun 1.5**, shipping an ahead-of-time compiled standalone backend binary in Docker (`-44%` runtime RAM), migrating formatting, linting, and backend type-checking to Bun's native toolchain, and replacing 8 third-party packages with built-in Bun APIs.

### Added

- **AOT standalone backend binary (`bun compile`)**:
    - Added `build:backend` (`bun compile ./backend/index.ts --outfile ./arbour`) and switched `docker/Dockerfile` to a multi-stage build that compiles the backend on `oven/bun:1.5.0-debian` and ships only `/app/arbour` + `frontend-dist/` on `debian:trixie-slim` (no `bun` runtime, `node_modules`, or backend source in the release image).
    - Extracted `backend/healthcheck.ts` and added an `--healthcheck` flag to `backend/index.ts` so Docker `HEALTHCHECK` runs directly via `/app/arbour --healthcheck`.
- **Automatic 6-field → 5-field cron migration**:
    - Added `normalizeCronSchedule()` in `backend/stack-auto-update-manager.ts` so pre-existing 6-field cron schedules stored in SQLite (with a leading seconds field) automatically drop the seconds field on startup and persist the normalized 5-field schedule.
- **Native formatting & CI format gate**:
    - Added `[fmt]` configuration in `bunfig.toml`, `fmt:check` script in `package.json`, and a `Format check` step in `.github/workflows/ci.yml`.
- **New unit tests**:
    - Added unit tests for the native Bun PTY wrapper (`backend/__tests__/terminal.test.ts`), healthcheck runner (`backend/__tests__/healthcheck.test.ts`), and 6-field cron schedule migration (`backend/__tests__/stack-auto-update-manager.test.ts`), bringing the suite to 502 unit/integration tests + 7 Playwright E2E specs.

### Changed

- **Runtime & base images upgraded to Bun 1.5.0**:
    - Bumped `engines.bun` to `>= 1.5.0` and updated Docker and Dagger base images to `oven/bun:1.5.0-debian`.
    - Compiled AOT backend cuts steady-state memory from `86.5 MB` to `48.7 MB` RSS (`-44%`).
- **Native Bun developer toolchain**:
    - Replaced `tsc --noEmit` with `bun check` for backend/common type-checking (`5,579 ms` → `126 ms`, ~44× faster) while keeping `svelte-check` for the SvelteKit frontend.
    - Switched `lint` / `lint:fix` and `extra/verify.ts` to `bun lint --no-script` (`7,179 ms` → `1,466 ms`, ~4.9× faster, running 90 native rules + 36 `eslint-plugin-svelte` rules).
    - Switched `fmt` to `bun fmt --no-script` (formatting all 247 `.ts`, `.svelte`, `.scss`, `.json`, `.yaml`, and `.md` files natively in `~59 ms`) and removed the 23 stylistic formatting rules from `eslint.config.js`.
- **Replaced 8 third-party packages with built-in Bun APIs**:
    - `bun-pty` → native `Bun.spawn({ terminal })` PTY in `backend/terminal.ts` (removing bundled Rust FFI native libraries).
    - `command-exists` (+ `@types/command-exists`) → `Bun.which()` in `backend/terminal.ts`.
    - `semver` (+ `@types/semver`) → `Bun.semver.satisfies()` in `backend/agent-manager.ts`.
    - `croner` → `Bun.cron` / `Bun.cron.parse` in `backend/stack-auto-update-manager.ts` and a guarded 30-second `setInterval` for the periodic stack-list safety-net sync in `backend/arbour-server.ts`.
    - `bcryptjs` (+ `@types/bcryptjs`) → `Bun.password` exclusively in `backend/password-hash.ts`; empty passwords are now explicitly rejected instead of hashed.

## [0.9.1] — 2026-12-17

### Added

- **User documentation**: Added user guides for setup, stacks, importing existing Compose projects, remote connections, and documentation guidelines (`docs/setup.md`, `docs/stacks.md`, `docs/import.md`, `docs/connections.md`, `docs/documentation.md`, `docs/README.md`).

### Changed

- **Dependencies**: Updated runtime and dev dependencies (`@modelcontextprotocol/sdk`, `bun-pty`, `command-exists`, `croner`, `marked`, `svelte`, `@sveltejs/kit`, `vite`, `sass`, `svelte-check`, `eslint`, `typescript-eslint`, `@codemirror/lang-yaml`, `@playwright/test`).
- **E2E tests**: `requireDocker()` in Playwright E2E tests now fails fast when Docker or `docker compose` is unavailable instead of silently skipping Docker-backed specs locally.

### Security

- **Transitive `ws` fix**: Updated `engine.io-client` to `6.6.9` (`ws` `8.23.3`), resolving the high-severity `ws` DoS vulnerability (`GHSA-37g9-w4hg-h9qr`).

### Fixed

- **Vite / SvelteKit config resolution**: Resolved paths in `frontend/vite.config.ts` relative to `import.meta.dirname` so `svelte-check` and Vite config loading work regardless of working directory.

## [0.9.0] — 2026-12-09

A major hardening, performance, resilience, and UX release covering 20 PRs (#47–#68) across data safety, multi-host stability, backend/frontend speed, security, accessibility, and automated testing.

### Added

- **Unsaved-changes guards & destructive confirmations (#58)**:
    - Added `beforeNavigate` and `beforeunload` dirty-edit guards on the Compose editor so unsaved YAML/ENV edits are not accidentally lost.
    - Added confirmation dialogs for `downStack` and OAuth grant revocation, displayed the stack name in the delete confirmation dialog, and fixed Escape handling (`onno`) in `Confirm.svelte`.
- **Accessibility & keyboard navigation (#65)**:
    - Added ARIA live regions (`aria-live="polite"`, `role="alert"`/`role="status"`) for toast notifications, connection-loss banners, YAML errors, and OAuth consent errors.
    - Added accessible `aria-label` / `aria-expanded` / `aria-pressed` attributes on icon-only controls across the header, stack list, compose editor, container stats, logs, and Docker artefact tables.
    - Added modal focus restoration on `<dialog>` close, keyboard-accessible sortable table headers (`aria-sort`), `Escape` + click-outside dismissal on dropdowns and fullscreen logs, and global `:focus-visible` and `prefers-reduced-motion` styles.
- **Playwright E2E test suite, integration tests & PR CI (#55)**:
    - Added end-to-end browser tests covering first-run setup & auth, Docker resource inspection, settings persistence, stack import, full busybox stack lifecycle, and a 6-theme × 9-route WCAG 2.1 AA contrast & layout audit.
    - Added Socket.IO and multi-host integration tests and enabled required `CI` + `E2E (Playwright)` checks on pull requests.

### Changed

- **Backend performance (#54, #60, #63)**:
    - `McpRouter` now calls `StackService` directly instead of making loopback HTTP `fetch()` requests (removing the spoofable `x-arbour-trigger` header).
    - Batched `docker network inspect` and `docker volume inspect` into single CLI calls instead of per-item N+1 subprocesses.
    - Deduplicated concurrent `skopeo` image update checks with single-flight coalescing and switched password hashing to async `Bun.password` (with empty-password `bcryptjs` fallback).
    - Optimized `ComposeDocument` to parse YAML once (using `doc.clone()` instead of triple-parsing) and reduced comment copying from O(N²) to O(N) via `Map` indexing.
- **Frontend bundle & runtime performance (#64)**:
    - Split `renderSafeMarkdown` out of `sanitize.ts` into `markdown.ts` so `marked` is no longer bundled into `ComposePage`.
    - Lazy-mounted XTerm in `ProgressTerminal.svelte` only when a stack action actually runs.
    - Removed `{#key isEditMode}` around `CodeEditor` (preserving undo history & scroll position), eliminated duplicate initial `getStack` fetches, paused polling on hidden/disconnected tabs, hoisted log timestamp regexes, and debounced `ResizeObserver` resizes.

### Security

- **OAuth & proxy hardening (#56)**:
    - Made OAuth refresh-token rotation atomic, enforced `user.active` checks, gated `X-Forwarded-*` headers behind `trustProxy`, and blocked cross-site `disableAuth` consent requests.
- **Filesystem, shell, JWT & 2FA hardening (#61)**:
    - Hardened symlink, unmanaged-stack, and `importStack` path checks, allowlisted container terminal shells, pinned JWTs to `HS256` with a 30-day expiry, made 2FA consumption atomic with rate limiting, and stopped valid `loginByToken` calls from charging `loginRateLimiter`.
- **Secret file permissions (#49)**: `.env` files are now written with `0600` permissions.

### Fixed

- **Data safety & YAML fidelity (#48, #49, #51, #52)**:
    - Switched compose and `.env` writes to atomic temp-file + `fsync` + `rename`, preserved `.env` on API/MCP stack updates, and added failed-deploy rollback cleanup.
    - Prevented the YAML editor from overwriting edits on blur, preserved `${VAR}` image references (`ComposeService.rawImage`), and validated YAML synchronously before save/deploy.
    - Added per-stack mutex locks (`Stack.withStackLock`), unique random validation temp files, stack cache eviction on delete, and skipped stopped services in `autoUpdateService`.
    - Configured SQLite `PRAGMA`s before migrations with `busy_timeout = 5000`, transactional versioned `_migrations`, performance indexes (`0004_indexes.sql`), and 90-day event-log pruning.
- **Process bounds, multi-host & reconnect resilience (#47, #53, #57, #59)**:
    - Added default 60s timeouts, `SIGTERM`→`SIGKILL` escalation, and UTF-8-safe output byte caps to `spawn.exec()`, `Terminal`, and `LimitQueue`.
    - Fixed remote `StackService.inspectContainer` reading `inspectData ?? data`, resolved `HostConnectionPool` login/disconnect races, added `AgentProxy` error acks and clean shutdown, and recovered terminals & stuck UI states on Socket.IO reconnect.
- **UX, themes & forms (#50, #61, #66, #68)**:
    - Fixed broken CSS variables, missing utility classes, and native modals on the Home Dashboard, and replaced hardcoded CodeMirror colors with WCAG AA `--arbour-code-*` syntax tokens across all 6 themes.
    - Reset sensitive state and added form submission & inline error feedback in `TwoFADialog.svelte`, isolated the Disable Auth password without optimistic mutation, deduplicated and capped toasts with proper `--arbour-text-on-info` contrast, added Retry states for failed stack/event-log loads, added a Back button & autofocus on 2FA login, and added an HTTP LAN clipboard fallback.
    - Fixed floating labels colliding with typed text on the Login and first-run Setup forms (#67).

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
