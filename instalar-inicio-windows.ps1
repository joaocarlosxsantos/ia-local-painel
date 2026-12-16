$ErrorActionPreference = 'Stop'

function ConvertTo-VbsStartupContent {
  param(
    [Parameter(Mandatory = $true)]
    [string]$NodeExe,
    [Parameter(Mandatory = $true)]
    [string]$ServerScript
  )

  foreach ($val in @($NodeExe, $ServerScript)) {
    if ($val -match '[\r\n\0]') {
      throw 'Caminho inválido contendo quebra de linha ou caractere nulo.'
    }
  }

  $nodeEsc = $NodeExe -replace '"', '""'
  $serverEsc = $ServerScript -replace '"', '""'

  return @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.Run """$nodeEsc"" ""$serverEsc""", 0, False
"@
}

if ($MyInvocation.InvocationName -ne '.') {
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
  $vbsContent = ConvertTo-VbsStartupContent -NodeExe $nodeExe -ServerScript $serverScript

  Set-Content -Path $vbsPath -Value $vbsContent -Encoding ASCII
  Write-Host "Início automático instalado em: $vbsPath" -ForegroundColor Green
}
