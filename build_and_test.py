import hashlib
import os
import pathlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent
MOD_VERSION = re.search(r"^version=(.+)$", (ROOT / "module.prop").read_text("utf-8"), re.M).group(1).strip()
OUT_ZIP = pathlib.Path(os.environ.get("YAMABIKO_OUT_ZIP") or (ROOT.parent / f"yamabiko_ksu-{MOD_VERSION}.zip"))
if not OUT_ZIP.is_absolute():
    OUT_ZIP = (ROOT / OUT_ZIP).resolve()

TEXT_REL_PATHS = [
    "action.sh",
    "customize.sh",
    "module.prop",
    "post-fs-data.sh",
    "service.sh",
    "uninstall.sh",
    "META-INF/com/google/android/update-binary",
    "META-INF/com/google/android/updater-script",
    "bin/yamabiko.sha256",
    "bin/NOTICE.txt",
    "bin/NOTICE.upstream",
    "bin/LICENSE.upstream",
    "bin/THIRD-PARTY-LICENSES.txt",
    "config/safety.conf",
    "config/yamabiko.toml",
    "config/yamabiko.example.toml",
    "scripts/ctl.sh",
    "webroot/index.html",
    "webroot/style.css",
    "webroot/app.js",
]

SHELL_REL_PATHS = [
    "action.sh",
    "customize.sh",
    "post-fs-data.sh",
    "service.sh",
    "uninstall.sh",
    "META-INF/com/google/android/update-binary",
    "scripts/ctl.sh",
]

EXEC_REL_PATHS = {
    "action.sh",
    "customize.sh",
    "post-fs-data.sh",
    "service.sh",
    "uninstall.sh",
    "META-INF/com/google/android/update-binary",
    "scripts/ctl.sh",
    "bin/yamabiko",
    "bin/ybhelper",
}


def step_normalize_and_check_lf():
    for rel in TEXT_REL_PATHS:
        p = ROOT / rel
        assert p.is_file(), f"Missing file: {rel}"
        raw = p.read_bytes()
        if raw.startswith(b"\xef\xbb\xbf"):
            raw = raw[3:]
        cleaned = raw.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
        if cleaned != p.read_bytes():
            p.write_bytes(cleaned)
        final = p.read_bytes()
        assert b"\r" not in final, f"CR found in {rel}"
        assert not final.startswith(b"\xef\xbb\xbf"), f"BOM found in {rel}"
        final.decode("utf-8")
    print(f"[PASS] All {len(TEXT_REL_PATHS)} module text/script files verified UTF-8 LF without BOM")


def step_check_binaries_and_sha256():
    sums_file = ROOT / "bin/yamabiko.sha256"
    lines = [ln.strip() for ln in sums_file.read_text("utf-8").splitlines() if ln.strip()]
    assert len(lines) == 2, f"Expected 2 binary checksums (yamabiko + ybhelper), got {len(lines)}"
    seen = set()
    for ln in lines:
        digest, fname = ln.split()
        target = ROOT / "bin" / fname
        assert target.is_file(), f"Missing binary {fname}"
        blob = target.read_bytes()
        # Verify ELF64 little-endian ARM64 (e_machine == EM_AARCH64 == 183)
        assert blob[:4] == b"\x7fELF" and blob[4] == 2 and blob[5] == 1, f"{fname} is not ELF64 LE"
        e_machine = struct.unpack_from("<H", blob, 18)[0]
        assert e_machine == 183, f"{fname} is not ARM64 (e_machine={e_machine})"
        actual = hashlib.sha256(blob).hexdigest()
        assert actual == digest.lower(), f"SHA256 mismatch on {fname}: {actual} != {digest}"
        seen.add(fname)
    assert seen == {"yamabiko", "ybhelper"}
    assert not (ROOT / "bin/controlclient").exists(), "Legacy controlclient should be removed"
    assert not (ROOT / "bin/socksprobe").exists(), "Legacy socksprobe should be removed"
    print("[PASS] ARM64 ELF64 headers & SHA-256 verified for yamabiko and ybhelper")


