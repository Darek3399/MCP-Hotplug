# Hotplug — File Transfer readiness
Status: deferred, no external capability or endpoint enabled.
The MCP working-group draft of 10 November 2026 uses io.modelcontextprotocol/files and x-mcp-file; the public spec is experimental and may change.
Spec: https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md

Implementation gate: stable spec/reference implementation; supported host capability and upstream negotiation; explicit operator permission; scoped per-transfer tokens; byte limits, expiration and cleanup; no path traversal or unrestricted disk writes; no fetch of arbitrary client/upstream URLs; validate allowed origins and redirect policy; do not expose secrets or storage URLs to model context/logs; never replay an ambiguous upload or mutating tool call. Preserve current filesystem allow-root policy. Test inline and out-of-band negotiation separately, disabled tools, malformed descriptors, expired tokens, over-limit bodies, incomplete transfers, parallel requests, disconnect, cleanup, proxy and legacy fallback. Do not expose a placeholder capability or claim compatibility.
