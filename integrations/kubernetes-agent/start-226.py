"""Start the local DSH web console and the KubernetesAgent processes for cluster 226."""
import contextlib
import json
import os
from pathlib import Path
import shlex
import socket
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, build_opener

from dotenv import dotenv_values
from sqlalchemy.engine import make_url
from sqlalchemy.exc import SQLAlchemyError

DSH = Path(__file__).resolve().parents[2]
RUNTIME = DSH / "dist" / "cluster-226"
ROOT = RUNTIME / "control-plane"
DSH_HOME = os.environ.get("K8SAGENT_DSH_HOME", str(RUNTIME / "dsh-home"))
PRIVATE = ROOT / ".tmp" / "cluster-226"
NODE = RUNTIME / "node" / "node.exe"
COREPACK = NODE.parent / "node_modules" / "corepack" / "dist" / "corepack.js"
PYTHON = ROOT / ".venv" / "python.exe"
SSH_EXE = Path(os.environ["SystemRoot"]) / "System32" / "OpenSSH" / "ssh.exe"
SSH = [str(SSH_EXE), "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=5"]
HOST = "192.168.3.226"
NAMESPACE = "k8sagentsystem"
CLUSTER = "cluster-192-168-3-226"
FORWARDS = {
    35439: (NAMESPACE, "deploy/k8sagent-postgresql", 5432),
    19080: (NAMESPACE, "deploy/k8sagent-diagnostics", 8080),
    19090: ("monitoring", "svc/prometheus-k8s", 9090),
    19444: (NAMESPACE, "deploy/pr8-dry-run-validator", 9444),
}
OPENER = build_opener(ProxyHandler({}))


def read_cluster_setting(remote_path, label):
    if not SSH_EXE.is_file():
        raise RuntimeError(f"Windows OpenSSH was not found at {SSH_EXE}")
    command = [*SSH, "-n", HOST, f"cat {shlex.quote(remote_path)}"]
    for attempt in range(2):
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=12)
        except subprocess.TimeoutExpired:
            detail = "SSH did not finish within 12 seconds"
        else:
            if result.returncode == 0:
                return result.stdout.strip()
            error = result.stderr.lower()
            if "host key verification failed" in error or "remote host identification has changed" in error:
                raise RuntimeError(f"SSH host key verification failed for {HOST}") from None
            if "permission denied (" in error:
                raise RuntimeError(f"SSH authentication failed for {HOST}; check your Windows OpenSSH key") from None
            if result.returncode != 255:
                raise RuntimeError(f"Could not read {label} on {HOST} (remote exit {result.returncode})") from None
            detail = "SSH connection failed (exit 255)"
        if attempt == 0:
            print(f"{HOST}: {detail} while reading {label}; retrying once.", file=sys.stderr, flush=True)
            time.sleep(1)
    raise RuntimeError(
        f"Could not read {label} on {HOST}: {detail}. Check reachability and SSH on port 22."
    )


