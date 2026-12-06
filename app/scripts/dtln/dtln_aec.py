#!/usr/bin/env python3
"""Offline single-threaded DTLN-aec inference on 16 kHz mono f32le files."""
from __future__ import annotations

import os

# Pin single-threaded execution before importing numpy or TFLite runtime.
os.environ["OMP_NUM_THREADS"] = "1"
os.environ["OPENBLAS_NUM_THREADS"] = "1"
os.environ["MKL_NUM_THREADS"] = "1"
os.environ["VECLIB_MAXIMUM_THREADS"] = "1"
os.environ["NUMEXPR_NUM_THREADS"] = "1"
os.environ["CUDA_VISIBLE_DEVICES"] = ""

import argparse
import json
import time
from pathlib import Path

import numpy as np
from ai_edge_litert.interpreter import Interpreter

EXPECTED_SAMPLE_RATE = 16000
BLOCK_LEN = 512
BLOCK_SHIFT = 128


def read_f32(path: Path) -> np.ndarray:
    size = path.stat().st_size
    if size == 0 or size % 4 != 0:
        raise ValueError(f"{path}: expected nonempty f32le mono PCM (got {size} bytes).")
    data = np.fromfile(path, dtype="<f4")
    if not np.all(np.isfinite(data)) or np.max(np.abs(data)) > 1.0:
        raise ValueError(f"{path}: PCM samples must be finite and in [-1, 1].")
    return data.astype(np.float32, copy=False)


