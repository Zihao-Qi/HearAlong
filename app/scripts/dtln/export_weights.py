#!/usr/bin/env python3
"""Export DTLN-aec 512 TFLite weights into compact binary bundles (default: fp16)."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import struct
from pathlib import Path

import numpy as np
from ai_edge_litert.tools import flatbuffer_utils

MAGIC = b"DTLN"
VERSION = 1

# Exact tensor indices from dtln_aec_512_{1,2}.tflite (verified against flatbuffer graph).
SPEC: list[tuple[str, int, int, tuple[int, ...], bool]] = [
    # (name, part, tensor_idx, shape, quantize_matrix)
    # Stage 1 vectors
    ("s1_ln_in_gamma", 1, 6, (257,), False),
    ("s1_ln_in_beta", 1, 7, (257,), False),
    ("s1_ln_lpb_gamma", 1, 8, (257,), False),
    ("s1_ln_lpb_beta", 1, 9, (257,), False),
    ("s1_lstm1_b", 1, 10, (2048,), False),
    ("s1_lstm2_b", 1, 11, (2048,), False),
    ("s1_dense_b", 1, 3, (257,), False),
    # Stage 1 matrices
    ("s1_lstm1_wx", 1, 19, (2048, 514), True),
    ("s1_lstm1_wh", 1, 20, (2048, 512), True),
    ("s1_lstm2_wx", 1, 17, (2048, 512), True),
    ("s1_lstm2_wh", 1, 18, (2048, 512), True),
    ("s1_dense_w", 1, 16, (257, 512), True),
    # Stage 2 vectors
    ("s2_ln_est_gamma", 2, 5, (512,), False),
    ("s2_ln_est_beta", 2, 6, (512,), False),
    ("s2_ln_lpb_gamma", 2, 7, (512,), False),
    ("s2_ln_lpb_beta", 2, 8, (512,), False),
    ("s2_lstm1_b", 2, 9, (2048,), False),
    ("s2_lstm2_b", 2, 10, (2048,), False),
    ("s2_dense_b", 2, 3, (512,), False),
    # Stage 2 matrices
    ("s2_enc_w", 2, 20, (512, 512), True),
    ("s2_lstm1_wx", 2, 18, (2048, 1024), True),
    ("s2_lstm1_wh", 2, 19, (2048, 512), True),
    ("s2_lstm2_wx", 2, 16, (2048, 512), True),
    ("s2_lstm2_wh", 2, 17, (2048, 512), True),
    ("s2_dense_w", 2, 15, (512, 512), True),
    ("s2_dec_w", 2, 22, (512, 512), True),
]


def load_tensor(model, tensor_idx: int, expected_shape: tuple[int, ...]) -> np.ndarray:
    sg = model.subgraphs[0]
    t = sg.tensors[tensor_idx]
    buf = model.buffers[t.buffer]
    arr = np.frombuffer(buf.data, dtype="<f4").copy()
    if arr.size != int(np.prod(expected_shape)):
        raise ValueError(
            f"Tensor {tensor_idx} size mismatch: got {arr.size}, expected {expected_shape}"
        )
    return arr.reshape(expected_shape)


def export_bundle(models: dict[int, object], dtype: str, out_path: Path) -> dict[str, int | str]:
    entries: list[dict[str, object]] = []
    payload = bytearray()

    def append_bytes(data: bytes) -> tuple[int, int]:
        # Align to 4 bytes so Float32Array / Uint16Array views work directly.
        pad = (-len(payload)) % 4
        if pad:
            payload.extend(b"\x00" * pad)
        offset = len(payload)
        payload.extend(data)
        return offset, len(data)

    for name, part, tidx, shape, is_mat in SPEC:
        arr = load_tensor(models[part], tidx, shape)
        if not is_mat or dtype == "fp32":
            off, nbytes = append_bytes(arr.astype("<f4").tobytes())
            entries.append({"name": name, "shape": list(shape), "dtype": "f32", "offset": off, "bytes": nbytes})
        elif dtype == "fp16":
            off, nbytes = append_bytes(arr.astype("<f2").tobytes())
            entries.append({"name": name, "shape": list(shape), "dtype": "f16", "offset": off, "bytes": nbytes})
        else:
            raise ValueError(f"Unsupported dtype: {dtype}")

    header = json.dumps({"version": VERSION, "mode": dtype, "tensors": entries}, separators=(",", ":")).encode("utf-8")
    # Pad header so payload starts on a 4-byte boundary.
    header_pad = (-(8 + len(header))) % 4
    header_padded = header + b" " * header_pad
    blob = MAGIC + struct.pack("<I", len(header_padded)) + header_padded + bytes(payload)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(blob)
    gz_len = len(gzip.compress(blob, compresslevel=6))
    return {
        "file": out_path.name,
        "dtype": dtype,
        "bytes": len(blob),
        "gzipBytes": gz_len,
        "sha256": hashlib.sha256(blob).hexdigest(),
    }


def main() -> None:
    app_dir = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description="Export DTLN-aec 512 weights to compact binary bundles.")
    parser.add_argument("--models-dir", type=Path, default=app_dir / "artifacts" / "dtln" / "models")
    parser.add_argument("--out-dir", type=Path, default=app_dir / "vendor" / "dtln-aec")
    parser.add_argument("--dtype", choices=("fp16", "fp32"), default="fp16")
    args = parser.parse_args()

    models = {
        1: flatbuffer_utils.read_model(str(args.models_dir / "dtln_aec_512_1.tflite")),
        2: flatbuffer_utils.read_model(str(args.models_dir / "dtln_aec_512_2.tflite")),
    }
    result = export_bundle(models, args.dtype, args.out_dir / f"dtln_aec_512_{args.dtype}.bin")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
