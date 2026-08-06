# Démarre la base Postgres locale d'EKBANKING (port 5434, sans service Windows).
# À relancer après un redémarrage du PC. Puis : npm run dev
$bin = "C:\Program Files\PostgreSQL\16\bin"
$pgdata = Join-Path $PSScriptRoot ".localdb"

if (-not (Test-Path $pgdata)) {
  Write-Host "❌ Cluster introuvable ($pgdata). Lance d'abord init-db.ps1." -ForegroundColor Red
  exit 1
}

$running = Test-NetConnection localhost -Port 5434 -InformationLevel Quiet -WarningAction SilentlyContinue
if ($running) {
  Write-Host "✅ Postgres déjà en écoute sur le port 5434." -ForegroundColor Green
  exit 0
}

& "$bin\pg_ctl.exe" -D $pgdata -o "-p 5434" -l "$pgdata\server.log" start
Start-Sleep -Seconds 2
if (Test-NetConnection localhost -Port 5434 -InformationLevel Quiet -WarningAction SilentlyContinue) {
  Write-Host "✅ Postgres démarré sur le port 5434. Base : ekbanking" -ForegroundColor Green
} else {
  Write-Host "❌ Échec du démarrage. Voir $pgdata\server.log" -ForegroundColor Red
}
