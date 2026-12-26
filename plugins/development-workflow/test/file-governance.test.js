#!/usr/bin/env node
'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pluginRoot = path.resolve(__dirname, '..');
const skillDir = path.join(pluginRoot, 'skills', 'dw-file-governance');
const scriptPath = path.join(skillDir, 'scripts', 'workspace_governance.py');

function resolvePythonExecutable() {
  const probeCode = `import sys
if sys.version_info < (3, 9):
    sys.exit(1)
try:
    import yaml
except ImportError:
    yaml = None
print("yaml" if yaml is not None else "stdlib", sys.executable)`;
  let fallback = null;
  const candidates = [process.env.DW_TEST_PYTHON_PATH, 'python', 'python3', 'py'].filter(Boolean);
  for (const candidate of candidates) {
    const res = childProcess.spawnSync(candidate, ['-B', '-c', probeCode], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      timeout: 10000,
      windowsHide: true,
    });
    if (res.error || res.status !== 0) continue;
    const match = /^(yaml|stdlib) (.+)$/.exec(res.stdout.trim());
    if (!match) continue;
    if (match[1] === 'yaml') return match[2];
    fallback ??= match[2];
  }
  return fallback;
}

const PYTHON_TEST_SUITE = String.raw`from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from typing import Any

PLUGIN_ROOT = Path(os.environ["DW_PLUGIN_ROOT"]).resolve()
SKILL_DIR = PLUGIN_ROOT / "skills" / "dw-file-governance"
SCRIPT_PATH = SKILL_DIR / "scripts" / "workspace_governance.py"
SKILL_MD_PATH = SKILL_DIR / "SKILL.md"


def run_cli(*args: str, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
    cmd = [sys.executable, "-B", str(SCRIPT_PATH), *args]
    return subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else str(PLUGIN_ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
        check=False,
    )


def parse_json_stdout(proc: subprocess.CompletedProcess[str]) -> dict[str, Any]:
    assert proc.stdout.strip(), f"Expected JSON stdout; stderr={proc.stderr!r}, rc={proc.returncode}"
    return json.loads(proc.stdout)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def init_git_repo(repo: Path, gitignore_lines: list[str] | None = None) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q"], cwd=str(repo), check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=str(repo), check=True)
    subprocess.run(["git", "config", "user.name", "Test User"], cwd=str(repo), check=True)
    if gitignore_lines is not None:
        (repo / ".gitignore").write_text("\n".join(gitignore_lines) + "\n", encoding="utf-8")
        subprocess.run(["git", "add", ".gitignore"], cwd=str(repo), check=True)


def make_dir_link(target: Path, link_path: Path) -> None:
    if os.name == "nt":
        proc = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link_path), str(target)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        assert proc.returncode == 0, proc.stderr
    else:
        os.symlink(target, link_path)


def safe_cleanup_tree(target: Path) -> None:
    if not target.exists() and not target.is_symlink():
        return
    if os.name == "nt":
        # Remove junctions safely without deleting external targets before rmtree.
        for root_dir, dirnames, _ in os.walk(target, topdown=True):
            kept: list[str] = []
            for d in dirnames:
                dp = Path(root_dir) / d
                is_junc = getattr(os.path, "isjunction", None)
                if dp.is_symlink() or (is_junc is not None and is_junc(dp)):
                    os.rmdir(dp)
                else:
                    kept.append(d)
            dirnames[:] = kept
    shutil.rmtree(target, ignore_errors=True)


class FileGovernanceTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp_root = Path(tempfile.mkdtemp(prefix="dw-fg-case-"))

    def tearDown(self) -> None:
        safe_cleanup_tree(self._tmp_root)

    def _setup_dehydrate_fixture(self) -> dict[str, Path]:
        repo = self._tmp_root / "dehyd_repo"
        init_git_repo(repo, [".tmp/", "artifacts/"])
        slot = repo / "artifacts" / "runs" / "slot_01"
        slot.mkdir(parents=True)
        target = slot / "heavy_mesh.bin"
        target.write_bytes(b"HEAVY_PAYLOAD_" * 1000)
        preserved = slot / "metrics.csv"
        preserved.write_text("k,v\nalpha,0.99\n", encoding="utf-8")
        params = slot / "params.json"
        params.write_text(json.dumps({"mesh": 4, "seed": 42}), encoding="utf-8")
        proof = repo / "artifacts" / "proofs" / "recompute_proof.json"
        proof.parent.mkdir(parents=True)
        proof.write_text(json.dumps({"status": "VERIFIED", "max_rel_err": 1e-8}), encoding="utf-8")
        receipt_dir = repo / "artifacts" / "receipts" / "batch_01"
        return {
            "repo": repo,
            "slot": slot,
            "target": target,
            "preserved": preserved,
            "params": params,
            "proof": proof,
            "receipt_dir": receipt_dir,
        }

    # 1-4: check-path
    def test_01_check_path_persistent_escape_and_external_allowlist(self) -> None:
        repo = self._tmp_root / "demo_repo"
        init_git_repo(repo, [".tmp/"])
        (repo / "src").mkdir(parents=True, exist_ok=True)

        ok = run_cli("check-path", "--repo-root", str(repo), "--target", "src/model.py", "--intent", "persistent", "--json")
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertTrue(parse_json_stdout(ok)["ok"])

        esc = run_cli("check-path", "--repo-root", str(repo), "--target", str(self._tmp_root / "outside.txt"), "--intent", "persistent", "--json")
        self.assertNotEqual(esc.returncode, 0)
        self.assertFalse(parse_json_stdout(esc)["ok"])

        ext_dir = self._tmp_root / "external_store"
        ext_dir.mkdir()
        deny_ext = run_cli("check-path", "--repo-root", str(repo), "--target", str(ext_dir / "dataset.parquet"), "--intent", "external", "--json")
        self.assertNotEqual(deny_ext.returncode, 0)

        ok_ext = run_cli(
            "check-path",
            "--repo-root", str(repo),
            "--target", str(ext_dir / "dataset.parquet"),
            "--intent", "external",
            "--allow-external-prefix", str(ext_dir),
            "--json",
        )
        self.assertEqual(ok_ext.returncode, 0, ok_ext.stdout)
        self.assertTrue(parse_json_stdout(ok_ext)["ok"])

    def test_02_check_path_reserved_device_names_control_chars_and_root_clutter(self) -> None:
        repo = self._tmp_root / "clutter_repo"
        init_git_repo(repo, [".tmp/"])

        for bad_name in ("nul", "NUL.txt", "src/CON.json", "src/com1", "docs/LPT9.md", "prn", "aux.log"):
            res = run_cli("check-path", "--repo-root", str(repo), "--target", bad_name, "--intent", "persistent", "--json")
            self.assertNotEqual(res.returncode, 0, bad_name)
            codes = {v["code"] for v in parse_json_stdout(res)["violations"]}
            self.assertIn("RESERVED_DEVICE_NAME", codes)

        ctrl = run_cli("check-path", "--repo-root", str(repo), "--target", "src/bad\x07name.py", "--intent", "persistent", "--json")
        self.assertNotEqual(ctrl.returncode, 0)
        self.assertIn("CONTROL_CHAR", {v["code"] for v in parse_json_stdout(ctrl)["violations"]})

        for clutter in ("scratch.tmp", "old.bak", "run.log", "stdout.out", ".tmp_work", "_scratch_dir", "tmp_eval.py", "model.mph", "weights.pt", "epoch1.ckpt", "cache.npz"):
            res = run_cli("check-path", "--repo-root", str(repo), "--target", clutter, "--intent", "persistent", "--json")
            self.assertNotEqual(res.returncode, 0, clutter)
            self.assertIn("ROOT_CLUTTER", {v["code"] for v in parse_json_stdout(res)["violations"]})

    def test_03_check_path_temp_rules_and_adhoc_rejections(self) -> None:
        repo_ignored = self._tmp_root / "repo_ignored"
        init_git_repo(repo_ignored, [".tmp/"])
        repo_unignored = self._tmp_root / "repo_unignored"
        init_git_repo(repo_unignored, [])

        os_scoped = Path(tempfile.gettempdir()) / "dw-test-scoped-run1" / "work.bin"
        res_os_ok = run_cli("check-path", "--repo-root", str(repo_ignored), "--target", str(os_scoped), "--intent", "temp", "--json")
        self.assertEqual(res_os_ok.returncode, 0, res_os_ok.stdout)

        os_bare = Path(tempfile.gettempdir()) / "bare.tmp"
        res_os_bare = run_cli("check-path", "--repo-root", str(repo_ignored), "--target", str(os_bare), "--intent", "temp", "--json")
        self.assertNotEqual(res_os_bare.returncode, 0)

        res_repo_ok = run_cli("check-path", "--repo-root", str(repo_ignored), "--target", ".tmp/run-001/data.bin", "--intent", "temp", "--json")
        self.assertEqual(res_repo_ok.returncode, 0, res_repo_ok.stdout)

        res_repo_bad = run_cli("check-path", "--repo-root", str(repo_unignored), "--target", ".tmp/run-001/data.bin", "--intent", "temp", "--json")
        self.assertNotEqual(res_repo_bad.returncode, 0)

        adhoc_paths = [
            r"C:\Temp\foo.bin",
            r"D:\tmp\bar.bin",
            "/tmp_work/baz.bin",
            str(repo_ignored.parent / "tmp_sibling" / "x.bin"),
            str(Path.home() / "Desktop" / "scratch.txt"),
        ]
        for adhoc in adhoc_paths:
            res = run_cli("check-path", "--repo-root", str(repo_ignored), "--target", adhoc, "--intent", "temp", "--json")
            self.assertNotEqual(res.returncode, 0, adhoc)

    def test_04_check_path_rejects_escaping_reparse_point(self) -> None:
        repo = self._tmp_root / "repo_reparse"
        init_git_repo(repo, [".tmp/"])
        outside = self._tmp_root / "outside_secret"
        outside.mkdir()
        (outside / "secret.txt").write_text("do not escape", encoding="utf-8")

        link_path = repo / "escaped_dir"
        make_dir_link(outside, link_path)

        res = run_cli("check-path", "--repo-root", str(repo), "--target", "escaped_dir/secret.txt", "--intent", "persistent", "--json")
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("REPARSE_OR_SYMLINK_ESCAPE", {v["code"] for v in parse_json_stdout(res)["violations"]})

    # 5-6: alloc-temp
    def test_05_alloc_temp_repo_tier_fail_closed_without_gitignore(self) -> None:
        repo = self._tmp_root / "unignored_repo"
        init_git_repo(repo, [])

        res = run_cli("alloc-temp", "--repo-root", str(repo), "--tier", "repo", "--task", "unit-test", "--owner", "unittest", "--json")
        self.assertEqual(res.returncode, 2)
        payload = parse_json_stdout(res)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["code"], "REPO_TMP_NOT_GITIGNORED")
        self.assertFalse((repo / ".tmp").exists())

    def test_06_alloc_temp_repo_and_os_tier_leases(self) -> None:
        repo = self._tmp_root / "ignored_repo"
        init_git_repo(repo, [".tmp/"])

        res_repo = run_cli(
            "alloc-temp", "--repo-root", str(repo), "--tier", "repo",
            "--task", "build-cache", "--owner", "worker-a",
            "--pid", str(os.getpid()), "--ttl-sec", "3600", "--project", "projalpha", "--json",
        )
        self.assertEqual(res_repo.returncode, 0, res_repo.stderr)
        data = parse_json_stdout(res_repo)
        self.assertTrue(data["ok"])
        lease_dir = Path(data["canonical_path"])
        self.assertTrue(lease_dir.is_dir())
        self.assertEqual(lease_dir.parent, (repo / ".tmp").resolve())
        lease_file = lease_dir / ".dw-temp-lease.json"
        lease = json.loads(lease_file.read_text(encoding="utf-8"))
        self.assertEqual(lease["schema"], "dw-temp-lease-v1")
        self.assertEqual(lease["schema_version"], 1)
        self.assertEqual(lease["pid"], os.getpid())
        self.assertEqual(lease["owner"], "worker-a")
        self.assertEqual(lease["tier"], "repo")
        self.assertRegex(lease["lease_sha256"], r"^[0-9a-f]{64}$")

        res_os = run_cli(
            "alloc-temp", "--repo-root", str(repo), "--tier", "os",
            "--task", "os-scratch", "--owner", "worker-b",
            "--pid", str(os.getpid()), "--project", "dwgovtestos", "--json",
        )
        self.assertEqual(res_os.returncode, 0, res_os.stderr)
        os_dir = Path(parse_json_stdout(res_os)["canonical_path"])
        try:
            self.assertTrue(os_dir.is_dir())
            self.assertTrue((os_dir / ".dw-temp-lease.json").is_file())
        finally:
            safe_cleanup_tree(os_dir)

    # 7-9: reclaim-temp
    def test_07_reclaim_temp_live_pid_hold_active_vs_dead_pid_reclaim(self) -> None:
        repo = self._tmp_root / "reclaim_repo"
        init_git_repo(repo, [".tmp/"])

        res_live = run_cli(
            "alloc-temp", "--repo-root", str(repo), "--tier", "repo",
            "--task", "live-job", "--owner", "live-worker",
            "--pid", str(os.getpid()), "--ttl-sec", "0", "--json",
        )
        self.assertEqual(res_live.returncode, 0)
        live_dir = Path(parse_json_stdout(res_live)["canonical_path"])
        (live_dir / "active.bin").write_bytes(b"live")

        dead_proc = subprocess.Popen([sys.executable, "-c", "pass"])
        dead_pid = dead_proc.pid
        dead_proc.wait(timeout=10)

        res_dead = run_cli(
            "alloc-temp", "--repo-root", str(repo), "--tier", "repo",
            "--task", "dead-job", "--owner", "dead-worker",
            "--pid", str(dead_pid), "--ttl-sec", "14400", "--json",
        )
        self.assertEqual(res_dead.returncode, 0)
        dead_dir = Path(parse_json_stdout(res_dead)["canonical_path"])
        (dead_dir / "stale.bin").write_bytes(b"dead")

        fresh_unleased = repo / ".tmp" / "unleased-fresh"
        fresh_unleased.mkdir(parents=True)
        (fresh_unleased / "a.txt").write_text("fresh", encoding="utf-8")

        old_unleased = repo / ".tmp" / "unleased-old"
        old_unleased.mkdir(parents=True)
        (old_unleased / "b.txt").write_text("old", encoding="utf-8")
        old_mtime = time.time() - 3600
        os.utime(old_unleased, (old_mtime, old_mtime))

        dry = run_cli("reclaim-temp", "--repo-root", str(repo), "--grace-sec", "600", "--json")
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertTrue(parse_json_stdout(dry)["dry_run"])
        self.assertTrue(live_dir.exists() and dead_dir.exists() and fresh_unleased.exists() and old_unleased.exists())

        receipt_path = self._tmp_root / "reclaim-receipt.json"
        exe = run_cli("reclaim-temp", "--repo-root", str(repo), "--grace-sec", "600", "--execute", "--receipt-out", str(receipt_path), "--json")
        self.assertEqual(exe.returncode, 0, exe.stderr)
        exe_data = parse_json_stdout(exe)
        self.assertFalse(exe_data["dry_run"])
        self.assertTrue(live_dir.exists() and (live_dir / "active.bin").is_file())
        self.assertTrue(fresh_unleased.exists())
        self.assertFalse(dead_dir.exists())
        self.assertFalse(old_unleased.exists())
        self.assertTrue(receipt_path.is_file())

        by_path = {Path(item["path"]).resolve(): item["decision"] for item in exe_data["entries"]}
        self.assertEqual(by_path[live_dir.resolve()], "HOLD_ACTIVE")
        self.assertIn(by_path[dead_dir.resolve()], ("RECLAIM_DEAD_PID", "RECLAIM_PID_REUSED"))
        self.assertEqual(by_path[fresh_unleased.resolve()], "HOLD_GRACE_PERIOD")
        self.assertEqual(by_path[old_unleased.resolve()], "RECLAIM_UNLEASED_EXPIRED")

    def test_08_reclaim_temp_pid_start_token_reuse_guard(self) -> None:
        repo = self._tmp_root / "pid_reuse_repo"
        init_git_repo(repo, [".tmp/"])

        alloc = run_cli(
            "alloc-temp", "--repo-root", str(repo), "--tier", "repo",
            "--task", "reused-pid", "--owner", "old-worker",
            "--pid", str(os.getpid()), "--json",
        )
        self.assertEqual(alloc.returncode, 0)
        reused_dir = Path(parse_json_stdout(alloc)["canonical_path"])
        lease_file = reused_dir / ".dw-temp-lease.json"
        lease = json.loads(lease_file.read_text(encoding="utf-8"))
        lease["process_start_token"] = "win-ft:1" if lease["process_start_token"].startswith("win-ft:") else "linux-st:1"
        lease_no_hash = {k: v for k, v in lease.items() if k != "lease_sha256"}
        canonical = json.dumps(lease_no_hash, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        lease["lease_sha256"] = sha256_bytes(canonical)
        lease_file.write_text(json.dumps(lease, indent=2) + "\n", encoding="utf-8")

        exe = run_cli("reclaim-temp", "--repo-root", str(repo), "--execute", "--json")
        self.assertEqual(exe.returncode, 0, exe.stderr)
        exe_data = parse_json_stdout(exe)
        self.assertFalse(reused_dir.exists())
        self.assertEqual(exe_data["entries"][0]["decision"], "RECLAIM_PID_REUSED")

    def test_09_reclaim_temp_junction_non_traversal_preserves_target(self) -> None:
        repo = self._tmp_root / "junction_repo"
        init_git_repo(repo, [".tmp/"])

        precious_dir = self._tmp_root / "precious_external_data"
        precious_dir.mkdir()
        precious_file = precious_dir / "gold.txt"
        precious_file.write_text("MUST NEVER BE DELETED", encoding="utf-8")

        dead_proc = subprocess.Popen([sys.executable, "-c", "pass"])
        dead_pid = dead_proc.pid
        dead_proc.wait(timeout=10)

        alloc = run_cli("alloc-temp", "--repo-root", str(repo), "--tier", "repo", "--task", "junction-test", "--owner", "tester", "--pid", str(dead_pid), "--json")
        self.assertEqual(alloc.returncode, 0)
        dead_dir = Path(parse_json_stdout(alloc)["canonical_path"])
        make_dir_link(precious_dir, dead_dir / "linked_precious")

        res = run_cli("reclaim-temp", "--repo-root", str(repo), "--execute", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        data = parse_json_stdout(res)
        self.assertFalse(dead_dir.exists())
        self.assertTrue(precious_dir.is_dir())
        self.assertEqual(precious_file.read_text(encoding="utf-8"), "MUST NEVER BE DELETED")
        self.assertGreaterEqual(data["reparse_links_unlinked"], 1)

    # 10-11: audit
    def test_10_audit_hardlink_dedup_and_sha256sums_protection(self) -> None:
        repo = self._tmp_root / "audit_repo"
        init_git_repo(repo, [".tmp/", "artifacts/"])

        data_dir = repo / "artifacts" / "release"
        data_dir.mkdir(parents=True)
        blob = b"X" * 65536
        f1 = data_dir / "model_a.bin"
        f1.write_bytes(blob)
        f2 = data_dir / "model_b_hardlink.bin"
        os.link(f1, f2)

        h_blob = sha256_bytes(blob)
        f3 = data_dir / "notes.txt"
        f3.write_bytes(b"hello world")
        h_f3 = sha256_bytes(b"hello world")
        (data_dir / "SHA256SUMS").write_text(
            f"{h_blob}  model_a.bin\n"
            f"{h_blob} *model_b_hardlink.bin\n"
            f"{h_f3} {len(b'hello world')} notes.txt\n",
            encoding="utf-8",
        )

        res = run_cli("audit", "--repo-root", str(repo), "--large-file-mb", "1", "--check", "--json")
        self.assertEqual(res.returncode, 0, res.stdout)
        report = parse_json_stdout(res)
        self.assertTrue(report["check_passed"])
        self.assertGreater(report["accounting"]["logical_bytes"], report["accounting"]["physical_bytes"])
        self.assertGreaterEqual(report["accounting"]["hardlink_dedup_saved_bytes"], len(blob))
        self.assertGreaterEqual(report["protected_summary"]["sha_pinned_files"], 3)

        (repo / "stray.tmp").write_text("clutter", encoding="utf-8")
        (data_dir / "SHA256SUMS").write_text(f"{h_blob}  model_a.bin\n{h_blob}  missing_pinned.bin\n", encoding="utf-8")
        bad = run_cli("audit", "--repo-root", str(repo), "--large-file-mb", "1", "--check", "--json")
        self.assertEqual(bad.returncode, 1)
        bad_report = parse_json_stdout(bad)
        self.assertFalse(bad_report["check_passed"])
        self.assertTrue(any("stray.tmp" in p for p in bad_report["root_clutter"]))
        self.assertTrue(any("missing_pinned.bin" in item["ref"] for item in bad_report["broken_integrity_refs"]))

    def test_11_audit_detects_unignored_large_untracked_and_orphan_temp(self) -> None:
        repo = self._tmp_root / "audit_large_repo"
        init_git_repo(repo, [".tmp/"])
        big_dir = repo / "data"
        big_dir.mkdir()
        (big_dir / "unignored_big.bin").write_bytes(b"Z" * (120 * 1024))

        orphan_dir = repo / ".tmp" / "stale_orphan"
        orphan_dir.mkdir(parents=True)
        (orphan_dir / "junk.txt").write_text("stale", encoding="utf-8")
        old_t = time.time() - 7200
        os.utime(orphan_dir, (old_t, old_t))

        json_out = self._tmp_root / "audit-out.json"
        res = run_cli(
            "audit", "--repo-root", str(repo),
            "--large-file-mb", "0.05", "--orphan-grace-sec", "600",
            "--check", "--json-out", str(json_out), "--json",
        )
        self.assertEqual(res.returncode, 1)
        report = parse_json_stdout(res)
        self.assertTrue(json_out.is_file())
        self.assertTrue(any("unignored_big.bin" in item["relpath"] for item in report["unignored_large_untracked"]))
        self.assertTrue(any("unignored_big.bin" in item["relpath"] for item in report["large_unprotected_candidates"]))
        self.assertTrue(any("stale_orphan" in item["relpath"] for item in report["orphan_temp_dirs"]))

    # 12-15: dehydrate & verify-bundles
    def test_12_dehydrate_fail_closed_gates_1_3_4(self) -> None:
        fx = self._setup_dehydrate_fixture()

        fx["proof"].write_text(json.dumps({"status": "FAILED"}), encoding="utf-8")
        common = [
            "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
            "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
            "--command-template", "solver --params params.json", "--engine-version", "v1.0",
            "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
            "--proof-ref", str(fx["proof"]), "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
        ]
        g4 = run_cli(*common)
        self.assertEqual(g4.returncode, 2)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("GATE4_PROOF_NOT_VERIFIED", {g["code"] for g in parse_json_stdout(g4)["failed_gates"]})

        fx["proof"].write_text(json.dumps({"status": "VERIFIED"}), encoding="utf-8")
        sha_file = fx["slot"] / "SHA256SUMS"
        sha_file.write_text(f"{sha256_bytes(fx['target'].read_bytes())}  heavy_mesh.bin\n", encoding="utf-8")
        g1 = run_cli(*common)
        self.assertEqual(g1.returncode, 2)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("GATE1_TARGET_PROTECTED", {g["code"] for g in parse_json_stdout(g1)["failed_gates"]})
        sha_file.unlink()

        fx["preserved"].write_bytes(b"")
        g3 = run_cli(*common)
        self.assertEqual(g3.returncode, 2)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("GATE3_PRESERVED_INVALID", {g["code"] for g in parse_json_stdout(g3)["failed_gates"]})

    def test_13_dehydrate_gate2_conflict_process_blocks_execution(self) -> None:
        fx = self._setup_dehydrate_fixture()
        live_substr = Path(sys.executable).stem.lower()
        g2 = run_cli(
            "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
            "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
            "--command-template", "solver --params params.json", "--engine-version", "v1.0",
            "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
            "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", live_substr,
            "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
        )
        self.assertEqual(g2.returncode, 2)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("GATE2_CONFLICT_PROCESS", {g["code"] for g in parse_json_stdout(g2)["failed_gates"]})

    def test_14_dehydrate_atomic_execute_and_verify_bundles_tamper(self) -> None:
        fx = self._setup_dehydrate_fixture()
        base_args = [
            "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
            "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
            "--command-template", "solver --params params.json", "--engine-version", "v1.2.3",
            "--parameters-ref", str(fx["params"]), "--seed", "42",
            "--reproducibility-tier", "verified_tolerance_recompute",
            "--proof-ref", str(fx["proof"]), "--receipt-dir", str(fx["receipt_dir"]), "--json",
        ]

        dry = run_cli(*base_args)
        self.assertEqual(dry.returncode, 0, dry.stdout)
        self.assertTrue(parse_json_stdout(dry)["dry_run"])
        self.assertTrue(fx["target"].is_file())
        self.assertFalse((fx["slot"] / "dw-dehydrated-bundle.json").exists())

        exe = run_cli(*base_args, "--execute")
        self.assertEqual(exe.returncode, 0, exe.stdout)
        self.assertTrue(parse_json_stdout(exe)["ok"])
        self.assertFalse(fx["target"].exists())
        self.assertTrue((fx["slot"] / "dw-dehydrated-bundle.json").is_file())
        self.assertTrue((fx["receipt_dir"] / "DEHYDRATION-RECEIPT.json").is_file())
        self.assertTrue((fx["receipt_dir"] / "SHA256SUMS").is_file())

        ver_ok = run_cli("verify-bundles", "--repo-root", str(fx["repo"]), "--receipt-dir", str(fx["receipt_dir"]), "--json")
        self.assertEqual(ver_ok.returncode, 0, ver_ok.stdout)
        vdata = parse_json_stdout(ver_ok)
        self.assertTrue(vdata["ok"])
        self.assertEqual(vdata["dw_bundles_checked"], 1)

        again = run_cli(*base_args, "--execute")
        self.assertEqual(again.returncode, 2)
        again_codes = {g["code"] for g in parse_json_stdout(again)["failed_gates"]}
        self.assertIn("GATE5_RECEIPT_EXISTS", again_codes)
        self.assertIn("GATE6_BUNDLE_EXISTS", again_codes)

        orig = fx["preserved"].read_bytes()
        tampered = bytearray(orig)
        tampered[0] ^= 0x01
        fx["preserved"].write_bytes(bytes(tampered))

        ver_bad = run_cli("verify-bundles", "--repo-root", str(fx["repo"]), "--receipt-dir", str(fx["receipt_dir"]), "--json")
        self.assertEqual(ver_bad.returncode, 1)
        self.assertGreaterEqual(parse_json_stdout(ver_bad)["failure_count"], 1)

    def test_15_verify_bundles_mph_legacy_compatibility_and_audit_exclusion(self) -> None:
        repo = self._tmp_root / "mph_compat_repo"
        init_git_repo(repo, [".tmp/", "artifacts/"])
        slot = repo / "artifacts" / "runs" / "case_01"
        export_dir = slot / "results" / "case_01"
        export_dir.mkdir(parents=True)

        slot_res = slot / "slot-result.json"
        slot_res.write_bytes(b'{"ok":true}\n')
        metrics_file = export_dir / "summary-metrics.json"
        metrics_file.write_bytes(b'{"grid_cells":64}\n')

        bundle = {
            "schema_version": "mph-dehydrated-bundle/v1",
            "created_utc": "2026-11-25T16:58:36+00:00",
            "job_id": "case_01",
            "slot_relpath": "artifacts/runs/case_01",
            "export_relpath": "artifacts/runs/case_01/results/case_01",
            "dehydrated_mph_files": [{"filename": "solved.mph", "relpath": "artifacts/runs/case_01/results/case_01/solved.mph", "bytes": 12345678, "sha256": "a" * 64}],
            "preserved_evidence": {
                "slot-result.json": {"bytes": len(slot_res.read_bytes()), "sha256": sha256_bytes(slot_res.read_bytes())},
                "results/case_01/summary-metrics.json": {"bytes": len(metrics_file.read_bytes()), "sha256": sha256_bytes(metrics_file.read_bytes())},
            },
        }
        (export_dir / "mph-dehydrated-bundle.json").write_text(json.dumps(bundle, indent=2), encoding="utf-8")
        (export_dir / "SHA256SUMS").write_text(f"{'a' * 64}  solved.mph\n", encoding="utf-8")

        ver = run_cli("verify-bundles", "--repo-root", str(repo), "--json")
        self.assertEqual(ver.returncode, 0, ver.stdout)
        self.assertEqual(parse_json_stdout(ver)["mph_bundles_checked"], 1)

        aud = run_cli("audit", "--repo-root", str(repo), "--check", "--json")
        self.assertEqual(aud.returncode, 0, aud.stdout)
        self.assertEqual(parse_json_stdout(aud)["broken_integrity_refs"], [])

        metrics_file.write_bytes(b'{"grid_cells":65}\n')
        ver_bad = run_cli("verify-bundles", "--repo-root", str(repo), "--json")
        self.assertEqual(ver_bad.returncode, 1)
        self.assertGreaterEqual(parse_json_stdout(ver_bad)["failure_count"], 1)

    # 16-17: archive-index
    def test_16_archive_index_seal_verify_immutability_and_tamper(self) -> None:
        repo = self._tmp_root / "archive_repo"
        init_git_repo(repo, [".tmp/", "artifacts/"])
        arch = repo / "artifacts" / "archive" / "batch-20261125"
        arch.mkdir(parents=True)
        (arch / "summary.json").write_text('{"score": 1.0}\n', encoding="utf-8")
        (arch / "sub").mkdir()
        (arch / "sub" / "data.csv").write_text("x,y\n1,2\n", encoding="utf-8")

        common = [
            "archive-index", "--repo-root", str(repo), "--archive-dir", str(arch),
            "--batch-id", "batch-20261125", "--reason", "end-of-milestone cold archive", "--source-ref", "commit:abc123", "--json",
        ]
        dry = run_cli(*common)
        self.assertEqual(dry.returncode, 0, dry.stdout)
        self.assertFalse((arch / "ARCHIVE-MANIFEST.json").exists())

        seal = run_cli(*common, "--execute")
        self.assertEqual(seal.returncode, 0, seal.stdout)
        self.assertTrue((arch / "ARCHIVE-MANIFEST.json").is_file())
        self.assertTrue((arch / "SHA256SUMS").is_file())

        reseal = run_cli(*common, "--execute")
        self.assertEqual(reseal.returncode, 2)

        ver = run_cli("archive-index", "--repo-root", str(repo), "--archive-dir", str(arch), "--verify", "--json")
        self.assertEqual(ver.returncode, 0, ver.stdout)
        self.assertTrue(parse_json_stdout(ver)["ok"])

        (arch / "sub" / "data.csv").write_text("x,y\n1,3\n", encoding="utf-8")
        ver_tamper = run_cli("archive-index", "--repo-root", str(repo), "--archive-dir", str(arch), "--verify", "--json")
        self.assertEqual(ver_tamper.returncode, 1)
        self.assertFalse(parse_json_stdout(ver_tamper)["ok"])

    def test_17_archive_index_detects_extra_unindexed_file(self) -> None:
        repo = self._tmp_root / "archive_extra_repo"
        init_git_repo(repo, [".tmp/", "artifacts/"])
        arch = repo / "artifacts" / "archive" / "batch-extra"
        arch.mkdir(parents=True)
        (arch / "report.json").write_text('{"ok": true}\n', encoding="utf-8")

        seal = run_cli("archive-index", "--repo-root", str(repo), "--archive-dir", str(arch), "--batch-id", "batch-extra", "--reason", "seal test", "--execute", "--json")
        self.assertEqual(seal.returncode, 0)

        (arch / "rogue.txt").write_text("injected after sealing", encoding="utf-8")
        ver = run_cli("archive-index", "--repo-root", str(repo), "--archive-dir", str(arch), "--verify", "--json")
        self.assertEqual(ver.returncode, 1)
        vdata = parse_json_stdout(ver)
        self.assertFalse(vdata["ok"])
        self.assertTrue(any("rogue.txt" in f["detail"] for f in vdata["failures"]))

    # 18-19: skill metadata, links, and JSON schemas
    def test_18_skill_md_frontmatter_line_limit_and_links(self) -> None:
        try:
            import yaml
        except ModuleNotFoundError as error:
            if error.name != "yaml":
                raise
            if os.environ.get("DW_REQUIRE_PYYAML") == "1":
                self.fail("DW_REQUIRE_PYYAML=1 requires PyYAML in " + sys.executable)
            yaml = None
            print("SKIP_OPTIONAL_PYYAML: PyYAML unavailable, continuing stdlib checks in " + sys.executable)

        skills = sorted((PLUGIN_ROOT / "skills").glob("*/SKILL.md"))
        self.assertEqual(len(skills), 16)
        for skill in skills:
            with self.subTest(skill=skill.name, directory=skill.parent.name):
                match = re.match(r"^---\n([\s\S]*?)\n---(?:\n|$)", skill.read_text(encoding="utf-8"))
                self.assertIsNotNone(match)
                line = re.search(r'^description: +(".*")$', match.group(1), re.MULTILINE)
                self.assertIsNotNone(line)
                description = json.loads(line.group(1))
                self.assertIsInstance(description, str)
                description.encode("utf-8")
                if yaml is not None:
                    fields = yaml.safe_load(match.group(1))
                    self.assertIsInstance(fields, dict)
                    self.assertIsInstance(fields.get("description"), str)
                    self.assertEqual(fields["description"], description)

        self.assertTrue(SKILL_MD_PATH.is_file())
        self.assertFalse((SKILL_DIR / "references" / "dw-merge-checklist.md").exists())
        content = SKILL_MD_PATH.read_text(encoding="utf-8")
        self.assertLessEqual(len(content.splitlines()), 120)

        m = re.match(r"^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)", content)
        self.assertIsNotNone(m)
        fields: dict[str, str] = {}
        for line in m.group(1).splitlines():
            self.assertFalse(line.startswith((" ", "\t")), line)
            fm = re.fullmatch(r"([a-z][a-z-]*): +(.*)", line)
            self.assertIsNotNone(fm, line)
            key, value = fm.groups()
            self.assertNotIn(key, fields)
            self.assertNotIn(value.strip(), ("", ">", ">-", "|", "|-"))
            if key == "description":
                self.assertTrue(value.startswith('"') and value.endswith('"'), line)
                value = json.loads(value)
                self.assertNotRegex(value, r"[\r\n]")
            fields[key] = value
        self.assertEqual(fields.get("name"), "dw-file-governance")
        self.assertTrue(fields.get("description", "").startswith("Use when "))

        for p in SKILL_DIR.rglob("*"):
            self.assertFalse(p.is_symlink(), f"Symlink forbidden: {p}")
        for p in (SKILL_DIR / "scripts").rglob("*"):
            self.assertNotIn("test", p.name.lower(), f"Test file forbidden: {p}")

        fence_re = re.compile(r"^\s*(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1\s*$", re.MULTILINE)
        link_re = re.compile(r"\[[^\]\n]*\]\(([^)\n]+)\)")
        for md in sorted(SKILL_DIR.rglob("*.md")):
            prose = fence_re.sub("", md.read_text(encoding="utf-8"))
            for match in link_re.finditer(prose):
                raw_target = match.group(1).strip().strip("<>")
                if re.match(r"^(?:[a-z][a-z0-9+.-]*:|#)", raw_target, re.IGNORECASE):
                    continue
                target_no_anchor = raw_target.split("#", 1)[0]
                if not target_no_anchor:
                    continue
                self.assertNotIn("\\", target_no_anchor)
                resolved = (md.parent / target_no_anchor).resolve()
                self.assertTrue(resolved.is_relative_to(PLUGIN_ROOT), f"Escapes plugin root: {raw_target}")
                self.assertTrue(resolved.exists(), f"Missing link target: {raw_target} -> {resolved}")

    def test_19_schemas_are_valid_json_documents(self) -> None:
        schemas_dir = SKILL_DIR / "references" / "schemas"
        for name in ("TempLease1.schema.json", "DehydratedBundle1.schema.json", "ArchiveManifest1.schema.json"):
            p = schemas_dir / name
            self.assertTrue(p.is_file(), str(p))
            doc = json.loads(p.read_text(encoding="utf-8"))
            self.assertIsInstance(doc, dict)
            self.assertIn("$schema", doc)
            self.assertIn("properties", doc)
            self.assertIn("required", doc)

    # 20-25: hardened boundary regressions
    def test_20_nonexistent_repo_root_fails_closed(self) -> None:
        missing = self._tmp_root / "does_not_exist_repo"
        for subcmd_args in (
            ("check-path", "--repo-root", str(missing), "--target", "a.txt", "--json"),
            ("alloc-temp", "--repo-root", str(missing), "--tier", "os", "--task", "t", "--owner", "o", "--json"),
            ("reclaim-temp", "--repo-root", str(missing), "--json"),
            ("audit", "--repo-root", str(missing), "--json"),
            ("verify-bundles", "--repo-root", str(missing), "--json"),
            ("archive-index", "--repo-root", str(missing), "--archive-dir", str(self._tmp_root), "--verify", "--json"),
        ):
            res = run_cli(*subcmd_args)
            self.assertEqual(res.returncode, 2, subcmd_args)
            self.assertEqual(parse_json_stdout(res)["code"], "INVALID_REPO_ROOT")

    def test_21_invalid_numeric_and_string_bounds_rejected(self) -> None:
        repo = self._tmp_root / "bounds_repo"
        init_git_repo(repo, [".tmp/", "artifacts/"])
        arch = repo / "artifacts" / "archive" / "b1"
        arch.mkdir(parents=True)
        (arch / "f.txt").write_text("ok", encoding="utf-8")

        bad_calls = [
            ("alloc-temp", "--repo-root", str(repo), "--tier", "os", "--task", "t", "--owner", "o", "--pid", "0", "--json"),
            ("alloc-temp", "--repo-root", str(repo), "--tier", "os", "--task", "t", "--owner", "o", "--ttl-sec", "-5", "--json"),
            ("alloc-temp", "--repo-root", str(repo), "--tier", "os", "--task", "   ", "--owner", "o", "--json"),
            ("reclaim-temp", "--repo-root", str(repo), "--grace-sec", "-1", "--json"),
            ("audit", "--repo-root", str(repo), "--large-file-mb", "0", "--json"),
            ("audit", "--repo-root", str(repo), "--orphan-grace-sec", "-1", "--json"),
            ("archive-index", "--repo-root", str(repo), "--archive-dir", str(arch), "--batch-id", "   ", "--reason", "r", "--json"),
        ]
        for args in bad_calls:
            res = run_cli(*args)
            self.assertEqual(res.returncode, 2, args)
            self.assertFalse(parse_json_stdout(res)["ok"])

    def test_22_relative_cli_dirs_anchor_to_repo_root_across_cwd(self) -> None:
        fx = self._setup_dehydrate_fixture()
        other_cwd = self._tmp_root / "separate_cwd"
        other_cwd.mkdir()

        exe = run_cli(
            "dehydrate",
            "--repo-root", str(fx["repo"]),
            "--slot-dir", "artifacts/runs/slot_01",
            "--target", "heavy_mesh.bin",
            "--preserve", "metrics.csv",
            "--command-template", "solver --params params.json",
            "--engine-version", "v1.0",
            "--parameters-ref", "artifacts/runs/slot_01/params.json",
            "--reproducibility-tier", "deterministic_recompute",
            "--proof-ref", "artifacts/proofs/recompute_proof.json",
            "--receipt-dir", "artifacts/receipts/batch_01",
            "--execute",
            "--json",
            cwd=other_cwd,
        )
        self.assertEqual(exe.returncode, 0, exe.stdout + exe.stderr)
        self.assertTrue((fx["receipt_dir"] / "DEHYDRATION-RECEIPT.json").is_file())
        self.assertFalse((other_cwd / "artifacts").exists())

        ver = run_cli(
            "verify-bundles",
            "--repo-root", str(fx["repo"]),
            "--receipt-dir", "artifacts/receipts/batch_01",
            "--json",
            cwd=other_cwd,
        )
        self.assertEqual(ver.returncode, 0, ver.stdout)

    def test_23_dehydrate_duplicate_target_and_escaping_preserve_fail_closed(self) -> None:
        fx = self._setup_dehydrate_fixture()

        dup = run_cli(
            "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
            "--target", "heavy_mesh.bin", "--target", "heavy_mesh.bin",
            "--preserve", "metrics.csv",
            "--command-template", "solver", "--engine-version", "v1.0",
            "--parameters-ref", str(fx["params"]),
            "--reproducibility-tier", "deterministic_recompute",
            "--proof-ref", str(fx["proof"]),
            "--receipt-dir", str(fx["receipt_dir"]),
            "--execute", "--json",
        )
        self.assertEqual(dup.returncode, 2)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("GATE1_DUPLICATE_TARGET", {g["code"] for g in parse_json_stdout(dup)["failed_gates"]})

        outside = self._tmp_root / "outside_escape_dir"
        outside.mkdir()
        (outside / "leak.csv").write_text("k,v\n1,2\n", encoding="utf-8")
        make_dir_link(outside, fx["slot"] / "linked_sub")

        esc = run_cli(
            "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
            "--target", "heavy_mesh.bin", "--preserve", "linked_sub/leak.csv",
            "--command-template", "solver", "--engine-version", "v1.0",
            "--parameters-ref", str(fx["params"]),
            "--reproducibility-tier", "deterministic_recompute",
            "--proof-ref", str(fx["proof"]),
            "--receipt-dir", str(fx["receipt_dir"]),
            "--execute", "--json",
        )
        self.assertEqual(esc.returncode, 2)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("GATE3_PRESERVED_INVALID", {g["code"] for g in parse_json_stdout(esc)["failed_gates"]})

    def test_24_verify_bundles_and_archive_verify_reject_path_traversal(self) -> None:
        repo = self._tmp_root / "traversal_repo"
        init_git_repo(repo, [".tmp/", "artifacts/"])
        secret = self._tmp_root / "outside_secret.txt"
        secret.write_bytes(b"SECRET")

        slot = repo / "artifacts" / "runs" / "case_trav"
        slot.mkdir(parents=True)
        mph_bundle = {
            "schema_version": "mph-dehydrated-bundle/v1",
            "slot_relpath": "artifacts/runs/case_trav",
            "dehydrated_mph_files": [{"filename": "a.mph", "relpath": "artifacts/runs/case_trav/a.mph", "bytes": 10, "sha256": "a" * 64}],
            "preserved_evidence": {
                "../../../../outside_secret.txt": {"bytes": 6, "sha256": sha256_bytes(b"SECRET")},
            },
        }
        (slot / "mph-dehydrated-bundle.json").write_text(json.dumps(mph_bundle), encoding="utf-8")
        ver_b = run_cli("verify-bundles", "--repo-root", str(repo), "--json")
        self.assertEqual(ver_b.returncode, 1)
        self.assertTrue(any("invalid_or_escaping_evidence_path" in err for f in parse_json_stdout(ver_b)["failures"] for err in f["errors"]))

        arch = repo / "artifacts" / "archive" / "batch-trav"
        arch.mkdir(parents=True)
        (arch / "ok.txt").write_text("ok", encoding="utf-8")
        seal = run_cli("archive-index", "--repo-root", str(repo), "--archive-dir", str(arch), "--batch-id", "btrav", "--reason", "test", "--execute", "--json")
        self.assertEqual(seal.returncode, 0)

        # Inject a traversal entry into SHA256SUMS targeting outside_secret.txt
        sha_p = arch / "SHA256SUMS"
        sha_p.write_text(sha_p.read_text(encoding="utf-8") + f"{sha256_bytes(b'SECRET')}  ../../../../outside_secret.txt\n", encoding="utf-8")
        ver_a = run_cli("archive-index", "--repo-root", str(repo), "--archive-dir", str(arch), "--verify", "--json")
        self.assertEqual(ver_a.returncode, 1)
        self.assertIn("ESCAPING_ARCHIVE_PATH", {f["code"] for f in parse_json_stdout(ver_a)["failures"]})

    def _spawn_named_worker(
        self,
        tag: str,
        code: str = "import time; time.sleep(30)",
    ) -> subprocess.Popen[str]:
        env = os.environ.copy()
        if os.name == "nt":
            base_py = Path(sys.base_prefix) / "python.exe"
            src_exe = base_py if base_py.is_file() else Path(sys.executable)
            bin_dir = self._tmp_root / "worker_bins"
            bin_dir.mkdir(parents=True, exist_ok=True)
            worker_exe = bin_dir / f"{tag}.exe"
            if not worker_exe.exists():
                shutil.copy2(src_exe, worker_exe)
            env["PATH"] = os.pathsep.join(
                [str(src_exe.parent), str(Path(sys.executable).parent), sys.base_prefix, env.get("PATH", "")]
            )
            cmd = [str(worker_exe), "-B", "-c", code]
        else:
            cmd = [sys.executable, "-B", "-c", code, f"--dw-worker-tag={tag}"]
        return subprocess.Popen(
            cmd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

    def _write_slot_lease(
        self,
        repo: Path,
        lease_dir: Path,
        pid: int,
        *,
        canonical_target: Path | None = None,
        owner: str = "worker-sibling",
        task: str = "slot-run",
        override_start_token: str | None = None,
    ) -> Path:
        lease_dir.mkdir(parents=True, exist_ok=True)
        # Obtain an authentic start token via alloc-temp in a throwaway dir or directly from alloc-temp
        probe = run_cli(
            "alloc-temp",
            "--repo-root", str(repo),
            "--tier", "repo",
            "--task", "token-probe",
            "--owner", owner,
            "--pid", str(pid),
            "--json",
        )
        self.assertEqual(probe.returncode, 0, probe.stdout + probe.stderr)
        probe_data = parse_json_stdout(probe)
        probe_dir = Path(probe_data["canonical_path"])
        lease = dict(probe_data["lease"])
        safe_cleanup_tree(probe_dir)

        target_canon = Path(os.path.realpath(str(canonical_target or lease_dir)))
        lease["canonical_path"] = str(target_canon)
        lease["owner"] = owner
        lease["task"] = task
        if override_start_token is not None:
            lease["process_start_token"] = override_start_token
        lease_no_hash = {k: v for k, v in lease.items() if k != "lease_sha256"}
        canonical = json.dumps(lease_no_hash, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        lease["lease_sha256"] = sha256_bytes(canonical)
        lease_file = lease_dir / ".dw-temp-lease.json"
        lease_file.write_text(json.dumps(lease, indent=2) + "\n", encoding="utf-8")
        return lease_file

    def _terminate_proc(self, proc: subprocess.Popen[Any] | None) -> None:
        if proc is None:
            return
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
        except Exception:
            pass
        finally:
            for stream in (proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass

    def test_25_archive_index_refuses_repo_root_as_archive_dir(self) -> None:
        repo = self._tmp_root / "root_archive_repo"
        init_git_repo(repo, [".tmp/"])
        (repo / "keep.txt").write_text("keep", encoding="utf-8")

        res = run_cli(
            "archive-index", "--repo-root", str(repo), "--archive-dir", str(repo),
            "--batch-id", "bad-root", "--reason", "should fail", "--execute", "--json",
        )
        self.assertEqual(res.returncode, 2)
        self.assertEqual(parse_json_stdout(res)["code"], "INVALID_ARCHIVE_DIR")

    # 26-29: Gate 2 slot-scoped live dehydration (--leases-dir)
    def test_26_dehydrate_gate2_leased_sibling_disjoint_slot_succeeds(self) -> None:
        fx = self._setup_dehydrate_fixture()
        sibling_slot = fx["repo"] / "artifacts" / "runs" / "slot_02"
        sibling_slot.mkdir(parents=True)
        leases_dir = fx["repo"] / "artifacts" / "runs"
        tag = f"dw_fg_sib_{os.getpid()}_{int(time.time() * 1000) % 100000}"

        worker = self._spawn_named_worker(tag)
        try:
            self._write_slot_lease(fx["repo"], sibling_slot, worker.pid, owner="worker-slot02", task="solve-02")

            # Without --leases-dir, global Gate 2 still blocks (backward compatibility).
            blocked = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver --params params.json", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
            )
            self.assertEqual(blocked.returncode, 2, blocked.stdout + blocked.stderr)
            self.assertTrue(fx["target"].is_file())
            self.assertIn("GATE2_CONFLICT_PROCESS", {g["code"] for g in parse_json_stdout(blocked)["failed_gates"]})

            # With --leases-dir, live sibling lease on disjoint slot_02 permits dehydrating slot_01.
            ok = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver --params params.json", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(leases_dir),
                "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
            )
            self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
            self.assertTrue(parse_json_stdout(ok)["ok"])
            self.assertFalse(fx["target"].exists())
            self.assertTrue((fx["slot"] / "dw-dehydrated-bundle.json").is_file())
        finally:
            self._terminate_proc(worker)

    def test_27_dehydrate_gate2_child_of_leased_sibling_succeeds_and_unowned_fails(self) -> None:
        fx = self._setup_dehydrate_fixture()
        sibling_slot = fx["repo"] / "artifacts" / "runs" / "slot_02"
        sibling_slot.mkdir(parents=True)
        leases_dir = fx["repo"] / "artifacts" / "runs"
        tag = f"dw_fg_chd_{os.getpid()}_{int(time.time() * 1000) % 100000}"

        # Prepare child binary path if Windows
        if os.name == "nt":
            base_py = Path(sys.base_prefix) / "python.exe"
            src_exe = base_py if base_py.is_file() else Path(sys.executable)
            bin_dir = self._tmp_root / "worker_bins"
            bin_dir.mkdir(parents=True, exist_ok=True)
            child_exe = bin_dir / f"{tag}.exe"
            if not child_exe.exists():
                shutil.copy2(src_exe, child_exe)
            child_cmd = [str(child_exe), "-B", "-c", "import time; time.sleep(30)"]
        else:
            child_cmd = [sys.executable, "-B", "-c", "import time; time.sleep(30)", f"--dw-worker-tag={tag}"]

        # Parent worker holds the lease and spawns child solver matching tag.
        parent_code = (
            "import json, subprocess, sys, time\n"
            f"cmd = {json.dumps(child_cmd)}\n"
            "p = subprocess.Popen(cmd)\n"
            "print(p.pid, flush=True)\n"
            "try:\n"
            "    time.sleep(30)\n"
            "finally:\n"
            "    p.terminate()\n"
            "    try:\n"
            "        p.wait(timeout=5)\n"
            "    except Exception:\n"
            "        p.kill()\n"
        )
        parent_env = os.environ.copy()
        if os.name == "nt":
            parent_env["PATH"] = os.pathsep.join(
                [str(Path(sys.executable).parent), sys.base_prefix, parent_env.get("PATH", "")]
            )
        parent = subprocess.Popen(
            [sys.executable, "-B", "-c", parent_code],
            env=parent_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        unowned: subprocess.Popen[str] | None = None
        child_pid = -1
        try:
            assert parent.stdout is not None
            child_line = parent.stdout.readline().strip()
            self.assertTrue(child_line.isdigit(), f"Failed to spawn child solver: {child_line!r}")
            child_pid = int(child_line)

            self._write_slot_lease(fx["repo"], sibling_slot, parent.pid, owner="parent-worker", task="solve-parent")

            # First verify with an extra unowned conflict process -> MUST fail closed exit 2.
            unowned = self._spawn_named_worker(tag)
            fail_unowned = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver --params params.json", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(leases_dir),
                "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
            )
            self.assertEqual(fail_unowned.returncode, 2, fail_unowned.stdout + fail_unowned.stderr)
            self.assertTrue(fx["target"].is_file())
            fail_codes = {g["code"] for g in parse_json_stdout(fail_unowned)["failed_gates"]}
            self.assertIn("CONFLICTING_PROCESS_UNOWNED", fail_codes)

            # Stop the unowned solver; now ONLY the child of the leased parent remains -> MUST succeed!
            self._terminate_proc(unowned)
            unowned = None

            ok_child = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver --params params.json", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(leases_dir),
                "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
            )
            self.assertEqual(ok_child.returncode, 0, ok_child.stdout + ok_child.stderr)
            self.assertTrue(parse_json_stdout(ok_child)["ok"])
            self.assertFalse(fx["target"].exists())
        finally:
            self._terminate_proc(unowned)
            self._terminate_proc(parent)
            if child_pid > 0:
                try:
                    if os.name == "nt":
                        subprocess.run(["taskkill", "/F", "/PID", str(child_pid)], capture_output=True, check=False)
                    else:
                        os.kill(child_pid, 9)
                except Exception:
                    pass

    def test_28_dehydrate_gate2_active_lease_on_target_slot_fails_closed(self) -> None:
        fx = self._setup_dehydrate_fixture()
        leases_dir = fx["repo"] / "artifacts" / "runs"
        tag = f"dw_fg_tgt_{os.getpid()}_{int(time.time() * 1000) % 100000}"

        worker = self._spawn_named_worker(tag)
        try:
            # Active lease directly on target slot_01 itself -> MUST fail closed with TARGET_SLOT_LEASE_ACTIVE.
            direct_lease = self._write_slot_lease(fx["repo"], fx["slot"], worker.pid, owner="target-worker", task="active-target")
            res_direct = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver --params params.json", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(leases_dir),
                "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
            )
            self.assertEqual(res_direct.returncode, 2, res_direct.stdout + res_direct.stderr)
            self.assertTrue(fx["target"].is_file())
            self.assertIn("TARGET_SLOT_LEASE_ACTIVE", {g["code"] for g in parse_json_stdout(res_direct)["failed_gates"]})
            direct_lease.unlink()

            # Active lease on a descendant subdirectory inside target slot_01 -> ALSO overlaps & fails closed.
            desc_dir = fx["slot"] / "nested_work"
            self._write_slot_lease(fx["repo"], desc_dir, worker.pid, owner="desc-worker", task="nested-active")
            res_desc = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver --params params.json", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(leases_dir),
                "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
            )
            self.assertEqual(res_desc.returncode, 2, res_desc.stdout + res_desc.stderr)
            self.assertTrue(fx["target"].is_file())
            self.assertIn("TARGET_SLOT_LEASE_ACTIVE", {g["code"] for g in parse_json_stdout(res_desc)["failed_gates"]})
        finally:
            self._terminate_proc(worker)

    def test_29_dehydrate_gate2_mismatched_start_token_fails_closed(self) -> None:
        fx = self._setup_dehydrate_fixture()
        sibling_slot = fx["repo"] / "artifacts" / "runs" / "slot_02"
        sibling_slot.mkdir(parents=True)
        leases_dir = fx["repo"] / "artifacts" / "runs"
        tag = f"dw_fg_tok_{os.getpid()}_{int(time.time() * 1000) % 100000}"

        worker = self._spawn_named_worker(tag)
        try:
            bad_token = "win-ft:1" if os.name == "nt" else "linux-st:1"
            self._write_slot_lease(
                fx["repo"],
                sibling_slot,
                worker.pid,
                owner="reused-pid-worker",
                task="stale-lease",
                override_start_token=bad_token,
            )
            res = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver --params params.json", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(leases_dir),
                "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
            )
            self.assertEqual(res.returncode, 2, res.stdout + res.stderr)
            self.assertTrue(fx["target"].is_file())
            failed = parse_json_stdout(res)["failed_gates"]
            self.assertIn("CONFLICTING_PROCESS_UNOWNED", {g["code"] for g in failed})
        finally:
            self._terminate_proc(worker)

    # 30-34: Gate 2 hardening regressions (AD-P0-01, AD-P1-01..03, AD-P2-03, AD-P3-01)
    def test_30_dehydrate_gate2_corrupt_tampered_or_reparse_lease_in_separate_dir_fails_closed(self) -> None:
        fx = self._setup_dehydrate_fixture()
        leases_dir = fx["repo"] / "artifacts" / "leases"
        leases_dir.mkdir(parents=True)
        base_args = [
            "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
            "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
            "--command-template", "solver --params params.json", "--engine-version", "v1.0",
            "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
            "--proof-ref", str(fx["proof"]), "--leases-dir", str(leases_dir),
            "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
        ]

        # 1) Corrupt JSON lease in separate leases_dir -> GATE2_INVALID_OR_UNREADABLE_LEASE
        sub_corrupt = leases_dir / "case_corrupt"
        sub_corrupt.mkdir()
        corrupt_file = sub_corrupt / ".dw-temp-lease.json"
        corrupt_file.write_text("{broken json", encoding="utf-8")
        r1 = run_cli(*base_args)
        self.assertEqual(r1.returncode, 2, r1.stdout + r1.stderr)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("GATE2_INVALID_OR_UNREADABLE_LEASE", {g["code"] for g in parse_json_stdout(r1)["failed_gates"]})
        corrupt_file.unlink()

        # 2) Tampered lease_sha256 in separate leases_dir -> GATE2_INVALID_OR_UNREADABLE_LEASE
        sibling_slot = fx["repo"] / "artifacts" / "runs" / "slot_02"
        sibling_slot.mkdir(parents=True)
        lf = self._write_slot_lease(fx["repo"], sub_corrupt, os.getpid(), canonical_target=sibling_slot)
        doc = json.loads(lf.read_text(encoding="utf-8"))
        doc["lease_sha256"] = "0" * 64
        lf.write_text(json.dumps(doc), encoding="utf-8")
        r2 = run_cli(*base_args)
        self.assertEqual(r2.returncode, 2, r2.stdout + r2.stderr)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("GATE2_INVALID_OR_UNREADABLE_LEASE", {g["code"] for g in parse_json_stdout(r2)["failed_gates"]})
        lf.unlink()

        # 3) Reparse/link .dw-temp-lease.json entry -> GATE2_INVALID_OR_UNREADABLE_LEASE
        dummy_dir = self._tmp_root / "lease_link_target"
        dummy_dir.mkdir()
        make_dir_link(dummy_dir, sub_corrupt / ".dw-temp-lease.json")
        r3 = run_cli(*base_args)
        self.assertEqual(r3.returncode, 2, r3.stdout + r3.stderr)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("GATE2_INVALID_OR_UNREADABLE_LEASE", {g["code"] for g in parse_json_stdout(r3)["failed_gates"]})
        if os.name == "nt":
            os.rmdir(sub_corrupt / ".dw-temp-lease.json")
        else:
            (sub_corrupt / ".dw-temp-lease.json").unlink()

        # 4) Junction/symlink subdirectory inside separate leases_dir -> GATE2_INVALID_OR_UNREADABLE_LEASE
        make_dir_link(dummy_dir, leases_dir / "linked_subdir")
        r4 = run_cli(*base_args)
        self.assertEqual(r4.returncode, 2, r4.stdout + r4.stderr)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("GATE2_INVALID_OR_UNREADABLE_LEASE", {g["code"] for g in parse_json_stdout(r4)["failed_gates"]})

    def test_31_dehydrate_gate2_path_canonicalization_unscoped_tmp_and_slot_path_binding(self) -> None:
        fx = self._setup_dehydrate_fixture()
        sibling_slot = fx["repo"] / "artifacts" / "runs" / "slot_02"
        sibling_slot.mkdir(parents=True)
        other_cwd = self._tmp_root / "other_cwd"
        other_cwd.mkdir()
        tag = f"dw_fg_p31_{os.getpid()}_{int(time.time() * 1000) % 100000}"

        # Reject invalid --slot-path in alloc-temp (outside repo, inside .tmp, or non-existent)
        bad_sp = run_cli(
            "alloc-temp", "--repo-root", str(fx["repo"]), "--tier", "repo",
            "--task", "bad-sp", "--owner", "tester", "--slot-path", str(other_cwd), "--json",
        )
        self.assertEqual(bad_sp.returncode, 2)
        self.assertEqual(parse_json_stdout(bad_sp)["code"], "INVALID_SLOT_PATH")

        worker = self._spawn_named_worker(tag)
        try:
            # 1) Relative canonical_path pointing to slot_01 from cwd != repo_root -> fails closed
            leases_dir = fx["repo"] / "artifacts" / "leases"
            leases_dir.mkdir(parents=True)
            rel_lf = self._write_slot_lease(fx["repo"], leases_dir / "rel_case", worker.pid, canonical_target=sibling_slot)
            rel_doc = json.loads(rel_lf.read_text(encoding="utf-8"))
            rel_doc["canonical_path"] = "artifacts/runs/slot_01"
            rel_no_hash = {k: v for k, v in rel_doc.items() if k != "lease_sha256"}
            rel_doc["lease_sha256"] = sha256_bytes(json.dumps(rel_no_hash, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
            rel_lf.write_text(json.dumps(rel_doc), encoding="utf-8")

            r_rel = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(leases_dir), "--receipt-dir", str(fx["receipt_dir"]),
                "--execute", "--json", cwd=other_cwd,
            )
            self.assertEqual(r_rel.returncode, 2, r_rel.stdout + r_rel.stderr)
            self.assertTrue(fx["target"].is_file())
            rel_codes = {g["code"] for g in parse_json_stdout(r_rel)["failed_gates"]}
            self.assertIn("GATE2_INVALID_OR_UNREADABLE_LEASE", rel_codes)
            self.assertIn("TARGET_SLOT_LEASE_ACTIVE", rel_codes)
            rel_lf.unlink()

            # 2) Non-existent canonical_path cannot vouch for sibling
            ghost_slot = fx["repo"] / "artifacts" / "runs" / "does_not_exist"
            ghost_lf = self._write_slot_lease(fx["repo"], leases_dir / "ghost_case", worker.pid, canonical_target=sibling_slot)
            ghost_doc = json.loads(ghost_lf.read_text(encoding="utf-8"))
            ghost_doc["canonical_path"] = str(ghost_slot)
            ghost_no_hash = {k: v for k, v in ghost_doc.items() if k != "lease_sha256"}
            ghost_doc["lease_sha256"] = sha256_bytes(json.dumps(ghost_no_hash, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
            ghost_lf.write_text(json.dumps(ghost_doc), encoding="utf-8")

            r_ghost = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(leases_dir), "--receipt-dir", str(fx["receipt_dir"]),
                "--execute", "--json",
            )
            self.assertEqual(r_ghost.returncode, 2, r_ghost.stdout + r_ghost.stderr)
            self.assertTrue(fx["target"].is_file())
            self.assertIn("CONFLICTING_PROCESS_UNOWNED", {g["code"] for g in parse_json_stdout(r_ghost)["failed_gates"]})
            ghost_lf.unlink()

            # 3) Unscoped .tmp/ lease (without --slot-path) MUST NOT vouch for sibling
            alloc_unscoped = run_cli(
                "alloc-temp", "--repo-root", str(fx["repo"]), "--tier", "repo",
                "--task", "unscoped", "--owner", "worker-02", "--pid", str(worker.pid), "--json",
            )
            self.assertEqual(alloc_unscoped.returncode, 0, alloc_unscoped.stdout + alloc_unscoped.stderr)
            unscoped_dir = Path(parse_json_stdout(alloc_unscoped)["canonical_path"])

            r_unscoped = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(fx["repo"] / ".tmp"), "--receipt-dir", str(fx["receipt_dir"]),
                "--execute", "--json",
            )
            self.assertEqual(r_unscoped.returncode, 2, r_unscoped.stdout + r_unscoped.stderr)
            self.assertTrue(fx["target"].is_file())
            self.assertIn("CONFLICTING_PROCESS_UNOWNED", {g["code"] for g in parse_json_stdout(r_unscoped)["failed_gates"]})
            safe_cleanup_tree(unscoped_dir)

            # 4) Positive case: alloc-temp --slot-path bound to disjoint slot_02 succeeds!
            alloc_scoped = run_cli(
                "alloc-temp", "--repo-root", str(fx["repo"]), "--tier", "repo",
                "--task", "scoped", "--owner", "worker-02", "--pid", str(worker.pid),
                "--slot-path", str(sibling_slot), "--json",
            )
            self.assertEqual(alloc_scoped.returncode, 0, alloc_scoped.stdout + alloc_scoped.stderr)
            scoped_data = parse_json_stdout(alloc_scoped)
            self.assertEqual(
                os.path.realpath(scoped_data["lease"]["associated_slot_path"]).lower(),
                os.path.realpath(str(sibling_slot)).lower(),
            )

            r_ok = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(fx["repo"] / ".tmp"), "--receipt-dir", str(fx["receipt_dir"]),
                "--execute", "--json",
            )
            self.assertEqual(r_ok.returncode, 0, r_ok.stdout + r_ok.stderr)
            self.assertTrue(parse_json_stdout(r_ok)["ok"])
            self.assertFalse(fx["target"].exists())
        finally:
            self._terminate_proc(worker)

    def test_32_dehydrate_gate2_shared_parent_shell_and_multi_lease_pid_disqualified(self) -> None:
        fx = self._setup_dehydrate_fixture()
        sibling_slot = fx["repo"] / "artifacts" / "runs" / "slot_02"
        sibling_slot.mkdir(parents=True)
        leases_dir = fx["repo"] / "artifacts" / "runs"
        tag = f"dw_fg_pocd_{os.getpid()}_{int(time.time() * 1000) % 100000}"

        # Probe PoC (d): current test process (shared parent of BOTH dehydrate and unleased cousin worker)
        # holds a sibling lease on slot_02 -> MUST NOT vouch for unleased cousin worker!
        worker = self._spawn_named_worker(tag)
        try:
            self._write_slot_lease(fx["repo"], sibling_slot, os.getpid(), owner="shared-runner", task="poc-d")
            res_pocd = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(leases_dir), "--receipt-dir", str(fx["receipt_dir"]),
                "--execute", "--json",
            )
            self.assertEqual(res_pocd.returncode, 2, res_pocd.stdout + res_pocd.stderr)
            self.assertTrue(fx["target"].is_file())
            self.assertIn("CONFLICTING_PROCESS_UNOWNED", {g["code"] for g in parse_json_stdout(res_pocd)["failed_gates"]})

            # Multi-lease PID disqualification: worker holds one valid sibling lease AND one unscoped lease
            # on another dir -> PID is disqualified from vouching.
            (sibling_slot / ".dw-temp-lease.json").unlink()
            self._write_slot_lease(fx["repo"], sibling_slot, worker.pid, owner="multi-worker", task="ok-slot")
            bad_sibling = fx["repo"] / "artifacts" / "runs" / "slot_03"
            bad_sibling.mkdir(parents=True)
            self._write_slot_lease(
                fx["repo"], bad_sibling, worker.pid, owner="multi-worker", task="bad-token", override_start_token="unknown"
            )
            res_multi = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--leases-dir", str(leases_dir), "--receipt-dir", str(fx["receipt_dir"]),
                "--execute", "--json",
            )
            self.assertEqual(res_multi.returncode, 2, res_multi.stdout + res_multi.stderr)
            self.assertTrue(fx["target"].is_file())
            self.assertIn("CONFLICTING_PROCESS_UNOWNED", {g["code"] for g in parse_json_stdout(res_multi)["failed_gates"]})
        finally:
            self._terminate_proc(worker)

    def test_33_dehydrate_gate2_unknown_token_and_low_system_pid_fail_closed(self) -> None:
        fx = self._setup_dehydrate_fixture()
        sibling_slot = fx["repo"] / "artifacts" / "runs" / "slot_02"
        sibling_slot.mkdir(parents=True)
        leases_dir = fx["repo"] / "artifacts" / "runs"
        tag = f"dw_fg_unk_{os.getpid()}_{int(time.time() * 1000) % 100000}"

        worker = self._spawn_named_worker(tag)
        try:
            for bad_tok in ("unknown", "win-access-denied"):
                # Sibling lease with opaque token cannot vouch -> CONFLICTING_PROCESS_UNOWNED
                sib_lf = self._write_slot_lease(
                    fx["repo"], sibling_slot, worker.pid, owner="opaque-sib", task="sib", override_start_token=bad_tok
                )
                r_sib = run_cli(
                    "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                    "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                    "--command-template", "solver", "--engine-version", "v1.0",
                    "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                    "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                    "--leases-dir", str(leases_dir), "--receipt-dir", str(fx["receipt_dir"]),
                    "--execute", "--json",
                )
                self.assertEqual(r_sib.returncode, 2, r_sib.stdout + r_sib.stderr)
                self.assertTrue(fx["target"].is_file())
                self.assertIn("CONFLICTING_PROCESS_UNOWNED", {g["code"] for g in parse_json_stdout(r_sib)["failed_gates"]})
                sib_lf.unlink()

                # Target lease with opaque token blocks target -> TARGET_SLOT_LEASE_ACTIVE
                tgt_lf = self._write_slot_lease(
                    fx["repo"], fx["slot"], worker.pid, owner="opaque-tgt", task="tgt", override_start_token=bad_tok
                )
                r_tgt = run_cli(
                    "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                    "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                    "--command-template", "solver", "--engine-version", "v1.0",
                    "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                    "--proof-ref", str(fx["proof"]), "--leases-dir", str(leases_dir),
                    "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
                )
                self.assertEqual(r_tgt.returncode, 2, r_tgt.stdout + r_tgt.stderr)
                self.assertTrue(fx["target"].is_file())
                self.assertIn("TARGET_SLOT_LEASE_ACTIVE", {g["code"] for g in parse_json_stdout(r_tgt)["failed_gates"]})
                tgt_lf.unlink()

            # System pid <= 4 rejected from vouching AND blocks target when overlapping
            low_tgt = self._write_slot_lease(fx["repo"], fx["slot"], 4, owner="sys-pid", task="low-pid")
            r_low = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--leases-dir", str(leases_dir),
                "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
            )
            self.assertEqual(r_low.returncode, 2, r_low.stdout + r_low.stderr)
            self.assertTrue(fx["target"].is_file())
            self.assertIn("TARGET_SLOT_LEASE_ACTIVE", {g["code"] for g in parse_json_stdout(r_low)["failed_gates"]})
            low_tgt.unlink()
        finally:
            self._terminate_proc(worker)

    def test_34_dehydrate_gate2_reparse_leases_dir_ancestor_lease_cli_args_open_handle_and_hardlink(self) -> None:
        fx = self._setup_dehydrate_fixture()
        tag = f"dw_fg_arg_{os.getpid()}_{int(time.time() * 1000) % 100000}"

        # 1) External reparse/junction ancestor in --leases-dir -> GATE2_INVALID_LEASES_DIR
        ext_real = self._tmp_root / "ext_leases_real"
        (ext_real / "nested").mkdir(parents=True)
        ext_link = self._tmp_root / "ext_leases_link"
        make_dir_link(ext_real, ext_link)
        r_rep = run_cli(
            "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
            "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
            "--command-template", "solver", "--engine-version", "v1.0",
            "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
            "--proof-ref", str(fx["proof"]), "--leases-dir", str(ext_link / "nested"),
            "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
        )
        self.assertEqual(r_rep.returncode, 2, r_rep.stdout + r_rep.stderr)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("GATE2_INVALID_LEASES_DIR", {g["code"] for g in parse_json_stdout(r_rep)["failed_gates"]})

        # 2) Active lease in ancestor dir above slot_dir -> TARGET_SLOT_LEASE_ACTIVE
        empty_leases = fx["repo"] / "artifacts" / "empty_leases"
        empty_leases.mkdir(parents=True)
        anc_lf = self._write_slot_lease(fx["repo"], fx["repo"] / "artifacts" / "runs", os.getpid(), owner="anc-worker", task="anc")
        r_anc = run_cli(
            "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
            "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
            "--command-template", "solver", "--engine-version", "v1.0",
            "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
            "--proof-ref", str(fx["proof"]), "--leases-dir", str(empty_leases),
            "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
        )
        self.assertEqual(r_anc.returncode, 2, r_anc.stdout + r_anc.stderr)
        self.assertTrue(fx["target"].is_file())
        self.assertIn("TARGET_SLOT_LEASE_ACTIVE", {g["code"] for g in parse_json_stdout(r_anc)["failed_gates"]})
        anc_lf.unlink()

        # 3) Full command-line argument matching (including Windows python -B -c ... --dw-worker-tag=<tag>)
        arg_worker = subprocess.Popen(
            [sys.executable, "-B", "-c", "import time; time.sleep(30)", f"--dw-worker-tag={tag}"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            r_arg = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--conflict-proc-substr", tag,
                "--receipt-dir", str(fx["receipt_dir"]), "--execute", "--json",
            )
            self.assertEqual(r_arg.returncode, 2, r_arg.stdout + r_arg.stderr)
            self.assertTrue(fx["target"].is_file())
            self.assertIn("GATE2_CONFLICT_PROCESS", {g["code"] for g in parse_json_stdout(r_arg)["failed_gates"]})
        finally:
            self._terminate_proc(arg_worker)

        # 4) Open file handle on target blocks dehydration (TARGET_FILE_HANDLE_OPEN)
        holder_code = (
            "import sys, time\n"
            "fh = open(sys.argv[1], 'rb')\n"
            "print('OPEN', flush=True)\n"
            "try:\n"
            "    time.sleep(30)\n"
            "finally:\n"
            "    fh.close()\n"
        )
        holder = subprocess.Popen(
            [sys.executable, "-B", "-c", holder_code, str(fx["target"])],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            assert holder.stdout is not None
            self.assertEqual(holder.stdout.readline().strip(), "OPEN")
            r_open = run_cli(
                "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
                "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
                "--command-template", "solver", "--engine-version", "v1.0",
                "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
                "--proof-ref", str(fx["proof"]), "--receipt-dir", str(fx["receipt_dir"]),
                "--execute", "--json",
            )
            self.assertEqual(r_open.returncode, 2, r_open.stdout + r_open.stderr)
            self.assertTrue(fx["target"].is_file())
            self.assertIn("TARGET_FILE_HANDLE_OPEN", {g["code"] for g in parse_json_stdout(r_open)["failed_gates"]})
        finally:
            self._terminate_proc(holder)

        # 5) Hardlinked target does not overcount physical reclaimed_bytes (st_nlink > 1)
        hardlink_copy = fx["repo"] / "artifacts" / "hardlink_keep.bin"
        os.link(fx["target"], hardlink_copy)
        r_hl = run_cli(
            "dehydrate", "--repo-root", str(fx["repo"]), "--slot-dir", str(fx["slot"]),
            "--target", "heavy_mesh.bin", "--preserve", "metrics.csv",
            "--command-template", "solver", "--engine-version", "v1.0",
            "--parameters-ref", str(fx["params"]), "--reproducibility-tier", "deterministic_recompute",
            "--proof-ref", str(fx["proof"]), "--receipt-dir", str(fx["receipt_dir"]),
            "--execute", "--json",
        )
        self.assertEqual(r_hl.returncode, 0, r_hl.stdout + r_hl.stderr)
        hl_data = parse_json_stdout(r_hl)
        self.assertEqual(hl_data["reclaimed_bytes"], 0)
        self.assertGreater(hl_data["logical_unlinked_bytes"], 0)
        self.assertTrue(hardlink_copy.is_file())


if __name__ == "__main__":
    loader = unittest.TestLoader()
    suite = loader.loadTestsFromTestCase(FileGovernanceTests)
    runner = unittest.TextTestRunner(verbosity=2, stream=sys.stdout)
    result = runner.run(suite)
    raise SystemExit(0 if result.wasSuccessful() else 1)
`;

