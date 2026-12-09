using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace McpHotplug.Services;

/// <summary>Independent OS processes with bounded output and per-job cancellation.
/// The process boundary is for reliability, not a security sandbox.</summary>
internal sealed class PythonJobManager : IDisposable
{
    private const int Capacity = 8;
    private const int MaxRetainedJobs = 128;
    private const int OutputLimit = 32768;
    private static readonly UTF8Encoding Utf8 = new(false);
    private readonly object _sync = new();
    private readonly Dictionary<string, Job> _jobs = new(StringComparer.Ordinal);
    private bool _disposed;

    private sealed class Job
    {
        public readonly string Id = Guid.NewGuid().ToString("N");
        public readonly CancellationTokenSource Cancel = new();
        public readonly DateTime Created = DateTime.UtcNow;
        public readonly TaskCompletionSource<bool> Done = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public string State = "running";
        public string Stdout = "";
        public string Stderr = "";
        public string? Error;
        public string? Executable;
        public string? Cwd;
        public int? ExitCode;
        public bool StdoutTruncated;
        public bool StderrTruncated;
        public DateTime? Finished;
    }

    private static string? FindPython()
    {
        // Explicit administrator/user configuration takes precedence over PATH.
        var configured = Environment.GetEnvironmentVariable("MCPHOTPLUG_PYTHON");
        if (!string.IsNullOrWhiteSpace(configured))
        {
            var path = configured.Trim().Trim('"');
            if (Path.IsPathRooted(path) && File.Exists(path) &&
                string.Equals(Path.GetExtension(path), ".exe", StringComparison.OrdinalIgnoreCase))
                return Path.GetFullPath(path);
            return null;
        }
        foreach (var raw in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            try
            {
                var dir = raw.Trim().Trim('"');
                if (!Path.IsPathRooted(dir) || dir.IndexOf("WindowsApps", StringComparison.OrdinalIgnoreCase) >= 0)
                    continue;
                var candidate = Path.Combine(dir, "python.exe");
                if (File.Exists(candidate)) return Path.GetFullPath(candidate);
            }
            catch (Exception) { }
        }
        // PEP 514 registry installations, including installs not on PATH.
        foreach (var hive in new[] { Microsoft.Win32.Registry.CurrentUser, Microsoft.Win32.Registry.LocalMachine })
        {
            try
            {
                using var core = hive.OpenSubKey(@"Software\Python\PythonCore");
                if (core == null) continue;
                var tags = core.GetSubKeyNames().Where(t => t.StartsWith("3.", StringComparison.Ordinal))
                    .OrderByDescending(t => Version.TryParse(t, out var version) ? version : new Version(0, 0));
                foreach (var tag in tags)
                {
                    using var install = core.OpenSubKey(tag + @"\InstallPath");
                    var executable = install?.GetValue("ExecutablePath") as string;
                    if (string.IsNullOrWhiteSpace(executable) && install?.GetValue(null) is string directory)
                        executable = Path.Combine(directory, "python.exe");
                    if (!string.IsNullOrWhiteSpace(executable) && Path.IsPathRooted(executable) && File.Exists(executable))
                        return Path.GetFullPath(executable);
                }
            }
            catch (Exception) { }
        }
        return null;
    }

    public Dictionary<string, object?> Info()
    {
        var python = FindPython();
        lock (_sync)
        {
            return new()
            {
                ["status"] = python == null ? "unavailable" : "ready",
                ["python_executable"] = python,
                ["active_jobs"] = _jobs.Values.Count(j => !j.Done.Task.IsCompleted),
                ["max_parallel_jobs"] = Capacity,
                ["message"] = python == null
                    ? "Install Python 3 or set MCPHOTPLUG_PYTHON to the full executable path and restart Hotplug."
                    : "Independent jobs; output is bounded; this is not a security sandbox."
            };
        }
    }

    private static int IntArg(IDictionary<string, object?> args, string name, int fallback, int min, int max)
    {
        if (!args.TryGetValue(name, out var value)) return fallback;
        if (!int.TryParse(Convert.ToString(value), out var number) || number < min || number > max)
            throw new ArgumentException(name + " must be an integer from " + min + " to " + max + ".");
        return number;
    }

