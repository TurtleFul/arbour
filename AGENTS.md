# Arbour Agent Guidelines

## Testing & Pull Requests

When working on any PR, feature, bug fix, or refactor in Arbour, follow the `pr-testing` skill (`.agents/skills/pr-testing/SKILL.md`) and [docs/testing.md](docs/testing.md):

- **Run and pass tests before finishing:**
    - Always run `bun run verify` (`lint`, `typecheck`, and `bun test`).
    - For changes affecting the frontend, routes, themes, Socket.IO, auth, settings, API/MCP, or Docker lifecycle, also run `bun run build:frontend && bun run test:ui`.
- **Add tests for new behavior:** Cover new logic with unit tests (`backend/__tests__/`, `common/__tests__/`, `frontend/src/lib/__tests__/`), new Socket.IO/agent/error paths with integration tests (`backend/__tests__/helpers/server-harness.ts`), and new user-facing journeys with Playwright specs (`e2e/*.pw.ts`).
- **Update affected tests:** Whenever a change modifies existing behavior, contracts, or UI selectors, update the corresponding tests in the same PR rather than skipping or weakening assertions.
