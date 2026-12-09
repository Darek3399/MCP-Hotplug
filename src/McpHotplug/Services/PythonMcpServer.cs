using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace McpHotplug.Services;

/// <summary>
/// Built-in local Python MCP server. Each job runs in a separate managed Python process.
/// Runs inside MCPHotplug.exe on 127.0.0.1:8007/mcp.
/// </summary>
internal sealed class PythonMcpServer : IDisposable
{
    private const string ProtocolVersion = "2025-06-18";
    private const int MaxBodyBytes = 4 * 1024 * 1024;
    private const int MaxHeaderBytes = 64 * 1024;

    private static readonly UTF8Encoding Utf8NoBom = new(false);

    private readonly int _port;
    private readonly string _apiKey;
    private readonly PythonJobManager _jobs = new();
    private readonly object _sync = new();
    private TcpListener? _listener;
    private CancellationTokenSource? _cts;
    private Task? _acceptLoopTask;
    private bool _disposed;

    public PythonMcpServer(int port, string apiKey)
    {
        _port = port;
        _apiKey = apiKey;
    }

    public bool IsRunning
    {
        get
        {
            lock (_sync)
            {
                return !_disposed && _listener != null;
            }
        }
    }

    public void Start()
    {
        lock (_sync)
        {
            if (_disposed) throw new ObjectDisposedException(nameof(PythonMcpServer));
            if (_listener != null) return;

            var listener = new TcpListener(IPAddress.Loopback, _port);
            TcpPortInspector.DisableHandleInheritance(listener.Server.Handle);
            listener.Server.ExclusiveAddressUse = true;
            listener.Start();

            _listener = listener;
            _cts = new CancellationTokenSource();
            var token = _cts.Token;
            _acceptLoopTask = Task.Run(() => AcceptLoopAsync(listener, token), CancellationToken.None);
        }
    }

    public void Stop()
    {
        TcpListener? listener;
        CancellationTokenSource? cts;
        Task? acceptTask;

        lock (_sync)
        {
            listener = _listener;
            cts = _cts;
            acceptTask = _acceptLoopTask;
            _listener = null;
            _cts = null;
            _acceptLoopTask = null;
        }

        _jobs.CancelAll();

        try { cts?.Cancel(); } catch { }
        try { listener?.Stop(); } catch { }
        if (acceptTask != null)
        {
            try { acceptTask.Wait(1500); } catch { }
        }
        try { cts?.Dispose(); } catch { }
    }

    public void Dispose()
    {
        lock (_sync)
        {
            if (_disposed) return;
            _disposed = true;
        }
        Stop();
        _jobs.Dispose();
    }

    // =========================================================================
    // LIGHTWEIGHT LOOPBACK HTTP SERVER (ZERO URLACL / ADMIN REQUIREMENTS)
    // =========================================================================