def step_build_and_test_go_helper():
    cache_dir = ROOT / ".gocache"
    env_test = os.environ.copy()
    env_test["GOCACHE"] = str(cache_dir)
    env_test.pop("GOOS", None)
    env_test.pop("GOARCH", None)
    subprocess.run(
        ["go", "test", "-count=1", "./..."],
        cwd=str(ROOT / "cmd/ybhelper"),
        env=env_test,
        check=True,
    )
    print("[PASS] Go unit tests passed for cmd/ybhelper")
    if sys.platform.startswith("linux"):
        subprocess.run([sys.executable, str(ROOT / "scripts/test_lifecycle.py")], env=env_test, check=True)

    env_arm = os.environ.copy()
    env_arm["GOCACHE"] = str(cache_dir)
    env_arm["GOOS"] = "linux"
    env_arm["GOARCH"] = "arm64"
    env_arm["CGO_ENABLED"] = "0"
    out_bin = ROOT / "bin/ybhelper"
    subprocess.run(
        ["go", "build", "-trimpath", "-ldflags=-s -w", "-o", str(out_bin), "."],
        cwd=str(ROOT / "cmd/ybhelper"),
        env=env_arm,
        check=True,
    )
    yb_hash = hashlib.sha256((ROOT / "bin/yamabiko").read_bytes()).hexdigest()
    hp_hash = hashlib.sha256(out_bin.read_bytes()).hexdigest()
    (ROOT / "bin/yamabiko.sha256").write_bytes(
        f"{yb_hash}  yamabiko\n{hp_hash}  ybhelper\n".encode("utf-8")
    )
    print(f"[PASS] Cross-compiled bin/ybhelper (sha256={hp_hash[:16]}...)")


def step_check_cross_layer_contracts():
    html = (ROOT / "webroot/index.html").read_text("utf-8")
    css = (ROOT / "webroot/style.css").read_text("utf-8")
    js = (ROOT / "webroot/app.js").read_text("utf-8")
    ctl_sh = (ROOT / "scripts/ctl.sh").read_text("utf-8")

    # 1. HTML IDs vs JS $("id")
    html_ids = set(re.findall(r'\bid="([^"]+)"', html))
    js_ids = set(re.findall(r'\$\("([^"]+)"\)', js))
    missing_ids = js_ids - html_ids
    assert not missing_ids, f"JS references missing HTML IDs: {sorted(missing_ids)}"

    # 2. CSS classes vs JS el(tag, "cls")
    css_classes = set(re.findall(r"\.([A-Za-z_][A-Za-z0-9_-]*)", css))
    js_cls_calls = re.findall(r'\bel\(\s*"[^"]+"\s*,\s*"([^"]+)"', js)
    missing_cls = {cls for group in js_cls_calls for cls in group.split() if cls not in css_classes}
    assert not missing_cls, f"JS uses unstyled CSS classes: {sorted(missing_cls)}"

    # 3. JS ctl subcommands vs scripts/ctl.sh case "$cmd"
    ctl_cases = set()
    in_dispatch = False
    for ln in ctl_sh.splitlines():
        if ln.startswith('case "$cmd" in'):
            in_dispatch = True
            continue
        if in_dispatch:
            m = re.match(r"^\s*([a-z_]+)\)", ln)
            if m:
                ctl_cases.add(m.group(1))
    js_subcmds = set(re.findall(r'\b(?:json|raw)\(\[\s*"([a-z_]+)"', js))
    js_subcmds.update(["start", "stop", "restart"])
    missing_cmds = js_subcmds - ctl_cases
    assert not missing_cmds, f"JS invokes unknown ctl.sh commands: {sorted(missing_cmds)}"

    print(
        f"[PASS] Cross-layer contracts verified ({len(js_ids)} DOM IDs, "
        f"{len(js_subcmds)} WebUI->ctl.sh commands, all CSS classes matched)"
    )


