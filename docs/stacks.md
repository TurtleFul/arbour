# Run a Compose stack

## Deploy your first stack

This example prints a message every 30 seconds. It opens no ports and creates no persistent application data.

1. After [setup](setup.md), select **Compose** (`/compose`). Choose the intended host if you have more than one.
2. Name the stack `hello-arbour` and replace the example YAML with:

    ```yaml
    services:
        worker:
            image: busybox:stable
            command: ["sh", "-c", "while true; do echo hello-arbour; sleep 30; done"]
    ```

3. Select **Deploy**. Wait for the stack page to show **Stop** and look for `hello-arbour` in **Log**. With the default setup, the file is now `/opt/stacks/hello-arbour/compose.yaml`.
4. Select **Edit**, change the message after `echo` and select **Deploy** again. Check for the new message. **Save** alone writes the files without applying the changes to running containers.

To clean up this example, check the stack name is `hello-arbour`, then choose **More actions → Delete** and confirm.

## Choose a stack action

Use the stack toolbar for the whole project. To restart just one service, use **Restart** on its service card instead.

| Action                             | Effect                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **Stop**                           | Stops containers but keeps them and the project files.                                                                         |
| **Start**                          | Runs `docker compose up -d --remove-orphans`. It can apply saved changes and remove containers for services no longer defined. |
| **Restart**                        | Restarts existing containers. It does not apply new environment variables or other Compose edits.                              |
| **Update**                         | Pulls service images and redeploys the stack if it is running.                                                                 |
| **More actions → Stop & Inactive** | Runs `docker compose down`, removing project containers and non-external project networks while keeping the stack folder.      |
| **More actions → Delete**          | Runs `docker compose down --remove-orphans`, then removes the entire managed stack folder on success.                          |

**Back up before deleting.** Delete removes `.env` and any application data stored inside the stack folder, not just YAML. It does not pass `--volumes` to Compose. Use **Stop & Inactive** if you want to keep the files.

## Investigate a service

Start with the stack's combined **Log**, then open the affected service's log to isolate its output. For a failed deployment, check the action's terminal output first: a YAML error or failed pull can occur before a container exists.

For a running service, **Terminal** opens a shell inside the container, not on the host. Try `sh` if the image lacks `bash`. Images without a shell require logs or container inspection instead. Open the host's **Containers** tab to inspect the container and check its mounts and network configuration. Inspect output may include secrets.

## Update service images

For a one-off update, use the service's **Update** action or the stack's **Update** for all services. Leave pruning off unless you intend to remove images across the host, including images outside this project.

For automatic updates, open a saved, managed stack outside edit mode. Under **Auto Update**, choose an **Update Mode** and select **Save Settings**.

- **Immediate** checks when enabled and applies updates as new images are detected. This can interrupt a service as soon as you save.
- **Scheduled** checks and applies updates at the specified cron times. `0 3 * * *` means daily at 03:00 in Arbour's time zone. Set `TZ` on the Arbour service, not the application, to change that clock.

Arbour pulls and recreates services with available updates without starting dependencies. It skips stopped services. Check the service event history and logs after an update. To return to manual updates, disable automatic updates and save the settings.
