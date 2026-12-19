# Install and maintain Arbour

These instructions assume a Linux Docker host with a local Docker socket at `/var/run/docker.sock`. Run `docker info` and `docker compose version` on the host first. Both should succeed before you install Arbour.

## Choose where files live

Keep Arbour's own Compose project outside the directory of stacks it manages. For example, save the [quick-start Compose file](../README.md#getting-started) in `~/arbour/compose.yaml`.

| Host path in the example   | Inside Arbour          | Purpose                                                                                |
| -------------------------- | ---------------------- | -------------------------------------------------------------------------------------- |
| `/var/run/docker.sock`     | `/var/run/docker.sock` | Control the host's Docker daemon. This grants root-equivalent access.                  |
| `~/arbour/data` (`./data`) | `/app/data`            | Persist Arbour's database, accounts and settings across container replacements.        |
| `/opt/stacks`              | `/opt/stacks`          | Store each managed project's Compose file and optional `.env` in its own subdirectory. |

For another location, such as `/srv/stacks`, use `/srv/stacks:/srv/stacks` and set `ARBOUR_STACKS_DIR=/srv/stacks` under `environment`. Create that directory instead of `/opt/stacks`. Matching paths matter: Compose resolves `./data` inside Arbour, but Docker looks for the resulting bind source on the **host**.

## Network access

The quick start binds port 5001 to loopback. On a remote host, keep that binding and run this on your workstation if you have SSH access:

```sh
ssh -N -L 5001:127.0.0.1:5001 user@docker-host
```

Replace `user@docker-host` with your SSH destination. Keep the tunnel open while using `http://127.0.0.1:5001` on the workstation.

For shared access, finish administrator setup first. Use a private network or VPN and a TLS reverse proxy that supports WebSocket upgrades. Keep authentication enabled. The repository's [compose.yaml](../compose.yaml) publishes `5001:5001` on all interfaces by default, unlike the quick start. Review the [security policy](../SECURITY.md) before changing the binding.

## Start and verify

From the directory containing Arbour's `compose.yaml`, create the stacks directory with appropriate host permissions, then run:

```sh
docker compose config --quiet
docker compose up -d
docker compose ps
```

Expect `arbour` to be running. Open <http://127.0.0.1:5001>, choose an administrator username and strong password, and confirm the password. After setup you should see the dashboard. Continue with [a sample stack](stacks.md) or [an existing project](import.md).

| Symptom                              | What to check                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Container exits or restarts          | Run `docker compose logs --tail=100 arbour`. Check that the data and stack directories are writable by Arbour.         |
| Port 5001 is taken                   | Change only the host port, for example `127.0.0.1:5002:5001`, recreate with `docker compose up -d` and open port 5002. |
| UI opens but Docker operations fail  | Check the socket mount and that the host daemon is running. Do not make the socket world-writable.                     |
| Setup appears again after an upgrade | Check that `./data` still points to the original data directory before creating another account.                       |

## Back up and upgrade Arbour

1. Record the current image tag and read the [release notes](../CHANGELOG.md) for migration instructions.
2. Stop Arbour with `docker compose stop arbour` before copying its database. Back up its `compose.yaml`, any `.env`, `./data` and the stacks directory. Protect these copies as secrets. Back up application volumes and external bind mounts separately using each application's backup procedure.
3. If pinned, change the image tag in Arbour's `compose.yaml` to the desired release. From that directory run:

    ```sh
    docker compose pull arbour
    docker compose up -d arbour
    docker compose ps
    ```

4. Sign in and check that your hosts and stacks are present. If startup fails, inspect the logs before reverting. A previous image may require its matching pre-upgrade database.

This upgrades the manager, not the [images used by your stacks](stacks.md#update-service-images).