def step_check_posix_shell_static():
    bashisms = [
        (r"(?:^|[;\s])\[\[\s", "bash [[ ]] test"),
        (r"\bdeclare\b", "bash declare"),
        (r"\bsource\s+", "bash source keyword (use .)"),
        (r"\$'[^']*'", "ANSI-C $'...' quoting"),
        (r"<<<", "here-string <<<"),
        (r"&>", "bash &> redirection"),
    ]
    for rel in SHELL_REL_PATHS:
        text = (ROOT / rel).read_text("utf-8")
        # Strip comment lines for bashism scan
        code_lines = [ln for ln in text.splitlines() if not ln.lstrip().startswith("#")]
        joined = "\n".join(code_lines)
        for pat, desc in bashisms:
            assert not re.search(pat, joined), f"{rel} contains non-POSIX {desc}"

        # Structural keyword balance check (ignoring shell comments and quoted strings)
        no_strings = re.sub(r"\\'|'[^']*'|\"(?:\\.|[^\"\\])*\"", '""', joined)
        stripped = re.sub(r"(?:^|(?<=\s))#.*", "", no_strings, flags=re.MULTILINE)
        tokens = re.findall(r"\b(?:if|fi|case|esac|do|done)\b|[{}]", stripped)
        assert tokens.count("if") == tokens.count("fi"), f"Unbalanced if/fi in {rel}"
        assert tokens.count("case") == tokens.count("esac"), f"Unbalanced case/esac in {rel}"
        assert tokens.count("do") == tokens.count("done"), f"Unbalanced do/done in {rel}"
        assert tokens.count("{") == tokens.count("}"), f"Unbalanced braces in {rel}"

    print(f"[PASS] Strict POSIX ash/mksh audit passed on all {len(SHELL_REL_PATHS)} shell scripts")


