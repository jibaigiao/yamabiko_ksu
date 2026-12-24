#!/usr/bin/env python3
"""Sync upstream AFK-in-RL/yamabiko ARM64 release assets and bump module metadata."""

import argparse
import datetime as dt
import hashlib
import json
import os
import pathlib
import re
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
UPSTREAM_REPO = "AFK-in-RL/yamabiko"
MODULE_PROP = ROOT / "module.prop"
UPDATE_JSON = ROOT / "update.json"
NOTICE_TXT = ROOT / "bin" / "NOTICE.txt"
CHANGELOG_MD = ROOT / "CHANGELOG.md"


def github_get(url: str, accept: str = "application/vnd.github+json") -> bytes:
    headers = {
        "User-Agent": "yamabiko-ksu-auto-update",
        "Accept": accept,
    }
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if token and "api.github.com" in url:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=60) as resp:
        return resp.read()


def read_current_state() -> tuple[str, int, str]:
    prop_text = MODULE_PROP.read_text("utf-8")
    ver_m = re.search(r"^version=(.+)$", prop_text, re.M)
    code_m = re.search(r"^versionCode=(\d+)$", prop_text, re.M)
    cur_ver = ver_m.group(1).strip() if ver_m else "v0.0"
    cur_code = int(code_m.group(1)) if code_m else 0

    cur_upstream = ""
    if NOTICE_TXT.is_file():
        nm = re.search(r"^Version:\s*(\S+)", NOTICE_TXT.read_text("utf-8"), re.M)
        if nm:
            cur_upstream = nm.group(1).strip()
    if not cur_upstream:
        cur_upstream = re.sub(r"-r\d+$", "", cur_ver)
    return cur_ver, cur_code, cur_upstream


