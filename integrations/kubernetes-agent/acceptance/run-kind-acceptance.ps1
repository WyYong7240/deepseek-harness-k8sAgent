<# Runs one approved scale on the disposable kind cluster created for this acceptance test. #>
param(
    [string]$ControlPlaneRoot = (Join-Path $PSScriptRoot '..\..\..\dist\cluster-226\control-plane'),
    [string]$Python = (Join-Path $ControlPlaneRoot '.venv\python.exe')
)

$ErrorActionPreference = 'Stop'
if (-not $env:TEST_DATABASE_URL -or -not $env:AGENT_SERVICE_INTERNAL_TOKEN) {
    throw 'Set TEST_DATABASE_URL for the isolated test database and the acceptance Host token'
}
$gateway = $env:K8S_DSH_ACCEPTANCE_GATEWAY_URL
if (-not $gateway) { $gateway = 'http://127.0.0.1:38904' }
if ($gateway -notmatch '^http://127\.0\.0\.1:\d+$') {
    throw 'Only a loopback DSH gateway is supported'
}
$node = 'dsh-k8s-acceptance-control-plane'
$repo = (Resolve-Path -LiteralPath $ControlPlaneRoot).Path
$label = wsl.exe -d ubuntu -u root -- docker inspect --format '{{index .Config.Labels "io.x-k8s.kind.cluster"}}' $node
if ($LASTEXITCODE -ne 0 -or $label.Trim() -ne 'dsh-k8s-acceptance') {
    throw 'Unexpected cluster node'
}
$port = wsl.exe -d ubuntu -u root -- docker port $node 6443/tcp
if ($LASTEXITCODE -ne 0 -or $port -notmatch '^127\.0\.0\.1:(\d+)$') {
    throw 'Unexpected kind API address'
}
$env:K8S_DSH_KIND_PORT = $Matches[1]
$env:K8S_DSH_KIND_LIVE = '1'
$env:K8S_DSH_CONTROL_PLANE_ROOT = $repo
$env:K8S_DSH_ACCEPTANCE_GATEWAY_URL = $gateway
$env:PYTHONPATH = $repo + ';' + (Join-Path $repo 'tests')
$env:PYTHONDONTWRITEBYTECODE = '1'

curl.exe --silent --max-time 4 --output NUL "$gateway/internal/v1/analysis-runs"
if ($LASTEXITCODE -ne 0) { throw 'The DSH acceptance Host is unreachable' }
$baseline = wsl.exe -d ubuntu -u root -- docker exec $node kubectl -n k8sagentsystem get deployment pr8-test-web -o json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $baseline.spec.replicas -ne 2 -or $baseline.status.availableReplicas -ne 2) {
    throw 'The disposable workload must start with two available replicas'
}
$bootstrap = Join-Path $repo 'deploy/pr12-executor/10-bootstrap-lock.yaml'
if (-not (Test-Path -LiteralPath $bootstrap -PathType Leaf)) { throw 'Bootstrap manifest is missing' }

$credentialDir = Join-Path $env:TEMP ('dsh-kind-auth-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $credentialDir | Out-Null
$unlockAttempted = $false
$result = 1
try {
    $ca = wsl.exe -d ubuntu -u root -- docker exec $node cat /etc/kubernetes/pki/ca.crt
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the kind CA certificate' }
    Set-Content -LiteralPath (Join-Path $credentialDir 'ca.crt') -Value $ca -Encoding ascii
    $credential = wsl.exe -d ubuntu -u root -- docker exec $node kubectl -n k8sagentsystem create token pr10-executor --duration=10m
    if ($LASTEXITCODE -ne 0 -or -not $credential) { throw 'Could not mint the disposable executor credential' }
    Set-Content -LiteralPath (Join-Path $credentialDir 'token') -Value $credential -Encoding ascii
    $credential = $null
    $env:K8S_DSH_KIND_CREDENTIAL_DIR = $credentialDir

    $unlockAttempted = $true
    wsl.exe -d ubuntu -u root -- docker exec $node kubectl delete validatingadmissionpolicybinding pr10-executor-bootstrap-lock --wait=true
    if ($LASTEXITCODE -ne 0) { throw 'Expected bootstrap lock was not bound' }

    Push-Location -LiteralPath $PSScriptRoot
    try {
        & $Python -m pytest -p no:cacheprovider -o asyncio_mode=auto -o 'markers=postgres: PostgreSQL tests' -q --tb=short test_dsh_approved_workflow.py
        $result = $LASTEXITCODE
    } finally {
        Pop-Location
    }
} finally {
    $restored = 0
    if ($unlockAttempted) {
        Get-Content -LiteralPath $bootstrap -Raw |
            wsl.exe -d ubuntu -u root -- docker exec -i $node kubectl apply -f -
        $restored = $LASTEXITCODE
    }
    Remove-Item -LiteralPath (Join-Path $credentialDir 'token'), (Join-Path $credentialDir 'ca.crt') -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $credentialDir -ErrorAction SilentlyContinue
    if ($restored -ne 0) { throw 'Bootstrap lock restoration failed' }
}
exit $result
