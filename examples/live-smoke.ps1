param(
    [Parameter(Mandatory)][string]$Launcher,
    [Parameter(Mandatory)][string]$ModelFile,
    [Parameter(Mandatory)][string]$BackendDll
)

$ErrorActionPreference = 'Stop'
$launcherPath = (Resolve-Path -LiteralPath $Launcher).Path
$modelPath = (Resolve-Path -LiteralPath $ModelFile).Path
$backendPath = (Resolve-Path -LiteralPath $BackendDll).Path
$backendDir = Split-Path -Parent $backendPath
$project = Split-Path -Parent $PSScriptRoot
$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$listener.Stop()
$runName = [Guid]::NewGuid().ToString('N')
$runDir = Join-Path $project ".smoke-$runName"
$null = New-Item -ItemType Directory -Path $runDir
$modelId = "code-evolver-$runName"
$baseUrl = "http://127.0.0.1:$port"
$serverArgs = '-m "' + $modelPath + '" --host 127.0.0.1 --port ' + $port +
    ' --alias ' + $modelId + ' -np 1 -c 4096 -ngl 99 -b 512 -ub 128 --fit off --reasoning off --no-context-shift --cache-ram 0'
$start = @{
    FilePath = $launcherPath
    ArgumentList = $serverArgs
    Environment = @{
        GGML_BACKEND_PATH = $backendPath
        GGML_BACKEND_DIR = $backendDir
        Path = $backendDir + [IO.Path]::PathSeparator + $env:Path
    }
    WorkingDirectory = $runDir
    WindowStyle = 'Hidden'
    RedirectStandardOutput = "$runDir/worker.stdout.log"
    RedirectStandardError = "$runDir/worker.stderr.log"
    PassThru = $true
}
$worker = Start-Process @start

try {
    $ready = $false
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        if ($worker.HasExited) { throw "Study server stopped with exit $($worker.ExitCode). See $runDir." }
        try {
            $ids = (Invoke-RestMethod -Uri "$baseUrl/v1/models" -TimeoutSec 1).data.id
            if ($ids -contains $modelId) { $ready = $true; break }
        } catch {}
        Start-Sleep -Milliseconds 400
    }
    if (-not $ready) { throw "Owned worker failed readiness check. See $runDir." }
    $demoOptions = @('--endpoint', "$baseUrl/v1/chat/completions", '--model', $modelId,
        '--timeout-ms', '45000', '--max-output-tokens', '768', '--json-schema')
    node "$PSScriptRoot/demo.mjs" @demoOptions > "$runDir/demo.stdout.txt" 2> "$runDir/demo.stderr.txt"
    $demoExit = $LASTEXITCODE
    Get-Content -LiteralPath "$runDir/demo.stdout.txt"
    if ($demoExit -ne 0) { throw "Live demo failed with exit $demoExit. See $runDir." }
    Write-Output "Live demo finished. Logs in $runDir."
} finally {
    if (-not $worker.HasExited) { Stop-Process -Id $worker.Id -ErrorAction Stop }
    $worker.WaitForExit()
    $worker.Dispose()
}
