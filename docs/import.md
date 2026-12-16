# Bring existing Compose projects into Arbour

Choose by **where the files live**, not whether the containers are running. Work on the host that owns the project.

## Files already in the stacks directory

Use one folder per project, directly under the [configured stacks directory](setup.md#choose-where-files-live). Use the existing Compose project name for the folder so Arbour addresses the same project.

```text
/opt/stacks/
  photos/
    compose.yaml
    .env
  wiki/
    docker-compose.yml
```

Arbour recognizes `compose.yaml`, `compose.yml`, `docker-compose.yaml` and `docker-compose.yml`. Open the account menu and select **Scan Stacks Folder**. Open the resulting stack and check the YAML. Scanning does not start containers.

## Running project outside the stacks directory

**Import Stack** copies a single Compose file and a readable, non-empty regular `.env` beside it. It does not move the originals, restart containers, or copy application data, build directories or other configuration files. Multi-file projects and symlinked Compose files are not supported by this action.

1. Find the project's name and config path with `docker compose ls` on the Docker host. Back up the project before making changes.
2. Make sure Arbour can read the file at the **same absolute path** Docker reports. The Docker socket alone does not provide file access. For example, for `/srv/photos/compose.yaml`, add `- /srv/photos:/srv/photos:ro` to the Arbour service's `volumes` and run `docker compose up -d arbour` from Arbour's own directory. Mount only the directory you need.
3. Open the unmanaged stack in Arbour, select **Import Stack** and confirm. Check the managed copy's YAML and `.env` against the originals.
4. **Before starting or redeploying**, review bind mounts, `env_file`, build contexts, configs and secrets. If you added a temporary mount, remove it only when the managed project no longer needs Arbour to read files there.

For example, `./data:/data` originally meant `/srv/photos/data:/data`. With the default stacks directory it now means `/opt/stacks/photos/data:/data`. To keep using the existing host data, change the managed copy to `/srv/photos/data:/data` before deploying. Otherwise the application may appear empty.

Use the managed copy for future edits. The original and imported files are not synchronized. If the project has no containers for Docker to discover, prepare its files in the stacks directory and use the scan procedure above instead.
