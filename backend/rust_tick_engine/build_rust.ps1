$ErrorActionPreference = "Stop"

$CargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if (Test-Path $CargoBin) {
    $env:PATH = "$CargoBin;$env:PATH"
}

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    Write-Host "[INFO] Rust (cargo) not found. Install via: winget install Rustlang.Rustup" -ForegroundColor Yellow
    Write-Host "       Then reopen your terminal and re-run this script." -ForegroundColor Yellow
    exit 1
}

python -m pip install --quiet maturin
Push-Location $PSScriptRoot
try {
    python -m maturin develop --release
    Write-Host "[OK] negischart_tick_rs Rust native extension built and installed!" -ForegroundColor Green
}
finally {
    Pop-Location
}
