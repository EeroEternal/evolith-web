#!/usr/bin/env python3
"""Evolith workflow runner: polls the Cloudflare Worker for jobs and executes them.

Runs inside the Railway sandbox. Stdlib only, so it can start before any install.
Secrets (control/runner tokens, SSH config, ACR credentials) live only here or in
the sandbox environment, never in the Worker or the browser.
"""

from __future__ import annotations

import base64
import json
import os
import re
import shlex
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

API = os.environ.get("EVOLITH_API_URL", "").rstrip("/")
RUNNER_TOKEN = os.environ.get("EVOLITH_RUNNER_TOKEN", "")
REPO = Path(os.environ.get("EVOLITH_REPO_DIR", "/opt/evolith")).resolve()
STATE = Path(os.environ.get("EVOLITH_RUNNER_STATE", "/tmp/evolith-runner")).resolve()
POLL_SECONDS = float(os.environ.get("EVOLITH_POLL_SECONDS", "5"))
RUNNER_NAME = os.environ.get("EVOLITH_RUNNER_NAME", socket.gethostname())
REAL_TARGETS = {"qwen-gemv-policy", "qwen-nccl-policy"}


def servers() -> dict:
    raw = os.environ.get("EVOLITH_GPU_SERVERS", "{}")
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"EVOLITH_GPU_SERVERS is not valid JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise SystemExit("EVOLITH_GPU_SERVERS must be a JSON object")
    return parsed


