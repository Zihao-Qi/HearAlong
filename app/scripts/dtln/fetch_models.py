#!/usr/bin/env python3
"""Download pinned pretrained DTLN-aec TFLite models and verify SHA-256 checksums."""
from __future__ import annotations

import argparse
import hashlib
import json
import urllib.request
from pathlib import Path

PINNED_COMMIT = "9d24e128b4f409db18227b8babb343016625921f"
BASE_URL = f"https://raw.githubusercontent.com/breizhn/DTLN-aec/{PINNED_COMMIT}"

FILES: dict[str, dict[str, str | int]] = {
    "LICENSE": {
        "repo_path": "LICENSE",
        "sha256": "aa95acd8c8a7341bfcdb2823694dcbb27a2a4143e860bb52db1ff0f29c85e5a1",
        "bytes": 1075,
    },
    "dtln_aec_512_1.tflite": {
        "repo_path": "pretrained_models/dtln_aec_512_1.tflite",
        "sha256": "569f7c3cfac96b1e093229c3ca10b5d892f5b1906105b644e457f8245b4f7383",
        "bytes": 17358136,
    },
    "dtln_aec_512_2.tflite": {
        "repo_path": "pretrained_models/dtln_aec_512_2.tflite",
        "sha256": "fb423d867ab25d5f4716bd369c7126b6c84926175c019b832e71bf21de0e9907",
        "bytes": 24163668,
    },
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_file(dest_dir: Path, name: str, spec: dict[str, str | int]) -> dict[str, str | int]:
    dest = dest_dir / name
    url = f"{BASE_URL}/{spec['repo_path']}"
    expected_sha = str(spec["sha256"])
    expected_bytes = int(spec["bytes"])

    if dest.exists():
        actual_sha = sha256_file(dest)
        actual_bytes = dest.stat().st_size
        if actual_sha != expected_sha or actual_bytes != expected_bytes:
            raise RuntimeError(
                f"Checksum/size mismatch for existing {dest}: "
                f"got {actual_sha} ({actual_bytes} B), expected {expected_sha} ({expected_bytes} B)"
            )
        status = "verified"
    else:
        tmp = dest.with_suffix(dest.suffix + ".part")
        try:
            with urllib.request.urlopen(url, timeout=60) as resp, tmp.open("wb") as out:
                while chunk := resp.read(1024 * 1024):
                    out.write(chunk)
            actual_sha = sha256_file(tmp)
            actual_bytes = tmp.stat().st_size
            if actual_sha != expected_sha or actual_bytes != expected_bytes:
                raise RuntimeError(
                    f"Checksum/size mismatch for downloaded {url}: "
                    f"got {actual_sha} ({actual_bytes} B), expected {expected_sha} ({expected_bytes} B)"
                )
            tmp.replace(dest)
        finally:
            if tmp.exists():
                tmp.unlink()
        status = "downloaded"

    return {
        "name": name,
        "url": url,
        "sha256": expected_sha,
        "bytes": expected_bytes,
        "status": status,
    }


def main() -> None:
    default_dir = Path(__file__).resolve().parents[2] / "artifacts" / "dtln" / "models"
    parser = argparse.ArgumentParser(description="Fetch and verify DTLN-aec 512 pretrained models.")
    parser.add_argument("--out-dir", type=Path, default=default_dir)
    args = parser.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    records = [ensure_file(args.out_dir, name, spec) for name, spec in FILES.items()]
    manifest = {
        "repo": "https://github.com/breizhn/DTLN-aec",
        "commit": PINNED_COMMIT,
        "license": "MIT",
        "files": records,
    }
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