    private async Task AcceptLoopAsync(TcpListener listener, CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            TcpClient client;
            try
            {
                client = await listener.AcceptTcpClientAsync().ConfigureAwait(false);
            }
            catch (ObjectDisposedException)
            {
                break;
            }
            catch (SocketException)
            {
                if (ct.IsCancellationRequested) break;
                continue;
            }
            catch (Exception ex)
            {
                if (!ct.IsCancellationRequested)
                    ErrorLog.Write("PythonMcpServer.AcceptLoop", ex);
                break;
            }

            _ = Task.Run(() => HandleClientAsync(client, ct), CancellationToken.None);
        }
    }

    private async Task HandleClientAsync(TcpClient client, CancellationToken ct)
    {
        using (client)
        using (ct.Register(() => { try { client.Close(); } catch { } }))
        {
            try
            {
                client.NoDelay = true;
                using var stream = client.GetStream();
                var request = await ReadHttpRequestAsync(stream, ct).ConfigureAwait(false);
                if (request == null) return;

                if (request.Headers.ContainsKey("origin") ||
                    !request.Headers.TryGetValue("X-McpHotplug-Python-Api-Key", out var key) ||
                    !string.Equals(key, _apiKey, StringComparison.Ordinal))
                {
                    await WriteEmptyResponseAsync(stream, 403, "Forbidden", null).ConfigureAwait(false);
                    return;
                }
                var path = StripQuery(request.Path);
                if (string.Equals(request.Method, "GET", StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(path, "/__manager/health", StringComparison.Ordinal))
                {
                    await WriteJsonResponseAsync(stream, 200, "OK", new Dictionary<string, object?>
                    {
                        ["status"] = "ok",
                        ["service"] = "Python MCP"
                    }, null).ConfigureAwait(false);
                    return;
                }

                if (!string.Equals(path, "/mcp", StringComparison.Ordinal))
                {
                    await WriteJsonResponseAsync(stream, 404, "Not Found", new Dictionary<string, object?>
                    {
                        ["error"] = "Not found."
                    }, null).ConfigureAwait(false);
                    return;
                }

                if (string.Equals(request.Method, "DELETE", StringComparison.OrdinalIgnoreCase))
                {
                    await WriteJsonResponseAsync(stream, 200, "OK", new Dictionary<string, object?>
                    {
                        ["ok"] = true
                    }, null).ConfigureAwait(false);
                    return;
                }

                if (!string.Equals(request.Method, "POST", StringComparison.OrdinalIgnoreCase))
                {
                    await WriteEmptyResponseAsync(stream, 405, "Method Not Allowed", "Allow: POST, DELETE\r\n").ConfigureAwait(false);
                    return;
                }

                IDictionary<string, object?>? rpc;
                try
                {
                    rpc = McpServerConfigParser.DeserializeJson(request.Body) as IDictionary<string, object?>;
                }
                catch
                {
                    await WriteJsonResponseAsync(stream, 400, "Bad Request", BuildRpcError(null, -32700, "Parse error."), null).ConfigureAwait(false);
                    return;
                }

                if (rpc == null ||
                    !string.Equals(GetString(rpc, "jsonrpc"), "2.0", StringComparison.Ordinal) ||
                    string.IsNullOrWhiteSpace(GetString(rpc, "method")))
                {
                    object? badId = null;
                    rpc?.TryGetValue("id", out badId);
                    await WriteJsonResponseAsync(stream, 400, "Bad Request", BuildRpcError(badId, -32600, "Invalid Request."), null).ConfigureAwait(false);
                    return;
                }

                if (!rpc.TryGetValue("id", out var rpcId) || rpcId == null)
                {
                    await WriteEmptyResponseAsync(stream, 202, "Accepted", null).ConfigureAwait(false);
                    return;
                }

                var sessionId = request.Headers.TryGetValue("mcp-session-id", out var sid) && !string.IsNullOrWhiteSpace(sid)
                    ? sid
                    : "python-mcp-session";

                var method = GetString(rpc, "method")!;
                object responsePayload;

                switch (method)
                {
                    case "initialize":
                        responsePayload = BuildRpcResult(rpcId, new Dictionary<string, object?>
                        {
                            ["protocolVersion"] = ProtocolVersion,
                            ["capabilities"] = new Dictionary<string, object?>
                            {
                                ["tools"] = new Dictionary<string, object?>()
                            },
                            ["serverInfo"] = new Dictionary<string, object?>
                            {
                                ["name"] = "Python MCP",
                                ["version"] = "1.0.0"
                            }
                        });
                        break;

                    case "ping":
                        responsePayload = BuildRpcResult(rpcId, new Dictionary<string, object?>());
                        break;

                    case "tools/list":
                        responsePayload = BuildRpcResult(rpcId, new Dictionary<string, object?>
                        {
                            ["tools"] = BuildToolDefinitions()
                        });
                        break;

                    case "tools/call":
                        var callParams = rpc.TryGetValue("params", out var rawParams)
                            ? rawParams as IDictionary<string, object?>
                            : null;
                        var toolResult = await HandleToolCallAsync(callParams, ct).ConfigureAwait(false);
                        responsePayload = BuildRpcResult(rpcId, toolResult);
                        break;

                    default:
                        responsePayload = BuildRpcError(rpcId, -32601, "Method not found: " + method);
                        break;
                }

                await WriteJsonResponseAsync(stream, 200, "OK", responsePayload, sessionId).ConfigureAwait(false);
            }
            catch (OperationCanceledException) { }
            catch (IOException) { }
            catch (SocketException) { }
            catch (Exception ex)
            {
                ErrorLog.Write("PythonMcpServer.HandleClient", ex);
            }
        }
    }

    // =========================================================================
    // MCP TOOL SCHEMAS & DISPATCH
    // =========================================================================

    private static object Property(string type, string description, int? min = null, int? max = null)
    {
        var p = new Dictionary<string, object?> { ["type"] = type, ["description"] = description };
        if (min.HasValue) p["minimum"] = min.Value;
        if (max.HasValue) p["maximum"] = max.Value;
        return p;
    }

    private static object Tool(string name, string description, Dictionary<string, object?> properties, string[] required, bool readOnly)
        => new Dictionary<string, object?>
        {
            ["name"] = name, ["description"] = description,
            ["inputSchema"] = new Dictionary<string, object?>
            {
                ["type"] = "object", ["properties"] = properties, ["required"] = required,
                ["additionalProperties"] = false
            },
            ["annotations"] = new Dictionary<string, object?>
            {
                ["readOnlyHint"] = readOnly, ["destructiveHint"] = !readOnly
            }
        };

    private static List<object> BuildToolDefinitions() => new()
    {
        Tool("python_info", "Inspect the installed system Python interpreter and job capacity.",
            new(), Array.Empty<string>(), true),
        Tool("execute_python", "Run Python code on the local Windows host in an independent process, without Blender or Unreal. Print results to stdout. Up to eight jobs run concurrently. Long jobs return a job_id for get_python_job. Code runs with the application's OS permissions; this is not a filesystem sandbox.",
            new()
            {
                ["code"] = Property("string", "Python source code."),
                ["cwd"] = Property("string", "Optional existing absolute working directory. Defaults to a private temporary directory."),
                ["timeout_seconds"] = Property("integer", "Total execution timeout; default 120 seconds.", 1, 3600),
                ["wait_seconds"] = Property("integer", "Wait for completion for up to this many seconds (default 20). Zero returns immediately.", 0, 40)
            }, new[] { "code" }, false),
        Tool("get_python_job", "Get one job's status, stdout, stderr and exit code; optionally cancel it. Job IDs are independent across concurrent callers.",
            new()
            {
                ["job_id"] = Property("string", "ID returned by execute_python."),
                ["cancel"] = Property("boolean", "Cancel this specific job only (default false)."),
                ["wait_seconds"] = Property("integer", "Optional bounded wait for job completion (default zero).", 0, 40)
            }, new[] { "job_id" }, false)
    };

    private async Task<Dictionary<string, object?>> HandleToolCallAsync(IDictionary<string, object?>? callParams, CancellationToken ct)
    {
        var toolName = callParams != null ? GetString(callParams, "name") ?? string.Empty : string.Empty;
        var args = callParams != null && callParams.TryGetValue("arguments", out var rawArgs)
            ? rawArgs as IDictionary<string, object?> ?? new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase)
            : new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);

        try
        {
            Dictionary<string, object?> payload = toolName switch
            {
                "python_info" => _jobs.Info(),
                "execute_python" => await _jobs.ExecuteAsync(args, ct).ConfigureAwait(false),
                "get_python_job" => await _jobs.StatusAsync(args, ct).ConfigureAwait(false),
                _ => throw new InvalidOperationException("Unknown Python MCP tool: " + toolName)
            };

            return new Dictionary<string, object?>
            {
                ["content"] = new object[]
                {
                    new Dictionary<string, object?>
                    {
                        ["type"] = "text",
                        ["text"] = McpServerConfigParser.SerializeJson(payload)
                    }
                },
                ["structuredContent"] = payload,
                ["isError"] = payload.TryGetValue("status", out var state) && (Equals(state, "failed") || Equals(state, "timed_out") || Equals(state, "cancelled") || Equals(state, "busy"))
            };
        }
        catch (Exception ex)
        {
            return new Dictionary<string, object?>
            {
                ["isError"] = true,
                ["content"] = new object[]
                {
                    new Dictionary<string, object?>
                    {
                        ["type"] = "text",
                        ["text"] = ex.Message
                    }
                }
            };
        }
    }
    private static async Task<HttpRequestData?> ReadHttpRequestAsync(NetworkStream stream, CancellationToken ct)
    {
        var buffer = new byte[8192];
        using var headerMem = new MemoryStream();
        var headerEndIndex = -1;

        while (headerEndIndex < 0)
        {
            var read = await stream.ReadAsync(buffer, 0, buffer.Length, ct).ConfigureAwait(false);
            if (read == 0) return null;
            headerMem.Write(buffer, 0, read);
            if (headerMem.Length > MaxHeaderBytes)
                throw new InvalidOperationException("HTTP headers too large.");

            headerEndIndex = FindHeaderDelimiter(headerMem.GetBuffer(), (int)headerMem.Length);
        }

        var rawBuf = headerMem.GetBuffer();
        var totalBuffered = (int)headerMem.Length;
        var headerText = Encoding.ASCII.GetString(rawBuf, 0, headerEndIndex);
        var lines = headerText.Split(new[] { "\r\n" }, StringSplitOptions.None);
        if (lines.Length == 0) return null;

        var requestLine = lines[0].Split(' ');
        if (requestLine.Length < 2) return null;
        var method = requestLine[0].Trim();
        var path = requestLine[1].Trim();

        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 1; i < lines.Length; i++)
        {
            var colon = lines[i].IndexOf(':');
            if (colon <= 0) continue;
            headers[lines[i].Substring(0, colon).Trim()] = lines[i].Substring(colon + 1).Trim();
        }

        var bodyStart = headerEndIndex + 4;
        var alreadyReadBodyLen = totalBuffered - bodyStart;

        using var bodyMem = new MemoryStream();
        if (alreadyReadBodyLen > 0)
            bodyMem.Write(rawBuf, bodyStart, alreadyReadBodyLen);

        var isChunked = headers.TryGetValue("transfer-encoding", out var te) &&
                        te.IndexOf("chunked", StringComparison.OrdinalIgnoreCase) >= 0;

        string bodyText;
        if (isChunked)
        {
            bodyText = await ReadChunkedBodyAsync(stream, bodyMem, ct).ConfigureAwait(false);
        }
        else
        {
            var contentLength = 0;
            if (headers.TryGetValue("content-length", out var clRaw) && int.TryParse(clRaw, out var parsedLen) && parsedLen > 0)
                contentLength = parsedLen;

            if (contentLength > MaxBodyBytes)
                throw new InvalidOperationException("Request payload too large.");

            while (bodyMem.Length < contentLength)
            {
                var remaining = contentLength - (int)bodyMem.Length;
                var toRead = Math.Min(buffer.Length, remaining);
                var read = await stream.ReadAsync(buffer, 0, toRead, ct).ConfigureAwait(false);
                if (read == 0) break;
                bodyMem.Write(buffer, 0, read);
            }
            bodyText = Utf8NoBom.GetString(bodyMem.GetBuffer(), 0, (int)bodyMem.Length);
        }

        return new HttpRequestData(method, path, headers, bodyText);
    }

    private static async Task<string> ReadChunkedBodyAsync(NetworkStream stream, MemoryStream initialBuffer, CancellationToken ct)
    {
        var pending = initialBuffer.ToArray();
        var pos = 0;
        using var decoded = new MemoryStream();
        var temp = new byte[4096];

        async Task EnsureBytesAsync(int needed)
        {
            while (pending.Length - pos < needed)
            {
                var read = await stream.ReadAsync(temp, 0, temp.Length, ct).ConfigureAwait(false);
                if (read == 0) throw new EndOfStreamException();
                var rem = pending.Length - pos;
                var next = new byte[rem + read];
                Buffer.BlockCopy(pending, pos, next, 0, rem);
                Buffer.BlockCopy(temp, 0, next, rem, read);
                pending = next;
                pos = 0;
            }
        }

        async Task<string> ReadLineAsync()
        {
            while (true)
            {
                for (var i = pos; i + 1 < pending.Length; i++)
                {
                    if (pending[i] == '\r' && pending[i + 1] == '\n')
                    {
                        var line = Encoding.ASCII.GetString(pending, pos, i - pos);
                        pos = i + 2;
                        return line;
                    }
                }
                await EnsureBytesAsync(pending.Length - pos + 1).ConfigureAwait(false);
            }
        }

        while (true)
        {
            var sizeLine = await ReadLineAsync().ConfigureAwait(false);
            var semi = sizeLine.IndexOf(';');
            if (semi >= 0) sizeLine = sizeLine.Substring(0, semi);
            var chunkSize = Convert.ToInt32(sizeLine.Trim(), 16);
            if (chunkSize == 0) break;
            if (decoded.Length + chunkSize > MaxBodyBytes)
                throw new InvalidOperationException("Chunked payload too large.");

            await EnsureBytesAsync(chunkSize + 2).ConfigureAwait(false);
            decoded.Write(pending, pos, chunkSize);
            pos += chunkSize + 2; // skip trailing CRLF
        }

        return Utf8NoBom.GetString(decoded.GetBuffer(), 0, (int)decoded.Length);
    }

    private static int FindHeaderDelimiter(byte[] buffer, int length)
    {
        for (var i = 0; i + 3 < length; i++)
        {
            if (buffer[i] == '\r' && buffer[i + 1] == '\n' && buffer[i + 2] == '\r' && buffer[i + 3] == '\n')
                return i;
        }
        return -1;
    }

    private static async Task WriteJsonResponseAsync(NetworkStream stream, int statusCode, string reason, object payload, string? sessionId)
    {
        var json = McpServerConfigParser.SerializeJson(payload);
        var bodyBytes = Utf8NoBom.GetBytes(json);
        var sb = new StringBuilder();
        sb.Append("HTTP/1.1 ").Append(statusCode).Append(' ').Append(reason).Append("\r\n");
        sb.Append("Content-Type: application/json; charset=utf-8\r\n");
        sb.Append("Cache-Control: no-store\r\n");
        sb.Append("Connection: close\r\n");
        if (!string.IsNullOrWhiteSpace(sessionId))
            sb.Append("Mcp-Session-Id: ").Append(sessionId).Append("\r\n");
        sb.Append("Content-Length: ").Append(bodyBytes.Length).Append("\r\n\r\n");

        var headerBytes = Encoding.ASCII.GetBytes(sb.ToString());
        await stream.WriteAsync(headerBytes, 0, headerBytes.Length).ConfigureAwait(false);
        await stream.WriteAsync(bodyBytes, 0, bodyBytes.Length).ConfigureAwait(false);
        await stream.FlushAsync().ConfigureAwait(false);
    }

    private static async Task WriteEmptyResponseAsync(NetworkStream stream, int statusCode, string reason, string? extraHeaders)
    {
        var sb = new StringBuilder();
        sb.Append("HTTP/1.1 ").Append(statusCode).Append(' ').Append(reason).Append("\r\n");
        sb.Append("Cache-Control: no-store\r\n");
        sb.Append("Connection: close\r\n");
        if (!string.IsNullOrWhiteSpace(extraHeaders))
            sb.Append(extraHeaders);
        sb.Append("Content-Length: 0\r\n\r\n");

        var bytes = Encoding.ASCII.GetBytes(sb.ToString());
        await stream.WriteAsync(bytes, 0, bytes.Length).ConfigureAwait(false);
        await stream.FlushAsync().ConfigureAwait(false);
    }

    private static Dictionary<string, object?> BuildRpcResult(object? id, object result) => new()
    {
        ["jsonrpc"] = "2.0",
        ["id"] = id,
        ["result"] = result
    };

    private static Dictionary<string, object?> BuildRpcError(object? id, int code, string message) => new()
    {
        ["jsonrpc"] = "2.0",
        ["id"] = id,
        ["error"] = new Dictionary<string, object?>
        {
            ["code"] = code,
            ["message"] = message
        }
    };

    private static string StripQuery(string path)
    {
        var q = path.IndexOf('?');
        return q >= 0 ? path.Substring(0, q) : path;
    }

    private static string? GetString(IDictionary<string, object?> map, string key)
    {
        if (!map.TryGetValue(key, out var val) || val == null) return null;
        return Convert.ToString(val);
    }

    private static bool GetBool(IDictionary<string, object?> map, string key, bool defaultValue)
    {
        if (!map.TryGetValue(key, out var val) || val == null) return defaultValue;
        if (val is bool b) return b;
        return bool.TryParse(Convert.ToString(val), out var parsed) ? parsed : defaultValue;
    }

    private static int? GetInt(IDictionary<string, object?> map, string key)
    {
        if (!map.TryGetValue(key, out var val) || val == null) return null;
        if (val is int i) return i;
        if (val is long l) return unchecked((int)l);
        return int.TryParse(Convert.ToString(val), out var parsed) ? parsed : null;
    }

    private sealed class HttpRequestData
    {
        public HttpRequestData(string method, string path, Dictionary<string, string> headers, string body)
        {
            Method = method;
            Path = path;
            Headers = headers;
            Body = body;
        }
        public string Method { get; }
        public string Path { get; }
        public Dictionary<string, string> Headers { get; }
        public string Body { get; }
    }
}