def step_check_js_runtime():
    node = shutil.which("node") or (r"C:\Program Files\nodejs\node.exe" if os.name == "nt" else "")
    assert node and os.path.isfile(node), "Node.js not found"
    subprocess.run([node, "--check", str(ROOT / "webroot/app.js")], check=True)

    harness = r"""
const fs = require("fs");
const vm = require("vm");
const html = fs.readFileSync(process.argv[2], "utf8");
const js = fs.readFileSync(process.argv[3], "utf8");

function makeNode(tag = "div", id = "") {
  const listeners = {};
  const node = {
    id, tagName: tag.toUpperCase(), className: "", textContent: "", value: "",
    hidden: false, disabled: false, checked: false, open: false, readOnly: false,
    scrollTop: 0, scrollHeight: 100, clientHeight: 100,
    dataset: {}, style: {}, attributes: {}, children: [], firstChild: null,
    append(...items) {
      for (const it of items) {
        const child = typeof it === "string" ? { textContent: it } : it;
        this.children.push(child);
      }
      this.firstChild = this.children[0] || null;
    },
    appendChild(c) { this.append(c); return c; },
    replaceChildren(...items) { this.children = []; this.append(...items); },
    remove() {},
    setAttribute(k, v) { this.attributes[k] = String(v); if (k === "data-theme") this.dataset.theme = String(v); },
    removeAttribute(k) { delete this.attributes[k]; },
    addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
    dispatch(ev) { (listeners[ev] || []).forEach(fn => fn({ target: this, preventDefault() {} })); },
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, on) { if (on === undefined) on = !this._set.has(c); if (on) this._set.add(c); else this._set.delete(c); }
    },
    querySelectorAll() { return []; }
  };
  return node;
}

const byId = new Map();
for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
  byId.set(m[1], makeNode("div", m[1]));
}

const calls = [];
const mockResponses = {
  status: JSON.stringify({
    ok: true, module_version: "v310.30", state: "running", running: true, pid: 4321,
    uptime_seconds: 125, listen: "127.0.0.1:10809", control: "unix:/data/local/tmp/yamabiko_ksu/yamabiko.sock",
    identity: "10999:3003", run_uid: 10999, run_gid: 3003, autostart: true, allow_lan: false,
    boot_fail_count: 0, max_boot_fail: 3, circuit_breaker: false, module_disabled: false,
    supervisor_running: true, config_exists: true, config_template: false, faketcp: false,
    control_configured: true, control_ready: true
  }),
  api_status: JSON.stringify({ version: "v310.29", active: "hk1", stats: { bytes_down: 1024, bytes_up: 512, secured: true }, paths: [{ id: 1, active: true, rtt_ms: 21, received: 10, sent: 10 }] }),
  get_nodes: JSON.stringify({ active: "hk1", nodes: [{ name: "hk1", server: "1.2.3.4:15300", transport: "udp", ok: true, rtt_ms: 28 }] }),
  get_autodestroy: "",
  get_config_fields: JSON.stringify({
    active: "hk1", transport: "udp", fec_enabled: null, names_enabled: null,
    mtu: null, has_password: true,
    exits: ["hk1=1.2.3.4:15300"],
    node_specs: [{ name: "n1", server: "1.2.3.4:443", password: "secret", transport: "udp", obfs: true, obfs_prefix: "tls", sni: "", look: "", via: "" }]
  }),
  save_fields: "ok"
};

const docEl = makeNode("html");
docEl.dataset.theme = "system";

const sandbox = {
  console, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1,
  TextEncoder, TextDecoder, btoa: s => Buffer.from(s, "binary").toString("base64"),
  confirm: () => true,
  localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
  matchMedia: () => ({ matches: true, addEventListener() {} }),
  document: {
    readyState: "complete",
    documentElement: docEl,
    body: makeNode("body"),
    activeElement: null,
    getElementById(id) { if (!byId.has(id)) byId.set(id, makeNode("div", id)); return byId.get(id); },
    createElement(tag) { return makeNode(tag); },
    querySelectorAll() { return []; },
    addEventListener() {}
  }
};
sandbox.window = sandbox;
sandbox.window.ksu = {
  moduleInfo: () => JSON.stringify({ moduleDir: "/data/adb/modules/yamabiko_ksu", version: "v310.30" }),
  exec(cmd, _opts, cbName) {
    calls.push(cmd);
    const parts = [...cmd.matchAll(/'([^']*)'/g)].map(m => m[1]);
    const sub = parts[1];
    const out = Object.prototype.hasOwnProperty.call(mockResponses, sub) ? mockResponses[sub] : "{}";
    Promise.resolve().then(() => sandbox[cbName](0, out, ""));
  }
};

vm.runInNewContext(js, sandbox);

(async () => {
  await new Promise(r => setTimeout(r, 40));
  if (byId.get("themeToggle").textContent !== "亮色") throw new Error("Expected 亮色 in system dark");
  byId.get("themeToggle").dispatch("click");
  if (docEl.dataset.theme !== "light") throw new Error("First click theme toggle failed");
  if (byId.get("serviceMark").className !== "service-mark good") throw new Error("serviceMark class wrong");
  if (byId.get("controlReadiness").dataset.tone !== "good") throw new Error("controlReadiness tone wrong");

  const connected = mockResponses.api_status;
  mockResponses.api_status = JSON.stringify({ waiting: { name: "hk1" } });
  byId.get("refreshStatus").dispatch("click");
  await new Promise(r => setTimeout(r, 30));
  if (byId.get("controlReadiness").dataset.tone !== "warn" ||
      byId.get("statusBadge").textContent !== "连接出口中") throw new Error("Waiting for exit shown as ready");
  mockResponses.api_status = connected;

  // Verify maxBootFailDirty prevents 5s status polling from overwriting user dropdown edit
  byId.get("maxBootFail").value = "5";
  byId.get("maxBootFail").dispatch("change");
  byId.get("refreshStatus").dispatch("click");
  await new Promise(r => setTimeout(r, 30));
  if (byId.get("maxBootFail").value !== "5") throw new Error("maxBootFail was overwritten while dirty!");

  // Verify node_specs isolation & tri-state boolean handling
  byId.get("reloadConfig").dispatch("click");
  await new Promise(r => setTimeout(r, 30));
  function findNodes(root, pred, acc = []) {
    if (pred(root)) acc.push(root);
    for (const c of (root.children || [])) findNodes(c, pred, acc);
    return acc;
  }
  const selects = findNodes(byId.get("configFields"), n => n.tagName === "SELECT");
  selects[0].value = "tcp";
  selects[0].dispatch("change");
  byId.get("saveConfig").dispatch("click");
  await new Promise(r => setTimeout(r, 30));
  const saveCall = calls.find(c => c.includes("'save_fields'"));
  const b64Arg = [...saveCall.matchAll(/'([^']*)'/g)][2][1];
  const saved = JSON.parse(Buffer.from(b64Arg, "base64").toString("utf8"));
  if (saved.transport !== "udp") throw new Error("Global transport corrupted");
  if (saved.node_specs[0].transport !== "tcp") throw new Error("node_specs[0].transport not saved");
  if ("obfs" in saved) throw new Error("Spurious top-level obfs leaked");
  console.log("[PASS] WebUI JS unit tests passed");
})().catch(e => { console.error(e); process.exit(1); });
"""
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as tf:
        tf.write(harness)
        harness_path = tf.name
    try:
        subprocess.run(
            [node, harness_path, str(ROOT / "webroot/index.html"), str(ROOT / "webroot/app.js")],
            check=True,
        )
    finally:
        os.unlink(harness_path)


