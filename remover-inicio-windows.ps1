$ErrorActionPreference = 'Stop'

$startupDir = [Environment]::GetFolderPath('Startup')
$vbsPath = Join-Path $startupDir 'painel-ia-local.vbs'

if (Test-Path $vbsPath) {
  Remove-Item -Path $vbsPath -Force
  Write-Host "Início automático removido: $vbsPath" -ForegroundColor Yellow
} else {
  Write-Host "Nenhum arquivo de início automático encontrado em: $vbsPath" -ForegroundColor Gray
}
