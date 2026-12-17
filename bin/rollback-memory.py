#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
from pathlib import Path, PurePosixPath


SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
NODE_ID_RE = re.compile(r"^n[0-9]+$")
NON_NODE_FILES = {"tombstones.jsonl", "pending.jsonl", "review-log.jsonl"}
REPARSE_POINT = 0x400


class RollbackError(Exception):
    pass


def fail(message):
    raise RollbackError(message)


def reject_constant(value):
    raise ValueError("non-standard JSON constant: " + value)


def is_link_like(path, info=None):
    info = info or os.lstat(path)
    if stat.S_ISLNK(info.st_mode):
        return True
    if getattr(info, "st_file_attributes", 0) & REPARSE_POINT:
        return True
    is_junction = getattr(os.path, "isjunction", None)
    return bool(is_junction and is_junction(path))


def canonical(path):
    return os.path.normcase(os.path.realpath(os.path.abspath(path)))


def contains(parent, child):
    parent_key = canonical(parent)
    child_key = canonical(child)
    try:
        common = os.path.commonpath([parent_key, child_key])
    except ValueError:
        return False
    return common == parent_key


def safe_relative(path):
    if not path or "\\" in path or "\x00" in path or path.startswith("/"):
        return False
    if re.match(r"^[A-Za-z]:", path):
        return False
    return all(part not in ("", ".", "..") for part in path.split("/"))


def scan_error(error):
    raise error


def scan_tree(root, label):
    if not os.path.lexists(root):
        fail(f"{label} directory is missing: {root}")
    root_info = os.lstat(root)
    if is_link_like(root, root_info):
        fail(f"{label} root is a link or reparse point: {root}")
    if not stat.S_ISDIR(root_info.st_mode):
        fail(f"{label} root is not a directory: {root}")
    files = {}
    for current, dirnames, filenames in os.walk(root, topdown=True, followlinks=False, onerror=scan_error):
        current_path = Path(current)
        dirnames.sort()
        filenames.sort()
        for name in dirnames:
            entry = current_path / name
            info = os.lstat(entry)
            if is_link_like(entry, info) or not stat.S_ISDIR(info.st_mode):
                fail(f"{label} contains an unsupported directory entry: {entry}")
        for name in filenames:
            entry = current_path / name
            info = os.lstat(entry)
            if is_link_like(entry, info):
                fail(f"{label} contains a link or reparse point: {entry}")
            if not stat.S_ISREG(info.st_mode) or info.st_nlink > 1:
                fail(f"{label} contains a non-regular file: {entry}")
            files[entry.relative_to(root).as_posix()] = entry
    return files


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        while True:
            chunk = stream.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def hash_files(files):
    return {relative: sha256_file(files[relative]) for relative in sorted(files)}


def load_manifest(path):
    if not os.path.lexists(path):
        fail(f"manifest is missing: {path}")
    info = os.lstat(path)
    if is_link_like(path, info) or not stat.S_ISREG(info.st_mode):
        fail(f"manifest must be a regular file: {path}")
    try:
        text = Path(path).read_bytes().decode("utf-8-sig")
    except (OSError, UnicodeDecodeError) as exc:
        fail(f"manifest is unreadable: {exc}")

    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                fail(f"manifest contains a duplicate key: {key}")
            result[key] = value
        return result

    try:
        manifest = json.loads(
            text, object_pairs_hook=unique_object, parse_constant=reject_constant
        )
    except RollbackError:
        raise
    except ValueError as exc:
        fail(f"manifest is not valid JSON: {exc}")
    if not isinstance(manifest, dict):
        fail("manifest must be a JSON object")

    seen = {}
    validated = {}
    for relative, expected in manifest.items():
        if not isinstance(relative, str) or not safe_relative(relative):
            fail(f"manifest contains an unsafe relative path: {relative!r}")
        normalized = os.path.normcase(relative)
        if normalized in seen:
            fail(f"manifest paths overlap by case: {seen[normalized]} and {relative}")
        seen[normalized] = relative
        if not isinstance(expected, str) or not SHA256_RE.fullmatch(expected):
            fail(f"manifest hash is invalid for {relative}")
        validated[relative] = expected.lower()
    return validated