def compute_next_version(
    upstream_tag: str,
    cur_ver: str,
    cur_code: int,
    cur_upstream: str,
) -> tuple[str, int]:
    today_base = int(dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d00"))
    next_code = max(today_base + 1, cur_code + 1)

    if upstream_tag != cur_upstream:
        return upstream_tag, next_code

    # Same upstream binary, module rebuild: v310.34 -> v310.34-r2 -> v310.34-r3 ...
    rm = re.fullmatch(re.escape(upstream_tag) + r"-r(\d+)", cur_ver)
    rev = int(rm.group(1)) + 1 if rm else 2
    return f"{upstream_tag}-r{rev}", next_code


def write_github_output(values: dict[str, str]) -> None:
    out_path = os.environ.get("GITHUB_OUTPUT")
    if not out_path:
        return
    with open(out_path, "a", encoding="utf-8") as f:
        for k, v in values.items():
            f.write(f"{k}={v}\n")


def parse_expected_sha256(sums_text: str, asset_name: str) -> str:
    for raw_line in sums_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        digest, fname = parts[0].strip().lower(), parts[1].strip().lstrip("*")
        if fname == asset_name:
            if not re.fullmatch(r"[0-9a-f]{64}", digest):
                raise RuntimeError(f"Malformed SHA256 digest for {asset_name}: {digest}")
            return digest
    raise RuntimeError(f"Asset {asset_name} not found in upstream SHA256SUMS")


def fetch_and_extract_upstream(release: dict, upstream_tag: str) -> tuple[str, str]:
    ver_no_v = upstream_tag.lstrip("v")
    tar_name = f"yamabiko-{ver_no_v}-linux-arm64.tar.gz"
    sums_name = f"SHA256SUMS-{ver_no_v}"

    assets = {a["name"]: a["browser_download_url"] for a in release.get("assets", [])}
    if tar_name not in assets or sums_name not in assets:
        raise RuntimeError(
            f"Missing expected assets in {upstream_tag}: need {tar_name} and {sums_name}; "
            f"got {sorted(assets)}"
        )

    sums_text = github_get(assets[sums_name], accept="application/octet-stream").decode("utf-8")
    expected_tar_sha = parse_expected_sha256(sums_text, tar_name)

    with tempfile.TemporaryDirectory() as tmp:
        tar_path = pathlib.Path(tmp) / tar_name
        tar_bytes = github_get(assets[tar_name], accept="application/octet-stream")
        actual_tar_sha = hashlib.sha256(tar_bytes).hexdigest()
        if actual_tar_sha != expected_tar_sha:
            raise RuntimeError(
                f"Upstream tarball SHA256 mismatch for {tar_name}: "
                f"expected {expected_tar_sha}, got {actual_tar_sha}"
            )
        tar_path.write_bytes(tar_bytes)

        mapping = {
            "yamabiko": ROOT / "bin" / "yamabiko",
            "LICENSE": ROOT / "bin" / "LICENSE.upstream",
            "NOTICE": ROOT / "bin" / "NOTICE.upstream",
            "THIRD-PARTY-LICENSES.txt": ROOT / "bin" / "THIRD-PARTY-LICENSES.txt",
            "yamabiko.example.toml": ROOT / "config" / "yamabiko.example.toml",
        }
        extracted = set()
        with tarfile.open(tar_path, "r:gz") as tf:
            for member in tf.getmembers():
                if not member.isfile():
                    continue
                basename = pathlib.PurePosixPath(member.name).name
                # Only extract files at tarball root or first subdir level
                parts = pathlib.PurePosixPath(member.name).parts
                if len(parts) > 2 or basename not in mapping:
                    continue
                src = tf.extractfile(member)
                if src is None:
                    continue
                dest = mapping[basename]
                dest.parent.mkdir(parents=True, exist_ok=True)
                data = src.read()
                if basename != "yamabiko":
                    data = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
                dest.write_bytes(data)
                if basename == "yamabiko":
                    dest.chmod(0o755)
                extracted.add(basename)

        if "yamabiko" not in extracted:
            raise RuntimeError(f"Binary 'yamabiko' not found inside {tar_name}")

        bin_sha = hashlib.sha256((ROOT / "bin" / "yamabiko").read_bytes()).hexdigest()
        return bin_sha, actual_tar_sha


def update_metadata(
    target_repo: str,
    branch: str,
    next_ver: str,
    next_code: int,
    upstream_tag: str,
    upstream_notes: str,
    bin_sha: str,
    reason: str,
    notes_file: pathlib.Path,
) -> None:
    update_url = f"https://raw.githubusercontent.com/{target_repo}/{branch}/update.json"
    changelog_url = f"https://raw.githubusercontent.com/{target_repo}/{branch}/CHANGELOG.md"
    zip_url = f"https://github.com/{target_repo}/releases/download/{next_ver}/yamabiko_ksu-{next_ver}.zip"

    prop_text = MODULE_PROP.read_text("utf-8")
    prop_text = re.sub(r"^version=.*$", f"version={next_ver}", prop_text, flags=re.M)
    prop_text = re.sub(r"^versionCode=.*$", f"versionCode={next_code}", prop_text, flags=re.M)
    if re.search(r"^updateJson=", prop_text, re.M):
        prop_text = re.sub(r"^updateJson=.*$", f"updateJson={update_url}", prop_text, flags=re.M)
    else:
        prop_text = prop_text.rstrip("\n") + f"\nupdateJson={update_url}\n"
    MODULE_PROP.write_text(prop_text.rstrip("\n") + "\n", "utf-8", newline="\n")

    NOTICE_TXT.write_text(
        f"yamabiko upstream: https://github.com/{UPSTREAM_REPO}\n"
        f"Version: {upstream_tag}\n"
        "The upstream binary is unmodified and verified against the upstream SHA256SUMS.\n"
        "See LICENSE.upstream, NOTICE.upstream, and THIRD-PARTY-LICENSES.txt in this directory.\n",
        "utf-8",
        newline="\n",
    )

    update_payload = {
        "version": next_ver,
        "versionCode": next_code,
        "zipUrl": zip_url,
        "changelog": changelog_url,
    }
    UPDATE_JSON.write_text(
        json.dumps(update_payload, indent=2, ensure_ascii=False) + "\n",
        "utf-8",
        newline="\n",
    )

    today = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
    summary_line = (
        f"- 同步上游 [{UPSTREAM_REPO} {upstream_tag}](https://github.com/{UPSTREAM_REPO}/releases/tag/{upstream_tag})（SHA-256 已校验）。"
        if reason == "upstream"
        else f"- 模块构建更新（基于上游 [{upstream_tag}](https://github.com/{UPSTREAM_REPO}/releases/tag/{upstream_tag})）。"
    )
    entry = f"## {next_ver} ({today})\n\n{summary_line}\n\n"
    existing_cl = CHANGELOG_MD.read_text("utf-8") if CHANGELOG_MD.is_file() else "# Changelog\n\n"
    if existing_cl.startswith("# Changelog"):
        head, _, rest = existing_cl.partition("\n\n")
        if f"## {next_ver} " not in existing_cl:
            CHANGELOG_MD.write_text(f"{head}\n\n{entry}{rest}", "utf-8", newline="\n")
    else:
        CHANGELOG_MD.write_text(f"# Changelog\n\n{entry}{existing_cl}", "utf-8", newline="\n")

    rel_notes = [
        f"### yamabiko_ksu {next_ver}",
        "",
        f"- **上游版本**: [{UPSTREAM_REPO} {upstream_tag}](https://github.com/{UPSTREAM_REPO}/releases/tag/{upstream_tag})",
        f"- **versionCode**: `{next_code}`",
        f"- **触发原因**: {reason}",
        f"- **yamabiko (arm64) SHA-256**: `{bin_sha}`",
        "",
    ]
    trimmed_upstream = (upstream_notes or "").strip()
    if trimmed_upstream:
        rel_notes.extend([
            "#### 上游更新说明",
            "",
            trimmed_upstream[:4000],
            "",
        ])
    notes_file.write_text("\n".join(rel_notes), "utf-8", newline="\n")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="Target GitHub repo (owner/name)")
    parser.add_argument("--branch", default="main", help="Target branch for raw URLs")
    parser.add_argument("--event", default="schedule", help="GitHub event name")
    parser.add_argument("--force", action="store_true", help="Rebuild even if upstream matches")
    parser.add_argument("--notes-file", default="release_notes.md")
    parser.add_argument("--check-only", action="store_true", help="Only query and print versions")
    args = parser.parse_args()

    cur_ver, cur_code, cur_upstream = read_current_state()
    release_raw = github_get(f"https://api.github.com/repos/{UPSTREAM_REPO}/releases/latest")
    release = json.loads(release_raw.decode("utf-8"))
    upstream_tag = release["tag_name"].strip()

    if args.check_only:
        print(
            json.dumps(
                {
                    "current_version": cur_ver,
                    "current_version_code": cur_code,
                    "current_upstream": cur_upstream,
                    "latest_upstream": upstream_tag,
                    "needs_update": upstream_tag != cur_upstream,
                },
                indent=2,
            )
        )
        return 0

    is_upstream_bump = upstream_tag != cur_upstream
    should_build = is_upstream_bump or args.force or args.event == "push"
    if not should_build:
        print(f"Already up to date with upstream {upstream_tag} (module {cur_ver}).")
        write_github_output({"should_release": "false", "upstream_tag": upstream_tag})
        return 0

    reason = "upstream" if is_upstream_bump else args.event
    next_ver, next_code = compute_next_version(upstream_tag, cur_ver, cur_code, cur_upstream)
    print(f"Building {next_ver} (versionCode={next_code}, upstream={upstream_tag}, reason={reason})")

    bin_sha, _ = fetch_and_extract_upstream(release, upstream_tag)
    update_metadata(
        target_repo=args.repo,
        branch=args.branch,
        next_ver=next_ver,
        next_code=next_code,
        upstream_tag=upstream_tag,
        upstream_notes=release.get("body") or "",
        bin_sha=bin_sha,
        reason=reason,
        notes_file=pathlib.Path(args.notes_file),
    )

    write_github_output(
        {
            "should_release": "true",
            "version": next_ver,
            "version_code": str(next_code),
            "upstream_tag": upstream_tag,
            "zip_path": f"dist/yamabiko_ksu-{next_ver}.zip",
        }
    )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except urllib.error.HTTPError as exc:
        print(f"HTTP error fetching upstream release: {exc.code} {exc.reason}", file=sys.stderr)
        sys.exit(1)
