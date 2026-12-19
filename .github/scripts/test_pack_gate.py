#!/usr/bin/env python3
"""Tests for the npm tarball pack gate (Python stdlib only).

Run from the repository:
    python3 .github/scripts/test_pack_gate.py
"""
from __future__ import annotations

import io
import base64
import textwrap
from unittest.mock import patch
import hashlib
import json
import os
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import pack_gate  # noqa: E402

PKG = "@wuzicangjie/dsh-a2a"
VERSION = "0.1.1"
FILES = {
    "LICENSE": b"MIT License\n",
    "icon.svg": b"<svg/>\n",
    "README.md": b"# test\n",
    "client.js": b"console.log('client');\n",
    "cordis.patch.yml": b"patch: test\n",
    "index.js": b"export const value = 1;\n",
    "locale/en.json": b'{"en": true}\n',
    "locale/zh.json": b'{"zh": true}\n',
    "package.json": json.dumps(
        {"name": PKG, "version": VERSION, "private": False}, indent=2
    ).encode()
    + b"\n",
}


def add_file(tf: tarfile.TarFile, name: str, data: bytes) -> None:
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = 0o644
    tf.addfile(info, io.BytesIO(data))


def add_raw(
    tf: tarfile.TarFile,
    name: str,
    data: bytes = b"",
    type: bytes = tarfile.REGTYPE,
    linkname: str = "",
) -> None:
    info = tarfile.TarInfo(name)
    info.type = type
    info.linkname = linkname
    info.size = len(data)
    info.mode = 0o644
    tf.addfile(info, io.BytesIO(data) if type == tarfile.REGTYPE else None)


class PackGateTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(
            prefix="pack-gate-", dir=os.environ.get("TMPDIR") or None
        )
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.root = self.tmp / "repo"
        self.root.mkdir()
        for rel, data in FILES.items():
            path = self.root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)

    def pack(self, files=None, out=None) -> Path:
        out = Path(out or (self.tmp / "pkg.tgz"))
        with tarfile.open(out, "w:gz") as tf:
            for rel, data in (FILES if files is None else files).items():
                add_file(tf, "package/" + rel, data)
        return out

    def check(self, tarball: Path, tag: str | None = None):
        return pack_gate.validate(self.root, tarball, tag=tag)

    def test_good_tarball_passes(self):
        tarball = self.pack()
        summary = self.check(tarball)
        self.assertEqual(summary["name"], PKG)
        self.assertEqual(summary["version"], VERSION)
        self.assertEqual(len(summary["files"]), 9)
        self.assertEqual(summary["sha256"], hashlib.sha256(tarball.read_bytes()).hexdigest())

    def test_missing_file_rejected(self):
        files = dict(FILES)
        del files["index.js"]
        with self.assertRaisesRegex(pack_gate.GateError, "missing.*index\\.js|index\\.js.*missing"):
            self.check(self.pack(files))

    def test_extra_file_rejected(self):
        files = dict(FILES)
        files["extra.js"] = b"not packaged\n"
        with self.assertRaisesRegex(pack_gate.GateError, "unexpected.*extra\\.js|extra\\.js.*unexpected"):
            self.check(self.pack(files))

    def test_content_mismatch_rejected(self):
        files = dict(FILES)
        files["index.js"] = b"export const value = 2;\n"
        with self.assertRaisesRegex(pack_gate.GateError, "mismatch.*index\\.js|index\\.js.*mismatch"):
            self.check(self.pack(files))

    def test_non_regular_file_rejected(self):
        out = self.tmp / "symlink.tgz"
        with tarfile.open(out, "w:gz") as tf:
            for rel, data in FILES.items():
                if rel == "index.js":
                    continue
                add_file(tf, "package/" + rel, data)
            add_raw(
                tf,
                "package/index.js",
                type=tarfile.SYMTYPE,
                linkname="client.js",
            )
        with self.assertRaisesRegex(pack_gate.GateError, "non-regular|symlink|link"):
            self.check(out)

    def test_hardlink_rejected(self):
        out = self.tmp / "hardlink.tgz"
        with tarfile.open(out, "w:gz") as tf:
            for rel, data in FILES.items():
                if rel == "index.js":
                    continue
                add_file(tf, "package/" + rel, data)
            add_raw(
                tf,
                "package/index.js",
                type=tarfile.LNKTYPE,
                linkname="client.js",
            )
        with self.assertRaisesRegex(pack_gate.GateError, "non-regular|hardlink|link"):
            self.check(out)

    def test_path_traversal_rejected(self):
        out = self.tmp / "traversal.tgz"
        with tarfile.open(out, "w:gz") as tf:
            for rel, data in FILES.items():
                if rel == "index.js":
                    continue
                add_file(tf, "package/" + rel, data)
            add_raw(tf, "package/../index.js", FILES["index.js"])
        with self.assertRaisesRegex(pack_gate.GateError, "traversal|path|unexpected|invalid"):
            self.check(out)

    def test_absolute_path_rejected(self):
        out = self.tmp / "absolute.tgz"
        with tarfile.open(out, "w:gz") as tf:
            for rel, data in FILES.items():
                add_file(tf, "package/" + rel, data)
            add_raw(tf, "/tmp/evil.js", b"evil\n")
        with self.assertRaisesRegex(pack_gate.GateError, "absolute|path|unexpected|invalid"):
            self.check(out)

    def test_duplicate_member_rejected(self):
        out = self.tmp / "duplicate.tgz"
        with tarfile.open(out, "w:gz") as tf:
            for rel, data in FILES.items():
                add_file(tf, "package/" + rel, data)
            add_file(tf, "package/index.js", b"duplicate\n")
        with self.assertRaisesRegex(pack_gate.GateError, "duplicate|unexpected"):
            self.check(out)

    def test_unexpected_directory_rejected(self):
        out = self.tmp / "dir.tgz"
        with tarfile.open(out, "w:gz") as tf:
            for rel, data in FILES.items():
                add_file(tf, "package/" + rel, data)
            info = tarfile.TarInfo("package/extra/")
            info.type = tarfile.DIRTYPE
            info.mode = 0o755
            tf.addfile(info)
        with self.assertRaisesRegex(pack_gate.GateError, "directory|unexpected"):
            self.check(out)

    def test_allowed_intermediate_directories_pass(self):
        out = self.tmp / "allowed-dirs.tgz"
        with tarfile.open(out, "w:gz") as tf:
            for rel, data in FILES.items():
                add_file(tf, "package/" + rel, data)
            for directory in ("package/locale/",):
                info = tarfile.TarInfo(directory)
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                tf.addfile(info)
        summary = self.check(out)
        self.assertEqual(len(summary["files"]), 9)

    def test_tag_must_match_package_version(self):
        with self.assertRaisesRegex(pack_gate.GateError, "tag.*version|version.*tag"):
            self.check(self.pack(), tag="v0.2.0")

    def test_tag_must_be_stable(self):
        with self.assertRaisesRegex(pack_gate.GateError, "stable|semver|format|v[0-9]"):
            self.check(self.pack(), tag="v0.1.1-beta.0")

    def test_readback_requires_latest_and_matching_integrity(self):
        workflow = (HERE.parent / "workflows/publish.yml").read_text()
        script = textwrap.dedent(workflow.split("- name: Verify registry readback")[1]
                                 .split("<<'PY'\n")[1].split("\n          PY")[0])
        tarball = self.pack()
        sri = "sha512-" + base64.b64encode(hashlib.sha512(tarball.read_bytes()).digest()).decode()
        def run(latest, integrity):
            def fetch(request, timeout):
                version_url = request.full_url.split("?")[0].endswith("/" + VERSION)
                data = {"name": PKG, "version": VERSION, "dist": {"integrity": integrity}} if version_url else {
                    "name": PKG, "dist-tags": {"latest": latest}}
                return io.BytesIO(json.dumps(data).encode())
            with patch.object(sys, "argv", ["-", str(tarball)]), \
                    patch.dict(os.environ, {"REGISTRY": "https://registry.invalid/"}), \
                    patch("urllib.request.urlopen", side_effect=fetch), \
                    patch("builtins.print"), \
                    patch("time.monotonic", side_effect=[0, 500]):
                exec(compile(script, "publish-readback", "exec"), {})
        with self.assertRaisesRegex(SystemExit, "latest"):
            run("0.0.1", sri)
        with self.assertRaisesRegex(SystemExit, "integrity"):
            run(VERSION, "wrong")
        run(VERSION, sri)

    def test_manual_validation_without_tag_passes(self):
        summary = self.check(self.pack(), tag=None)
        self.assertEqual(summary["version"], VERSION)


if __name__ == "__main__":
    unittest.main(verbosity=2)