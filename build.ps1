# Conduit - build store packages.
#   powershell -ExecutionPolicy Bypass -File .\build.ps1            # both
#   powershell -ExecutionPolicy Bypass -File .\build.ps1 -Browser   # browser zip only (no Node needed)
#   powershell -ExecutionPolicy Bypass -File .\build.ps1 -VSCode    # .vsix (needs Node.js)
param([switch]$Browser, [switch]$VSCode)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Browser -and -not $VSCode) { $Browser = $true; $VSCode = $true }

if ($Browser) {
  $src = Join-Path $root 'browser-extension\src'
  $ver = (Get-Content (Join-Path $src 'manifest.json') -Raw | ConvertFrom-Json).version
  $dist = Join-Path $root 'browser-extension\dist'
  New-Item -ItemType Directory -Force -Path $dist | Out-Null
  $out = Join-Path $dist "conduit-browser-$ver.zip"
  if (Test-Path $out) { Remove-Item $out }
  # Build the zip by hand so entries use "/" (stores reject "\" paths from old Compress-Archive)
  Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::Open($out, 'Create')
  try {
    Get-ChildItem -Path $src -Recurse -File | Where-Object { $_.Extension -ne '.md' } | ForEach-Object {
      $rel = $_.FullName.Substring($src.Length + 1).Replace('\', '/')
      [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel) | Out-Null
    }
  } finally { $zip.Dispose() }
  Write-Host "Browser: $out" -ForegroundColor Green
}

if ($VSCode) {
  $src = Join-Path $root 'vscode-extension\src'
  $ver = (Get-Content (Join-Path $src 'package.json') -Raw | ConvertFrom-Json).version
  $dist = Join-Path $root 'vscode-extension\dist'
  New-Item -ItemType Directory -Force -Path $dist | Out-Null
  if (-not (Get-Command npx -ErrorAction SilentlyContinue)) {
    Write-Host "VS Code: Node.js not found - skip. Install Node LTS, or ask Claude to build the .vsix." -ForegroundColor Yellow
  } else {
    Push-Location $src
    try {
      npm install --no-audit --no-fund
      npx --yes @vscode/vsce package -o (Join-Path $dist "conduit-vscode-$ver.vsix")
    } finally { Pop-Location }
    Write-Host "VS Code: $dist\conduit-vscode-$ver.vsix" -ForegroundColor Green
  }
}
