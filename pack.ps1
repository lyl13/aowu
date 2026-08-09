# pack script: build a clean zip for architecture review (ASCII only)
$root = Get-Location
$stage = Join-Path $env:TEMP ("herbal_pack_" + [guid]::NewGuid().ToString("N"))
$out   = Join-Path $root "herbal-arch-package.zip"

Write-Host "staging: $stage"
Remove-Item -Force $out -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $stage | Out-Null

$exclude = @('.git','node_modules','dist','test.rar','backups','herbal_clinic_backup_20260808.dump')
$items = Get-ChildItem -LiteralPath $root -Force | Where-Object {
  -not ($exclude -contains $_.Name) -and
  $_.Name -ne 'pack.ps1' -and
  $_.Name -ne 'herbal-arch-package.zip' -and
  $_.Name -notlike '*.env*'
}
foreach ($i in $items) {
  Copy-Item -LiteralPath $i.FullName -Destination $stage -Recurse -Force
  Write-Host ("copied: " + $i.Name)
}

$backend = Join-Path $stage "backend"
if (Test-Path $backend) {
  Remove-Item -Recurse -Force (Join-Path $backend "node_modules") -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force (Join-Path $backend "dist") -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force (Join-Path $backend "server.out.log") -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force (Join-Path $backend "server.err.log") -ErrorAction SilentlyContinue
}

$dp = Join-Path $stage "download-package"
if (Test-Path $dp) {
  Remove-Item -Recurse -Force (Join-Path $dp "node_modules") -ErrorAction SilentlyContinue
}

# Recursively remove ALL real .env / .env.test / *local.env (and .env.example templates)
$envFiles = Get-ChildItem -LiteralPath $stage -Recurse -Force -File | Where-Object {
  $_.Name -eq '.env' -or
  $_.Name -eq '.env.test' -or
  $_.Name -like '*.local.env' -or
  ($_.Name -like '.env.*' -and $_.Name -ne '.env.example' -and $_.Name -ne '.env.test.example')
}
foreach ($f in $envFiles) {
  Write-Host ("removing env file: " + $f.FullName)
  Remove-Item -Force $f.FullName -ErrorAction SilentlyContinue
}

# 交付包绝不能包含数据库备份；备份可能含患者、账号或审计数据。
$backupFiles = Get-ChildItem -LiteralPath $stage -Recurse -Force -File | Where-Object {
  $_.Extension -eq '.dump' -or $_.Name -like '*.sql.gz'
}
foreach ($f in $backupFiles) {
  Write-Host ("removing backup file: " + $f.FullName)
  Remove-Item -Force $f.FullName -ErrorAction SilentlyContinue
}

Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $out -CompressionLevel Optimal

Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue

Write-Host "done: $out"
$size = (Get-Item $out).Length / 1MB
Write-Host ("size MB: {0:N2}" -f $size)
