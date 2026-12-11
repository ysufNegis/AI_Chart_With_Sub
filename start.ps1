[CmdletBinding()]
param(
    [switch]$Rebuild,
    [switch]$NoBrowser,
    [switch]$CheckOnly,
    [string]$BindHost = "0.0.0.0",
    [int]$Port = 8000
)

$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BackendDir = Join-Path $RootDir "backend"
$FrontendDir = Join-Path $RootDir "frontend"
$DistIndex = Join-Path $FrontendDir "dist\index.html"
$EnvPath = Join-Path $RootDir ".env"
$McpDir = Join-Path $RootDir ".agents"
$McpConfigPath = Join-Path $McpDir "mcp_config.json"
$DataDir = Join-Path $BackendDir "data"
$TokenFilePath = Join-Path $DataDir ".internal_token"
$McpScriptPath = Join-Path $BackendDir "mcp_server\vela_mcp_server.py"
$LocalHost = if ($BindHost -eq "0.0.0.0" -or $BindHost -eq "::") { "127.0.0.1" } else { $BindHost }
$BaseUrl = "http://${LocalHost}:${Port}"

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function New-UrlSafeToken {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    }
    finally {
        $rng.Dispose()
    }
    $b64 = [Convert]::ToBase64String($bytes)
    return $b64.TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

Write-Host "=== NegisChart Vela + MT5 + AGY Terminal Baslatici ===" -ForegroundColor Cyan

# 1. Python kontrolu
$PythonExe = $null
$pythonCmd = Get-Command python -ErrorAction SilentlyContinue
if ($pythonCmd) {
    $PythonExe = $pythonCmd.Source
}
elseif (Test-Path "C:\Users\Asus\AppData\Local\Programs\Python\Python312\python.exe") {
    $PythonExe = "C:\Users\Asus\AppData\Local\Programs\Python\Python312\python.exe"
}

if (-not $PythonExe) {
    Write-Host "[HATA] Python 3.12+ bulunamadi." -ForegroundColor Red
    exit 1
}

$pyVer = & $PythonExe --version 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Host "[HATA] Python calistirilamadi: $pyVer" -ForegroundColor Red
    exit 1
}
Write-Host "[OK] Python: $pyVer ($PythonExe)" -ForegroundColor Green

# 2. agy CLI kontrolu
$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
if (-not $agyCmd) {
    Write-Host "[HATA] Resmi 'agy' CLI PATH icinde bulunamadi." -ForegroundColor Red
    exit 1
}

$agyVer = & agy --version 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Host "[HATA] 'agy --version' basarisiz oldu: $agyVer" -ForegroundColor Red
    exit 1
}
Write-Host "[OK] agy CLI: $agyVer" -ForegroundColor Green

# 3. MetaTrader 5 kontrolu
$mt5Check = & $PythonExe -c "import MetaTrader5 as mt5, sys; ok = mt5.initialize(); err = mt5.last_error(); info = mt5.terminal_info(); mt5.shutdown(); print('MT5 OK:', getattr(info, 'name', 'connected')) if ok else (print('MT5 FAIL:', err), sys.exit(1))" 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Host "[HATA] MetaTrader 5 baglantisi kurulamadi: $mt5Check" -ForegroundColor Red
    Write-Host "       Lutfen MetaTrader 5 masaustu terminalini acip giris yaptiktan sonra tekrar deneyin." -ForegroundColor Yellow
    exit 1
}
Write-Host "[OK] $mt5Check" -ForegroundColor Green

# 4. INTERNAL_TOKEN olusturma / okuma ve .env + .agents/mcp_config.json + .internal_token senkronizasyonu
$envLines = @()
$InternalToken = $null

if (Test-Path $EnvPath) {
    $envLines = Get-Content -Path $EnvPath -Encoding UTF8
    foreach ($line in $envLines) {
        if ($line -match '^\s*INTERNAL_TOKEN\s*=\s*(.+?)\s*$') {
            $candidate = $matches[1].Trim().Trim('"').Trim("'")
            if ($candidate) {
                $InternalToken = $candidate
                break
            }
        }
    }
}

if (-not $InternalToken) {
    $InternalToken = New-UrlSafeToken
}

$updatedEnvLines = New-Object System.Collections.Generic.List[string]
$foundTokenLine = $false
foreach ($line in $envLines) {
    if ($line -match '^\s*INTERNAL_TOKEN\s*=') {
        $updatedEnvLines.Add("INTERNAL_TOKEN=$InternalToken")
        $foundTokenLine = $true
    }
    else {
        $updatedEnvLines.Add($line)
    }
}
if (-not $foundTokenLine) {
    $updatedEnvLines.Add("INTERNAL_TOKEN=$InternalToken")
}

$envText = ($updatedEnvLines -join "`r`n")
if ($envText -and -not $envText.EndsWith("`r`n")) {
    $envText += "`r`n"
}
Write-Utf8NoBom -Path $EnvPath -Content $envText
Write-Utf8NoBom -Path $TokenFilePath -Content $InternalToken
$env:INTERNAL_TOKEN = $InternalToken

