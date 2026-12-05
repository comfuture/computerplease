"""Run 'before', restart Wrangler with the same state, then run 'after'."""
import argparse
import json
import os
from pathlib import Path
import re
import selectors
import shlex
import subprocess
import time
import uuid

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("phase", choices=("before", "after", "device", "limits"))
args = parser.parse_args()
worker = Path(__file__).resolve().parents[1]
os.chdir(worker)
proof = Path(".local/multitenant")
proof.mkdir(parents=True, exist_ok=True)
proof.chmod(0o700)
host = Path(".local/production/host.pub").read_text().split()
known = proof / "known_hosts"
known.write_text(f"box-local {host[0]} {host[1]}\n")
state = proof / "proof.json"

identity = Path(os.environ.get("TEST_SSH_IDENTITY", "~/.ssh/id_ed25519")).expanduser()

def ssh_args(user, command=None, *, ws=False, tty=False, key=identity):
    options = ["ssh", "-tt" if tty else "-T", "-p", "2222", "-i", str(key),
               "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes",
               "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=yes",
               "-o", "HostKeyAlias=box-local", "-o", f"UserKnownHostsFile={known}"]
    if ws:
        options += ["-o", "ProxyCommand=node scripts/ssh-proxy.mjs ws://127.0.0.1:8799/ws"]
    options += [f"{user}@127.0.0.1"]
    if command is not None:
        options += [command]
    return options

def connect(user, command=None, *, data=b"", **kwargs):
    return subprocess.run(ssh_args(user, command, **kwargs), input=data, capture_output=True, timeout=120)

if args.phase == "limits":
    # Hold both shell slots until each competing SSH client receives its
    # answer. Local Wrangler places both tenant objects in one isolate.
    holders = []
    try:
        for _ in range(2):
            proc = subprocess.Popen(ssh_args("a", "echo ready; read -r done"), stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            holders.append(proc)
            with selectors.DefaultSelector() as selector:
                selector.register(proc.stdout, selectors.EVENT_READ)
                if not selector.select(30) or proc.stdout.readline() != b"ready\n":
                    raise SystemExit("Could not hold two SSH sessions")
        for username, expected in (("a", b"already has two sessions"), ("b", b"running another machine")):
            result = connect(username, "echo unexpected")
            if result.returncode != 75 or expected not in result.stderr or result.stdout:
                raise SystemExit(f"Capacity check failed for {username}: status {result.returncode}")
            print(f"{username}, exit {result.returncode}: {result.stderr.decode().strip()}", flush=True)
    finally:
        for proc in holders:
            try:
                proc.communicate(b"done\n", timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
    result = connect("b", "codex --version")
    if result.returncode or b"codex-cli" not in result.stdout:
        raise SystemExit("Kernel slot was not released after logout")
    print("b after logout:", result.stdout.decode().strip())
    raise SystemExit(0)

if args.phase == "device":
    # Stop as soon as the actual server-issued code arrives. Never write
    # the transcript to disk or echo it into a terminal/CI log.
    url = b"https://auth.openai.com/codex/device"
    code = re.compile(rb"\b[A-Z0-9]{3,6}-[A-Z0-9]{3,6}\b")
    options = ssh_args("b", "timeout 60 codex login --device-auth", tty=True)
    with subprocess.Popen(options, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT) as login, selectors.DefaultSelector() as selector:
        selector.register(login.stdout, selectors.EVENT_READ)
        output = clean = b""
        deadline = time.monotonic() + 45
        try:
            while time.monotonic() < deadline and selector.select(deadline - time.monotonic()):
                chunk = os.read(login.stdout.fileno(), 8192)
                if not chunk:
                    break
                output = (output + chunk)[-65536:]
                clean = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", output)
                if url in clean and code.search(clean):
                    login.stdin.write(b"\x03")
                    login.stdin.flush()
                    print(url.decode(), "device code [redacted]", sep="\n")
                    break
            else:
                raise SystemExit("Device login prompt timed out")
            if url not in clean or not code.search(clean):
                raise SystemExit("Device login ended before presenting a URL and code")
        finally:
            try:
                login.wait(timeout=3)
            except subprocess.TimeoutExpired:
                login.kill()
                login.wait()
    raise SystemExit(0)

if args.phase == "before":
    record = {"run": uuid.uuid4().hex, "boots": {}}
    unknown = proof / "unregistered"
    if not unknown.exists():
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(unknown)], check=True)
    for username, key in (("a", unknown), ("Bad.Name", identity)):
        result = connect(username, "true", key=key)
        if result.returncode != 255 or b"Permission denied" not in result.stderr:
            raise SystemExit(f"Expected authentication rejection for {username}: {result.stderr!r}")

else:
    record = json.loads(state.read_text())

for username, other in (("a", "b"), ("b", "a")):
    directory = shlex.quote(".demo-proof-" + record["run"])
    setup = f"mkdir -p {directory}; echo tenant-{username} > {directory}/{username}; sync" if args.phase == "before" else ":"
    command = f"""set -eu
{setup}
test "$(cat {directory}/{username})" = tenant-{username}
test ! -e {directory}/{other}
cat /proc/sys/kernel/random/boot_id
cat {directory}/{username}
echo peer-marker-absent
apk info -e curl brotli-libs >/dev/null
/usr/bin/curl --version
codex --version
/opt/codex/codex-resources/bwrap --version
"""
    # Reopen the same username on the other transport after restart.
    result = connect(username, command, ws=(username == ("b" if args.phase == "before" else "a")))
    if result.returncode:
        raise SystemExit(f"Machine {username} failed ({result.returncode}): {result.stderr.decode()}")
    lines = result.stdout.decode().splitlines()
    boot = str(uuid.UUID(lines[0]))
    if args.phase == "before":
        record["boots"][username] = boot
    elif record["boots"][username] == boot:
        raise SystemExit(f"Machine {username} returned the old boot ID")
    print(f"machine {username} ({args.phase})", *lines, sep="\n", flush=True)

if args.phase == "before":
    state.write_text(json.dumps(record))
    result = connect("a", tty=True, data=b'echo "Bash $BASH_VERSION"\nexit\n')
    text = result.stdout.decode()
    if result.returncode or "same persistent disk" not in text or not re.search(r"Bash [0-9]", text):
        raise SystemExit("Interactive login check failed")
    print(*[line for line in text.splitlines() if line.startswith(("Welcome", "Codex", "Bash "))], sep="\n")