def configuration():
    if not (ROOT / "app" / "main.py").is_file():
        raise RuntimeError(f"KubernetesAgent control-plane checkout was not found at {ROOT}")
    trusted = dotenv_values(ROOT / ".env")
    for required in ("AUTH_PASSWORD_HASH", "AGENT_SERVICE_INTERNAL_TOKEN", "DAGGER_SIGNING_KEYS"):
        if not trusted.get(required):
            raise RuntimeError(f"Fill {required} in the existing local project .env")
    raw = read_cluster_setting("/var/lib/k8sagent-226/database/api-url", "database configuration")
    try:
        database = make_url(raw)
    except (ValueError, TypeError, SQLAlchemyError):
        raise RuntimeError(f"Invalid database configuration returned by {HOST}") from None
    if (database.username, database.host, database.database) != (
        "k8sagent_runtime", "k8sagent-postgresql.k8sagentsystem.svc.cluster.local", "kubernetes_agent"
    ):
        raise RuntimeError("The remote connection does not match the 226 runtime database")
    validator_version = read_cluster_setting(
        "/var/lib/k8sagent-226/pr12-validation-build/verified", "validator release marker"
    )
    if validator_version != "4231eb36a0b03aedb77e77123df23bac0d9a69914c9718580b451d7a6ab5d89e":
        raise RuntimeError("The 226 validator and sandbox must pass the matching PR12 deployment checks")
    api_env = dict(os.environ)
    api_env.update({
        key: trusted[key] for key in ("AUTH_USER_ID", "AUTH_ROLES", "AUTH_PASSWORD_HASH",
                                      "AGENT_SERVICE_INTERNAL_TOKEN", "DAGGER_SIGNING_KEYS")
        if trusted.get(key)
    })
    api_env.update({
        "APP_ENV": "development",
        "AUTH_MODE": "local",
        "AUTH_ALLOWED_ORIGINS": "http://127.0.0.1:3080,http://localhost:3080",
        "AUTH_COOKIE_SECURE": "false",
        "AUTH_CLUSTER_ID": CLUSTER,
        "AUTH_ALLOWED_NAMESPACES": NAMESPACE,
        "DATABASE_URL": database.set(host="127.0.0.1", port=35439).render_as_string(hide_password=False),
        "MIGRATION_DATABASE_URL": "",
        "AGENT_SERVICE_URL": "http://127.0.0.1:38901",
        "CONTEXT_MCP_URL": "http://127.0.0.1:19080/mcp",
        "CONTEXT_PROMETHEUS_URL": "http://127.0.0.1:19090",
        "CONTEXT_CLUSTER_ID": CLUSTER,
        "CONTEXT_ALLOWED_NAMESPACES": NAMESPACE,
        "CONTEXT_METRIC_WINDOW_SECONDS": "900",
        "CONTEXT_METRIC_STEP_SECONDS": "30",
        "VALIDATION_CLUSTER_ID": CLUSTER,
        "VALIDATION_ALLOWED_NAMESPACES": NAMESPACE,
        "VALIDATION_SANDBOX_URL": "https://127.0.0.1:19443/v1/sandbox/validate",
        "VALIDATION_DRY_RUN_URL": "https://127.0.0.1:19444/v1/dry-run/validate",
        "VALIDATION_SANDBOX_CERT_DIR": str(PRIVATE / "pki" / "sandbox"),
        "VALIDATION_DRY_RUN_CERT_DIR": str(PRIVATE / "pki" / "validator"),
        "OPERATION_POLICY_FILE": "",
        "APPROVAL_POLICY_FILE": "",
        "EXECUTION_TEST_ENABLED": "false",
        "EXECUTION_CLUSTER_ID": CLUSTER,
        "EXECUTION_ALLOWED_NAMESPACES": NAMESPACE,
        "EXECUTION_URL": "",
        "VERIFICATION_POLICY_FILE": "",
        "PYTHONUTF8": "1",
    })
    dsh_env = dict(os.environ, DSH_HOME=DSH_HOME,
                   AGENT_SERVICE_INTERNAL_TOKEN=api_env["AGENT_SERVICE_INTERNAL_TOKEN"])
    dsh_env["PATH"] = str(NODE.parent) + os.pathsep + dsh_env.get("PATH", "")
    dsh_env["COREPACK_HOME"] = str(RUNTIME / "corepack")
    dsh_env["COREPACK_ENABLE_NETWORK"] = "0"
    model_url = urlsplit(trusted.get("AGENT_MODEL_BASE_URL") or "")
    fallback_key = trusted.get("DEEPSEEK_API_KEY") or (
        trusted.get("AGENT_MODEL_API_KEY") if model_url.scheme=="https" and model_url.hostname=="api.deepseek.com" else None
    )
    if fallback_key:
        dsh_env.setdefault("DEEPSEEK_API_KEY", fallback_key)
    return api_env, dsh_env


def check_ports(ports):
    for port in ports:
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            try:
                probe.bind(("127.0.0.1", port))
            except OSError as error:
                raise RuntimeError(f"Cannot reserve local port {port} ({error.winerror})") from None


def forwarding_command():
    shell = ["set -eu", "pids=()",
             """trap 'if (("${#pids[@]}")); then kill "${pids[@]}" 2>/dev/null || true; fi; wait || true' EXIT"""]
    options = ["-L", "127.0.0.1:19443:127.0.0.1:9443"]
    for port, (namespace, resource, target) in FORWARDS.items():
        options.extend(["-L", f"127.0.0.1:{port}:127.0.0.1:{port}"])
        shell.extend([
            f"kubectl -n {namespace} port-forward --address 127.0.0.1 {resource} {port}:{target} &",
            'pids+=("$!")',
        ])
    shell.append('''while :; do
    result=0
    IFS= read -r -t 5 command || result=$?
    if test "$result" = 1; then exit 0; fi
    for pid in "${pids[@]}"; do kill -0 "$pid"; done
done''')
    return [*SSH, "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=20",
            *options, HOST, "bash -c " + shlex.quote("\n".join(shell))]


