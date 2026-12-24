#!/usr/bin/env python3
"""Verify VS Code VSIX package metadata, version tag, and file allowlist."""

from __future__ import annotations

import argparse
import json
import pathlib
import stat
import sys
import zipfile

EXPECTED_PUBLISHER = "tinyalg"
EXPECTED_NAME = "llm-diff-applier"

REQUIRED_FILES = {
    "[Content_Types].xml",
    "extension.vsixmanifest",
    "extension/package.json",
    "extension/readme.md",
    "extension/changelog.md",
    "extension/LICENSE.txt",
    "extension/icon.png",
    "extension/out/extension.js",
    "extension/out/diffEngine.js",
}

OPTIONAL_FILES = {
    "extension/out/extension.js.map",
    "extension/out/diffEngine.js.map",
}

ALLOWED_FILES = REQUIRED_FILES | OPTIONAL_FILES


def normalize_posix_path(raw_path: str) -> str:
    parts = [p for p in pathlib.PurePosixPath(raw_path).parts if p not in ("/", ".")]
    return "/".join(parts)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--archive-dir",
        required=True,
        type=pathlib.Path,
        help="Directory containing the .vsix created by 'vsce package'",
    )
    parser.add_argument(
        "--expected-tag",
        default="",
        help="Git tag name (e.g. v0.1.0 or 0.1.0) to match against package.json",
    )
    parser.add_argument(
        "--github-output",
        type=pathlib.Path,
        default=None,
        help="Path to GITHUB_OUTPUT file to export 'archive=<path>'",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()

    # 1. ルート package.json と Git タグの整合性チェック
    with open("package.json", encoding="utf-8") as f:
        pkg_meta = json.load(f)

    pkg_name = str(pkg_meta.get("name", "")).strip()
    pkg_pub = str(pkg_meta.get("publisher", "")).strip()
    pkg_ver = str(pkg_meta.get("version", "")).strip()

    if pkg_name != EXPECTED_NAME or pkg_pub != EXPECTED_PUBLISHER:
        print(
            f"ERROR: Unexpected identity in package.json: {pkg_pub}.{pkg_name} "
            f"(expected {EXPECTED_PUBLISHER}.{EXPECTED_NAME})",
            file=sys.stderr,
        )
        return 1

    if args.expected_tag:
        raw_tag = args.expected_tag.strip()
        tag_ver = raw_tag.removeprefix("v")
        if pkg_ver != tag_ver:
            print(
                f"ERROR: Tag mismatch: git tag ({raw_tag}) != package.json ({pkg_ver})",
                file=sys.stderr,
            )
            return 1
        print(f"OK: Tag and package.json versions matched ({pkg_ver})")
    else:
        print(f"OK: Manifest version loaded ({pkg_ver})")

    # 2. .vsix アーカイブの特定とエントリ一覧取得
    archives = sorted(args.archive_dir.glob("*.vsix"))
    if len(archives) != 1:
        print(
            f"ERROR: Expected exactly 1 .vsix in {args.archive_dir}, "
            f"found: {[str(a) for a in archives]}",
            file=sys.stderr,
        )
        return 1
    archive_path = archives[0]

    files: set[str] = set()
    non_regular: list[str] = []
    packed_pkg_meta: dict | None = None

    with zipfile.ZipFile(archive_path, "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            norm = normalize_posix_path(info.filename)
            if not norm:
                continue
            if ".." in pathlib.PurePosixPath(info.filename).parts:
                non_regular.append(info.filename)
                continue
            unix_mode = info.external_attr >> 16
            if unix_mode and stat.S_ISLNK(unix_mode):
                non_regular.append(norm)
                continue
            files.add(norm)
            if norm == "extension/package.json":
                packed_pkg_meta = json.loads(zf.read(info).decode("utf-8"))

    print(f"Packed files in {archive_path.name}:")
    for name in sorted(files):
        print(f"  {name}")

    if non_regular:
        print(
            f"ERROR: Non-regular or unsafe paths in package: {sorted(non_regular)}",
            file=sys.stderr,
        )
        return 1

    # 3. 必須ファイル・allowlist 外ファイル・隠しファイルのチェック
    missing = sorted(REQUIRED_FILES - files)
    if missing:
        print(f"ERROR: Missing required files in VSIX: {missing}", file=sys.stderr)
        return 1

    unexpected = sorted(
        f
        for f in files
        if f not in ALLOWED_FILES
        or any(part.startswith(".") for part in pathlib.PurePosixPath(f).parts)
    )
    if unexpected:
        print(f"ERROR: Unexpected files in VSIX: {unexpected}", file=sys.stderr)
        return 1

    # 4. VSIX 内の package.json とルート package.json の一致確認
    if not packed_pkg_meta or str(packed_pkg_meta.get("version", "")).strip() != pkg_ver:
        print(
            "ERROR: Packed extension/package.json version does not match root package.json",
            file=sys.stderr,
        )
        return 1

    if args.github_output:
        with open(args.github_output, "a", encoding="utf-8") as out:
            out.write(f"archive={archive_path}\n")

    print(f"OK: VSIX contents verified ({archive_path})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
