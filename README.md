<div style="max-width: 1000px; margin: 0 auto;">

<div align="right" style="display: flex; justify-content: space-between; align-items: center; padding-top: 8px;">
  <span><a id="top"></a><a href="docs/donate.md" title="Support the project"><img align="left" width="24" height="24" style="float: none; display: block;" src="docs/images/coffee-button.svg" alt="Support the project"></a></span>
  <span><a href="README.md"><img style="display: inline-block; vertical-align: middle;" src="https://img.shields.io/badge/-English-15322F?style=for-the-badge" height="24" vspace="7" alt="English"></a>&nbsp;<a href="README.ru.md"><img style="display: inline-block; vertical-align: middle;" src="https://img.shields.io/badge/-Русский-22252A?style=for-the-badge" height="24" vspace="7" alt="Русский"></a></span>
</div>

<div align="center">
  <br clear="all">
  <img style="display: block; margin: 18px auto -16px;" src="src/McpHotplug/Resources/MCPHotplug.ico" width="72" height="72" alt="MCP Hotplug">
  <h1 style="margin-top: 0;">MCP Hotplug</h1>

  <h3>One AI chat. All your tools.</h3>

  <p>
    MCP Hotplug combines local and remote MCP servers in one Windows app.<br>
    Connect your AI client once, then enable only the servers you need.
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2ea44f?logo=opensourceinitiative&logoColor=white" alt="MIT License"></a>
    <a href="https://mcp.so/server/MCP-Hotplug/Darek3399"><img src="https://img.shields.io/badge/MCP.so-MCP_Hotplug-f97316?logo=modelcontextprotocol&logoColor=white" alt="MCP Hotplug on MCP.so"></a>
    <a href="https://glama.ai/mcp/servers/Darek3399/MCP-Hotplug"><img src="https://glama.ai/mcp/servers/Darek3399/MCP-Hotplug/badges/score.svg?v=2" alt="MCP Hotplug score on Glama"></a>
  </p>


  <p><a href="https://darek3399.github.io/MCP-Hotplug/">Official website</a> · <a href="https://github.com/Darek3399/MCP-Hotplug/releases/latest">Download for free</a></p>

  <p><sub>Windows 10/11 · No public tunnel is required for local desktop clients</sub></p>
</div>

<p align="center">
  <img src="docs/images/Main_ENG.svg" width="900" alt="MCP Hotplug dashboard">
</p>

## Why MCP Hotplug?

- Connect compatible local STDIO and remote HTTP MCP servers through one gateway. Switch servers, tools and presets during a conversation.
- Reduce context overhead: the assistant discovers the catalog on demand, unused tools can be disabled, and structured JSON responses are automatically converted to compact **TOON** (Token-Oriented Object Notation) text.
- Hotplug monitors connected apps and reconnects when they return online. Interrupted calls may need to be repeated deliberately.
- **Hotplug Control MCP** lets an assistant manage servers and tools with your permission.
- **Unreal Build MCP** (introduced in 1.1.0) can close the editor, rebuild a C++ project, relaunch Unreal and check readiness. Build errors or blocking dialogs may require attention.
- The Windows installer includes Node.js, uvx, Filesystem MCP and Binary MCP. Managed child processes are cleaned up when servers stop.

Example workflows: game engines (Unreal Engine, Unity, Godot), 3D and design, CAD, coding, browsers and files. Each app requires a compatible MCP integration.

> Compatible local clients need no public tunnel: `http://127.0.0.1:8004/mcp`.

## Quick start

