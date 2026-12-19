#!/usr/bin/env python3
"""Validate an npm tarball against the checked-out source tree.

The gate is intentionally strict: the tarball must contain exactly the
expected file set for its package, every member must be a regular file (or a
permitted directory), paths must be safe, and every file's bytes must match
the checkout.  When a tag is supplied it must be a stable vX.Y.Z tag equal to
the package version.

Usage:
  pack_gate.py --root DIR --tarball FILE [--tag TAG] [--summary-file FILE]

Exit status: 0 on success, 1 on a validation failure.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import re
import sys
import tarfile
from pathlib import Path, PurePosixPath

# The exact published file sets.  These are deliberately explicit rather than
# derived from package.json "files": a manifest glob must not be able to add a
# path to a release by accident.
EXPECTED = {
    "@wuzicangjie/dsh-a2a": {
        "LICENSE",
        "README.md",
        "client.js",
        "cordis.patch.yml",
        "icon.svg",
        "index.js",
        "locale/en.json",
        "locale/zh.json",
        "package.json",
    },
}

STABLE_TAG = re.compile(r"^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
SEMVER = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)
MAX_MEMBERS = 1000
MAX_UNCOMPRESSED = 512 * 1024 * 1024


class GateError(Exception):
    """A tarball/package validation failure."""


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _safe_rel(name: str) -> str:
    """Return the path relative to the npm package root, rejecting unsafe paths."""
    if not name:
        raise GateError("empty archive member name")
    if name.startswith("/") or name.startswith("\\"):
        raise GateError(f"absolute archive path: {name}")
    if "\\" in name:
        raise GateError(f"backslash in archive path: {name}")
    parts = name.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise GateError(f"unsafe archive path: {name}")
    return "/".join(parts)


def validate(root: str | Path, tarball: str | Path, tag: str | None = None) -> dict:
    root = Path(root).resolve()
    tarball = Path(tarball)
    if not root.is_dir():
        raise GateError(f"root is not a directory: {root}")
    if not tarball.is_file():
        raise GateError(f"tarball not found: {tarball}")

    manifest_path = root / "package.json"
    if not manifest_path.is_file():
        raise GateError("missing package.json in checkout")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise GateError(f"cannot read package.json: {exc}") from exc
    if not isinstance(manifest, dict):
        raise GateError("package.json is not an object")
    name = manifest.get("name")
    version = manifest.get("version")
    if not isinstance(name, str) or not name:
        raise GateError("package.json has no valid name")
    if not isinstance(version, str) or not SEMVER.fullmatch(version):
        raise GateError(f"package.json has invalid version: {version!r}")
    if manifest.get("private") is True:
        raise GateError("package is private; npm publish would reject it")

    expected = EXPECTED.get(name)
    if expected is None:
        raise GateError(f"no expected file set registered for package {name!r}")
    expected_set = set(expected)
    if len(expected_set) != len(expected):
        raise GateError("internal error: duplicate path in expected file set")

    if tag:
        if not STABLE_TAG.fullmatch(tag):
            raise GateError(f"tag {tag!r} is not a stable vX.Y.Z tag")
        if tag[1:] != version:
            raise GateError(
                f"tag {tag} does not match package version {version}"
            )

    data = tarball.read_bytes()
    if not data.startswith(b"\x1f\x8b"):
        raise GateError("tarball is not gzip-compressed")
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            members = archive.getmembers()
            if not members:
                raise GateError("tarball is empty")
            if len(members) > MAX_MEMBERS:
                raise GateError(f"tarball has too many members: {len(members)}")

            files: dict[str, tarfile.TarInfo] = {}
            dirs: set[str] = set()
            total = 0
            for member in members:
                if member.islnk() or member.issym():
                    raise GateError(
                        f"non-regular member: {member.name} "
                        f"({ 'symlink' if member.issym() else 'hardlink' })"
                    )
                if not (member.isfile() or member.isdir()):
                    raise GateError(
                        f"non-regular member: {member.name} (type {member.type!r})"
                    )
                if member.isdir():
                    rel = _safe_rel(member.name.rstrip("/"))
                    if rel == "package":
                        dirs.add("")
                        continue
                    if not rel.startswith("package/"):
                        raise GateError(f"unexpected directory: {member.name}")
                    dirs.add(rel[len("package/") :].rstrip("/"))
                    continue

                rel = _safe_rel(member.name)
                if not rel.startswith("package/"):
                    raise GateError(f"unexpected archive path: {member.name}")
                rel = rel[len("package/") :]
                if not rel:
                    raise GateError(f"unexpected archive path: {member.name}")
                if rel in files:
                    raise GateError(f"duplicate archive member: {member.name}")
                if rel in dirs:
                    raise GateError(f"file conflicts with directory: {member.name}")
                files[rel] = member
                total += member.size
                if total > MAX_UNCOMPRESSED:
                    raise GateError("tarball uncompressed size exceeds safety limit")

            allowed_dirs = {""}
            for path in expected_set:
                parent = PurePosixPath(path).parent
                while str(parent) != ".":
                    allowed_dirs.add(parent.as_posix())
                    parent = parent.parent
            unexpected_dirs = dirs - allowed_dirs
            if unexpected_dirs:
                raise GateError(
                    "unexpected directory entries: "
                    + ", ".join(sorted(d for d in unexpected_dirs if d))
                )

            missing = expected_set - files.keys()
            if missing:
                raise GateError("missing files: " + ", ".join(sorted(missing)))
            extra = files.keys() - expected_set
            if extra:
                raise GateError("unexpected files: " + ", ".join(sorted(extra)))

            for rel in sorted(expected_set):
                member = files[rel]
                extracted = archive.extractfile(member)
                if extracted is None:
                    raise GateError(f"cannot read archive member: package/{rel}")
                packed = extracted.read()
                disk = root / rel
                if not disk.is_file() or disk.is_symlink():
                    raise GateError(f"checked-out file missing: {rel}")
                unpacked = disk.read_bytes()
                if packed != unpacked:
                    raise GateError(f"content mismatch: {rel}")
    except (tarfile.TarError, EOFError, OSError) as exc:
        raise GateError(f"cannot read tarball: {exc}") from exc

    return {
        "name": name,
        "version": version,
        "tag": tag or None,
        "tarball": str(tarball),
        "tarball_name": tarball.name,
        "size": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "files": sorted(expected_set),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=".", help="checked-out package root")
    parser.add_argument("--tarball", required=True, help="npm tarball to validate")
    parser.add_argument("--tag", default="", help="stable vX.Y.Z git tag (omit for dispatch)")
    parser.add_argument("--summary-file", help="write the JSON summary here")
    args = parser.parse_args()
    try:
        summary = validate(args.root, args.tarball, args.tag or None)
    except GateError as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 1
    text = json.dumps(summary, indent=2, sort_keys=True) + "\n"
    if args.summary_file:
        Path(args.summary_file).write_text(text, encoding="utf-8")
    else:
        sys.stdout.write(text)
    print(
        f"OK {summary['name']}@{summary['version']}: {len(summary['files'])} files, "
        f"{summary['size']} bytes, sha256={summary['sha256']}",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())