    private void PruneLocked()
    {
        var completed = _jobs.Values.Where(j => j.Done.Task.IsCompleted)
            .OrderBy(j => j.Finished).ToList();
        foreach (var old in completed)
        {
            if (_jobs.Count < MaxRetainedJobs && old.Finished > DateTime.UtcNow.AddMinutes(-30)) break;
            _jobs.Remove(old.Id);
            old.Cancel.Dispose();
        }
    }

    public async Task<Dictionary<string, object?>> ExecuteAsync(IDictionary<string, object?> args, CancellationToken serverToken)
    {
        if (!args.TryGetValue("code", out var raw) || raw is not string code)
            throw new ArgumentException("code must be a string.");
        if (code.Length > 512 * 1024) throw new ArgumentException("Python source exceeds 512 Ki characters.");
        var timeout = IntArg(args, "timeout_seconds", 120, 1, 3600);
        var wait = IntArg(args, "wait_seconds", 20, 0, 40);
        string? cwd = null;
        if (args.TryGetValue("cwd", out var rawCwd))
        {
            if (rawCwd is not string supplied || !Path.IsPathRooted(supplied) || !Directory.Exists(supplied))
                throw new ArgumentException("cwd must be an existing absolute directory.");
            cwd = Path.GetFullPath(supplied);
        }
        var python = FindPython() ?? throw new InvalidOperationException("Python 3 executable not found. See python_info.");
        Job job;
        lock (_sync)
        {
            if (_disposed) throw new ObjectDisposedException(nameof(PythonJobManager));
            serverToken.ThrowIfCancellationRequested();
            PruneLocked();
            if (_jobs.Values.Count(j => !j.Done.Task.IsCompleted) >= Capacity)
                return new() { ["status"] = "busy", ["message"] = "All eight Python slots are occupied. Retry after a job completes.", ["max_parallel_jobs"] = Capacity };
            job = new Job { Executable = python, Cwd = cwd };
            _jobs.Add(job.Id, job);
            _ = Task.Run(() => RunAsync(job, code, timeout, serverToken));
        }
        return await WaitAndSnapshotAsync(job, wait, serverToken).ConfigureAwait(false);
    }

    public async Task<Dictionary<string, object?>> StatusAsync(IDictionary<string, object?> args, CancellationToken serverToken)
    {
        if (!args.TryGetValue("job_id", out var id) || id is not string jobId)
            throw new ArgumentException("job_id is required.");
        var wait = IntArg(args, "wait_seconds", 0, 0, 40);
        Job job;
        lock (_sync)
        {
            PruneLocked();
            if (!_jobs.TryGetValue(jobId, out job!))
                throw new ArgumentException("Unknown or expired Python job ID.");
            if (args.TryGetValue("cancel", out var cancel) && cancel is bool flag && flag && !job.Done.Task.IsCompleted)
                job.Cancel.Cancel();
        }
        return await WaitAndSnapshotAsync(job, wait, serverToken).ConfigureAwait(false);
    }

    private async Task<Dictionary<string, object?>> WaitAndSnapshotAsync(Job job, int wait, CancellationToken serverToken)
    {
        if (wait > 0 && !job.Done.Task.IsCompleted)
            await Task.WhenAny(job.Done.Task, Task.Delay(TimeSpan.FromSeconds(wait), serverToken)).ConfigureAwait(false);
        lock (_sync)
        {
            return new()
            {
                ["job_id"] = job.Id, ["status"] = job.State,
                ["python_executable"] = job.Executable, ["cwd"] = job.Cwd,
                ["exit_code"] = job.ExitCode, ["stdout"] = job.Stdout, ["stderr"] = job.Stderr,
                ["stdout_truncated"] = job.StdoutTruncated, ["stderr_truncated"] = job.StderrTruncated,
                ["error"] = job.Error,
                ["elapsed_seconds"] = Math.Round(((job.Finished ?? DateTime.UtcNow) - job.Created).TotalSeconds, 3)
            };
        }
    }

    private sealed class CapturedOutput
    {
        public string Text = "";
        public bool Truncated;
    }

