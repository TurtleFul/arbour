# Arbour documentation

Arbour manages a Docker Compose project as a **stack**. A stack contains one or more **services** and belongs to one Docker **host**.

## Get started

1. [Install Arbour](setup.md) and create the administrator account.
2. [Deploy a sample stack](stacks.md#deploy-your-first-stack) or [bring in an existing project](import.md).
3. [Read logs and inspect a service](stacks.md#investigate-a-service).

## Manage an installation

| I want to...                            | Guide                                                              |
| --------------------------------------- | ------------------------------------------------------------------ |
| Reach Arbour from another machine       | [Network access](setup.md#network-access)                          |
| Change a stack, stop it or remove it    | [Stack actions and their effects](stacks.md#choose-a-stack-action) |
| Update application images on a schedule | [Image updates](stacks.md#update-service-images)                   |
| Back up or upgrade Arbour itself        | [Maintenance](setup.md#back-up-and-upgrade-arbour)                 |
| Manage another Docker machine           | [Add a host](connections.md#add-a-host)                            |
| Connect an automation client            | [REST API and MCP](connections.md#connect-an-api-or-mcp-client)    |

See the [security policy](../SECURITY.md) for the deployment threat model and private reporting process. These guides follow the code in this checkout. For an older installation, select the matching [release tag](https://github.com/TurtleFul/arbour/tags) on GitHub and open `docs/` there.

## Contribute

[Development setup](development.md) · [Testing](testing.md) · [Documentation strategy](documentation.md) · [Contribution guidelines](../CONTRIBUTING.md)