def parse_jsonl(path, label, require_node_id=False):
    try:
        raw = path.read_bytes()
    except OSError as exc:
        fail(f"{label} is unreadable: {exc}")
    rows = []
    for number, line in enumerate(raw.split(b"\n"), 1):
        if number == 1 and line.startswith(b"\xef\xbb\xbf"):
            line = line[3:]
        if not line.strip():
            continue
        try:
            text = line.decode("utf-8")
            row = json.loads(text, parse_constant=reject_constant)
        except (UnicodeDecodeError, ValueError) as exc:
            fail(f"{label} line {number} is invalid JSON: {exc}")
        if not isinstance(row, dict):
            fail(f"{label} line {number} is not a JSON object")
        if require_node_id:
            node_id = row.get("id")
            if not isinstance(node_id, str) or not NODE_ID_RE.fullmatch(node_id):
                fail(f"{label} line {number} has an invalid native node ID")
        rows.append(row)
    return rows


def is_node_file(relative):
    parts = PurePosixPath(relative).parts
    return (
        len(parts) == 2
        and parts[0] == "nodes"
        and parts[1].endswith(".jsonl")
        and parts[1] not in NON_NODE_FILES
    )


def is_append_only(relative):
    return is_node_file(relative) or relative in (
        "nodes/tombstones.jsonl",
        "annotations.jsonl",
    )


def json_equal(left, right):
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return left == right
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(
            json_equal(left[key], right[key]) for key in left
        )
    if isinstance(left, list):
        return len(left) == len(right) and all(
            json_equal(a, b) for a, b in zip(left, right)
        )
    return left == right


def audit_records(cold_files, active_files):
    cold_nodes = {}
    for relative in sorted(cold_files):
        if not is_node_file(relative):
            continue
        for row in parse_jsonl(cold_files[relative], f"cold {relative}", True):
            node_id = row["id"]
            if node_id in cold_nodes:
                fail(f"cold library contains duplicate native node ID: {node_id}")
            cold_nodes[node_id] = row

    active_nodes = {}
    for relative in sorted(active_files):
        if not is_node_file(relative):
            continue
        for row in parse_jsonl(active_files[relative], f"active {relative}", True):
            node_id = row["id"]
            if node_id in active_nodes:
                fail(f"active library contains duplicate native node ID: {node_id}")
            active_nodes[node_id] = row

    for node_id, cold_row in cold_nodes.items():
        active_row = active_nodes.get(node_id)
        if active_row is None:
            fail(f"active library lost baseline native node ID: {node_id}")
        if not json_equal(cold_row, active_row):
            fail(f"active library conflicts with baseline native node ID: {node_id}")

    if not cold_nodes:
        fail("No baseline nodes found, check the library roots")
    for files, label, nodes in ((cold_files, "cold", cold_nodes), (active_files, "active", active_nodes)):
        for relative in ("nodes/tombstones.jsonl", "annotations.jsonl"):
            if relative in files:
                for row in parse_jsonl(files[relative], f"{label} {relative}", True):
                    if row["id"] not in nodes or (row.get("supersededBy") and row["supersededBy"] not in nodes):
                        fail(f"{label} dangling reference in {relative}: {row['id']}")

    for relative in sorted(cold_files):
        if not is_append_only(relative):
            continue
        if relative not in active_files:
            fail(f"active library lost baseline append-only file: {relative}")
        cold_bytes = cold_files[relative].read_bytes()
        active_bytes = active_files[relative].read_bytes()
        if not active_bytes.startswith(cold_bytes):
            fail(f"active file rewrote or removed baseline bytes: {relative}")

    return len(cold_nodes), len(active_nodes)


def destination(root, relative):
    return Path(root).joinpath(*PurePosixPath(relative).parts)


def copy_exact(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, target, follow_symlinks=False)


def copy_tree(files, target_root):
    root = Path(target_root)
    root.mkdir(parents=True, exist_ok=False)
    for relative in sorted(files):
        copy_exact(files[relative], destination(root, relative))


def build_stage(active_root, cold_files, snapshot_files, hashes):
    stage = Path(tempfile.mkdtemp(prefix=f".{active_root.name}.rollback-stage-", dir=active_root.parent))
    # Apply only the verified suffix for append-only ledgers. Other files follow
    # the captured state, including deletions. Keep the stage on failure.
    for relative, source in snapshot_files.items():
        target = destination(stage, relative)
        if is_append_only(relative) and relative in cold_files:
            copy_exact(cold_files[relative], target)
            with source.open("rb") as incoming, target.open("ab") as output:
                incoming.seek(target.stat().st_size)
                shutil.copyfileobj(incoming, output)
        else:
            copy_exact(source, target)
    for directory in active_root.rglob("*"):
        if directory.is_dir():
            (stage / directory.relative_to(active_root)).mkdir(parents=True, exist_ok=True)
    if hash_files(scan_tree(stage, "stage")) != hashes:
        fail("Staged bytes do not match verified active snapshot")
    return stage


