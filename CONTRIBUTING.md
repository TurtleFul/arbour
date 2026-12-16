# Contributing to Arbour

Thanks for considering a contribution. Arbour is a community-maintained fork of [Dockge](https://github.com/louislam/dockge) — every bit of help keeps it alive and growing.

## Ground Rules

- **Be respectful.** See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- **Open an issue before large changes.** Small fixes (typos, obvious bugs) can go straight to a PR. For new features or substantial refactors, please discuss first so we don't duplicate work or build something that won't be accepted.
- **Security issues go through [SECURITY.md](SECURITY.md), not public issues.**

## Development Setup

Full instructions are in [docs/development.md](docs/development.md). Short version:

```bash
bun install
ARBOUR_STACKS_DIR=./stacks bun run dev
```

Open <http://localhost:5000>.

## Before You Submit a PR

Run the full local check suite:

```bash
bun run verify   # fmt + typecheck + test (unit, Socket.IO & multi-host integration)
```

If your change affects the UI, routes, themes, Socket.IO handlers, auth, settings, or Docker lifecycle, also run the Playwright E2E suite:

```bash
bun run build:frontend && bun run test:ui
```

Or run checks individually:

```bash
bun run lint        # eslint (check only)
bun run fmt         # eslint --fix
bun run typecheck   # tsc + svelte-check
bun run test        # unit + Socket.IO + multi-host integration tests
bun run test:ui     # Playwright E2E tests
```

All must pass. See [docs/testing.md](docs/testing.md) for how the test layers work and how to add or update tests. GitHub Actions CI runs lint, typecheck, `bun run test`, and `bun run test:ui` on every PR.

## Commit Messages

Keep them short and descriptive. No strict convention required — look at `git log` for the house style. If your change is user-visible, add an entry to [CHANGELOG.md](CHANGELOG.md) under `## Unreleased`.

## Pull Request Checklist

- [ ] Branch is up to date with `main`
- [ ] `bun run verify` passes (fmt + typecheck + test)
- [ ] `bun run build:frontend && bun run test:ui` passes (for UI/protocol/Docker changes)
- [ ] New behavior has corresponding tests (unit, integration, and/or E2E)
- [ ] Existing tests affected by your changes have been updated
- [ ] User-visible changes are noted in `CHANGELOG.md`
- [ ] Setup and feature changes are reflected in the [user guides](docs/README.md) following the [documentation strategy](docs/documentation.md)
- [ ] No secrets, personal data, or large binaries committed

## What We're Looking For

- Bug fixes (especially around compose editing, agent connectivity, container lifecycle)
- Documentation improvements
- Translations (see `frontend/src/lang/`)
- Small UX wins
- Test coverage

## What to Avoid

- Large unsolicited rewrites
- Introducing heavy new dependencies without discussion
- Breaking changes to the compose schema or on-disk data format without a migration

## License

By contributing, you agree that your contributions will be licensed under the [AGPL-3.0-or-later](LICENSE), the same license as the rest of the project.
