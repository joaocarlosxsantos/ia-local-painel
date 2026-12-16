param(
  [int]$Port = 3789
)

$ErrorActionPreference = 'Stop'
$env:PORT = "$Port"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $scriptDir

Write-Host "Iniciando Painel IA Local em http://127.0.0.1:$Port ..." -ForegroundColor Cyan
node src/server.mjs
