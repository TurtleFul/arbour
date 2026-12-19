# Connect hosts and automation clients

## Add a host

Use this when one Arbour dashboard should manage multiple Docker machines. The primary Arbour instance connects to another **Arbour instance**, not to a remote Docker socket.

1. [Install Arbour](setup.md) on the second host and complete its administrator setup. Each host keeps its own data and stacks directory.
2. Make the second instance reachable from the primary over a trusted network, preferably using HTTPS. A loopback-only port on the second machine is not reachable from the primary.
3. On the primary dashboard select **Add Host**. Enter the second instance's URL, including the scheme and any nonstandard port, its Arbour username and password, and optionally a display name. Submit the form.
4. Check for **Online** and open the host. Verify a known container in **Containers** before making changes. **Images**, **Networks** and **Volumes** show resources across that host, not just one stack.

If the host stays **Offline**, check that the primary container can resolve and reach the URL. `localhost` there means the primary container itself. If a proxy serves the remote UI but the connection fails, check that it forwards Socket.IO traffic including WebSocket upgrades.

## Connect an API or MCP client

Use the REST API for HTTP automation or the Model Context Protocol (MCP) endpoint for a compatible agent. Both are off by default. Clients with write access can change workloads on your Docker host.

1. Open **Settings → API & MCP** and select **Enable REST API & MCP Server**.
2. If a reverse proxy changes the address clients use, set **External Base URL** to the externally reachable Arbour URL so OAuth discovery advertises the correct address.
3. Under **Maximum Allowed Scopes**, allow only the operations your client needs. Start with read access. Save the settings.
4. Under **Connection Details**, copy the URL for your client. Use the client's OAuth flow, sign in to Arbour and review the requested permissions before approving.

| Path                   | Use                                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------- |
| `/api/v1/openapi.json` | Open in a browser to verify the API is enabled and see the operations and schemas for this installation. |
| `/api/v1`              | REST API base URL.                                                                                       |
| `/mcp`                 | MCP server URL.                                                                                          |

If a client connects but cannot perform an action, compare its approved scopes with **Maximum Allowed Scopes**. The global limit also applies to existing grants. Disable the integration and save if neither endpoint is needed.
