---
name: pr-testing
description: >-
    Testing rules and workflow for pull requests and code changes in Arbour.
    Use whenever implementing a feature, fixing a bug, refactoring, or preparing a PR
    to ensure all test suites pass, new behavior has tests, and affected tests are updated.
---

# Arbour PR & Testing Workflow

Follow these rules on every PR and code change in this repository.

## Required Policy

1. **All tests must run and pass before finishing a PR:**
    - Always run `bun run verify` (`eslint --fix`, `typecheck`, and `bun test` — unit, Socket.IO, and multi-host integration tests).
    - Whenever your change touches the frontend UI, routes, themes, Socket.IO handlers, auth, settings, API/MCP, or Docker Compose lifecycle, also build the frontend and run the Playwright E2E suite:
        ```bash
        bun run build:frontend && bun run test:ui
        ```
2. **New functionality must include tests:**
    - Pure logic, DB queries/migrations, or HTTP/MCP routers → add unit tests in `backend/__tests__/`, `common/__tests__/`, or `frontend/src/lib/__tests__/`.
    - Socket.IO handlers, auth guards, error paths, or multi-host agent proxying → add integration tests in `backend/__tests__/socket-integration.test.ts` or `backend/__tests__/multi-host-agent.test.ts` using `backend/__tests__/helpers/server-harness.ts` (with its fake `docker` shim).
    - New user-facing UI workflows or Docker Compose interactions → add or extend a Playwright spec in `e2e/*.pw.ts` using `e2e/fixtures.ts`.
3. **Keep tests representative of real setups while staying fast and effective:**
    - Prefer real boundaries (real SQLite with migrations, real `ArbourServer` child processes, real `Bun.spawn` / lightweight `busybox:stable` Docker containers) over permissive mocks that hide production issues.
    - Never mock data or environment setup in a way that masks real runtime constraints (such as host paths not existing inside the Arbour container, missing `cwd` directories on `posix_spawn`, or concurrent Docker calls). When mocking is needed for speed or fault injection, enforce real runtime invariants in the mock and pair it with real-process / real-Docker coverage for critical paths.
4. **Changes that affect existing tests must update them:**
    - If your change modifies behavior, Socket.IO contracts, routes, or UI selectors covered by existing tests, update the corresponding unit, integration, and/or E2E tests in the same PR.
    - Never delete, skip (`test.skip`), or weaken assertions just to silence a failing test unless the tested feature itself was intentionally removed.

## Quick Reference

- Full testing guide and examples: [docs/testing.md](docs/testing.md)
- Unit DB helper: `backend/__tests__/helpers.ts` (`createTestDb()`)
- Socket.IO & fake-Docker harness: `backend/__tests__/helpers/server-harness.ts` (`spawnTestServer()`, `connectSocket()`, `server.fakeDocker`)
- Playwright fixtures: `e2e/fixtures.ts` (`baseUrl`, `stacksDir`, `uniqueStackName()`, `requireDocker()`)
- Playwright rules: use `busybox:stable` for real Docker tests, avoid `waitForTimeout()`, and ensure all created Docker stacks are registered via `uniqueStackName()` / `registerCleanupProject()` so zero containers leak after the run.
