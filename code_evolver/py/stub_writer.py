#!/usr/bin/env python3
"""
Phase 0 Cross-Runtime Contract Stub.

Writes a valid manifest.json + CURRENT.json to the staging directory.
Used by the Node.js integration test to verify the IPC bridge works end-to-end.

Usage:
    python code_evolver/py/stub_writer.py --staging-dir .analysis_artifacts/.staging-test
"""

import argparse
import hashlib
import json
import os
import sys
import time


ANALYZER_VERSION = "0.1.0"


def compute_stub_snapshot_hash() -> str:
    """Compute a deterministic stub hash for testing."""
    h = hashlib.sha256(b"stub-snapshot-data\0test-fixture")
    return h.hexdigest()


def write_manifest(staging_dir: str) -> str:
    """Write manifest.json and return the snapshot hash."""
    snapshot_hash = compute_stub_snapshot_hash()

    manifest = {
        "header": {
            "schema_version": 1,
            "snapshot_hash": snapshot_hash,
            "base_snapshot_hash": None,
            "analyzer_version": ANALYZER_VERSION,
            "coverage": {
                "status": "complete",
                "scope": "Cross-runtime contract test fixture",
                "gaps": [],
            },
            "capabilities": {
                "python": {"cpg": True, "cfg": False, "ssa": False, "sbfl": False, "z3": False, "synthesis": False},
                "javascript": {"cpg": False, "cfg": False, "ssa": False, "sbfl": False, "z3": False, "synthesis": False},
                "jsx": {"cpg": False, "cfg": False, "ssa": False, "sbfl": False, "z3": False, "synthesis": False},
                "typescript": {"cpg": False, "cfg": False, "ssa": False, "sbfl": False, "z3": False, "synthesis": False},
                "go": {"cpg": False, "cfg": False, "ssa": False, "sbfl": False, "z3": False, "synthesis": False},
                "rust": {"cpg": False, "cfg": False, "ssa": False, "sbfl": False, "z3": False, "synthesis": False},
                "markdown": {"cpg": False, "cfg": False, "ssa": False, "sbfl": False, "z3": False, "synthesis": False},
                "config": {"cpg": False, "cfg": False, "ssa": False, "sbfl": False, "z3": False, "synthesis": False},
            },
        },
        "files": ["manifest.json"],
    }

    manifest_path = os.path.join(staging_dir, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    # Write heartbeat
    heartbeat_path = os.path.join(staging_dir, "heartbeat")
    with open(heartbeat_path, "w", encoding="utf-8") as f:
        f.write(str(int(time.time() * 1000)))

    return snapshot_hash


def main():
    parser = argparse.ArgumentParser(description="Phase 0 stub writer")
    parser.add_argument("--staging-dir", required=True, help="Staging directory path")
    args = parser.parse_args()

    staging_dir = args.staging_dir
    if not os.path.isdir(staging_dir):
        print(f"FATAL: Staging directory does not exist: {staging_dir}", file=sys.stderr)
        sys.exit(1)

    # Touch heartbeat every 2s (simulate a long-running analyzer)
    for _ in range(3):
        snapshot_hash = write_manifest(staging_dir)
        time.sleep(0.1)

    print(f"Wrote manifest with snapshot_hash: {snapshot_hash}")
    print("PYTHON_ANALYZER_COMPLETE")


if __name__ == "__main__":
    main()
