using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Linq;
using System.Net.NetworkInformation;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;
using McpHotplug.Models;

namespace McpHotplug.Services;

public enum TailscaleConnectionPhase
{
    Offline,
    Disconnected,
    Connecting,
    Reconnecting,
    Disconnecting,
    WaitingForLogin,
    WaitingForDeviceApproval,
    WaitingForHttpsSetup,
    WaitingForFunnelApproval,
    WaitingForGateway,
    Connected,
    Error
}

public sealed class TailscaleConnectionManager : IDisposable
{
    private static readonly TimeSpan ConnectionTimeout = TimeSpan.FromMinutes(4);
    private static readonly TimeSpan SetupRetryInterval = TimeSpan.FromSeconds(3);
    private static readonly TimeSpan RecoveryCheckInterval = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan OnlineLocalHealthInterval = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan UiDisconnectGracePeriod = TimeSpan.FromSeconds(5);

    private readonly TailscaleService _service = new();
    private readonly TailscaleSmartRelay _relay = new();
    private readonly AppSettings _settings;
    private readonly Func<bool> _saveSettings;
    private readonly SemaphoreSlim _operationGate = new(1, 1);
    private readonly object _sync = new();
    private readonly CancellationTokenSource _lifetimeCancellation = new();

    private Timer? _monitorTimer;
    private CancellationTokenSource? _activeConnection;
    private TailscaleConnectionPhase _phase;
    private string _statusText;
    private TailscaleRoute? _activeRoute;
    private DateTime _lastRouteVerifiedUtc = DateTime.MinValue;
    private DateTime _lastFailureClassificationUtc = DateTime.MinValue;
    private DateTime _lastSeamlessFailoverUtc = DateTime.MinValue;
    private bool _proxyElevationDeclinedInSession;
    private bool _gatewayReady;
    private bool _started;
    private bool _busy;
    private volatile bool _shutdownStarted;
    private volatile bool _disposed;
    private int _monitorRunning;
    private string _lastOpenedFunnelApprovalUrl = string.Empty;
    private string _lastOpenedHttpsSetupUrl = string.Empty;
    private long _controlplaneFailureSeq;
    private long _handledTunnelFailureSeq;
    private string _controlplaneFailureRouteKey = string.Empty;
    private string _controlplaneFailureReason = string.Empty;

    public TailscaleConnectionManager(AppSettings settings, Func<bool> saveSettings)
    {
        _settings = settings ?? throw new ArgumentNullException(nameof(settings));
        _saveSettings = saveSettings ?? throw new ArgumentNullException(nameof(saveSettings));
        _service.StatusChanged += Service_StatusChanged;
        _service.FunnelAuthorizationRequired += Service_FunnelAuthorizationRequired;
        _relay.RouteFailureDetected += Relay_RouteFailureDetected;
        _relay.ControlplaneTunnelFailed += Relay_ControlplaneTunnelFailed;

        NetworkChange.NetworkAddressChanged += OnNetworkAddressChanged;
        SystemEvents.PowerModeChanged += OnPowerModeChanged;

        // If the Windows Tailscale service is already configured to use our local Smart-Relay,
        // start it immediately so even an inactive Funnel profile never breaks the service's network.
        // Only prewarm in background when Funnel auto-connect is disabled; otherwise ReconcileAsync
        // handles route selection under _operationGate without racing or aborting active tunnels.
        if (TailscaleService.IsServiceProxyConfiguredForRelay())
        {
            try
            {
                _relay.EnsureStarted(retryTimeoutMs: 450);
                if (!_settings.TailscaleFunnelEnabled)
                    _ = PrewarmRelayRouteAsync(_lifetimeCancellation.Token);
            }
            catch (Exception ex) { ErrorLog.Write("TailscaleRelay.Startup", ex); }
        }

        if (_settings.TailscaleFunnelEnabled)
        {
            _phase = TailscaleConnectionPhase.Offline;
            _statusText = I18n.Tr(
                "ОФЛАЙН · Онлайн-доступ настроен, выполняется проверка подключения…",
                "OFFLINE · Online access is configured, verifying connection…");
        }
        else if (_service.IsInitialSetupComplete)
        {
            _phase = TailscaleConnectionPhase.Disconnected;
            _statusText = I18n.Tr(
                "ОТКЛЮЧЕНО · Онлайн-доступ ранее настраивался, но сейчас выключен.",
                "DISCONNECTED · Online access was configured before, but is currently turned off.");
        }
        else
        {
            _phase = TailscaleConnectionPhase.Offline;
            _statusText = I18n.Tr(
                "ОФЛАЙН · Онлайн-доступ ещё не настраивался. Локальная работа доступна.",
                "OFFLINE · Online access has not been configured. Local operation is available.");
        }
    }

    public event EventHandler? StatusChanged;

    public TailscaleConnectionPhase Phase { get { lock (_sync) return _phase; } }
    public string StatusText { get { lock (_sync) return _statusText; } }
    public string? PublicUrl => IsConnected ? _service.PublicUrl : null;
    public bool IsConnected => Phase == TailscaleConnectionPhase.Connected && _service.IsPublished;
    public bool IsEnabled => _settings.TailscaleFunnelEnabled;
    public bool IsInitialSetupComplete => _service.IsInitialSetupComplete;
    public bool IsBusy { get { lock (_sync) return _busy; } }

    public void Start(bool gatewayReady)
    {
        ThrowIfDisposed();
        if (_shutdownStarted) return;
        _gatewayReady = gatewayReady;
        _started = true;

        if (!_settings.TailscaleFunnelEnabled)
            return;

        if (!IsInitialSetupComplete)
        {
            SetStatus(TailscaleConnectionPhase.Offline, I18n.Tr(
                "ОФЛАЙН · Требуется первичная настройка онлайн-доступа.",
                "OFFLINE · Initial online access setup is required."));
            return;
        }

        if (!gatewayReady)
        {
            SetStatus(TailscaleConnectionPhase.WaitingForGateway, I18n.Tr(
                "ОЖИДАНИЕ · Локальный MCP-шлюз ещё не готов.",
                "WAITING · The local MCP gateway is not ready yet."));
            return;
        }

        ScheduleMonitor(TimeSpan.Zero);
    }

    public void NotifyGatewayAvailability(bool ready)
    {
        if (_disposed || _shutdownStarted || _gatewayReady == ready)
            return;

        _gatewayReady = ready;
        if (!_started || !_settings.TailscaleFunnelEnabled)
            return;

        if (!ready)
        {
            StopMonitor();
            _ = StopForGatewayUnavailableAsync();
            return;
        }

        if (IsInitialSetupComplete)
            ScheduleMonitor(TimeSpan.FromMilliseconds(500));
    }

    public async Task ToggleConnectionAsync()
    {
        ThrowIfDisposed();
        if (_shutdownStarted) return;

        bool busy;
        lock (_sync) busy = _busy;
        if (busy) return;

        if (IsConnected || (_settings.TailscaleFunnelEnabled && IsInitialSetupComplete))
            await DisconnectAsync();
        else
            await ConnectAsync();
    }

    public async Task ShutdownAsync()
    {
        if (_disposed || _shutdownStarted)
            return;

        _shutdownStarted = true;
        _lifetimeCancellation.Cancel();
        StopMonitor();
        UnsubscribeSystemEvents();

        CancellationTokenSource? activeConnection;
        lock (_sync) activeConnection = _activeConnection;
        // The connection can finish and dispose its CTS after the snapshot.
        try { activeConnection?.Cancel(); } catch (ObjectDisposedException) { }

        var acquired = await _operationGate.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
        if (!acquired)
        {
            try { await _service.DisableManagedFunnelBestEffortAsync().ConfigureAwait(false); } catch { }
            CleanupOwnedResources();
            return;
        }

        try
        {
            try { await _service.StopHostingAsync().ConfigureAwait(false); }
            finally { CleanupOwnedResources(); }
        }
        finally
        {
            _operationGate.Release();
        }
    }

