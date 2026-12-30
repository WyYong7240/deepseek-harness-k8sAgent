$ErrorActionPreference = 'Stop'
$dshRepo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$controlPlane = Join-Path $dshRepo 'dist\cluster-226\control-plane'
$pythonRoot = Join-Path $controlPlane '.venv'
$python = Join-Path $pythonRoot 'python.exe'
if (!(Test-Path -LiteralPath $python -PathType Leaf)) {
    throw "The H-drive Python runtime is missing at $python"
}

# Windows Conda environments locate native libraries through PATH.
$originalPath = $env:Path
$originalPythonHome = $env:PYTHONHOME
$originalPythonPath = $env:PYTHONPATH
try {
    $env:PYTHONHOME = $null
    $env:PYTHONPATH = $null
    $paths = @($pythonRoot, (Join-Path $pythonRoot 'Library\bin'), (Join-Path $pythonRoot 'Scripts'))
    $env:Path = ($paths + $originalPath) -join ';'
    & $python -u (Join-Path $PSScriptRoot 'start-226.py')
    exit $LASTEXITCODE
} finally {
    $env:Path = $originalPath
    $env:PYTHONHOME = $originalPythonHome
    $env:PYTHONPATH = $originalPythonPath
}
