# Testing Arbour

Arbour uses a three-layer test suite so most regressions are caught in seconds while real browser and Docker Compose journeys stay fast, deterministic, and isolated.

## Core Testing Principle: Realistic, Fast, and Effective

Tests should be **as representative of a real production setup as possible** while staying fast and deterministic:

- **Prefer real boundaries over permissive mocks**: Exercise real SQLite (with migrations), real HTTP/Socket.IO servers, real `Bun.spawn` subprocesses, and lightweight real Docker containers (`busybox:stable`) wherever feasible rather than mocking away the layer where bugs actually happen.
- **Do not let mocks mask real environment constraints**: Arbour runs inside a Docker container where host paths (such as a stack's or Arbour's own host `workingDir`) may not exist on the container filesystem, Docker operations can run concurrently, and commands have real timeouts. When a mock is used for speed or deterministic fault injection, it must still enforce real runtime invariants (for example, throwing `ENOENT` if `options.cwd` does not exist on disk, or injecting artificial delays to catch missing locks).
- **Pair fast unit tests with real-runtime verification for critical paths**: Destructive or recovery-critical flows (updates, rollbacks, DB backups, locking, auth) should have fast unit tests for all edge cases _plus_ real-process / real-Docker tests proving the end-to-end behavior matches production.

## Test Layers Overview

| Layer                                     | Command                                     | Speed   | What It Tests                                                                                                                                                           |
| ----------------------------------------- | ------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Unit & Static**                      | `bun run test` (or `bun run verify`)        | ~1–2s   | Pure logic, compose/YAML/env parsing, DB migrations (in-memory SQLite), OAuth/API/MCP HTTP routers, auto-update scheduling, theme WCAG token guardrails                 |
| **2. Socket.IO & Multi-Host Integration** | `bun run test`                              | ~2s     | Real `ArbourServer` child processes, `socket.io-client` auth & event contracts, fake `docker` CLI error paths, and two-instance primary ↔ agent proxying                |
| **3. Browser E2E (Playwright)**           | `bun run build:frontend && bun run test:ui` | ~1–1.5m | Full SvelteKit UI + Socket.IO + real Docker Compose (`busybox:stable`) user journeys, settings/API persistence, host maintenance, and 6-theme WCAG AA contrast & layout |

---

## Running Tests Locally

```bash
# Full fast verification (lint --fix + typecheck + all 470+ bun tests)
bun run verify

# Unit + Socket.IO + multi-host integration tests only
bun run test
bun run test:watch

# Browser E2E tests (requires built frontend-dist; Docker tests auto-skip locally if Docker is unavailable)
bun run build:frontend
bun run test:ui

# Inspect the last Playwright HTML report
bun run test:e2e:report
```

You can also run a single file:

```bash
bun test backend/__tests__/socket-integration.test.ts
bunx playwright test e2e/stack-lifecycle.pw.ts
```

---

## How Each Layer Works

### 1. Unit & Router Tests (`backend/__tests__/`, `common/__tests__/`, `frontend/src/lib/__tests__/`)

- Uses `bun:test` with an isolated in-memory SQLite database via `createTestDb()` in `backend/__tests__/helpers.ts`.
- Requires no external services, no Docker daemon, and no frontend build.

### 2. Socket.IO & Multi-Host Integration Tests (`backend/__tests__/socket-integration.test.ts`, `backend/__tests__/multi-host-agent.test.ts`)

- Uses `backend/__tests__/helpers/server-harness.ts`:
    - `spawnTestServer()` boots a real `bun ./backend/index.ts` child process on an ephemeral port with isolated temp `dataDir` and `stacksDir` and `NODE_ENV=development` (so `frontend-dist` is not needed).
    - Running each server in its own child process prevents collisions on module-level `Database` / `Settings` singletons and allows spawning multiple servers simultaneously (e.g., primary + remote agent).
    - `createFakeDocker()` prepends a temporary executable `docker` shim to the server's `PATH`. By default it responds cleanly to `docker compose version`, `compose ls`, `compose ps`, `network ls`, and `info`. Tests can override any subcommand's stdout, stderr, or exit code via `server.fakeDocker.setRules([...])` and assert exact CLI invocations via `server.fakeDocker.getInvocations()`.
    - `connectSocket()` provides `emitAck()`, `emitAgentAck()`, and `waitForEvent()` helpers over `socket.io-client`.

