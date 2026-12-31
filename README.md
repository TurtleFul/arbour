<div align="center">
    <img src="./frontend/public/icon.svg" width="128" alt="Arbour" />
    <h1>Arbour</h1>
    <p>An easy-to-use Docker Compose stack manager for your homelab.</p>
</div>

## About

Arbour is a web UI for managing Docker Compose stacks across multiple hosts. It lets you create, edit, deploy, and monitor your compose stacks through a clean browser interface — no SSH required.

It is a fork of [dockge](https://github.com/louislam/dockge), continued under a new name because the upstream project has been moving slowly lately. The goal is to build a tool with great UX that makes it easy to cultivate and maintain self-hosted services.

**Forked from:** [hamphh/dockge](https://github.com/hamphh/dockge), itself a fork of [louislam/dockge](https://github.com/louislam/dockge).

## Documentation

Start with the [installation guide](docs/setup.md) or [deploy your first stack](docs/stacks.md). Already running Compose? [Bring existing stacks into Arbour](docs/import.md).

The [documentation index](docs/README.md) also covers image updates, additional hosts, API and MCP access, and contributor guides.

## Features

- Manage Docker Compose stacks via a web UI
- Interactive compose file editor with YAML syntax highlighting
- Start, stop, restart, update, and delete stacks
- Per-service operations — start, stop, restart, update individual services
- Automatic image updates — immediate or scheduled, configurable per stack
- Notifications & alerts — native `ntfy` and Generic Webhook support for crashes, unhealthy containers, updates, and host status, with per-stack muting
- Stack importing — copy an existing Compose project into Arbour without restarting it
- Real-time container logs and terminal access
- Service event history — lifecycle events recorded per container
- Multi-host support via agents
- Docker resource management (images, volumes, networks, containers) with inspect views
- Multiple UI themes under **Settings → Appearance**

## Getting Started

> ⚠️ Arbour has access to your host Docker socket. Treat it like a privileged admin panel. See [SECURITY.md](SECURITY.md) before exposing it to a network.

On a Docker host with the Compose plugin, save this as `compose.yaml` in a dedicated directory. This example only accepts connections from the host itself. For a remote server, see [network access](docs/setup.md#network-access).

```yaml
services:
    arbour:
        image: ghcr.io/turtleful/arbour:latest
        restart: unless-stopped
        ports:
            - "127.0.0.1:5001:5001"
        volumes:
            - /var/run/docker.sock:/var/run/docker.sock
            - ./data:/app/data
            - /opt/stacks:/opt/stacks
        environment:
            - TZ=${TZ:-UTC}
```

From that directory, with permission to create `/opt/stacks`:

```bash
mkdir -p /opt/stacks
docker compose up -d
```

Open <http://127.0.0.1:5001>, create the admin account, then [deploy a sample stack](docs/stacks.md#deploy-your-first-stack).

Available image tags:

| Tag          | Contents                                            |
| ------------ | --------------------------------------------------- |
| `:latest`    | Latest tagged release                               |
| `:X.Y.Z`     | One specific release                                |
| `:X.Y`, `:X` | Latest release in that minor or major series        |
| `:next`      | Head of `main` — all changes since the last release |

Pin to a specific `X.Y.Z` tag for production.

## Releases

- Browse all releases on [GitHub Releases](https://github.com/turtleful/arbour/releases).
- Per-version changes live in [CHANGELOG.md](CHANGELOG.md).
- Inside the app, open **Settings → Release Notes** for a readable view of what changed in each version.

## Development

See [docs/development.md](docs/development.md) for running Arbour locally from source.

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first.

- Bug reports and feature requests → [Issues](https://github.com/turtleful/arbour/issues)
- Questions and ideas → [Discussions](https://github.com/turtleful/arbour/discussions)
- Security vulnerabilities → [SECURITY.md](SECURITY.md) (do not use public issues)

By participating, you agree to abide by the [Code of Conduct](CODE_OF_CONDUCT.md).

## Acknowledgments

Arbour would not exist without [Dockge](https://github.com/louislam/dockge) and the work of [Louis Lam](https://github.com/louislam). Dockge is a great tool — Arbour is a continuation of that work, with a focus on keeping it maintained and growing it further. Huge thanks to Louis and every Dockge contributor.

## License

[AGPL-3.0-or-later](LICENSE) — free to use, modify, and distribute, including over a network. Derivative works (including hosted services) must be released under the same license with source available.

Dockge's original MIT license terms are preserved in [NOTICE](NOTICE).