def wait_http(process, url, codes, timeout):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        if process.poll() is not None:
            raise RuntimeError(f"Process stopped before responding at {url}")
        try:
            with OPENER.open(url, timeout=2) as response:
                if response.status in codes:
                    return
        except HTTPError as error:
            if error.code in codes:
                return
        except (OSError, URLError):
            pass
        time.sleep(.6)
    raise RuntimeError(f"Did not receive the expected response at {url}")


def main():
    if Path(sys.executable).resolve() != PYTHON.resolve():
        raise RuntimeError("Run start-226.ps1 to use the H-drive Python runtime")
    if not Path(DSH_HOME).is_dir():
        raise RuntimeError(f"The DSH profile directory is missing at {DSH_HOME}")
    if not NODE.is_file() or not COREPACK.is_file():
        raise RuntimeError(f"The H-drive Node and Corepack runtime is missing at {NODE.parent}")
    if not (RUNTIME / "corepack" / "v1" / "pnpm" / "11.28.5").is_dir():
        raise RuntimeError("The H-drive Corepack cache is missing the pinned pnpm version")
    for component in ("sandbox", "validator"):
        if any(not (PRIVATE / "pki" / component / name).is_file()
               for name in ("ca.crt", "client.crt", "client.key")):
            raise RuntimeError(f"Client TLS identity for {component} is missing at {PRIVATE / 'pki' / component}")
    children = {}
    with contextlib.ExitStack() as log_files:
        def start(name, command, cwd=ROOT, env=None, **options):
            log_file = log_files.enter_context((PRIVATE / (name + ".log")).open("ab"))
            proc = subprocess.Popen(command, cwd=cwd, env=env, stdout=log_file,
                                    stderr=subprocess.STDOUT, **options)
            children[name] = proc
            return proc

        try:
            check_ports([*FORWARDS, 19443, 38889, 38901, 3080])
            api_env, dsh_env = configuration()
            tunnel = start("tunnel", forwarding_command(), stdin=subprocess.PIPE)
            wait_http(tunnel, "http://127.0.0.1:19090/-/ready", {200}, 35)
            control = start("control", [sys.executable, "-m", "uvicorn", "app.main:app",
                                       "--host", "127.0.0.1", "--port", "38889"], env=api_env)
            wait_http(control, "http://127.0.0.1:38889/healthz", {200}, 45)
            dsh = start("dsh", [str(NODE), str(COREPACK), "pnpm", "dsh", "--profile", "web",
                                "--patch", "integrations/kubernetes-agent/kubernetes.patch.yml",
                                "--host", "127.0.0.1", "--port", "3080"], cwd=DSH, env=dsh_env)
            wait_http(dsh, "http://127.0.0.1:38901/internal/v1/analysis-runs", {401}, 130)
            wait_http(dsh, "http://127.0.0.1:3080/", {200, 401}, 120)
            start("collector", [sys.executable, "-m", "app.worker"], env=api_env)
            start("dispatcher", [sys.executable, "-m", "app.agent_gateway.dispatch"], env=api_env)
            start("validation", [sys.executable, "-m", "app.validation.worker"], env=api_env)
            print("226 DSH ready at http://127.0.0.1:3080/", flush=True)
            (PRIVATE / "state.json").write_text(json.dumps({
                "cluster": CLUSTER, "launcher_pid": os.getpid(),
                "control_plane_root": str(ROOT), "dsh_root": str(DSH),
                "python_runtime": sys.executable, "node_runtime": str(NODE),
                "processes": {name: process.pid for name, process in children.items()},
            }, indent=2) + "\n", encoding="utf-8")
            while True:
                time.sleep(2)
                stop = PRIVATE / "stop-request"
                if stop.exists():
                    stop.unlink()
                    return
                for name, process in children.items():
                    if process.poll() is not None:
                        raise RuntimeError(f"{name} stopped with exit code {process.returncode}")
        except KeyboardInterrupt:
            pass
        finally:
            (PRIVATE / "state.json").unlink(missing_ok=True)
            for name, process in reversed(list(children.items())):
                if process.poll() is not None:
                    continue
                if name == "tunnel":
                    process.stdin.close()
                    try:
                        process.wait(timeout=8)
                        continue
                    except subprocess.TimeoutExpired:
                        pass
                subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=12)


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        print(str(error), file=sys.stderr, flush=True)
        raise SystemExit(1)