### 3. Browser E2E Tests (`e2e/*.pw.ts`)

- Configured in `playwright.config.ts` with 3 projects:
    - `setup` (`e2e/auth.setup.ts`): runs once against the shared test server, completes `/setup`, and saves `localStorage.token` to `test-results/.auth/admin.json`.
    - `chromium`: runs all authenticated `e2e/*.pw.ts` specs (except `auth.pw.ts`) reusing `storageState`.
    - `chromium-unauth`: runs `e2e/auth.pw.ts` against its own fresh `ArbourServer` instance to test first-run `/setup`, logout, bad password rejection, login, and password change.
- `e2e/global-setup.ts` starts one shared `ArbourServer` (serving `frontend-dist` with temp `dataDir`/`stacksDir`) and stops it cleanly after the run. You can also target an already-running instance via `ARBOUR_UI_URL=http://127.0.0.1:5001 bun run test:ui`.
- `e2e/fixtures.ts` provides:
    - `baseUrl` and `stacksDir` for the shared server.
    - `uniqueStackName(prefix)` and `registerCleanupProject(name, cwd?)`, which automatically run `docker compose down -v --remove-orphans` plus label-based container/network/volume cleanup in teardown even when a test fails.
    - `requireDocker()`, which fails fast if the Docker daemon or `docker compose` is not running.
- Real Docker E2E specs use `busybox:stable` (`sleep 300`) so stacks start and stop in 1–3 seconds while exercising real `docker compose` behavior.

---

## How to Add New Tests

### Adding a Unit Test

1. Create or update `*.test.ts` in `backend/__tests__/`, `common/__tests__/`, or `frontend/src/lib/__tests__/`.
2. If you need SQLite, call `createTestDb()` from `backend/__tests__/helpers.ts` for a fresh migrated in-memory DB per test.
3. Run `bun test <path>` and `bun run verify`.

### Adding a Socket.IO or Fake-Docker Integration Test

1. Add cases to `backend/__tests__/socket-integration.test.ts` or `backend/__tests__/multi-host-agent.test.ts` (or create a new `backend/__tests__/*.test.ts`).
2. Use `spawnTestServer()` and `connectSocket()` from `backend/__tests__/helpers/server-harness.ts`.
3. Use `server.fakeDocker.setRules([{ match: "compose up", exitCode: 1, stderr: "..." }])` to test error handling deterministically without touching the host Docker daemon.
4. Always close sockets and call `await server.stop()` in `afterAll`.

### Adding a Playwright E2E Spec

1. Create `e2e/<feature>.pw.ts` and import `{ test, expect }` from `./fixtures`.
2. If the spec requires real Docker, call `requireDocker()` at the start of the test, use `busybox:stable`, and allocate stack names via `uniqueStackName("myfeat")` so cleanup is automatic.
3. Follow flake-free Playwright practices:
    - Never use `page.waitForTimeout(...)`; use web-first assertions (`await expect(locator).toBeVisible()`, `expect.poll(...)`, `page.waitForURL(...)`).
    - Prefer stable IDs, roles (`getByRole`), or scoped locators over brittle CSS chains.
    - Keep specs independent so they do not rely on state left behind by other specs.
4. Run `bun run build:frontend && bunx playwright test e2e/<feature>.pw.ts`.

---

## Pull Request Testing Policy

- **All tests must pass before merging:** `bun run verify` and, for UI/protocol/Docker changes, `bun run build:frontend && bun run test:ui`.
- **New behavior requires new tests:** Add tests in the lowest layer that gives real confidence (and add/extend an E2E spec for new user-facing journeys).
- **Changed behavior requires updated tests:** If a change alters UI selectors, routes, Socket.IO contracts, or Docker behavior, update the corresponding tests in the same PR—never skip or weaken assertions to make CI pass.

## CI Pipeline

GitHub Actions (`.github/workflows/ci.yml`) runs:

1. **`ci` job:** `bun run lint`, `bun run typecheck`, `bun run test`, and `bun run build:frontend` (uploads `frontend-dist`).
2. **`e2e` job:** downloads `frontend-dist`, caches Chromium, pulls `busybox:stable`, runs `bun run test:ui` (`retries: 2`, `trace: "on-first-retry"`), and uploads `playwright-report/` + `test-results/` on failure.
3. **`build-image` job:** gated on both `ci` and `e2e` on `main` and release tags.
