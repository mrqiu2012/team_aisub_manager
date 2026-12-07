"""Read account metadata and run the official Antigravity CLI logout."""

import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shlex
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time


def save_status(destination):
    try:
        state = json.loads(sys.stdin.buffer.read(256 * 1024))
    except (ValueError, UnicodeError):
        return
    if not isinstance(state, dict) or state.get("product") != "antigravity":
        return

    email = state.get("email")
    if not isinstance(email, str) or len(email) > 320 or not re.fullmatch(r"[^\s@]+@[^\s@]+", email):
        return
    plan = state.get("plan_tier")
    if not isinstance(plan, str) or not re.fullmatch(r"[A-Za-z0-9_.:+()× -]+", plan) or len(plan.encode("utf-8")) > 80:
        plan = None
    version = state.get("version")
    if not isinstance(version, str) or not re.fullmatch(r"[\w.+-]{1,40}", version):
        version = None

    with tempfile.NamedTemporaryFile(mode="w", dir=destination.parent, delete=False) as file:
        json.dump({"email": email, "plan": plan, "version": version}, file)
    Path(file.name).replace(destination)


def terminal_text(data):
    return re.sub(rb"\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]", b"", data).decode("utf-8", "replace")


def usage_auth_status(executable, cwd, env):
    try:
        usage = subprocess.run([executable, "usage", "--json"], cwd=cwd, env=env,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=4)
        if usage.returncode != 0 and re.search(
            rb"you are not logged into antigravity\b", usage.stdout + usage.stderr, re.IGNORECASE
        ):
            return "signed_out"
        result = json.loads(usage.stdout)
        if isinstance(result, dict) and usage.returncode == 0 and result.get("status") == "SUCCESS":
            return "signed_in"
        error = result.get("error") if isinstance(result, dict) else None
        if isinstance(error, dict) and error.get("status") == "UNAUTHENTICATED":
            return "signed_out"
    except (ValueError, subprocess.TimeoutExpired):
        pass


def acp_auth_status(executable, cwd, env):
    requests = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1, "clientCapabilities": {}}},
        {"jsonrpc": "2.0", "id": 2, "method": "session/new", "params": {"cwd": cwd, "mcpServers": []}},
    ]
    try:
        response = subprocess.run([executable, "acp", "--log-file", os.devnull], cwd=cwd, env=env,
                                  input=("\n".join(map(json.dumps, requests)) + "\n").encode(),
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5).stdout
    except subprocess.TimeoutExpired as error:
        response = error.stdout or b""
    for line in response.splitlines():
        try:
            reply = json.loads(line)
        except ValueError:
            continue
        if not isinstance(reply, dict) or reply.get("id") != 2:
            continue
        result = reply.get("result")
        if isinstance(result, dict) and isinstance(result.get("sessionId"), str):
            return "signed_in"
        error = reply.get("error")
        if isinstance(error, dict) and error.get("code") == -32000 and error.get("message") == "Authentication required":
            return "signed_out"


def request_logout(process, master, snapshot, expected):
    output = b""
    ready_at = None
    welcome_steps = 0
    typed = False
    submitted = None
    confirmed = False
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and process.poll() is None:
        if select.select([master], [], [], 0.12)[0]:
            try:
                chunk = os.read(master, 8192)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            if not chunk:
                break
            output = (output + chunk)[-65536:]
        if not snapshot.is_file():
            continue
        account = json.loads(snapshot.read_bytes())
        if account["email"].casefold() != expected.casefold():
            return "account_changed"
        now = time.monotonic()
        if ready_at is None:
            ready_at = now + 0.3
        if submitted is not None and now - submitted >= 3:
            break
        screen = terminal_text(output)
        if not typed:
            # Only advance the CLI's welcome or theme picker before sending the command.
            setup = "Welcome to Antigravity CLI!" in screen and (
                "Press Enter to continue" in screen or re.search(r"Navigate\s*·\s*enter Confirm", screen, re.IGNORECASE)
            )
            if setup and welcome_steps < 2:
                os.write(master, b"\r")
                welcome_steps += 1
                ready_at = now + 0.5
                output = b""
                continue
            if now < ready_at:
                continue
            os.write(master, b"/logout")
            output = b""
            typed = True
        elif submitted is None and re.search(r"/logout\b", screen, re.IGNORECASE):
            os.write(master, b"\r")
            output = b""
            submitted = now
        elif submitted is not None and not confirmed:
            prompt = re.search(r"(?:are you sure you want to sign out|sign out of ([^?\r\n]+))\?\s*\[y/N\]", screen, re.IGNORECASE)
            if prompt and (not prompt[1] or prompt[1].strip().casefold() in (expected.casefold(), "antigravity")):
                os.write(master, b"y\r")
                confirmed = True
    return "submitted" if submitted is not None else "unverified"


def collect(executable, identity_only=False, logout_login=None):
    workspace = Path(__file__).resolve().parent.parent
    local = Path(os.environ.get("TEAM_ACCOUNT_PROBE_TMP") or workspace / ".local")
    local.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="antigravity-status-", dir=local) as folder:
        snapshot = Path(folder) / "account.json"
        settings = {
            "statusLine": {
                "type": "command",
                "command": shlex.join([sys.executable, __file__, "--capture", str(snapshot)]),
                "enabled": True,
            },
            "toolPermission": "strict",
            "notifications": False,
            "showTips": False,
        }
        env = {**os.environ, "TERM": "xterm-256color", "NO_BROWSER": "1"}
        verifier = None
        if logout_login:
            # An auth error proves a change only if the same check worked before logout.
            for check in (usage_auth_status, acp_auth_status):
                if check(executable, folder, env) == "signed_in":
                    verifier = check
                    break
        master, slave = pty.openpty()
        if logout_login:
            settings["colorScheme"] = "terminal"
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 120, 0, 0))
        process = None
        try:
            process = subprocess.Popen(
                [executable, "--settings", json.dumps(settings), "--log-file", os.devnull],
                stdin=slave, stdout=slave, stderr=slave,
                env=env,
                cwd=folder, start_new_session=True,
            )
        finally:
            os.close(slave)
            if process is None:
                os.close(master)

        account = None
        outcome = None
        deadline = time.monotonic() + (5 if identity_only else 12)
        try:
            if logout_login:
                outcome = request_logout(process, master, snapshot, logout_login)
            while not logout_login and time.monotonic() < deadline and process.poll() is None:
                if snapshot.is_file():
                    account = json.loads(snapshot.read_bytes())
                    if identity_only or account["plan"]:
                        break
                ready, _, _ = select.select([master], [], [], 0.15)
                if ready:
                    try:
                        if not os.read(master, 8192):
                            break
                    except OSError as error:
                        if error.errno != errno.EIO:
                            raise
                        break
        finally:
            os.close(master)
            if process.poll() is None:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
        if outcome == "submitted":
            outcome = "verified" if verifier and verifier(executable, folder, env) == "signed_out" else "unverified"
        if logout_login:
            return {"outcome": outcome}
        return json.loads(snapshot.read_bytes()) if snapshot.is_file() else account


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--capture":
        save_status(Path(sys.argv[2]))
    elif len(sys.argv) == 4 and sys.argv[2] == "--logout":
        print(json.dumps(collect(sys.argv[1], logout_login=sys.argv[3])))
    elif len(sys.argv) == 2 or (len(sys.argv) == 3 and sys.argv[2] == "--identity-only"):
        print(json.dumps(collect(sys.argv[1], len(sys.argv) == 3)))
    else:
        raise SystemExit("usage: antigravity-account-status.py /path/to/agy [--identity-only | --logout EMAIL]")
