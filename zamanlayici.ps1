# Kaç saat/dakika sonra çalışsın?
$SaatSonra = 24
$DakikaSonra = 10
$ProjectDir = (Get-Location).Path

# 1. Kontroller
if (-not (Test-Path (Join-Path $ProjectDir "NEXT_UPDATE_PROMPT.md"))) {
    Write-Host "HATA: Bu klasörde NEXT_UPDATE_PROMPT.md yok! Önce prompt'u bu isimle kaydet." -ForegroundColor Red
    return
}

$AgyCmd = Get-Command agy -ErrorAction SilentlyContinue
if (-not $AgyCmd) {
    Write-Host "HATA: 'agy' komutu bulunamadı." -ForegroundColor Red
    return
}
$AgyPath = $AgyCmd.Source

# 2. agy otomatik onay bayrağını tespit et
$HelpText = (& $AgyPath --help 2>&1 | Out-String)
$ApproveFlag = ""
if ($HelpText -match "--yolo") {
    $ApproveFlag = "--yolo"
} elseif ($HelpText -match "--auto-approve") {
    $ApproveFlag = "--auto-approve"
} elseif ($HelpText -match "(?m)(^|\s)-y(\s|,|$)") {
    $ApproveFlag = "-y"
}

# 3. Git yedeği al (değişiklik varsa)
if (Test-Path (Join-Path $ProjectDir ".git")) {
    git add . 2>$null
    git commit -m "Otomatik guncelleme oncesi yedek" 2>$null | Out-Null
}

# 4. Çalıştırıcı scripti (run_delayed_update.ps1) oluştur
$RunnerTemplate = @'
$ProjectDir = "__PROJECT_DIR__"
$AgyPath = "__AGY_PATH__"
$ApproveFlag = "__APPROVE_FLAG__"
$LogFile = Join-Path $ProjectDir "update_run.log"

Set-Location $ProjectDir
"=== Basladi: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===" | Out-File $LogFile -Encoding utf8

$Prompt = "Kök dizindeki NEXT_UPDATE_PROMPT.md dosyasını oku ve içindeki tüm güncellemeleri, kuralları ve zorunlu doğrulama kapılarını eksiksiz uygula. Bittiğinde PROGRESS.md dosyasını güncelle."

$ArgsList = @("-p", $Prompt)
if ($ApproveFlag -ne "") {
    $ArgsList += $ApproveFlag
}

& $AgyPath @ArgsList 2>&1 | Tee-Object -FilePath $LogFile -Append
"=== Bitti (ExitCode: $LASTEXITCODE): $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===" | Out-File $LogFile -Append -Encoding utf8
'@

$RunnerContent = $RunnerTemplate.Replace("__PROJECT_DIR__", $ProjectDir).Replace("__AGY_PATH__", $AgyPath).Replace("__APPROVE_FLAG__", $ApproveFlag)
$RunnerPath = Join-Path $ProjectDir "run_delayed_update.ps1"
Set-Content -Path $RunnerPath -Value $RunnerContent -Encoding UTF8

# 5. Windows Görev Zamanlayıcıya tek seferlik görev ekle
$RunAt = (Get-Date).AddHours($SaatSonra).AddMinutes($DakikaSonra)
$Action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$RunnerPath`""
$Trigger = New-ScheduledTaskTrigger -Once -At $RunAt
$Principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName "VelaAutoUpdate" -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Force | Out-Null

Write-Host "HAZIR! Çalışma zamanı : $($RunAt.ToString('yyyy-MM-dd HH:mm:ss'))" -ForegroundColor Green
Write-Host "Bulunan agy yolu      : $AgyPath"
Write-Host "Bulunan onay bayrağı  : $(if ($ApproveFlag) { $ApproveFlag } else { 'BULUNAMADI - agy --help çıktısını kontrol et' })" -ForegroundColor Yellow
Write-Host "Log dosyası           : $(Join-Path $ProjectDir 'update_run.log')"