    private static async Task<CapturedOutput> CaptureAsync(StreamReader reader)
    {
        var text = new StringBuilder();
        var buffer = new char[4096];
        bool truncated = false;
        int n;
        while ((n = await reader.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0)
        {
            var take = Math.Min(n, Math.Max(0, OutputLimit - text.Length));
            if (take > 0) text.Append(buffer, 0, take);
            if (take < n) truncated = true;
        }
        return new CapturedOutput { Text = text.ToString(), Truncated = truncated };
    }

    private async Task RunAsync(Job job, string code, int timeout, CancellationToken serverToken)
    {
        var state = "failed";
        string? error = null;
        int? exitCode = null;
        var stdout = new CapturedOutput();
        var stderr = new CapturedOutput();
        string? temporary = null;
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(job.Cancel.Token, serverToken);
        limit.CancelAfter(TimeSpan.FromSeconds(timeout));
        try
        {
            limit.Token.ThrowIfCancellationRequested();
            var cwd = job.Cwd;
            if (cwd == null)
            {
                temporary = Path.Combine(Path.GetTempPath(), "MCPHotplug-Python-" + job.Id);
                Directory.CreateDirectory(temporary);
                cwd = temporary;
                lock (_sync) job.Cwd = cwd;
            }
            using var process = new Process
            {
                StartInfo = new ProcessStartInfo
                {
                    FileName = job.Executable!,
                    Arguments = "-u -X utf8 -",
                    WorkingDirectory = cwd,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Utf8,
                    StandardErrorEncoding = Utf8
                }
            };
            process.StartInfo.EnvironmentVariables["PYTHONIOENCODING"] = "utf-8";
            using var tree = new WindowsJobObject("Python-" + job.Id);
            if (!process.Start()) throw new InvalidOperationException("Python process did not start.");
            try
            {
                // Source is not sent until the interpreter has been assigned to its job.
                tree.Assign(process);
            }
            catch
            {
                try { process.Kill(); } catch { }
                throw;
            }
            using var cancellation = limit.Token.Register(() => { tree.TryTerminateAll(out _); });
            var outputTask = CaptureAsync(process.StandardOutput);
            var errorTask = CaptureAsync(process.StandardError);
            try
            {
                var bytes = Utf8.GetBytes(code);
                await process.StandardInput.BaseStream.WriteAsync(bytes, 0, bytes.Length, limit.Token).ConfigureAwait(false);
                await process.StandardInput.BaseStream.FlushAsync(limit.Token).ConfigureAwait(false);
                // Close the underlying stream (not StreamWriter, which could prepend a BOM).
                process.StandardInput.BaseStream.Close();
            }
            catch (Exception ex) when (ex is IOException || ex is OperationCanceledException || ex is ObjectDisposedException)
            {
                if (!limit.IsCancellationRequested) error = "Could not send Python source: " + ex.Message;
                tree.TryTerminateAll(out _);
            }
            await Task.Run(() => process.WaitForExit()).ConfigureAwait(false);
            exitCode = process.ExitCode;
            // Descendants may still hold stdout/stderr handles; close the entire job first.
            tree.TryTerminateAll(out _);
            stdout = await outputTask.ConfigureAwait(false);
            stderr = await errorTask.ConfigureAwait(false);
            state = exitCode == 0 && error == null ? "completed" : "failed";
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { error = ex.Message; }
        finally
        {
            if (job.Cancel.IsCancellationRequested || serverToken.IsCancellationRequested) state = "cancelled";
            else if (limit.IsCancellationRequested) state = "timed_out";
            if (temporary != null)
            {
                // Do not recursively remove directories containing user-created files.
                try { Directory.Delete(temporary, false); } catch { }
            }
            lock (_sync)
            {
                job.State = state; job.ExitCode = exitCode; job.Error = error;
                job.Stdout = stdout.Text; job.Stderr = stderr.Text;
                job.StdoutTruncated = stdout.Truncated; job.StderrTruncated = stderr.Truncated;
                job.Finished = DateTime.UtcNow;
                job.Done.TrySetResult(true);
            }
        }
    }

    public void CancelAll()
    {
        lock (_sync)
            foreach (var job in _jobs.Values)
                if (!job.Done.Task.IsCompleted) job.Cancel.Cancel();
    }

    public void Dispose()
    {
        lock (_sync)
        {
            _disposed = true;
            CancelAll();
        }
    }
}