function main() {
  assert(fs.existsSync(scriptPath), `Missing ${scriptPath}`);
  const scriptBytes = fs.readFileSync(scriptPath);
  assert(!scriptBytes.includes(0x0d), 'workspace_governance.py must use LF line endings only');

  const pythonExe = resolvePythonExecutable();
  assert(pythonExe, 'Python >= 3.9 interpreter is required to verify dw-file-governance CLI');

  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-fg-suite-'));
  const runnerPath = path.join(workRoot, 'run_suite.py');
  try {
    fs.writeFileSync(runnerPath, PYTHON_TEST_SUITE, 'utf8');
    const cleanEnv = { ...process.env };
    for (const key of [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_COMMON_DIR',
      'GIT_CEILING_DIRECTORIES',
    ]) {
      delete cleanEnv[key];
    }
    cleanEnv.PYTHONDONTWRITEBYTECODE = '1';
    cleanEnv.PYTHONIOENCODING = 'utf-8';
    cleanEnv.DW_PLUGIN_ROOT = pluginRoot;
    cleanEnv.PSModuleAnalysisCachePath = path.join(workRoot, 'ps-module-cache');

    const proc = childProcess.spawnSync(pythonExe, ['-B', runnerPath], {
      cwd: pluginRoot,
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 280000,
      windowsHide: true,
    });
    assert.strictEqual(proc.error, undefined, proc.error && proc.error.message);
    if (proc.stdout) process.stdout.write(proc.stdout);
    if (proc.stderr) process.stderr.write(proc.stderr);
    assert.strictEqual(proc.status, 0, `Python file-governance suite exited with ${proc.status}`);
    console.log('ok - 34/34 dw-file-governance CLI & contract tests passed');
  } finally {
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(workRoot));
    assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}

main();
