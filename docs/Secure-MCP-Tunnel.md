# Secure MCP Tunnel (optional, operator-run)

The default Hotplug transport and Tailscale settings are unchanged. This launcher uses the existing HTTP gateway only, never the internal router. Download the official Windows tunnel-client from https://github.com/openai/tunnel-client/releases/latest and create an associated tunnel in https://platform.openai.com/settings/organization/tunnels. Keep the key restricted to Tunnels Read + Use; do not use an admin key or put a key in chat, arguments or settings. No installation or network action is automatic.

From repository root, use PowerShell:

```powershell
.\scripts\Invoke-SecureTunnel.ps1 -Mode plan -Client 'C:\path\tunnel-client.exe' -TunnelId 'tunnel_REPLACE_WITH_REAL_ID'
.\scripts\Invoke-SecureTunnel.ps1 -Mode doctor -Client 'C:\path\tunnel-client.exe' -TunnelId 'tunnel_REPLACE_WITH_REAL_ID'
.\scripts\Invoke-SecureTunnel.ps1 -Mode run -Client 'C:\path\tunnel-client.exe' -TunnelId 'tunnel_REPLACE_WITH_REAL_ID' -ConfirmTunnel
````

Plan is offline. Doctor uses the official client's checks. Run remains foreground; Ctrl+C stops only this launcher/client. Its local health/UI listener uses an ephemeral loopback port. Check the official client readiness before connecting a custom plugin using Connection: Tunnel. This does not disable a separately configured public Funnel; disable that explicitly only when safe. Never start two clients for the same stateful gateway/tunnel without validating routing affinity. Current task state is per gateway process.

The wrapper deliberately ignores inherited tunnel profiles, arbitrary channels, and admin keys. The optional transport is not yet integrated into the WPF settings UI or automatic restart policy. Live testing requires a real runtime key, tunnel association, and official binary. See https://developers.openai.com/api/docs/guides/secure-mcp-tunnels .
