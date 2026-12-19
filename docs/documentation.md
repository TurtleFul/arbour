# Documentation strategy

Keep the user manual in version-controlled Markdown under `docs/`. It renders on GitHub, works offline and travels with each release. A separate site or wiki would add a second publishing workflow without improving the steps a user needs to follow.

## Give each answer one home

| Reader's question                                | Where to put the answer                                                                                                                                              |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What is Arbour and how do I try it?              | [README](../README.md): one working quick start and links, not a settings catalog.                                                                                   |
| Where do I start?                                | [Documentation index](README.md): link by task, not by component name.                                                                                               |
| What do I need to install or change on the host? | [Setup](setup.md): prerequisites, paths, permissions, networking, persistence and upgrades.                                                                          |
| How do I accomplish a task?                      | Extend the relevant guide, such as [stacks](stacks.md). Create a page only for a distinct workflow with its own prerequisites or risks, such as [import](import.md). |
| Which operations and fields exist?               | Link to the authoritative reference, such as the running server's OpenAPI schema, rather than transcribing it.                                                       |
| What changed in a release?                       | [Changelog](../CHANGELOG.md). Keep the current procedure in the guide.                                                                                               |

## Write for someone doing the work

Start with the outcome and prerequisites. Name the machine and working directory for commands. Use exact English UI labels in **bold** and literal paths, values and commands in `code`. Give one working example before alternatives.

For setup, distinguish host paths from container paths and defaults from example choices. For a feature, state when the control appears, whether it affects a service, stack or host, and whether saving takes effect immediately. Put downtime and data-loss warnings **before** the relevant step.

Finish with something observable: a log line, status, file or response. Include a likely failure and its first diagnostic step. Give cleanup or recovery instructions when the task creates resources or changes persistent state.

## Keep guides current

Update the guide in the same change as the behavior. The author should:

1. Check labels against the UI and defaults and side effects against the implementation. Compare the procedure with the relevant [browser journey or integration test](testing.md).
2. Follow changed steps on a disposable installation. Validate Compose examples with `docker compose config --quiet`, check the stated result and clean up example resources. Never publish live credentials or identifying inspect output.
3. Link new pages from the index and the preceding task. Check relative links and heading anchors in the rendered Markdown. Update the quick start only if the first-run path changed.

Reviewers should be able to follow the instructions without reading the implementation. If a step depends on unstated prior knowledge, document that prerequisite or link to it.