def replace_active(active_root, stage_root, archive, hashes):
    if os.path.lexists(archive):
        fail(f"Archive already exists: {archive}")
    os.rename(active_root, archive)
    try:
        if hash_files(scan_tree(archive, "retained original")) != hashes:
            fail("Late write detected during rollback")
        os.rename(stage_root, active_root)
    except BaseException:
        if os.path.lexists(active_root):
            fail(f"Active path recreated by a writer. Original preserved at {archive}")
        os.rename(archive, active_root)
        raise


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description="Verify and atomically preserve a MemoryCore rollback library."
    )
    parser.add_argument("--cold", required=True)
    parser.add_argument("--active", required=True)
    parser.add_argument("--evidence", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--quiesced", action="store_true")
    return parser.parse_args(argv)


def run(args):
    if not args.quiesced:
        fail("writers must be stopped and --quiesced confirmed")

    cold = Path(os.path.abspath(args.cold))
    active = Path(os.path.abspath(args.active))
    evidence = Path(os.path.abspath(args.evidence))
    manifest_path = Path(os.path.abspath(args.manifest))

    if os.path.lexists(evidence):
        fail(f"evidence directory must be fresh: {evidence}")
    if contains(cold, active) or contains(active, cold):
        fail("cold and active directories overlap")
    if contains(active, evidence) or contains(cold, evidence):
        fail("evidence directory overlaps library data")
    if contains(cold, manifest_path) or contains(active, manifest_path):
        fail("manifest must be external to cold and active libraries")
    if contains(evidence, manifest_path):
        fail("manifest cannot be inside the fresh evidence directory")

    manifest = load_manifest(manifest_path)
    cold_files = scan_tree(cold, "cold")
    active_files = scan_tree(active, "active")
    if set(cold_files) != set(manifest):
        missing = sorted(set(manifest) - set(cold_files))
        extra = sorted(set(cold_files) - set(manifest))
        fail(f"cold file set mismatch; missing={missing} extra={extra}")
    for relative in sorted(manifest):
        if sha256_file(cold_files[relative]) != manifest[relative]:
            fail(f"cold checksum mismatch: {relative}")

    active_hashes = hash_files(active_files)

    evidence.mkdir(parents=True, exist_ok=False)
    snapshot = evidence / "active-snapshot"
    copy_tree(active_files, snapshot)
    snapshot_files = scan_tree(snapshot, "evidence snapshot")
    snapshot_hashes = hash_files(snapshot_files)
    if snapshot_hashes != active_hashes:
        fail("evidence snapshot does not preserve active bytes")

    (evidence / "active-sha256.json").write_text(json.dumps(active_hashes, indent=2), encoding="utf8")
    try:
        cold_node_count, active_node_count = audit_records(cold_files, snapshot_files)
    except RollbackError as exc:
        (evidence / "conflict.json").write_text(json.dumps({"reason": str(exc)}), encoding="utf8")
        raise
    stage = build_stage(active, cold_files, snapshot_files, active_hashes)
    if hash_files(scan_tree(cold, "cold")) != manifest:
        fail("Cold backup changed while staging")
    if hash_files(scan_tree(active, "active")) != active_hashes:
        fail("Active library changed after quiescence confirmation")
    archive = stage.with_name(stage.name + ".original")
    recovery = {"active": str(active), "original": str(archive), "stage": str(stage),
                "snapshot": str(snapshot), "coldNodes": cold_node_count, "activeNodes": active_node_count}
    with (evidence / "recovery.json").open("x", encoding="utf8") as handle:
        json.dump(recovery, handle, indent=2)
        handle.flush()
        os.fsync(handle.fileno())
    replace_active(active, stage, archive, active_hashes)

    print(
        f"ROLLBACK_OK active={active} evidence={evidence} "
        f"cold_nodes={cold_node_count} active_nodes={active_node_count}"
    )


def main(argv=None):
    try:
        run(parse_args(argv))
        return 0
    except RollbackError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    except OSError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