def api(method: str, path: str, payload: dict | None = None, timeout: int = 30):
    body = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(
        f"{API}{path}",
        data=body,
        method=method,
        headers={
            "content-type": "application/json",
            "user-agent": "evolith-runner/1.0",
            "x-runner-token": RUNNER_TOKEN,
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if resp.status == 204:
            return 204, None
        raw = resp.read()
        return resp.status, (json.loads(raw) if raw else None)


def emit_event(job_id: str, event: str, message: str = "", **extra) -> None:
    payload = {"event": event, "message": message[:4000], **extra}
    try:
        api("POST", f"/api/runner/jobs/{job_id}/events", payload, timeout=15)
    except Exception as exc:  # event delivery must not kill the job
        print(f"[runner] event post failed: {exc}", file=sys.stderr, flush=True)


def cli_cmd() -> list[str]:
    venv_cli = REPO / ".venv" / "bin" / "evolith"
    if venv_cli.is_file():
        return [str(venv_cli)]
    return ["uv", "run", "--project", str(REPO), "evolith"]


def control_path(server: dict) -> str:
    return str(server.get("control_path", "/tmp/evolith-ssh.sock"))


def ssh_base(server: dict) -> list[str]:
    remote = str(server.get("remote", "")).strip()
    if "@" not in remote or any(c.isspace() for c in remote):
        raise ValueError("server config needs remote='user@host'")
    port = int(server.get("port", 22))
    return [
        "ssh", "-p", str(port), "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=20",
        "-o", f"ControlPath={control_path(server)}",
        "-o", "ControlMaster=auto", "-o", "ControlPersist=1800", remote,
    ]


def ensure_ssh_master(server: dict) -> None:
    sock = control_path(server)
    probe = ["ssh", "-p", str(int(server.get("port", 22))), "-o", "BatchMode=yes",
             "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=15",
             "-o", f"ControlPath={sock}", "-o", "ControlMaster=auto",
             "-o", "ControlPersist=1800", "-fN", str(server["remote"])]
    last = ""
    for attempt in range(5):
        proc = subprocess.run(probe, capture_output=True, text=True, timeout=40, check=False)
        if proc.returncode == 0:
            return
        last = tail(proc.stderr or proc.stdout, 300)
        time.sleep(6)
    raise RuntimeError(f"could not establish persistent SSH master: {last}")


def ssh_run(server: dict, remote_cmd: str, *, input_bytes: bytes | None = None, timeout: int = 600) -> subprocess.CompletedProcess:
    return subprocess.run(
        [*ssh_base(server), remote_cmd],
        input=input_bytes,
        capture_output=True,
        timeout=timeout,
        check=False,
    )


def tail(text: str, limit: int = 1200) -> str:
    text = text.strip()
    return text[-limit:]


def run_streamed(cmd: list[str], job_id: str, cwd: Path, env: dict[str, str], timeout: int) -> tuple[int, str, float]:
    started = time.time()
    proc = subprocess.Popen(
        cmd,
        cwd=str(cwd),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    lines: list[str] = []
    last_post = 0.0
    assert proc.stdout is not None
    try:
        for line in proc.stdout:
            line = line.rstrip("\n")
            lines.append(line)
            if time.time() - last_post >= 1.0 and line.strip():
                emit_event(job_id, "log", line, status="running")
                last_post = time.time()
            if time.time() - started > timeout:
                proc.kill()
                raise TimeoutError(f"command exceeded time budget {timeout}s")
        rc = proc.wait(timeout=30)
    finally:
        if proc.poll() is None:
            proc.kill()
    if lines:
        emit_event(job_id, "log", tail("\n".join(lines[-20:]), 3800), status="running")
    return rc, "\n".join(lines), started


def command_for(job: dict, server: dict, out_dir: Path) -> tuple[list[str], dict[str, str], int]:
    target = job["target"]
    budgets = job.get("budgets", {})
    model_id = job["model"]
    model_entry = (server.get("models") or {}).get(model_id)
    if model_entry is None:
        single = server.get("model")
        if single:
            model_entry = {"model": single, "adapter": target}
        else:
            raise ValueError(f"model {model_id!r} is not configured for server {job['server']!r}")

    model_path = str(model_entry.get("model", ""))
    if not model_path:
        raise ValueError(f"model path missing for {model_id!r} on server {job['server']!r}")

    cli = cli_cmd()
    base = [
        *cli,
        "qwen-autoevolve" if target == "qwen-gemv-policy" else "qwen-nccl-evolve",
        "--remote", str(server["remote"]),
        "--port", str(int(server.get("port", 22))),
        "--local-repo", str(server["local_repo"]),
        "--remote-repo", str(server["remote_repo"]),
        "--model", model_path,
        "--nccl-library", str(server["nccl_library"]),
        "--output", str(out_dir),
        "--cycles", str(budgets.get("cycles", 2)),
        "--evaluations", str(budgets.get("evaluations", 18)),
        "--model-evaluations", str(budgets.get("model_evaluations", 2)),
        "--time-budget", str(budgets.get("time_budget", 2400)),
    ]
    base.extend(["--control-path", str(server.get("control_path", "/tmp/evolith-ssh.sock"))])
    if target == "qwen-gemv-policy":
        base.extend(["--contracts-per-cycle", str(int(server.get("contracts_per_cycle", 3)))])
        base.extend(["--model-pairs", str(int(server.get("model_pairs", 5)))])
    env = dict(os.environ)
    env["EVOLITH_RUNNER_JOB"] = job["id"]
    return base, env, int(budgets.get("time_budget", 2400)) + 180


def last_json_object(text: str) -> dict | None:
    last = None
    for index, character in enumerate(text):
        if character != "{" or (index and text[index - 1] != "\n"):
            continue
        try:
            value, _ = json.JSONDecoder().raw_decode(text[index:])
        except json.JSONDecodeError:
            continue
        if isinstance(value, dict):
            last = value
    return last


def collect_summary(out_dir: Path, output: str) -> dict | None:
    parsed = last_json_object(output)
    if not parsed:
        return None
    summary = {
        "status": parsed.get("status"),
        "run_id": parsed.get("run_id"),
        "stop_reason": parsed.get("stop_reason"),
        "deployment_approved": parsed.get("deployment_approved"),
    }
    report_path = parsed.get("report")
    report = None
    if report_path and Path(str(report_path)).is_file():
        try:
            report = json.loads(Path(str(report_path)).read_text())
        except (OSError, json.JSONDecodeError):
            report = None
    if report:
        summary.update({
            "evaluations": report.get("evaluations"),
            "model_evaluations": report.get("model_evaluations"),
            "cycles": len(report.get("cycles") or []),
            "elapsed_sec": round(float(report.get("elapsed_sec") or 0.0), 1),
            "incumbent": report.get("incumbent") or {},
        })
        if report.get("error"):
            summary["error"] = str(report["error"])
        for cycle in reversed(report.get("cycles") or []):
            proposals = cycle.get("proposals") or []
            if proposals:
                proposal = proposals[-1]
                measurement = proposal.get("measurement") or {}
                summary["latest_policy"] = {
                    "approved": proposal.get("approved"),
                    "tokens_match": proposal.get("tokens_match"),
                    "trials": len(proposal.get("trials") or []),
                    "measurement": {
                        k: measurement[k]
                        for k in ("accepted", "speedup", "lower_bound", "cv")
                        if k in measurement
                    },
                }
                break
    incumbent = parsed.get("incumbent")
    if incumbent:
        summary["incumbent"] = incumbent
    return summary


def find_approved(out_dir: Path, started: float) -> Path | None:
    if not out_dir.is_dir():
        return None
    matches = [
        p for p in out_dir.rglob("approved-*.json")
        if p.is_file() and p.stat().st_mtime >= started - 2
    ]
    matches.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    return matches[0] if matches else None


def validate_ref(ref: str) -> str:
    if not re.fullmatch(r"[a-z0-9][a-z0-9./_:-]{2,200}", ref):
        raise ValueError(f"unsafe image reference: {ref!r}")
    return ref


def publish_image(job: dict, server: dict, approved: Path) -> str:
    repo = os.environ.get("EVOLITH_ACR_REPO", "").strip().lower()
    user = os.environ.get("EVOLITH_ACR_USERNAME", "")
    password = os.environ.get("EVOLITH_ACR_PASSWORD", "")
    base_image = str(server.get("base_image", "")).strip()
    if not repo or not user or not password:
        raise ValueError("ACR publish requested but EVOLITH_ACR_REPO/USERNAME/PASSWORD are not set on the runner")
    if not base_image:
        raise ValueError(f"server {job['server']!r} has no base_image configured")
    model_slug = re.sub(r"[^a-z0-9._-]", "-", job["model"].lower())
    tag = re.sub(r"[^a-z0-9._-]", "-", job["id"].lower())
    image_ref = validate_ref(f"{repo}:{model_slug}-{tag}")
    host = repo.split("/", 1)[0]
    ctx = f"/tmp/evolith-image-{tag}"

    dockerfile = (
        f"FROM {base_image}\n"
        f"LABEL org.evolith.job=\"{tag}\" org.evolith.model=\"{model_slug}\"\n"
        "COPY approved.json /evolith/approved.json\n"
    )
    steps = [
        ("mkdir", ssh_run(server, f"mkdir -p {shlex.quote(ctx)}", timeout=60)),
        ("dockerfile", ssh_run(server, f"cat > {shlex.quote(ctx + '/Dockerfile')}", input_bytes=dockerfile.encode(), timeout=60)),
        ("manifest", ssh_run(server, f"cat > {shlex.quote(ctx + '/approved.json')}", input_bytes=approved.read_bytes(), timeout=60)),
        ("build", ssh_run(server, f"docker build -t {shlex.quote(image_ref)} {shlex.quote(ctx)}", timeout=1800)),
        ("login", ssh_run(server, f"docker login {shlex.quote(host)} -u {shlex.quote(user)} --password-stdin", input_bytes=password.encode(), timeout=120)),
        ("push", ssh_run(server, f"docker push {shlex.quote(image_ref)}", timeout=1800)),
    ]
    for name, proc in steps:
        if proc.returncode != 0:
            detail = tail((proc.stderr or b"").decode(errors="replace") + (proc.stdout or b"").decode(errors="replace"))
            raise RuntimeError(f"publish step {name} failed (rc={proc.returncode}): {detail}")
    return image_ref


def run_job(job: dict) -> None:
    job_id = job["id"]
    target = job["target"]
    emit_event(job_id, "status", f"starting {target} on {job['server']}", status="running")
    cfg = servers()
    server = job.get("server_config") or cfg.get(job["server"])

    if target == "preflight":
        preflight(job, server)
        return

    if target not in REAL_TARGETS:
        raise ValueError(f"unsupported target {target!r}")
    if server is None:
        raise ValueError(
            f"server {job['server']!r} is not configured on the runner; set EVOLITH_GPU_SERVERS"
        )

    out_dir = STATE / "outputs" / job_id
    out_dir.mkdir(parents=True, exist_ok=True)
    ensure_ssh_master(server)
    cmd, env, timeout = command_for(job, server, out_dir)
    emit_event(job_id, "command", " ".join(shlex.quote(c) for c in cmd), status="running")
    rc, output, started = run_streamed(cmd, job_id, REPO, env, timeout)
    if rc != 0:
        raise RuntimeError(f"evolith exited {rc}: {tail(output)}")

    summary = collect_summary(out_dir, output)
    approved = find_approved(out_dir, started)
    if approved is None:
        result = {
            "approved": False,
            "output_dir": str(out_dir),
            "summary": summary,
            "note": "no approved artifact; nothing was published",
        }
        emit_event(job_id, "done", "run completed without an approved successor", status="no_approved", result=result)
        return

    result = {
        "approved": True,
        "artifact": str(approved.relative_to(out_dir)),
        "output_dir": str(out_dir),
        "summary": summary,
    }
    try:
        result["policy"] = json.loads(approved.read_text())
    except (OSError, json.JSONDecodeError):
        pass
    if not job.get("publish"):
        result["image"] = ""
        result["note"] = "publish disabled for this job"
        emit_event(job_id, "done", f"approved artifact: {result['artifact']} (publish skipped)", status="succeeded", result=result)
        return

    emit_event(job_id, "publish", "promotion approved; building and pushing image to ACR", status="publishing")
    image_ref = publish_image(job, server, approved)
    result["image"] = image_ref
    emit_event(job_id, "done", f"published {image_ref}", status="succeeded", result=result)


def preflight(job: dict, server: dict | None) -> None:
    job_id = job["id"]
    cli = cli_cmd()
    proc = subprocess.run([*cli, "--help"], cwd=str(REPO), capture_output=True, text=True, timeout=120, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"evolith --help failed (rc={proc.returncode}): {tail(proc.stderr or proc.stdout)}")
    result = {
        "kind": "preflight",
        "cli": " ".join(cli),
        "cli_ok": True,
        "gpu_checked": False,
        "optimization_performed": False,
    }
    if server is not None:
        try:
            ssh = ssh_run(server, "nvidia-smi -L", timeout=45)
            if ssh.returncode != 0:
                raise RuntimeError(tail(ssh.stderr.decode(errors="replace") + ssh.stdout.decode(errors="replace")))
            lines = [ln for ln in ssh.stdout.decode(errors="replace").splitlines() if ln.strip()]
            result["gpu_checked"] = True
            result["gpus"] = lines[:16]
        except Exception as exc:
            raise RuntimeError(f"GPU server {job['server']!r} preflight failed: {exc}") from exc
    else:
        result["note"] = f"server {job['server']!r} is not configured on the runner; runner and CLI only"
    emit_event(
        job_id,
        "done",
        "preflight passed (no GPU optimization was performed)",
        status="succeeded",
        result=result,
    )


def heartbeat_payload() -> dict:
    try:
        cfg = servers()
    except SystemExit:
        cfg = {}
    models = sorted({
        model_id
        for server in cfg.values() if isinstance(server, dict)
        for model_id in (server.get("models") or {}).keys()
    })
    details = []
    for server_id, server in sorted(cfg.items()):
        if not isinstance(server, dict):
            continue
        details.append({
            "id": server_id,
            "remote": server.get("remote", ""),
            "port": server.get("port", 22),
            "local_repo": server.get("local_repo", ""),
            "remote_repo": server.get("remote_repo", ""),
            "nccl_library": server.get("nccl_library", ""),
            "base_image": server.get("base_image", ""),
            "models": sorted((server.get("models") or {}).keys()),
        })
    return {
        "name": RUNNER_NAME,
        "repo": str(REPO),
        "servers": sorted(cfg.keys()),
        "models": models,
        "server_details": details,
    }


def heartbeat_loop() -> None:
    while True:
        try:
            api("POST", "/api/runner/heartbeat", heartbeat_payload(), timeout=10)
        except Exception as exc:
            print(f"[runner] heartbeat failed: {exc}", file=sys.stderr, flush=True)
        time.sleep(10)


def claim():
    status, data = api("POST", "/api/runner/claim", {"runner": RUNNER_NAME})
    if status == 204 or not data:
        return None
    return data.get("job")


def main() -> int:
    if not API or not RUNNER_TOKEN:
        print("EVOLITH_API_URL and EVOLITH_RUNNER_TOKEN are required", file=sys.stderr)
        return 2
    print(f"[runner] {RUNNER_NAME} polling {API}", flush=True)
    threading.Thread(target=heartbeat_loop, daemon=True, name="heartbeat").start()
    while True:
        try:
            job = claim()
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            print(f"[runner] claim failed: {exc}", file=sys.stderr, flush=True)
            time.sleep(POLL_SECONDS)
            continue
        if job is None:
            time.sleep(POLL_SECONDS)
            continue
        print(f"[runner] claimed {job['id']} ({job['target']})", flush=True)
        try:
            run_job(job)
        except Exception as exc:
            print(f"[runner] job {job['id']} failed: {exc}", file=sys.stderr, flush=True)
            emit_event(job["id"], "error", str(exc), status="failed", error=str(exc))


if __name__ == "__main__":
    raise SystemExit(main())