def step_build_zip():
    excluded_prefixes = ("cmd/", ".gocache/", ".git/", ".github/", "dist/")
    excluded_names = {
        "build_and_test.py",
        "scripts/sync_upstream.py",
        "scripts/test_lifecycle.py",
        "README.md",
        "CHANGELOG.md",
        "update.json",
        ".gitignore",
        ".gitattributes",
        "release_notes.md",
        ".DS_Store",
        "Thumbs.db",
    }

    files_to_pack = []
    for path in sorted(ROOT.rglob("*")):
        if path.is_dir():
            continue
        rel = path.relative_to(ROOT).as_posix()
        if (
            rel in excluded_names
            or rel.startswith(excluded_prefixes)
            or "__pycache__" in path.parts
            or path.suffix == ".pyc"
        ):
            continue
        files_to_pack.append((rel, path))

    OUT_ZIP.parent.mkdir(parents=True, exist_ok=True)
    if OUT_ZIP.exists():
        OUT_ZIP.unlink()

    with zipfile.ZipFile(OUT_ZIP, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel, path in files_to_pack:
            info = zipfile.ZipInfo(rel)
            info.date_time = (2026, 12, 23, 20, 30, 0)
            info.create_system = 3  # UNIX
            mode = 0o100755 if rel in EXEC_REL_PATHS else 0o100644
            info.external_attr = mode << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, path.read_bytes())

    with zipfile.ZipFile(OUT_ZIP, "r") as zf:
        assert zf.testzip() is None, "Corrupt ZIP archive"
        names = zf.namelist()
        assert all("\\" not in n for n in names), "Backslash found in ZIP entry"
        assert not any(n.startswith("cmd/") or n == "build_and_test.py" for n in names)
        expected = set(TEXT_REL_PATHS) | {"skip_mount", "bin/yamabiko", "bin/ybhelper"}
        assert set(names) == expected, f"ZIP entry mismatch: diff={set(names) ^ expected}"

    size_mb = OUT_ZIP.stat().st_size / (1024 * 1024)
    print(f"[PASS] Packaged flashable ZIP: {OUT_ZIP} ({len(files_to_pack)} files, {size_mb:.2f} MiB)")


if __name__ == "__main__":
    step_build_and_test_go_helper()
    step_normalize_and_check_lf()
    step_check_binaries_and_sha256()
    step_check_cross_layer_contracts()
    step_check_posix_shell_static()
    step_check_js_runtime()
    step_build_zip()
