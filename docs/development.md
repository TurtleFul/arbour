# Running Arbour Locally

## Prerequisites

- [Bun](https://bun.sh) >= 1.3 (replaces Node.js and npm)
- Docker (required at runtime for stack management — the backend talks to the host Docker socket)

Install Bun:

```bash
curl -fsSL https://bun.sh/install | bash
```

Check your versions:

```bash
bun --version
docker --version
```

## Setup

Install dependencies from the project root:

```bash
bun install
```

Create a local stacks directory (where Arbour will store your compose stacks):

```bash
mkdir -p stacks
```

## Running in Dev Mode

Arbour has two servers in dev mode:

| Server                        | Port | Command                |
| ----------------------------- | ---- | ---------------------- |
| Frontend (Vite)               | 5173 | `bun run dev:frontend` |
| Backend (Express + Socket.io) | 5001 | `bun run dev:backend`  |

Open two terminals from the project root:

**Terminal 1 — Backend:**

```bash
bun run dev:backend
```

**Terminal 2 — Frontend:**

```bash
bun run dev:frontend
```

Then open **http://localhost:5173** in your browser. On first run you will be prompted to create an admin account.

The frontend connects directly to the backend at `:5001` for all Socket.io communication. No proxy configuration is needed.

### Combined command

```bash
bun run dev
```

This starts both servers in parallel. Running them in separate terminals gives cleaner output and easier restart control.

## Environment Variables

Bun loads `.env` natively — no `dotenv` import needed.

| Variable                | Default                                            | Description                                                                                           |
| ----------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `ARBOUR_STACKS_DIR`     | `./stacks` in development, `/opt/stacks` otherwise | Override the stacks directory inside the container (optional in Docker — just mount to `/opt/stacks`) |
| `ARBOUR_PORT`           | `5001`                                             | Backend server port                                                                                   |
| `ARBOUR_DATA_DIR`       | `./data/`                                          | Directory for the SQLite database and other runtime data                                              |
| `ARBOUR_HOSTNAME`       | (unset)                                            | Bind hostname                                                                                         |
| `ARBOUR_ENABLE_CONSOLE` | `false`                                            | Enable the web console feature                                                                        |
| `ARBOUR_HIDE_LOG`       | (unset)                                            | Suppress log output, e.g. `debug_monitor,info_monitor`                                                |
| `ARBOUR_SSL_KEY`        | (unset)                                            | Path to SSL key file                                                                                  |
| `ARBOUR_SSL_CERT`       | (unset)                                            | Path to SSL certificate file                                                                          |

## Data

At runtime Arbour creates:

- `data/arbour.db` — SQLite database (users, settings, agents)
- `data/db-config.json` — Database configuration

Both are gitignored. Delete `data/` to reset the app to a clean state.

The database is managed with [Drizzle ORM](https://orm.drizzle.team). The schema lives in `backend/db/schema.ts`. Migrations are plain SQL files in `backend/db/migrations/` and run automatically on startup.

## Testing

Full testing architecture, helpers, and instructions for adding tests are documented in [docs/testing.md](testing.md).

```bash
bun run test       # unit + Socket.IO + multi-host integration tests
bun run test:watch # re-run on file changes
bun run build:frontend && bun run test:ui # Playwright browser E2E suite
bun run test:e2e:report                   # open last Playwright HTML report
```

Backend unit tests use `bun:test` with an in-memory SQLite instance. Socket.IO and multi-host integration tests spawn isolated `ArbourServer` child processes with a fake `docker` shim. Browser E2E tests in `e2e/` run Playwright against the built frontend and real Docker Compose (`busybox:stable`).

## Type Checking

```bash
bun run typecheck
```

## Linting

```bash
bun run lint        # check
bun run lint:fix    # check + auto-fix (alias: bun run fmt)
```

A `pre-commit` git hook (in `.githooks/`, wired up automatically by `bun install`)
runs `bun run lint` before each commit so lint errors are caught before CI. Bypass
with `git commit --no-verify` if needed.

## Running Everything at Once

```bash
bun run verify   # fmt + typecheck + test in one command
```

## Building the Frontend

To produce a production-ready frontend bundle in `frontend-dist/`:

```bash
bun run build:frontend
```

The backend serves `frontend-dist/` when `NODE_ENV` is not `development`.

## Building the Docker Image (local)

```bash
bun run build:docker-local   # builds arbour:local via docker/Dockerfile
bun run start-docker         # runs it on :5001
```

## CI via Dagger

Arbour uses [Dagger](https://dagger.io) for its CI pipeline. The same module
runs locally and (later) in GitHub Actions — no YAML duplication.

Module source: `.dagger/src/index.ts`.

```bash
dagger call test             --source=.    # bun test
dagger call lint             --source=.    # eslint
dagger call typecheck        --source=.    # svelte-check
dagger call verify           --source=.    # fmt + typecheck + test
dagger call build-frontend   --source=. export --path=./frontend-dist
dagger call build-image      --source=. as-tarball export --path=./arbour.tar
dagger call ci               --source=.    # runs verify (fmt + typecheck + test)
```

Install Dagger with Homebrew: `brew install dagger`.
