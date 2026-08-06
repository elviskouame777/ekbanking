# Initialise le cluster Postgres local dédié à EKBANKING (port 5434, hors service Windows).
# À lancer UNE SEULE FOIS. Ensuite : start-db.ps1 puis npm run prisma:migrate.
$bin = "C:\Program Files\PostgreSQL\16\bin"
$pgdata = Join-Path $PSScriptRoot ".localdb"

if (Test-Path $pgdata) {
  Write-Host "Cluster déjà initialisé ($pgdata)." -ForegroundColor Yellow
  exit 0
}

& "$bin\initdb.exe" -D $pgdata -U postgres --auth=trust --encoding=UTF8 | Out-Null
& "$bin\pg_ctl.exe" -D $pgdata -o "-p 5434" -l "$pgdata\server.log" start
Start-Sleep -Seconds 2
& "$bin\createdb.exe" -U postgres -p 5434 ekbanking

Write-Host "✅ Cluster initialisé et base 'ekbanking' créée sur le port 5434." -ForegroundColor Green
