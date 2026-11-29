[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidateSet('plan','doctor','run')][string]$Mode,
    [Parameter(Mandatory=$true)][string]$Client,
    [Parameter(Mandatory=$true)][string]$TunnelId,
    [ValidateRange(1024,65535)][int]$Port = 8004,
    [switch]$ConfirmTunnel
)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..')
$adapter = Join-Path $root 'src\McpHotplug\Adapters\hotplug-secure-tunnel.js'
$node = Get-Command node -CommandType Application -ErrorAction Stop
$clientPath = (Resolve-Path -LiteralPath $Client -ErrorAction Stop).Path
$argv = @($adapter,$Mode,'--client',$clientPath,'--tunnel-id',$TunnelId,'--port',"$Port")
if ($ConfirmTunnel) { $argv += '--confirm' }
if ($Mode -eq 'run' -and -not $ConfirmTunnel) { throw 'Run requires -ConfirmTunnel.' }
$previous = [Environment]::GetEnvironmentVariable('CONTROL_PLANE_API_KEY','Process')
try {
    if ($Mode -ne 'plan' -and [string]::IsNullOrWhiteSpace($previous)) {
        $secret = Read-Host 'Restricted runtime API key (Tunnels Read + Use)' -AsSecureString
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
        try { [Environment]::SetEnvironmentVariable('CONTROL_PLANE_API_KEY',[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr),'Process') }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr); $secret.Dispose() }
    }
    & $node.Source @argv
    if ($LASTEXITCODE -ne 0) { throw "tunnel-client exited with code $LASTEXITCODE" }
}
finally {
    [Environment]::SetEnvironmentVariable('CONTROL_PLANE_API_KEY',$previous,'Process')
}
