param(
  [string]$ResourcesDir = $env:DSH_RESOURCES_DIR
)

$ErrorActionPreference = 'Stop'

if (-not $ResourcesDir -and $env:DSH_PACKAGES_DIR) {
  node (Join-Path $PSScriptRoot 'bench.cjs')
  exit $LASTEXITCODE
}

$desktopExecutable = $env:DSH_DESKTOP_NODE_EXECUTABLE
if (-not $desktopExecutable) {
  $dsh = Get-Command dsh.cmd, dsh -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $dsh) {
    throw 'Could not find the DSH launcher. Set DSH_RESOURCES_DIR or DSH_PACKAGES_DIR.'
  }
  $resourcesCandidate = [IO.Path]::GetFullPath((Join-Path (Split-Path $dsh.Source -Parent) '..\..\..'))
  if (-not $ResourcesDir) { $ResourcesDir = $resourcesCandidate }
  $desktopExecutable = Join-Path (Split-Path $ResourcesDir -Parent) 'DeepSeek Harness.exe'
}

if (-not $ResourcesDir) {
  $ResourcesDir = Join-Path (Split-Path $desktopExecutable -Parent) 'resources'
}
$nodeShim = Join-Path $ResourcesDir 'runtime\bin\node.cmd'
if (-not (Test-Path -LiteralPath $desktopExecutable)) {
  throw "DSH Electron executable not found: $desktopExecutable"
}
if (-not (Test-Path -LiteralPath $nodeShim)) {
  throw "DSH Electron Node shim not found: $nodeShim"
}

$env:DSH_DESKTOP_NODE_EXECUTABLE = $desktopExecutable
$env:DSH_RESOURCES_DIR = $ResourcesDir
& $nodeShim (Join-Path $PSScriptRoot 'bench.cjs')
exit $LASTEXITCODE
