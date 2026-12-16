$ErrorActionPreference = 'Stop'

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { Join-Path $env:ProgramFiles 'nodejs\node.exe' }
if (-not (Test-Path $nodeExe)) {
  throw "node.exe não encontrado. Verifique a instalação do Node.js."
}

$serverScript = Join-Path $PSScriptRoot 'src\server.mjs'
if (-not (Test-Path $serverScript)) {
  throw "Arquivo do servidor não encontrado em: $serverScript"
}

$startupDir = [Environment]::GetFolderPath('Startup')
$vbsPath = Join-Path $startupDir 'painel-ia-local.vbs'

$vbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.Run """$nodeExe"" ""$serverScript""", 0, False
"@

Set-Content -Path $vbsPath -Value $vbsContent -Encoding ASCII
Write-Host "Início automático instalado em: $vbsPath" -ForegroundColor Green