    private async Task ConnectAsync()
    {
        if (!await _operationGate.WaitAsync(0))
            return;

        _proxyElevationDeclinedInSession = false;
        StopMonitor();

        var cancellation = new CancellationTokenSource();
        lock (_sync)
        {
            _activeConnection = cancellation;
            _busy = true;
        }
        RaiseStatusChanged();

        try
        {
            // Persist user's intent to stay connected if initial setup is already complete,
            // so transient network errors automatically trigger the 10s recovery timer.
            if (IsInitialSetupComplete && !_settings.TailscaleFunnelEnabled)
            {
                _settings.TailscaleFunnelEnabled = true;
                if (!_saveSettings())
                {
                    _settings.TailscaleFunnelEnabled = false;
                    throw new InvalidOperationException(I18n.Tr(
                        "Не удалось сохранить включение онлайн-доступа.",
                        "Could not save the online access setting."));
                }
            }

            SetStatus(TailscaleConnectionPhase.Connecting, I18n.Tr(
                "ПОДКЛЮЧЕНИЕ · Проверяю состояние Tailscale…",
                "CONNECTING · Checking Tailscale status…"));
            var clientTask = _service.LaunchClientAsync(cancellation.Token);
            var liveTask = _service.GetLiveStatusAsync(cancellation.Token);
            await Task.WhenAll(clientTask, liveTask);

            var liveNow = liveTask.Result;
            var relayConfigured = TailscaleService.IsServiceProxyConfiguredForRelay();
            if (ErrorLog.Enabled)
            {
                var healthText = liveNow.Health.Count > 0 ? string.Join("; ", liveNow.Health) : "none";
                ErrorLog.LogConnection(
                    $"[Tailscale][Connect] Live status: reachable={liveNow.DaemonReachable}, state={liveNow.BackendState}, " +
                    $"online={liveNow.SelfOnline}, ip={liveNow.Ipv4}, fatalHealth={liveNow.HasFatalHealthError}, " +
                    $"relayConfigured={relayConfigured}, relayRunning={_relay.IsRunning}, health=[{healthText}]");
            }
            if (liveNow.IsTailnetOnline && (!relayConfigured || _relay.IsRunning))
            {
                // Daemon is already online on the active route: do NOT re-race or tear down its live tunnels!
                if (_activeRoute == null)
                {
                    _activeRoute = relayConfigured ? _relay.CurrentRoute : TailscaleRoute.Direct;
                    _lastRouteVerifiedUtc = DateTime.UtcNow;
                }
            }
            else
            {
                SetStatus(TailscaleConnectionPhase.Connecting, I18n.Tr(
                    "ПОДКЛЮЧЕНИЕ · Подбираю рабочий маршрут к Tailscale…",
                    "CONNECTING · Probing best route to Tailscale…"));
                await EnsureRouteAndRelayReadyAsync(allowElevation: true, forceClassify: true, cancellation.Token);
            }

            await RunConnectionFlowAsync(allowElevation: true, cancellation.Token, prelaunchedClientAlreadyRunning: clientTask.Result);
            cancellation.Token.ThrowIfCancellationRequested();

            var previousEnabled = _settings.TailscaleFunnelEnabled;
            _settings.TailscaleFunnelEnabled = true;
            if (!_saveSettings())
            {
                _settings.TailscaleFunnelEnabled = previousEnabled;
                throw new InvalidOperationException(I18n.Tr(
                    "Не удалось сохранить настройку онлайн-доступа. Проверьте права на папку Config.",
                    "Could not save the online access setting. Check write permissions for the Config folder."));
            }

            if (!_gatewayReady)
            {
                SetStatus(TailscaleConnectionPhase.WaitingForGateway, I18n.Tr(
                    "ПОДКЛЮЧЕНО · Ожидаю готовности локального MCP-шлюза для запуска Funnel.",
                    "CONNECTED · Waiting for the local MCP gateway before starting Funnel."));
                return;
            }

            SetStatus(TailscaleConnectionPhase.Connecting, I18n.Tr(
                "Запускаю публичный HTTPS-туннель…",
                "Starting the public HTTPS tunnel…"));
            cancellation.Token.ThrowIfCancellationRequested();
            await _service.StartHostingAsync(_activeRoute ?? TailscaleRoute.Direct, cancellation.Token);
            _handledTunnelFailureSeq = SnapshotControlplaneFailure().Seq;
            SetStatus(TailscaleConnectionPhase.Connected, BuildConnectedStatusText());
            ScheduleMonitor(OnlineLocalHealthInterval);
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
        {
            try { await _service.StopHostingAsync(); } catch { }
            var phase = IsInitialSetupComplete ? TailscaleConnectionPhase.Disconnected : TailscaleConnectionPhase.Offline;
            SetStatus(phase, I18n.Tr("ПОДКЛЮЧЕНИЕ ОТМЕНЕНО.", "CONNECTION CANCELED."));
        }
        catch (Exception exception)
        {
            SetStatus(TailscaleConnectionPhase.Error,
                I18n.Tr("ОШИБКА ПОДКЛЮЧЕНИЯ · ", "CONNECTION ERROR · ") + exception.Message);
            ErrorLog.Write("TailscaleConnectionManager.Connect", exception);
            // If online access is already enabled by user, keep retrying every 10s automatically.
            if (_settings.TailscaleFunnelEnabled && IsInitialSetupComplete && _gatewayReady)
                ScheduleMonitor(RecoveryCheckInterval);
        }
        finally
        {
            lock (_sync)
            {
                if (ReferenceEquals(_activeConnection, cancellation))
                    _activeConnection = null;
                _busy = false;
            }
            cancellation.Dispose();
            _operationGate.Release();
            RaiseStatusChanged();
        }
    }

    /// <summary>
    /// Races Direct vs all system/env HTTP & SOCKS5 proxies against controlplane.tailscale.com.
    /// Automatically switches Smart-Relay route and configures the Windows Tailscale service once if needed.
    /// </summary>
    private async Task PrewarmRelayRouteAsync(CancellationToken cancellationToken)
    {
        try
        {
            var probe = await TailscaleNetworkProbe
                .RaceBestRouteAsync(preferredRoute: null, classifyOnFailure: false, cancellationToken)
                .ConfigureAwait(false);
            if (!probe.Success || probe.WinningRoute == null || _disposed || _shutdownStarted)
                return;

            // Never override _activeRoute or abort tunnels if ConnectAsync / ReconcileAsync is running.
            if (!await _operationGate.WaitAsync(0, cancellationToken).ConfigureAwait(false))
                return;
            try
            {
                if (_disposed || _shutdownStarted || _activeRoute != null)
                    return;

                var winner = probe.WinningRoute;
                _activeRoute = winner;
                _lastRouteVerifiedUtc = DateTime.UtcNow;
                if (_relay.IsRunning)
                    _relay.SetRoute(winner, abortExistingTunnels: true);
            }
            finally
            {
                _operationGate.Release();
            }
        }
        catch { }
    }

    private async Task<TailscaleRouteProbeResult> EnsureRouteAndRelayReadyAsync(
        bool allowElevation,
        bool forceClassify,
        CancellationToken cancellationToken,
        ISet<string>? excludedRouteKeys = null)
    {
        var hasExclusions = excludedRouteKeys != null && excludedRouteKeys.Count > 0;
        var cachedRoute = _activeRoute;
        if (!forceClassify && !hasExclusions && cachedRoute != null &&
            DateTime.UtcNow - _lastRouteVerifiedUtc < TimeSpan.FromSeconds(15))
        {
            var relayReady = TailscaleService.IsServiceProxyConfiguredForRelay();
            var mlkemReady = !cachedRoute.IsDpiSafeDirect || TailscaleService.IsServiceMlkemDisabled();
            if (((relayReady && _relay.IsRunning) || (!relayReady && cachedRoute.Kind == TailscaleRouteKind.Direct)) && mlkemReady)
            {
                return new TailscaleRouteProbeResult
                {
                    Success = true,
                    WinningRoute = cachedRoute,
                    DiagnosticMessage = $"Using freshly verified route {cachedRoute}."
                };
            }
        }

        var preferred = (cachedRoute != null && (!hasExclusions || !excludedRouteKeys!.Contains(cachedRoute.Key)))
            ? cachedRoute
            : null;
        var shouldClassify = forceClassify || (DateTime.UtcNow - _lastFailureClassificationUtc >= TimeSpan.FromSeconds(25));
        var probe = await TailscaleNetworkProbe
            .RaceBestRouteAsync(preferred, shouldClassify, cancellationToken, excludedRouteKeys)
            .ConfigureAwait(false);

        if (!probe.Success || probe.WinningRoute == null)
        {
            if (shouldClassify) _lastFailureClassificationUtc = DateTime.UtcNow;
            throw new InvalidOperationException(probe.UserMessage);
        }

        var winner = probe.WinningRoute;
        var previousRoute = _activeRoute;
        _activeRoute = winner;
        _lastRouteVerifiedUtc = DateTime.UtcNow;

        var serviceUsesRelay = TailscaleService.IsServiceProxyConfiguredForRelay();
        var serviceMlkemDisabled = TailscaleService.IsServiceMlkemDisabled();
        if (ErrorLog.Enabled)
            ErrorLog.LogConnection($"[Tailscale][Route] Selected={winner} (prev={previousRoute?.DisplayName ?? "none"}, latency={probe.LatencyMs}ms, serviceUsesRelay={serviceUsesRelay}, mlkemDisabled={serviceMlkemDisabled})");

        if (serviceUsesRelay || winner.Kind != TailscaleRouteKind.Direct)
        {
            _relay.EnsureStarted(retryTimeoutMs: 2000);
            _relay.SetRoute(winner, abortExistingTunnels: !winner.Equals(previousRoute));
        }

        var needsServiceSetup =
            (winner.Kind != TailscaleRouteKind.Direct && !serviceUsesRelay) ||
            (winner.IsDpiSafeDirect && !serviceMlkemDisabled);

        if (needsServiceSetup)
        {
            if (!allowElevation || _proxyElevationDeclinedInSession)
            {
                throw new InvalidOperationException(I18n.Tr(
                    $"Найден рабочий маршрут ({winner.DisplayName}), но для его подключения к службе Tailscale требуется однократное подтверждение прав администратора (нажмите «Подключить»).",
                    $"Working route found ({winner.DisplayName}), but one-time administrator confirmation is required to route the Tailscale service (click Connect)."));
            }

            try
            {
                await _service.EnsureServiceProxyConfiguredAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (IsElevationCanceled(ex))
            {
                _proxyElevationDeclinedInSession = true;
                throw new InvalidOperationException(I18n.Tr(
                    "Запрос прав администратора отменён. Без однократной настройки прокси служба Tailscale не сможет использовать выбранный маршрут.",
                    "Administrator prompt was canceled. Without one-time proxy setup, the Tailscale service cannot use the selected route."));
            }
        }

        return probe;
    }

    private async Task RunConnectionFlowAsync(
        bool allowElevation,
        CancellationToken cancellationToken,
        bool? prelaunchedClientAlreadyRunning = null,
        Func<bool>? shouldPublishTransientStatus = null)
    {
        void SetTransientStatus(TailscaleConnectionPhase phase, string message)
        {
            if (shouldPublishTransientStatus == null || shouldPublishTransientStatus())
                SetStatus(phase, message);
        }

        lock (_sync)
        {
            _lastOpenedFunnelApprovalUrl = string.Empty;
            _lastOpenedHttpsSetupUrl = string.Empty;
        }
        var deadline = DateTime.UtcNow.Add(ConnectionTimeout);

        bool clientAlreadyRunning;
        if (prelaunchedClientAlreadyRunning.HasValue)
        {
            clientAlreadyRunning = prelaunchedClientAlreadyRunning.Value;
        }
        else
        {
            SetTransientStatus(TailscaleConnectionPhase.Connecting, I18n.Tr(
                "ЗАПУСК · Проверяю клиент Tailscale в системном трее…",
                "STARTING · Checking the Tailscale system-tray client…"));
            clientAlreadyRunning = await _service.LaunchClientAsync(cancellationToken);
        }

        var loginUrlOpened = string.Empty;
        var loginRequestAttempted = false;
        var pendingSince = DateTime.MinValue;
        var offlineSince = DateTime.MinValue;
        var routeActivatedUtc = DateTime.UtcNow;
        var failureSeqAtRouteStart = SnapshotControlplaneFailure().Seq;
        var baselineHealthMsg = string.Empty;
        var wakeAttemptedForCurrentRoute = false;
        var failedTailnetRouteKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var deviceApprovalPageOpened = false;
        var lastLoggedDetail = string.Empty;
        var lastLoggedRouteKey = string.Empty;

        while (DateTime.UtcNow < deadline)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var result = await _service.CheckConnectionAsync(cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();

            if (result.IsConnected)
                return;

            var details = result.Details ?? string.Empty;

            if (details.StartsWith("TAILNET_OFFLINE|", StringComparison.Ordinal))
            {
                var now = DateTime.UtcNow;
                var firstOfflinePoll = offlineSince == DateTime.MinValue;
                var msg = details.Substring("TAILNET_OFFLINE|".Length).Trim();
                if (firstOfflinePoll)
                {
                    offlineSince = now;
                    routeActivatedUtc = now;
                    baselineHealthMsg = msg;
                    failureSeqAtRouteStart = SnapshotControlplaneFailure().Seq;
                }

                var routeLabel = (_activeRoute ?? TailscaleRoute.Direct).DisplayName;
                var currentRouteKey = (_activeRoute ?? TailscaleRoute.Direct).Key;
                SetTransientStatus(TailscaleConnectionPhase.Reconnecting, I18n.Tr(
                    $"ПЕРЕПОДКЛЮЧЕНИЕ · Вывожу Tailscale в сеть ({routeLabel})…",
                    $"RECONNECTING · Bringing Tailscale online ({routeLabel})…"));

                if (ErrorLog.Enabled && (firstOfflinePoll || !string.Equals(msg, lastLoggedDetail, StringComparison.Ordinal) || !string.Equals(currentRouteKey, lastLoggedRouteKey, StringComparison.Ordinal)))
                {
                    lastLoggedDetail = msg;
                    lastLoggedRouteKey = currentRouteKey;
                    ErrorLog.LogConnection(
                        $"[Tailscale][Flow] TAILNET_OFFLINE on route={routeLabel} " +
                        $"(routeElapsed={(now - routeActivatedUtc).TotalSeconds:F1}s, " +
                        $"totalElapsed={(now - offlineSince).TotalSeconds:F1}s): {msg}");
                }

                if (firstOfflinePoll)
                {
                    var prevRoute = _activeRoute;
                    var probe = await EnsureRouteAndRelayReadyAsync(
                        allowElevation,
                        forceClassify: false,
                        cancellationToken,
                        failedTailnetRouteKeys).ConfigureAwait(false);
                    var routeChanged = probe.WinningRoute != null && !probe.WinningRoute.Equals(prevRoute);
                    if (routeChanged)
                    {
                        routeActivatedUtc = DateTime.UtcNow;
                        failureSeqAtRouteStart = SnapshotControlplaneFailure().Seq;
                        baselineHealthMsg = msg;
                    }

                    // Only nudge tailscaled out of its backoff timer if the route changed or daemon already holds a prior error.
                    if ((routeChanged || LooksLikeDaemonBackoffError(msg)) && !wakeAttemptedForCurrentRoute)
                    {
                        wakeAttemptedForCurrentRoute = true;
                        var wakeSw = Stopwatch.StartNew();
                        if (ErrorLog.Enabled)
                            ErrorLog.LogConnection($"[Tailscale][Flow] Waking daemon (down->up) for route={(_activeRoute ?? TailscaleRoute.Direct).DisplayName}…");
                        var woken = await _service.WakeDaemonReconnectAsync(cancellationToken).ConfigureAwait(false);
                        if (ErrorLog.Enabled)
                            ErrorLog.LogConnection($"[Tailscale][Flow] WakeDaemonReconnect finished (ok={woken}) in {wakeSw.ElapsedMilliseconds}ms.");
                        await Task.Delay(TimeSpan.FromMilliseconds(500), cancellationToken);
                        continue;
                    }
                }
                else if (_activeRoute != null)
                {
                    // Data-driven failover: only demote the active route on an observed failure signal
                    // (Relay controlplane/DERP tunnel failure, new daemon transport error, or full TCP retransmit watchdog).
                    string? failoverReason = null;
                    var cpFail = SnapshotControlplaneFailure();
                    if (cpFail.Seq > failureSeqAtRouteStart &&
                        string.Equals(cpFail.RouteKey, _activeRoute.Key, StringComparison.OrdinalIgnoreCase))
                    {
                        failoverReason = "relay_tunnel_failed: " + cpFail.Reason;
                    }
                    else if (!string.Equals(msg, baselineHealthMsg, StringComparison.Ordinal) &&
                             LooksLikeDaemonTransportError(msg))
                    {
                        failoverReason = "daemon_transport_error: " + msg;
                    }
                    else if (now - routeActivatedUtc >= TimeSpan.FromSeconds(22))
                    {
                        failoverReason = "no_online_progress_22s";
                    }

                    if (failoverReason != null)
                    {
                        failedTailnetRouteKeys.Add(_activeRoute.Key);
                        if (ErrorLog.Enabled)
                        {
                            ErrorLog.LogConnection(
                                $"[Tailscale][Flow] Failover: demoting route={_activeRoute} after {(now - routeActivatedUtc).TotalSeconds:F1}s " +
                                $"(reason={failoverReason}). Excluded=[{string.Join(", ", failedTailnetRouteKeys)}]");
                        }
                        await EnsureRouteAndRelayReadyAsync(
                            allowElevation,
                            forceClassify: false,
                            cancellationToken,
                            failedTailnetRouteKeys).ConfigureAwait(false);
                        routeActivatedUtc = DateTime.UtcNow;
                        failureSeqAtRouteStart = SnapshotControlplaneFailure().Seq;
                        baselineHealthMsg = msg;
                        wakeAttemptedForCurrentRoute = true;

                        var wakeSw = Stopwatch.StartNew();
                        if (ErrorLog.Enabled)
                            ErrorLog.LogConnection($"[Tailscale][Flow] Waking daemon (down->up) after failover to route={(_activeRoute ?? TailscaleRoute.Direct).DisplayName}…");
                        var woken = await _service.WakeDaemonReconnectAsync(cancellationToken).ConfigureAwait(false);
                        if (ErrorLog.Enabled)
                            ErrorLog.LogConnection($"[Tailscale][Flow] WakeDaemonReconnect finished (ok={woken}) in {wakeSw.ElapsedMilliseconds}ms.");
                        await Task.Delay(TimeSpan.FromMilliseconds(500), cancellationToken);
                        continue;
                    }

                    if (!wakeAttemptedForCurrentRoute && LooksLikeDaemonBackoffError(msg))
                    {
                        wakeAttemptedForCurrentRoute = true;
                        var wakeSw = Stopwatch.StartNew();
                        if (ErrorLog.Enabled)
                            ErrorLog.LogConnection($"[Tailscale][Flow] Waking daemon (down->up) from backoff for route={_activeRoute.DisplayName}…");
                        var woken = await _service.WakeDaemonReconnectAsync(cancellationToken).ConfigureAwait(false);
                        if (ErrorLog.Enabled)
                            ErrorLog.LogConnection($"[Tailscale][Flow] WakeDaemonReconnect finished (ok={woken}) in {wakeSw.ElapsedMilliseconds}ms.");
                        await Task.Delay(TimeSpan.FromMilliseconds(500), cancellationToken);
                        continue;
                    }
                }

                if (DateTime.UtcNow - offlineSince >= TimeSpan.FromSeconds(45))
                {
                    if (ErrorLog.Enabled)
                        ErrorLog.LogConnection($"[Tailscale][Flow] TAILNET_OFFLINE timed out after 45s: {msg}");
                    throw new TimeoutException(msg);
                }

                await Task.Delay(TimeSpan.FromMilliseconds(900), cancellationToken);
                continue;
            }
            else if (details.StartsWith("DEVICE_LOGIN_REQUIRED|", StringComparison.Ordinal))
            {
                pendingSince = DateTime.MinValue;
                offlineSince = DateTime.MinValue;
                var payload = details.Substring("DEVICE_LOGIN_REQUIRED|".Length);
                var separator = payload.IndexOfAny(new[] { '\r', '\n' });
                var authUrl = separator >= 0 ? payload.Substring(0, separator).Trim() : payload.Trim();

                if (string.IsNullOrWhiteSpace(authUrl) && string.IsNullOrWhiteSpace(loginUrlOpened) && !loginRequestAttempted)
                {
                    loginRequestAttempted = true;
                    SetStatus(TailscaleConnectionPhase.WaitingForLogin, I18n.Tr(
                        "АВТОРИЗАЦИЯ · Получаю ссылку для входа в аккаунт Tailscale…",
                        "AUTHENTICATION · Requesting a Tailscale sign-in link…"));
                    try { authUrl = await _service.BeginLoginAsync(cancellationToken); }
                    catch (TimeoutException) { authUrl = string.Empty; }
                }
                else if (!string.IsNullOrWhiteSpace(authUrl))
                {
                    loginRequestAttempted = true;
                }

                if (!string.IsNullOrWhiteSpace(authUrl) && !string.Equals(authUrl, loginUrlOpened, StringComparison.Ordinal))
                {
                    if (!Uri.TryCreate(authUrl, UriKind.Absolute, out var loginUri) ||
                        !string.Equals(loginUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase) ||
                        !string.Equals(loginUri.Host, "login.tailscale.com", StringComparison.OrdinalIgnoreCase) ||
                        !loginUri.AbsolutePath.StartsWith("/a/", StringComparison.OrdinalIgnoreCase))
                    {
                        throw new InvalidOperationException("Tailscale вернул некорректную ссылку авторизации: " + authUrl);
                    }
                    Process.Start(new ProcessStartInfo { FileName = loginUri.AbsoluteUri, UseShellExecute = true });
                    loginUrlOpened = loginUri.AbsoluteUri;
                }

                SetStatus(TailscaleConnectionPhase.WaitingForLogin, string.IsNullOrWhiteSpace(loginUrlOpened)
                    ? I18n.Tr("ОЖИДАНИЕ ВХОДА · Войдите в аккаунт Tailscale из системного трея.", "WAITING FOR SIGN-IN · Sign in to Tailscale from the system tray.")
                    : I18n.Tr("АВТОРИЗАЦИЯ · Открыл ссылку входа Tailscale. После входа продолжу автоматически.", "AUTHENTICATION · Opened Tailscale sign-in link. Will continue automatically."));
            }
            else if (details.StartsWith("DEVICE_STATE_PENDING|", StringComparison.Ordinal))
            {
                if (pendingSince == DateTime.MinValue) pendingSince = DateTime.UtcNow;
                SetTransientStatus(TailscaleConnectionPhase.Connecting, I18n.Tr(
                    "ОЖИДАНИЕ · Служба Tailscale инициализируется…",
                    "WAITING · Tailscale daemon is initializing…"));
                if (DateTime.UtcNow - pendingSince >= TimeSpan.FromSeconds(35))
                    throw new TimeoutException(details.Substring("DEVICE_STATE_PENDING|".Length).Trim());
            }
            else if (details.StartsWith("DEVICE_NOT_CONNECTED|", StringComparison.Ordinal))
            {
                if (pendingSince == DateTime.MinValue) pendingSince = DateTime.UtcNow;
                SetStatus(TailscaleConnectionPhase.WaitingForLogin, I18n.Tr(
                    clientAlreadyRunning
                        ? "ОЖИДАНИЕ ПОДКЛЮЧЕНИЯ · Откройте Tailscale в трее и нажмите Connect."
                        : "ОЖИДАНИЕ ПОДКЛЮЧЕНИЯ · Нажмите Connect в клиенте Tailscale.",
                    clientAlreadyRunning
                        ? "WAITING FOR CONNECTION · Open Tailscale in the tray and select Connect."
                        : "WAITING FOR CONNECTION · Select Connect in the Tailscale client."));
                if (DateTime.UtcNow - pendingSince >= TimeSpan.FromSeconds(45))
                    throw new TimeoutException(details.Substring("DEVICE_NOT_CONNECTED|".Length).Trim());
            }
            else if (details.StartsWith("DEVICE_APPROVAL_REQUIRED|", StringComparison.Ordinal))
            {
                pendingSince = DateTime.MinValue;
                if (!deviceApprovalPageOpened)
                {
                    Process.Start(new ProcessStartInfo { FileName = "https://console.tailscale.com/admin/machines", UseShellExecute = true });
                    deviceApprovalPageOpened = true;
                }
                SetStatus(TailscaleConnectionPhase.WaitingForDeviceApproval, I18n.Tr(
                    "ОДОБРЕНИЕ УСТРОЙСТВА · Подтвердите устройство в Tailscale Admin Console → Machines.",
                    "DEVICE APPROVAL · Approve this device in Tailscale Admin Console → Machines."));
            }
            else if (details.StartsWith("HTTPS_SETUP_REQUIRED|", StringComparison.Ordinal))
            {
                pendingSince = DateTime.MinValue;
                var payload = details.Substring("HTTPS_SETUP_REQUIRED|".Length);
                var sep = payload.IndexOfAny(new[] { '\r', '\n' });
                var url = sep >= 0 ? payload.Substring(0, sep).Trim() : payload.Trim();
                if (!OpenHttpsSetupPage(url))
                    throw new InvalidOperationException("Не удалось открыть ссылку включения HTTPS Tailscale.");
                SetStatus(TailscaleConnectionPhase.WaitingForHttpsSetup, I18n.Tr(
                    "НАСТРОЙКА HTTPS · Включите HTTPS-сертификаты в Tailscale. Продолжу автоматически.",
                    "HTTPS SETUP · Enable HTTPS certificates in Tailscale. Will continue automatically."));
            }
            else if (details.StartsWith("FUNNEL_AUTHORIZATION_REQUIRED|", StringComparison.Ordinal))
            {
                pendingSince = DateTime.MinValue;
                var payload = details.Substring("FUNNEL_AUTHORIZATION_REQUIRED|".Length);
                var sep = payload.IndexOfAny(new[] { '\r', '\n' });
                var url = sep >= 0 ? payload.Substring(0, sep).Trim() : payload.Trim();
                if (!OpenFunnelApprovalPage(url))
                    throw new InvalidOperationException("Не удалось открыть ссылку разрешения Tailscale Funnel.");
                SetStatus(TailscaleConnectionPhase.WaitingForFunnelApproval, I18n.Tr(
                    "РАЗРЕШЕНИЕ FUNNEL · Нажмите Enable на открывшейся странице Tailscale. Продолжу автоматически.",
                    "FUNNEL APPROVAL · Click Enable on the opened Tailscale page. Will continue automatically."));
            }
            else if (details.StartsWith("SETUP_FAILED|", StringComparison.Ordinal))
            {
                throw new InvalidOperationException(details.Substring("SETUP_FAILED|".Length));
            }
            else
            {
                throw new InvalidOperationException(details);
            }

            await Task.Delay(SetupRetryInterval, cancellationToken);
        }

        throw new TimeoutException(I18n.Tr(
            "Время ожидания подключения истекло.",
            "Connection timed out."));
    }

    private async Task DisconnectAsync()
    {
        if (!await _operationGate.WaitAsync(0))
            return;

        lock (_sync) _busy = true;
        RaiseStatusChanged();
        try
        {
            SetStatus(TailscaleConnectionPhase.Disconnecting, I18n.Tr(
                "ОТКЛЮЧЕНИЕ · Останавливаю Funnel…",
                "DISCONNECTING · Stopping Funnel…"));

            var previousEnabled = _settings.TailscaleFunnelEnabled;
            _settings.TailscaleFunnelEnabled = false;
            if (!_saveSettings())
            {
                _settings.TailscaleFunnelEnabled = previousEnabled;
                throw new InvalidOperationException(I18n.Tr(
                    "Не удалось сохранить отключение онлайн-доступа.",
                    "Could not save the online access setting."));
            }

            // User explicitly disconnected -> completely stop the 10s recovery loop.
            StopMonitor();
            await _service.StopHostingAsync().ConfigureAwait(false);
            SetStatus(TailscaleConnectionPhase.Disconnected, I18n.Tr(
                "ОТКЛЮЧЕНО · Локальный MCP Hotplug продолжает работать.",
                "DISCONNECTED · Local MCP Hotplug remains available."));
            ErrorLog.LogConnection(I18n.Tr("Tailscale Funnel отключён пользователем.", "Tailscale Funnel disabled by user."));
        }
        catch (Exception exception)
        {
            SetStatus(TailscaleConnectionPhase.Error, I18n.Tr("ОШИБКА ОТКЛЮЧЕНИЯ · ", "DISCONNECT ERROR · ") + exception.Message);
            ErrorLog.Write("TailscaleConnectionManager.Disconnect", exception);
        }
        finally
        {
            lock (_sync) _busy = false;
            _operationGate.Release();
            RaiseStatusChanged();
        }
    }

    private void ScheduleMonitor(TimeSpan delay)
    {
        if (_disposed || _shutdownStarted || !_settings.TailscaleFunnelEnabled || !_gatewayReady || !IsInitialSetupComplete)
            return;

        lock (_sync)
        {
            if (_monitorTimer == null)
                _monitorTimer = new Timer(MonitorTimer_Tick, null, delay, Timeout.InfiniteTimeSpan);
            else
                _monitorTimer.Change(delay, Timeout.InfiniteTimeSpan);
        }
    }

    private void StopMonitor()
    {
        lock (_sync)
        {
            _monitorTimer?.Dispose();
            _monitorTimer = null;
        }
    }

    private void MonitorTimer_Tick(object? state)
    {
        if (_shutdownStarted || _disposed) return;
        _ = ReconcileAsync(_lifetimeCancellation.Token);
    }

    private static CancellationTokenSource StartUiReconnectingGraceTimer(
        Action onGraceElapsed,
        TimeSpan gracePeriod,
        CancellationToken cancellationToken)
    {
        var graceCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var token = graceCts.Token;
        _ = Task.Run(async () =>
        {
            try
            {
                if (gracePeriod > TimeSpan.Zero)
                    await Task.Delay(gracePeriod, token).ConfigureAwait(false);
                if (!token.IsCancellationRequested)
                    onGraceElapsed();
            }
            catch (OperationCanceledException) { }
            catch { }
        }, CancellationToken.None);
        return graceCts;
    }

    private async Task<(bool Switched, bool Healthy)> TrySeamlessRouteSwitchAsync(
        TailscaleRoute failedRoute,
        string failureReason,
        CancellationToken cancellationToken)
    {
        if (ErrorLog.Enabled)
            ErrorLog.LogConnection($"[Tailscale][Failover] Critical tunnel failure on {failedRoute} ({failureReason}); probing alternative routes without stopping Funnel…");

        var excluded = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { failedRoute.Key };
        var altProbe = await TailscaleNetworkProbe
            .RaceBestRouteAsync(preferredRoute: null, classifyOnFailure: false, cancellationToken, excluded)
            .ConfigureAwait(false);

        if (altProbe.Success && altProbe.WinningRoute != null)
        {
            var winner = altProbe.WinningRoute;
            var serviceUsesRelay = TailscaleService.IsServiceProxyConfiguredForRelay();
            var serviceMlkemDisabled = TailscaleService.IsServiceMlkemDisabled();
            var needsServiceSetup =
                (winner.Kind != TailscaleRouteKind.Direct && !serviceUsesRelay) ||
                (winner.IsDpiSafeDirect && !serviceMlkemDisabled);

            if (!needsServiceSetup)
            {
                _activeRoute = winner;
                _lastRouteVerifiedUtc = DateTime.UtcNow;
                if (serviceUsesRelay || winner.Kind != TailscaleRouteKind.Direct)
                {
                    _relay.EnsureStarted(retryTimeoutMs: 1500);
                    _relay.SetRoute(winner, abortExistingTunnels: true);
                }

                ErrorLog.LogConnection($"[Tailscale][Failover] Switched route on the fly: {failedRoute} -> {winner} (reason={failureReason}, latency={altProbe.LatencyMs}ms, Funnel kept alive).");

                // Give tailscaled a brief window to finish reconnecting over the new route before falling back to full reconcile.
                await Task.Delay(TimeSpan.FromMilliseconds(1000), cancellationToken).ConfigureAwait(false);
                var postSwitchHealth = await _service.CheckRealOnlineHealthAsync(cancellationToken).ConfigureAwait(false);
                if (postSwitchHealth.Healthy)
                    return (true, true);

                await Task.Delay(TimeSpan.FromMilliseconds(1200), cancellationToken).ConfigureAwait(false);
                postSwitchHealth = await _service.CheckRealOnlineHealthAsync(cancellationToken).ConfigureAwait(false);
                return (true, postSwitchHealth.Healthy);
            }
        }

        // Do not spend an extra 3s re-probing the failed route here: the caller immediately checks local
        // daemon health (~80ms) and, if offline, runs a single full-candidate race.
        return (false, false);
    }

    /// <summary>
    /// Single-flight background loop:
    /// - While Online: performs lightweight local daemon/funnel checks and handles live Smart-Relay
    ///   controlplane/DERP failure signals by switching routes on the fly without tearing down Funnel.
    /// - Uses a 5-second UI grace window before shifting out of Connected into Reconnecting so brief
    ///   route failovers stay invisible and active client requests are not aborted by Funnel shutdown.
    /// </summary>
    private async Task ReconcileAsync(CancellationToken cancellationToken)
    {
        if (_disposed || _shutdownStarted || cancellationToken.IsCancellationRequested ||
            !_settings.TailscaleFunnelEnabled || !_gatewayReady || !IsInitialSetupComplete ||
            Interlocked.Exchange(ref _monitorRunning, 1) != 0)
            return;

        if (!await _operationGate.WaitAsync(0).ConfigureAwait(false))
        {
            Interlocked.Exchange(ref _monitorRunning, 0);
            if (!_shutdownStarted && !_disposed && _settings.TailscaleFunnelEnabled && _gatewayReady && IsInitialSetupComplete)
                ScheduleMonitor(TimeSpan.FromSeconds(2));
            return;
        }

        var nextDelay = RecoveryCheckInterval;
        CancellationTokenSource? graceCts = null;
        var recoveryUiDone = 0;
        var disconnectDetectedUtc = DateTime.MinValue;
        var startedFromConnected = Phase == TailscaleConnectionPhase.Connected;
        var alreadySwitchedRoute = false;
        var seamlessAltProbeFailed = false;
        TailscaleRoute? failedRouteToAvoidFirst = null;

        void EnsureDisconnectGraceStarted()
        {
            if (!startedFromConnected || disconnectDetectedUtc != DateTime.MinValue) return;
            disconnectDetectedUtc = DateTime.UtcNow;
            graceCts = StartUiReconnectingGraceTimer(
                () =>
                {
                    if (Volatile.Read(ref recoveryUiDone) != 0 || _disposed || _shutdownStarted) return;
                    SetStatus(TailscaleConnectionPhase.Reconnecting, I18n.Tr(
                        "ПЕРЕПОДКЛЮЧЕНИЕ · Переключаю маршрут к Tailscale…",
                        "RECONNECTING · Switching Tailscale route…"));
                },
                UiDisconnectGracePeriod,
                cancellationToken);
        }

        void CancelDisconnectGrace()
        {
            Interlocked.Exchange(ref recoveryUiDone, 1);
            try { graceCts?.Cancel(); } catch { }
        }

        bool ShouldPublishTransientStatus() =>
            disconnectDetectedUtc == DateTime.MinValue ||
            (DateTime.UtcNow - disconnectDetectedUtc >= UiDisconnectGracePeriod);

        try
        {
            if (cancellationToken.IsCancellationRequested || _disposed || _shutdownStarted ||
                !_settings.TailscaleFunnelEnabled || !_gatewayReady)
                return;

            // 1. Live failover & lightweight local health check while published.
            if (_service.IsPublished)
            {
                var activeRouteSnapshot = _activeRoute ?? (_relay.IsRunning ? _relay.CurrentRoute : TailscaleRoute.Direct);
                var pendingFailure = SnapshotControlplaneFailure();
                var hasNewRouteFailure = pendingFailure.Seq > _handledTunnelFailureSeq &&
                    string.Equals(pendingFailure.RouteKey, activeRouteSnapshot.Key, StringComparison.OrdinalIgnoreCase) &&
                    (DateTime.UtcNow - _lastSeamlessFailoverUtc >= TimeSpan.FromSeconds(12));

                if (hasNewRouteFailure)
                {
                    _handledTunnelFailureSeq = pendingFailure.Seq;
                    _lastSeamlessFailoverUtc = DateTime.UtcNow;
                    _lastRouteVerifiedUtc = DateTime.MinValue;
                    EnsureDisconnectGraceStarted();

                    var seamless = await TrySeamlessRouteSwitchAsync(activeRouteSnapshot, pendingFailure.Reason, cancellationToken).ConfigureAwait(false);
                    if (seamless.Healthy)
                    {
                        CancelDisconnectGrace();
                        _handledTunnelFailureSeq = SnapshotControlplaneFailure().Seq;
                        SetStatus(TailscaleConnectionPhase.Connected, BuildConnectedStatusText());
                        nextDelay = OnlineLocalHealthInterval;
                        return;
                    }

                    alreadySwitchedRoute = seamless.Switched;
                    if (!alreadySwitchedRoute)
                    {
                        seamlessAltProbeFailed = true;
                        failedRouteToAvoidFirst = activeRouteSnapshot;
                    }
                }

                var health = await _service.CheckRealOnlineHealthAsync(cancellationToken).ConfigureAwait(false);
                if (health.Healthy)
                {
                    CancelDisconnectGrace();
                    SetStatus(TailscaleConnectionPhase.Connected, BuildConnectedStatusText());
                    nextDelay = OnlineLocalHealthInterval;
                    return;
                }

                // 2-strike confirmation: ignore brief 1s stream recycles (e.g. VPN proxy idle reconnect)
                // unless the foreground Funnel process itself exited or we already detected a relay failure.
                EnsureDisconnectGraceStarted();
                if (ErrorLog.Enabled)
                {
                    var h1 = health.LiveStatus.Health.Count > 0 ? string.Join("; ", health.LiveStatus.Health) : "none";
                    ErrorLog.LogConnection(
                        $"[Tailscale][Health] Strike 1 failed: reason={health.Reason}, state={health.LiveStatus.BackendState}, " +
                        $"online={health.LiveStatus.SelfOnline}, health=[{h1}]");
                }
                if (!hasNewRouteFailure && !string.Equals(health.Reason, "funnel_process_stopped", StringComparison.Ordinal))
                {
                    await Task.Delay(TimeSpan.FromMilliseconds(1500), cancellationToken).ConfigureAwait(false);
                    health = await _service.CheckRealOnlineHealthAsync(cancellationToken).ConfigureAwait(false);
                    if (health.Healthy)
                    {
                        CancelDisconnectGrace();
                        if (ErrorLog.Enabled)
                            ErrorLog.LogConnection("[Tailscale][Health] Strike 2 recovered.");
                        SetStatus(TailscaleConnectionPhase.Connected, BuildConnectedStatusText());
                        nextDelay = OnlineLocalHealthInterval;
                        return;
                    }
                }

                var confirmedHealth = health.LiveStatus.Health.Count > 0
                    ? " | health=[" + string.Join("; ", health.LiveStatus.Health) + "]"
                    : string.Empty;
                ErrorLog.LogConnection($"[Tailscale] Disconnect confirmed ({health.Reason}, state={health.LiveStatus.BackendState}, online={health.LiveStatus.SelfOnline}{confirmedHealth}). Switching route while preserving Funnel if active.");

                if (!alreadySwitchedRoute && failedRouteToAvoidFirst == null)
                    failedRouteToAvoidFirst = activeRouteSnapshot;

                // Only stop Funnel if the Funnel process itself died or lost its /mcp route;
                // otherwise keep Funnel alive while Smart-Relay switches to a working route.
                var funnelItselfBroken =
                    string.Equals(health.Reason, "funnel_process_stopped", StringComparison.Ordinal) ||
                    string.Equals(health.Reason, "funnel_route_missing", StringComparison.Ordinal);
                if (funnelItselfBroken)
                {
                    _service.MarkOffline(health.Reason);
                    if (_service.IsHosting)
                        await _service.StopHostingAsync().ConfigureAwait(false);
                }
            }

            // 2. Soft recovery attempt (try alternative routes first -> fallback to all routes -> Daemon online -> reuse or start Funnel).
            if (ShouldPublishTransientStatus())
            {
                SetStatus(TailscaleConnectionPhase.Reconnecting, I18n.Tr(
                    "ПЕРЕПОДКЛЮЧЕНИЕ · Переключаю маршрут к Tailscale…",
                    "RECONNECTING · Switching Tailscale route…"));
            }

            Task<TailscaleRouteProbeResult> routeTask;
            if (alreadySwitchedRoute && _activeRoute != null)
            {
                routeTask = Task.FromResult(new TailscaleRouteProbeResult
                {
                    Success = true,
                    WinningRoute = _activeRoute
                });
            }
            else if (failedRouteToAvoidFirst != null && !seamlessAltProbeFailed)
            {
                routeTask = EnsureAlternativeOrAnyRouteReadyAsync(
                    failedRouteToAvoidFirst,
                    allowElevation: !_proxyElevationDeclinedInSession,
                    cancellationToken);
            }
            else
            {
                // Either no specific route failed, or TrySeamlessRouteSwitchAsync just proved all alternatives failed:
                // run one combined race across ALL candidates (including the previous route if it recovered).
                routeTask = EnsureRouteAndRelayReadyAsync(
                    allowElevation: !_proxyElevationDeclinedInSession,
                    forceClassify: false,
                    cancellationToken);
            }

            var clientTask = _service.LaunchClientAsync(cancellationToken);
            await Task.WhenAll(routeTask, clientTask).ConfigureAwait(false);

            // Wait for tailscaled to become online over the winning route (bounded so 10s cadence stays responsive).
            using var recoveryCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            recoveryCts.CancelAfter(TimeSpan.FromSeconds(40));
            await RunConnectionFlowAsync(
                allowElevation: !_proxyElevationDeclinedInSession,
                recoveryCts.Token,
                prelaunchedClientAlreadyRunning: clientTask.Result,
                shouldPublishTransientStatus: ShouldPublishTransientStatus).ConfigureAwait(false);

            var route = _activeRoute ?? TailscaleRoute.Direct;
            var reusedFunnel = false;
            if (_service.IsHosting)
            {
                var postHealth = await _service.CheckRealOnlineHealthAsync(recoveryCts.Token).ConfigureAwait(false);
                if (postHealth.Healthy)
                    reusedFunnel = true;
            }

            if (!reusedFunnel)
            {
                if (ShouldPublishTransientStatus())
                {
                    SetStatus(TailscaleConnectionPhase.Reconnecting, I18n.Tr(
                        "ПЕРЕПОДКЛЮЧЕНИЕ · Поднимаю публичный HTTPS-туннель…",
                        "RECONNECTING · Starting public HTTPS tunnel…"));
                }
                await _service.StartHostingAsync(route, recoveryCts.Token).ConfigureAwait(false);
            }

            CancelDisconnectGrace();
            _handledTunnelFailureSeq = SnapshotControlplaneFailure().Seq;
            SetStatus(TailscaleConnectionPhase.Connected, BuildConnectedStatusText());
            ErrorLog.LogConnection(I18n.Tr(
                reusedFunnel
                    ? $"Маршрут Tailscale переключён без остановки Funnel ({route.DisplayName}): {_service.PublicUrl}"
                    : $"Tailscale Funnel восстановлен ({route.DisplayName}): {_service.PublicUrl}",
                reusedFunnel
                    ? $"Tailscale route switched seamlessly without stopping Funnel ({route.DisplayName}): {_service.PublicUrl}"
                    : $"Tailscale Funnel recovered ({route.DisplayName}): {_service.PublicUrl}"));
            nextDelay = OnlineLocalHealthInterval;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return;
        }
        catch (OperationCanceledException)
        {
            CancelDisconnectGrace();
            var timeoutMsg = I18n.Tr(
                "Переподключение к Tailscale заняло слишком много времени. Повтор через 10 сек…",
                "Timed out waiting for Tailscale to reconnect. Retrying in 10s…");
            ErrorLog.WriteMessage("TailscaleConnectionManager.Reconcile",
                $"Recovery attempt timed out (40s). ActiveRoute={_activeRoute?.DisplayName ?? "none"}.");
            _service.MarkOffline(timeoutMsg);
            if (!_shutdownStarted && !_disposed && _settings.TailscaleFunnelEnabled)
            {
                SetStatus(TailscaleConnectionPhase.Reconnecting,
                    I18n.Tr("ПЕРЕПОДКЛЮЧЕНИЕ · ", "RECONNECTING · ") + timeoutMsg);
            }
            nextDelay = RecoveryCheckInterval;
        }
        catch (Exception exception)
        {
            CancelDisconnectGrace();
            ErrorLog.Write("TailscaleConnectionManager.Reconcile", exception);
            _service.MarkOffline(exception.Message);
            if (!_shutdownStarted && !_disposed && _settings.TailscaleFunnelEnabled)
            {
                SetStatus(TailscaleConnectionPhase.Reconnecting,
                    I18n.Tr("ПЕРЕПОДКЛЮЧЕНИЕ · ", "RECONNECTING · ") + exception.Message);
            }
            nextDelay = RecoveryCheckInterval;
        }
        finally
        {
            CancelDisconnectGrace();
            try { graceCts?.Dispose(); } catch { }
            _operationGate.Release();
            Interlocked.Exchange(ref _monitorRunning, 0);
            if (!_shutdownStarted && !_disposed && _settings.TailscaleFunnelEnabled && _gatewayReady && IsInitialSetupComplete)
                ScheduleMonitor(nextDelay);
            RaiseStatusChanged();
        }
    }

    private async Task<TailscaleRouteProbeResult> EnsureAlternativeOrAnyRouteReadyAsync(
        TailscaleRoute failedRoute,
        bool allowElevation,
        CancellationToken cancellationToken)
    {
        var excluded = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { failedRoute.Key };
        try
        {
            return await EnsureRouteAndRelayReadyAsync(
                allowElevation,
                forceClassify: false,
                cancellationToken,
                excluded).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            // No alternative route succeeded: fall back to testing all routes (including the previous one in case it recovered).
            _lastRouteVerifiedUtc = DateTime.MinValue;
            return await EnsureRouteAndRelayReadyAsync(
                allowElevation,
                forceClassify: false,
                cancellationToken,
                excludedRouteKeys: null).ConfigureAwait(false);
        }
    }

    private string BuildConnectedStatusText()
    {
        var route = _activeRoute ?? TailscaleRoute.Direct;
        var routeSuffix = route.Kind switch
        {
            TailscaleRouteKind.Direct => I18n.Tr("напрямую", "direct"),
            TailscaleRouteKind.DirectTlsRecordVer => I18n.Tr("напрямую · обход DPI (TLS)", "direct · DPI-safe (TLS)"),
            TailscaleRouteKind.DirectTlsSplit => I18n.Tr("напрямую · обход DPI (TLS-split)", "direct · DPI-safe (TLS-split)"),
            TailscaleRouteKind.DirectTcpSplit => I18n.Tr("напрямую · обход DPI (TCP)", "direct · DPI-safe (TCP)"),
            _ => route.DisplayName
        };
        return I18n.Tr(
            $"ПОДКЛЮЧЕНО · Публичный HTTPS-туннель активен ({routeSuffix}).",
            $"CONNECTED · Public HTTPS tunnel is active ({routeSuffix}).");
    }

    private (long Seq, string RouteKey, string Reason) SnapshotControlplaneFailure()
    {
        lock (_sync)
            return (_controlplaneFailureSeq, _controlplaneFailureRouteKey, _controlplaneFailureReason);
    }

    private static bool LooksLikeDaemonBackoffError(string msg)
    {
        if (string.IsNullOrWhiteSpace(msg)) return false;
        return msg.IndexOf("logged out", StringComparison.OrdinalIgnoreCase) >= 0 ||
               msg.IndexOf("last login error", StringComparison.OrdinalIgnoreCase) >= 0 ||
               LooksLikeDaemonTransportError(msg);
    }

    private static bool LooksLikeDaemonTransportError(string msg)
    {
        if (string.IsNullOrWhiteSpace(msg)) return false;
        return msg.IndexOf("unexpected EOF", StringComparison.OrdinalIgnoreCase) >= 0 ||
               msg.IndexOf("wsarecv", StringComparison.OrdinalIgnoreCase) >= 0 ||
               msg.IndexOf("deadline exceeded", StringComparison.OrdinalIgnoreCase) >= 0 ||
               msg.IndexOf("timed out", StringComparison.OrdinalIgnoreCase) >= 0 ||
               msg.IndexOf("connection refused", StringComparison.OrdinalIgnoreCase) >= 0 ||
               msg.IndexOf("connection reset", StringComparison.OrdinalIgnoreCase) >= 0 ||
               msg.IndexOf("proxyconnect", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private void Relay_ControlplaneTunnelFailed(object? sender, TailscaleControlplaneFailureEventArgs e)
    {
        if (_disposed || _shutdownStarted) return;
        lock (_sync)
        {
            _controlplaneFailureSeq++;
            _controlplaneFailureRouteKey = e.Route.Key;
            _controlplaneFailureReason = (e.IsDerp ? "derp:" : "cp:") + e.Reason;
        }

        if (Phase == TailscaleConnectionPhase.Connected &&
            _settings.TailscaleFunnelEnabled && _gatewayReady && IsInitialSetupComplete)
        {
            ScheduleMonitor(TimeSpan.FromMilliseconds(350));
        }
    }

    private void OnNetworkAddressChanged(object? sender, EventArgs e)
    {
        if (_disposed || _shutdownStarted || !_settings.TailscaleFunnelEnabled || !_gatewayReady)
            return;
        ScheduleMonitor(Phase == TailscaleConnectionPhase.Connected
            ? TimeSpan.FromSeconds(3)
            : TimeSpan.FromMilliseconds(1200));
    }

    private void OnPowerModeChanged(object sender, PowerModeChangedEventArgs e)
    {
        if (e.Mode != PowerModes.Resume) return;
        if (_disposed || _shutdownStarted || !_settings.TailscaleFunnelEnabled || !_gatewayReady)
            return;
        ScheduleMonitor(TimeSpan.FromSeconds(2));
    }

    private void Relay_RouteFailureDetected(object? sender, string reason)
    {
        if (_disposed || _shutdownStarted) return;
        lock (_sync)
        {
            _controlplaneFailureSeq++;
            _controlplaneFailureRouteKey = (_activeRoute ?? _relay.CurrentRoute).Key;
            _controlplaneFailureReason = "connect_failures:" + reason;
        }

        // Only accelerate recovery when dropping out of Connected;
        // while already offline/reconnecting, let the strict 10-second timer govern retries.
        if (Phase != TailscaleConnectionPhase.Connected) return;
        if (_settings.TailscaleFunnelEnabled && _gatewayReady && IsInitialSetupComplete)
            ScheduleMonitor(TimeSpan.FromMilliseconds(350));
    }

    private async Task StopForGatewayUnavailableAsync()
    {
        if (_disposed || _shutdownStarted || !_settings.TailscaleFunnelEnabled) return;
        if (!await _operationGate.WaitAsync(0).ConfigureAwait(false)) return;

        RaiseStatusChanged();
        try
        {
            if (_service.IsHosting)
                await _service.StopHostingAsync().ConfigureAwait(false);

            SetStatus(TailscaleConnectionPhase.WaitingForGateway, I18n.Tr(
                "ОЖИДАНИЕ · Локальный MCP-шлюз остановлен. Funnel будет запущен после его восстановления.",
                "WAITING · The local MCP gateway stopped. Funnel will start when it becomes available again."));
        }
        catch (Exception exception)
        {
            SetStatus(TailscaleConnectionPhase.Error, I18n.Tr("ОШИБКА ОСТАНОВКИ ТУННЕЛЯ · ", "TUNNEL STOP ERROR · ") + exception.Message);
            ErrorLog.Write("TailscaleConnectionManager.GatewayUnavailable", exception);
        }
        finally
        {
            _operationGate.Release();
            RaiseStatusChanged();
        }
    }

    private static bool IsElevationCanceled(Exception exception)
    {
        for (Exception? current = exception; current != null; current = current.InnerException)
        {
            if (current is Win32Exception win32Exception && win32Exception.NativeErrorCode == 1223)
                return true;
            if (current.HResult == unchecked((int)0x800704C7))
                return true;
        }
        return false;
    }

    private void Service_FunnelAuthorizationRequired(string authorizationUrl)
    {
        if (_disposed || _shutdownStarted) return;
        if (OpenFunnelApprovalPage(authorizationUrl))
        {
            SetStatus(TailscaleConnectionPhase.WaitingForFunnelApproval, I18n.Tr(
                "РАЗРЕШЕНИЕ FUNNEL · Открыл отдельную страницу подтверждения Funnel. Нажмите Enable.",
                "FUNNEL APPROVAL · Opened the Funnel approval page. Select Enable."));
        }
    }

    private bool OpenHttpsSetupPage(string value)
    {
        if (!Uri.TryCreate(value?.Trim(), UriKind.Absolute, out var uri) ||
            !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(uri.Host, "tailscale.com", StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(uri.AbsolutePath, "/s/https", StringComparison.OrdinalIgnoreCase))
            return false;

        var setupUrl = uri.AbsoluteUri;
        lock (_sync)
        {
            if (string.Equals(_lastOpenedHttpsSetupUrl, setupUrl, StringComparison.Ordinal)) return true;
            _lastOpenedHttpsSetupUrl = setupUrl;
        }
        try { Process.Start(new ProcessStartInfo { FileName = setupUrl, UseShellExecute = true }); return true; }
        catch (Exception ex) { lock (_sync) _lastOpenedHttpsSetupUrl = string.Empty; ErrorLog.Write("TailscaleConnectionManager.OpenHttpsSetupPage", ex); return false; }
    }

    private bool OpenFunnelApprovalPage(string value)
    {
        if (!Uri.TryCreate(value?.Trim(), UriKind.Absolute, out var uri) ||
            !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(uri.Host, "login.tailscale.com", StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(uri.AbsolutePath, "/f/funnel", StringComparison.OrdinalIgnoreCase))
            return false;

        var authorizationUrl = uri.AbsoluteUri;
        lock (_sync)
        {
            if (string.Equals(_lastOpenedFunnelApprovalUrl, authorizationUrl, StringComparison.Ordinal)) return true;
            _lastOpenedFunnelApprovalUrl = authorizationUrl;
        }
        try { Process.Start(new ProcessStartInfo { FileName = authorizationUrl, UseShellExecute = true }); return true; }
        catch (Exception ex) { lock (_sync) _lastOpenedFunnelApprovalUrl = string.Empty; ErrorLog.Write("TailscaleConnectionManager.OpenFunnelApprovalPage", ex); return false; }
    }

    private void Service_StatusChanged(object? sender, TailscaleStatusEventArgs e)
    {
        if (_disposed) return;

        if (_service.IsPublished)
        {
            if (Volatile.Read(ref _monitorRunning) == 0)
                SetStatus(TailscaleConnectionPhase.Connected, BuildConnectedStatusText());
        }
        else if (_busy && _phase == TailscaleConnectionPhase.Connecting)
        {
            SetStatus(TailscaleConnectionPhase.Connecting, e.Status);
        }
        else if (_settings.TailscaleFunnelEnabled && _phase == TailscaleConnectionPhase.Connected)
        {
            SetStatus(TailscaleConnectionPhase.Reconnecting, I18n.Tr(
                "ПЕРЕПОДКЛЮЧЕНИЕ · Туннель прервался, выполняется восстановление…",
                "RECONNECTING · Tunnel dropped, recovering…"));
            ScheduleMonitor(TimeSpan.FromSeconds(1));
        }
        else
        {
            RaiseStatusChanged();
        }
    }

    private void SetStatus(TailscaleConnectionPhase phase, string message)
    {
        if (_disposed || _shutdownStarted) return;

        var changed = false;
        var phaseChanged = false;
        TailscaleConnectionPhase previousPhase;
        lock (_sync)
        {
            if (_disposed || _shutdownStarted) return;
            previousPhase = _phase;
            if (_phase != phase || !string.Equals(_statusText, message, StringComparison.Ordinal))
            {
                phaseChanged = _phase != phase;
                _phase = phase;
                _statusText = message;
                changed = true;
            }
        }

        if (phaseChanged)
            ErrorLog.LogConnection("[Tailscale] " + previousPhase + " -> " + phase + " · " + message);
        if (changed)
            RaiseStatusChanged();
    }

    private void RaiseStatusChanged()
    {
        if (_disposed || _shutdownStarted) return;
        StatusChanged?.Invoke(this, EventArgs.Empty);
    }

    private void UnsubscribeSystemEvents()
    {
        try { NetworkChange.NetworkAddressChanged -= OnNetworkAddressChanged; } catch { }
        try { SystemEvents.PowerModeChanged -= OnPowerModeChanged; } catch { }
    }

    private void CleanupOwnedResources()
    {
        _service.StatusChanged -= Service_StatusChanged;
        _service.FunnelAuthorizationRequired -= Service_FunnelAuthorizationRequired;
        _relay.RouteFailureDetected -= Relay_RouteFailureDetected;
        _relay.ControlplaneTunnelFailed -= Relay_ControlplaneTunnelFailed;
        _service.Dispose();
        _relay.Dispose();
        _disposed = true;
    }

    private void ThrowIfDisposed()
    {
        if (_disposed) throw new ObjectDisposedException(nameof(TailscaleConnectionManager));
    }

    public void Dispose()
    {
        if (_disposed) return;
        _shutdownStarted = true;
        _lifetimeCancellation.Cancel();
        StopMonitor();
        UnsubscribeSystemEvents();
        lock (_sync) _activeConnection?.Cancel();
        CleanupOwnedResources();
    }
}