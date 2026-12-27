"""Linux lifecycle regression test. All services and files belong to a temporary module."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]


def alive(pid):
    try:
        return bool(Path(f"/proc/{pid}/cmdline").read_bytes())
    except (FileNotFoundError, ProcessLookupError):
        return False


def exercise(mod):
    data, runtime, binaries = mod / "data", mod / "run", mod / "bin"
    script = mod / "scripts/ctl.sh"
    for directory in (data, runtime, binaries, script.parent):
        directory.mkdir()
    # Preserve the production supervisor and PID checks. Never touch cgroups,
    # OOM settings, or ownership on the test host.
    source = (ROOT / "scripts/ctl.sh").read_text()
    source = re.sub(r"^PATH=.*$", "PATH=/usr/bin:/bin\nchown() { :; }", source, flags=re.M)
    source = re.sub(r"^(protect_oom|detach_app_cgroup)\(\) \{.*?^\}",
                    r"\1() { :; }", source, flags=re.M | re.S)
    script.write_text(source)
    (data / "safety.conf").write_text("RUN_UID=0\nRUN_GID=0\n")
    # An actual executable, so /proc/<pid>/exe and argv behave like the core.
    stub = mod / "stub.go"
    stub.write_text('package main\nimport "time"\nfunc main() { time.Sleep(time.Minute) }\n')
    for name, src in (("yamabiko", stub), ("ybhelper", ".")):
        subprocess.run(["go", "build", "-o", binaries / name, src],
                       cwd=ROOT / "cmd/ybhelper", check=True)
    (binaries / "yamabiko.sha256").write_text("".join(
        f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in binaries.iterdir()
    ))
    env = dict(os.environ, YAMABIKO_MODDIR=str(mod), YAMABIKO_DATA_DIR=str(data),
               YAMABIKO_RUNTIME_DIR=str(runtime), YAMABIKO_HELPER=str(binaries / "ybhelper"),
               YAMABIKO_BUSYBOX="/nonexistent")
    groups = []
    files = [data / "supervisor.pid", data / "yamabiko.pid"]

    def ctl(command, ok=True):
        proc = subprocess.Popen(["sh", script, command], env=env, start_new_session=True,
                                stdout=subprocess.PIPE, text=True)
        groups.append(proc.pid)
        stdout, _ = proc.communicate(timeout=15)
        assert (proc.returncode == 0) == ok and json.loads(stdout)["ok"] == ok, (command, stdout)

    def running():
        for _ in range(100):
            try:
                pair = [int(f.read_text()) for f in files]
                if all(map(alive, pair)) and os.readlink(f"/proc/{pair[1]}/exe") == str(core):
                    return pair
            except (FileNotFoundError, ProcessLookupError, ValueError):
                pass
            time.sleep(.05)
        raise AssertionError((data / "run.log").read_text())

    core = runtime / "yamabiko"
    try:
        with socket.socket() as listener, socket.socket() as proxy:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            proxy.bind(("127.0.0.1", 0))
            (data / "yamabiko.toml").write_text(
                'password="test"\nserver="127.0.0.1:15300"\n'
                f'socks-listen="127.0.0.1:{proxy.getsockname()[1]}"\n'
                f'control="127.0.0.1:{listener.getsockname()[1]}"\n'
            )
            proxy.close()
            ctl("start", ok=False)
            assert not any(f.exists() for f in files + [data / "circuit_breaker"])

        ctl("start")
        old = running()
        ctl("restart")
        current = running()
        assert not any(map(alive, old)), "restart leaked a process"
        ctl("start")
        assert running() == current, "duplicate start replaced the running pair"

        # A hot upgrade replaced the binary and lost both PID files.
        for f in files:
            f.unlink()
        core.unlink()
        shutil.copy2(binaries / "yamabiko", core)
        assert os.readlink(f"/proc/{current[1]}/exe").endswith(" (deleted)")
        ctl("start")
        upgraded = running()
        assert not any(map(alive, current)), "old supervisor or deleted core survived"
        ctl("stop")
        assert not any(map(alive, upgraded)), "stop leaked a process"

        # Neither a matching name nor an arbitrary marker in argv proves ownership.
        with subprocess.Popen([core, "-config", mod / "other.toml", "__supervise"]) as other:
            try:
                for f in files:
                    f.write_text(f"{other.pid}\n")
                ctl("stop")
                assert other.poll() is None, "stop killed an unrelated process"
            finally:
                other.terminate()
    finally:
        (data / "stop_requested").touch()
        for group in groups:
            try:
                os.killpg(group, signal.SIGKILL)
            except ProcessLookupError:
                pass


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp:
        exercise(Path(temp))
    print("[PASS] Supervisor restart, hot upgrade recovery, and stale PID safety")