def run_dtln_aec(
    mic: np.ndarray,
    ref: np.ndarray,
    model_prefix: Path,
    sample_rate: int = EXPECTED_SAMPLE_RATE,
) -> tuple[np.ndarray, dict[str, float | int | bool | str]]:
    if sample_rate != EXPECTED_SAMPLE_RATE:
        raise ValueError(f"DTLN-aec requires {EXPECTED_SAMPLE_RATE} Hz audio, got {sample_rate} Hz.")
    if len(mic) == 0 or len(mic) != len(ref):
        raise ValueError(f"mic ({len(mic)}) and ref ({len(ref)}) must be nonempty and equal length.")

    part1 = Path(f"{model_prefix}_1.tflite")
    part2 = Path(f"{model_prefix}_2.tflite")
    if not part1.is_file() or not part2.is_file():
        raise FileNotFoundError(f"Missing model files: {part1} / {part2}")

    t_total_start = time.perf_counter()
    interpreter_1 = Interpreter(model_path=str(part1), num_threads=1)
    interpreter_1.allocate_tensors()
    interpreter_2 = Interpreter(model_path=str(part2), num_threads=1)
    interpreter_2.allocate_tensors()

    in1 = interpreter_1.get_input_details()
    out1 = interpreter_1.get_output_details()
    in2 = interpreter_2.get_input_details()
    out2 = interpreter_2.get_output_details()

    if tuple(in1[0]["shape"]) != (1, 1, 257) or tuple(in1[2]["shape"]) != (1, 1, 257):
        raise ValueError(f"Unexpected stage-1 input shapes: {[d['shape'].tolist() for d in in1]}")
    if tuple(in2[0]["shape"]) != (1, 1, 512) or tuple(in2[2]["shape"]) != (1, 1, 512):
        raise ValueError(f"Unexpected stage-2 input shapes: {[d['shape'].tolist() for d in in2]}")

    n = len(mic)
    pad_len = BLOCK_LEN - BLOCK_SHIFT
    padding = np.zeros(pad_len, dtype=np.float32)
    audio = np.concatenate((padding, mic, padding))
    lpb = np.concatenate((padding, ref, padding))

    states_1 = np.zeros(in1[1]["shape"], dtype=np.float32)
    states_2 = np.zeros(in2[1]["shape"], dtype=np.float32)
    out_file = np.zeros(len(audio), dtype=np.float32)
    in_buffer = np.zeros(BLOCK_LEN, dtype=np.float32)
    in_buffer_lpb = np.zeros(BLOCK_LEN, dtype=np.float32)
    out_buffer = np.zeros(BLOCK_LEN, dtype=np.float32)

    num_blocks = (len(audio) - pad_len) // BLOCK_SHIFT

    t_compute_start = time.perf_counter()
    for idx in range(num_blocks):
        start = idx * BLOCK_SHIFT
        stop = start + BLOCK_SHIFT
        in_buffer[:-BLOCK_SHIFT] = in_buffer[BLOCK_SHIFT:]
        in_buffer[-BLOCK_SHIFT:] = audio[start:stop]
        in_buffer_lpb[:-BLOCK_SHIFT] = in_buffer_lpb[BLOCK_SHIFT:]
        in_buffer_lpb[-BLOCK_SHIFT:] = lpb[start:stop]

        in_block_fft = np.fft.rfft(in_buffer).astype(np.complex64)
        in_mag = np.abs(in_block_fft).reshape(1, 1, -1).astype(np.float32)
        lpb_mag = np.abs(np.fft.rfft(in_buffer_lpb)).reshape(1, 1, -1).astype(np.float32)

        interpreter_1.set_tensor(in1[0]["index"], in_mag)
        interpreter_1.set_tensor(in1[2]["index"], lpb_mag)
        interpreter_1.set_tensor(in1[1]["index"], states_1)
        interpreter_1.invoke()
        out_mask = interpreter_1.get_tensor(out1[0]["index"])
        states_1 = interpreter_1.get_tensor(out1[1]["index"])

        estimated_block = np.fft.irfft(in_block_fft * out_mask).reshape(1, 1, -1).astype(np.float32)
        in_lpb = in_buffer_lpb.reshape(1, 1, -1).astype(np.float32)

        interpreter_2.set_tensor(in2[1]["index"], states_2)
        interpreter_2.set_tensor(in2[0]["index"], estimated_block)
        interpreter_2.set_tensor(in2[2]["index"], in_lpb)
        interpreter_2.invoke()
        out_block = interpreter_2.get_tensor(out2[0]["index"])
        states_2 = interpreter_2.get_tensor(out2[1]["index"])

        out_buffer[:-BLOCK_SHIFT] = out_buffer[BLOCK_SHIFT:]
        out_buffer[-BLOCK_SHIFT:] = 0.0
        out_buffer += np.squeeze(out_block)
        out_file[start:stop] = out_buffer[:BLOCK_SHIFT]

    compute_seconds = time.perf_counter() - t_compute_start
    total_seconds = time.perf_counter() - t_total_start

    predicted = out_file[pad_len : pad_len + n].copy()
    if not np.all(np.isfinite(predicted)):
        raise RuntimeError("DTLN-aec produced nonfinite samples.")

    peak = float(np.max(np.abs(predicted)))
    scaled = False
    if peak > 1.0:
        predicted *= np.float32(0.99 / peak)
        scaled = True

    duration_seconds = n / float(sample_rate)
    stats = {
        "modelPrefix": str(model_prefix),
        "samples": int(n),
        "sampleRate": int(sample_rate),
        "durationSeconds": duration_seconds,
        "computeSeconds": compute_seconds,
        "realTimeFactor": compute_seconds / duration_seconds,
        "totalSeconds": total_seconds,
        "totalRealTimeFactor": total_seconds / duration_seconds,
        "inputRms": float(np.sqrt(np.mean(mic.astype(np.float64) ** 2))),
        "refRms": float(np.sqrt(np.mean(ref.astype(np.float64) ** 2))),
        "outputRms": float(np.sqrt(np.mean(predicted.astype(np.float64) ** 2))),
        "peak": peak,
        "scaledForClipping": scaled,
    }
    return predicted.astype("<f4", copy=False), stats


def main() -> None:
    parser = argparse.ArgumentParser(description="Run DTLN-aec on 16 kHz mono f32le PCM.")
    parser.add_argument("--mic", type=Path, required=True)
    parser.add_argument("--ref", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--model-prefix", type=Path, required=True)
    parser.add_argument("--sample-rate", type=int, default=EXPECTED_SAMPLE_RATE)
    args = parser.parse_args()

    mic = read_f32(args.mic)
    ref = read_f32(args.ref)
    cleaned, stats = run_dtln_aec(mic, ref, args.model_prefix, sample_rate=args.sample_rate)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    cleaned.tofile(args.out)
    print(json.dumps(stats))


if __name__ == "__main__":
    main()
