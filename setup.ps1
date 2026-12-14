[CmdletBinding()]
param([switch]$Test)

$ErrorActionPreference = 'Stop'
$originalPath = $env:Path

if ($env:OS -eq 'Windows_NT') {
    $pythonName = 'python.exe'
    $npmName = 'npm.cmd'
    $venvBin = Join-Path '.venv' 'Scripts'
} else {
    $pythonName = 'python3'
    $npmName = 'npm'
    $venvBin = Join-Path '.venv' 'bin'
}

Get-Command -Name git, node, $npmName, $pythonName -CommandType Application | Out-Null
& node -e 'const [major, minor] = process.versions.node.split(/\./).map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)'
if ($LASTEXITCODE -ne 0) { throw 'Install Node.js 22.13 or newer.' }
& $pythonName -c 'import sys; sys.exit(sys.version_info < (3, 11))'
if ($LASTEXITCODE -ne 0) { throw 'Install Python 3.11 or newer.' }

Push-Location -LiteralPath $PSScriptRoot
try {
    $venvPython = Join-Path $venvBin 'python'
    if ($env:OS -eq 'Windows_NT') { $venvPython += '.exe' }

    if (-not (Test-Path -LiteralPath $venvPython -PathType Leaf)) {
        & $pythonName -m venv .venv
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the Python virtual environment.' }
    }
    & $venvPython -m pip install -r requirements.txt
    if ($LASTEXITCODE -ne 0) { throw 'Could not install Python dependencies.' }

    & $npmName ci --ignore-scripts
    if ($LASTEXITCODE -ne 0) { throw 'Could not install Node.js dependencies.' }

    if ($Test) {
        $env:Path = (Join-Path $PSScriptRoot $venvBin) + [IO.Path]::PathSeparator + $originalPath
        & $npmName test
        if ($LASTEXITCODE -ne 0) { throw 'The test suite failed.' }
    }
} finally {
    $env:Path = $originalPath
    Pop-Location
}