# .agents/mcp_config.json senkronizasyonu
$mcpServersMap = [ordered]@{}
if (Test-Path $McpConfigPath) {
    try {
        $rawMcp = Get-Content -Path $McpConfigPath -Raw -Encoding UTF8
        if ($rawMcp.Trim()) {
            $parsed = $rawMcp | ConvertFrom-Json
            if ($parsed.mcpServers) {
                foreach ($prop in $parsed.mcpServers.PSObject.Properties) {
                    $mcpServersMap[$prop.Name] = $prop.Value
                }
            }
        }
    }
    catch {
        Write-Host "[UYARI] Mevcut .agents/mcp_config.json okunamadi, yeniden olusturuluyor." -ForegroundColor Yellow
        $mcpServersMap = [ordered]@{}
    }
}

$existingVelaEnv = [ordered]@{}
if ($mcpServersMap.Contains("vela-chart") -and $mcpServersMap["vela-chart"].env) {
    foreach ($prop in $mcpServersMap["vela-chart"].env.PSObject.Properties) {
        $existingVelaEnv[$prop.Name] = [string]$prop.Value
    }
}
$existingVelaEnv["VELA_BACKEND_URL"] = $BaseUrl
$existingVelaEnv["INTERNAL_TOKEN"] = $InternalToken

$mcpServersMap["vela-chart"] = [ordered]@{
    command = $PythonExe
    args    = @($McpScriptPath)
    env     = $existingVelaEnv
}

$mcpPayload = [ordered]@{
    mcpServers = $mcpServersMap
}
$mcpJson = ($mcpPayload | ConvertTo-Json -Depth 10) + "`r`n"
Write-Utf8NoBom -Path $McpConfigPath -Content $mcpJson
Write-Host "[OK] INTERNAL_TOKEN .env, backend/data/.internal_token ve .agents/mcp_config.json ile senkronize edildi." -ForegroundColor Green

# 5. frontend/dist kontrolu (gerekirse derleme)
if ($Rebuild -or -not (Test-Path $DistIndex)) {
    Write-Host "[BILGI] frontend/dist derleniyor..." -ForegroundColor Cyan
    $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $npmCmd) {
        Write-Host "[HATA] frontend/dist olusturmak icin npm.cmd bulunamadi." -ForegroundColor Red
        exit 1
    }
    Push-Location $FrontendDir
    try {
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) {
            Write-Host "[HATA] Frontend uretim derlemesi basarisiz oldu." -ForegroundColor Red
            exit $LASTEXITCODE
        }
    }
    finally {
        Pop-Location
    }
}

if (-not (Test-Path $DistIndex)) {
    Write-Host "[HATA] frontend/dist/index.html bulunamadi." -ForegroundColor Red
    exit 1
}
Write-Host "[OK] Frontend uretim paketi hazir: $DistIndex" -ForegroundColor Green

if ($CheckOnly) {
    Write-Host "[OK] Preflight checks passed." -ForegroundColor Green
    exit 0
}

# 6. Port musaitlik kontrolu
$tcp = New-Object System.Net.Sockets.TcpClient
$portBusy = $false
try {
    $iar = $tcp.BeginConnect($LocalHost, $Port, $null, $null)
    if ($iar.AsyncWaitHandle.WaitOne(300, $false) -and $tcp.Connected) {
        $portBusy = $true
    }
}
catch {
    $portBusy = $false
}
finally {
    $tcp.Close()
}

if ($portBusy) {
    Write-Host "[HATA] ${LocalHost}:${Port} portu zaten kullanimda. Mevcut sureci durdurun veya farkli -Port verin." -ForegroundColor Red
    exit 1
}

# 7. Sunucu hazir oldugunda tarayiciyi ac (ayri Vite/Node sureci gerekmez)
$browserJob = $null
if (-not $NoBrowser) {
    $healthUrl = "${BaseUrl}/api/health"
    $browserJob = Start-Job -ScriptBlock {
        param($TargetHealthUrl, $TargetAppUrl)
        for ($i = 0; $i -lt 50; $i++) {
            try {
                $resp = Invoke-RestMethod -Uri $TargetHealthUrl -TimeoutSec 2 -ErrorAction Stop
                if ($resp) {
                    Start-Process $TargetAppUrl
                    return
                }
            }
            catch {
                Start-Sleep -Milliseconds 500
            }
        }
    } -ArgumentList $healthUrl, $BaseUrl
}

Write-Host "[BILGI] NegisChart sunucusu baslatiliyor: $BaseUrl (bind: ${BindHost}:${Port}, --workers 1)" -ForegroundColor Cyan
if ($BindHost -eq "0.0.0.0" -or $BindHost -eq "::") {
    $lanIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.InterfaceAlias -notmatch 'Loopback' -and $_.IPAddress -notmatch '^169\.254\.' } |
        Select-Object -ExpandProperty IPAddress
    foreach ($ip in $lanIps) {
        Write-Host "        Yerel Ag (LAN): http://${ip}:${Port}" -ForegroundColor Green
    }
}
Write-Host "        Durdurmak icin Ctrl+C basin." -ForegroundColor DarkGray

Push-Location $BackendDir
try {
    & $PythonExe -m uvicorn app.main:app --host $BindHost --port $Port --workers 1
    exit $LASTEXITCODE
}
finally {
    Pop-Location
    if ($browserJob) {
        Stop-Job -Job $browserJob -ErrorAction SilentlyContinue | Out-Null
        Remove-Job -Job $browserJob -Force -ErrorAction SilentlyContinue | Out-Null
    }
}