1. Download the installer from the [latest release page](https://github.com/Darek3399/MCP-Hotplug/releases/latest). The [WinGet submission is awaiting approval](https://github.com/microsoft/winget-pkgs/pull/481837).
2. Install and launch MCP Hotplug.
3. Open **MCP Services** and add an MCP server. You can paste its configuration from the server documentation.
4. Click **Verify & Add**. If the server depends on an app that is currently closed, choose **Save Without Check**.
5. In your MCP client settings, add a **Streamable HTTP** connection and use this local URL:

   `http://127.0.0.1:8004/mcp`

If your client uses a JSON configuration file, add:

```json
{
  "mcpServers": {
    "mcp-hotplug": {
      "type": "http",
      "url": "http://127.0.0.1:8004/mcp"
    }
  }
}
```

<p>
  <img src="docs/images/Settings_ENG.svg" width="900" alt="MCP Hotplug settings and connection URLs">
</p>

## Remote access with Tailscale Funnel

During the initial setup, authorize your device in Tailscale and enable Funnel. After that, Hotplug uses the device's stable name and Funnel URL: you usually do not need to sign in again or obtain a new URL every time Hotplug starts. The address remains available while the device is authorized and running, and Funnel is enabled. Built-in Smart-Relay automatically switches routes on the fly (direct, system/VPN proxy, or DPI-safe) without stopping Funnel.

Unlike temporary tunnels, this address does not need to be reacquired on every launch. Terms vary by provider; some alternatives offer persistent addresses only on paid plans.

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="docs/images/Tailscale_Welcome.png" width="100%" alt="Step 1: launch Tailscale">
      <br><b>1. Launch Tailscale</b>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/images/Tailscale_Device_Connect.png" width="100%" alt="Step 2: sign in and connect your device">
      <br><b>2. Sign in once</b>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/images/Tailscale_Funnel.png" width="100%" alt="Step 3: enable Tailscale Funnel">
      <br><b>3. Enable Funnel</b>
    </td>
  </tr>
</table>

> **Security note:** the public URL may be reachable from the internet. Do not share it publicly, and only enable Funnel when remote access is needed.

## Features

### Switch servers during a chat

Enable and disable MCP servers during an active conversation without manually reconnecting your client.

<p>
  <img src="docs/images/MSP_Servises_ENG.svg" width="900" alt="MCP server management">
</p>

### Use presets for different tasks

Save a combination of servers as a preset and switch between setups for different workflows, such as development or working with files.

### Connect local STDIO servers

Hotplug brings local command-line MCP servers—started with tools such as `npx`, `uvx`, `python`, and others—into a shared gateway.

### Limit access to folders

For the built-in Filesystem MCP and Binary MCP servers, choose which folders are available. Grant access only to the directories needed for your task.

### Let AI manage its own tools

Enable the optional `Hotplug Control MCP` server to let the AI batch-toggle servers, categories, and tools dynamically for complex tasks. It is disabled by default and protected from disabling itself.

### Automated Unreal Engine rebuilds

The built-in Unreal Build MCP manages editor shutdown, C++ compilation and relaunch. Its tools include `rebuild_project`, `get_build_status`, `get_build_log` and `unreal_editors` for tracking results and diagnosing failures. Built-in rebuilds for other engines are not implemented yet.

### Independent Python execution

The built-in **Python MCP** is disabled by default and executes code in system Python 3.8+ without Blender or Unreal. It discovers Python via `PATH` and the Windows registry; set the `MCPHOTPLUG_PYTHON` environment variable to an absolute `python.exe` path and restart Hotplug to select an interpreter explicitly. Up to eight independent jobs run concurrently; additional calls return `busy`. Tools: `python_info`, `execute_python`, `get_python_job`. Long jobs return a `job_id`; individual cancellation, timeouts, `stdout`/`stderr` and exit codes are supported. Each job defaults to its own temporary working directory; pass `cwd` for a persistent location. Python runs with Hotplug process permissions, is not restricted by Filesystem MCP roots, and is not a sandbox. Do not enable it through a public unauthenticated tunnel. Explicitly enable the server the first time.

## How it works

<p>
  <img src="docs/images/architecture-en.svg" width="900" alt="MCP Hotplug architecture">
</p>

1. Your AI client connects to the MCP Hotplug endpoint.
2. Hotplug routes requests to enabled MCP servers.
3. Local servers can use STDIO; remote servers can use HTTP.
4. If a browser-based client needs remote access, it can be enabled separately through Tailscale Funnel.

## Tools

Hotplug exposes two tools. At connection time (`tools/list` and `instructions`), the gateway also includes a live summary of enabled and disabled MCP servers.

- **`all_tools`** shows servers, counts and categories. Select a branch with `path` or `paths`, or search by name or description. Copy a returned `tool_id`. Pass that ID to `all_tools` for the command’s input schema.
- **`call_tools`** accepts 1–50 items in `calls`. In the default `sequential` mode each item finishes before the next starts (for example, create a file, then read it). Set `stop_on_error: true` to skip the remaining items after a failure. Use `mode: "parallel"` for independent operations such as reading two files. Results are returned in request order. Send a separate request when an argument depends on a previous result.

Structured JSON responses (the `all_tools` catalog, `call_tools` batch summaries, upstream JSON outputs, tasks, skills, and errors) are automatically converted to compact **TOON** (Token-Oriented Object Notation) text to reduce token usage and payload size, while keeping machine-readable JSON in `structuredContent`. File reads (`read_text_file` / `read_file`), non-text attachments, plain text, and precision-sensitive numbers (such as large 64-bit IDs) retain their original format. Hotplug Control `list_tools` can inspect disabled branches, and `manage_tools` returns signatures for newly available cached tools after applying changes.

## Security and limitations

- **Third-party MCP servers** run on your computer as your Windows user. Only add commands and servers you trust.
- **Filesystem and Binary MCP** can read, modify, and delete files in allowed folders. Avoid granting access to the entire drive unless needed.
- **Hotplug Control MCP** is disabled by default. Enable it only if you want to grant the AI permission to manage your server/tool configurations.
- **Python MCP** is disabled by default. When enabled, it runs arbitrary Python code with your Windows user permissions outside Filesystem MCP folder restrictions and is not a sandbox. Do not expose it through an unauthenticated public tunnel.
- **Tailscale Funnel** exposes a public URL. Funnel is not an MCP authentication layer. Do not expose sensitive tools without suitable access controls.
- **Server secrets** — environment variables and authorization headers — are stored locally. According to the project's current documentation, they are stored in plain text; keep this in mind when handling keys and tokens.

See [SECURITY.md](SECURITY.md) for details.

## System requirements

- Windows 10 x64 (version 1903+) or Windows 11.
- .NET Framework 4.8.
- Download the Windows x64 installer from [GitHub Releases](https://github.com/Darek3399/MCP-Hotplug/releases/latest).

## Technical details

- **Platform:** Windows.
- **UI languages:** Russian and English.
- **MCP transports:** STDIO and HTTP.
- **Local endpoint:** `http://127.0.0.1:8004/mcp`.
- **Built-in servers:** Filesystem MCP, Binary MCP, Unreal MCP, Unreal Build MCP, Hotplug Control MCP, Python MCP.
- **Meta-tools:** `all_tools` and `call_tools`.
- **Optional remote access:** Tailscale Funnel.
- **Child-process management:** Windows Job Objects.

## Contributing

Found a bug or have an idea for an improvement?

- [Open an issue](https://github.com/Darek3399/MCP-Hotplug/issues).
- [Browse the source code](https://github.com/Darek3399/MCP-Hotplug).

## License

Released under the [MIT License](LICENSE).

## Support the project

If MCP Hotplug is useful to you, you can support its development:

<p>
  <a href="docs/donate.md">
    <img src="docs/images/coffee-en.svg" width="500" alt="Support MCP Hotplug development">
  </a>
</p>

---

<p align="center">
  <a href="README.ru.md">Русский</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="THIRD_PARTY_NOTICES.md">Third-party notices</a>
</p>

</div>
