# Vendored DTLN-aec 512 weights

Pretrained 512-unit [DTLN-aec](https://github.com/breizhn/DTLN-aec) acoustic echo cancellation weights (Westhausen & Meyer, ICASSP 2021), converted from the upstream float32 TFLite files into a single compact binary bundle with IEEE-754 float16 2D weight matrices and float32 1D vectors (biases and LayerNorm parameters). Loaded at runtime by [`app/src/dtln-aec.ts`](../../src/dtln-aec.ts) with SHA-256 verification before use.

The binary (`dtln_aec_512_fp16.bin`, ~20.8 MB) is **not committed to git** (the repository's privacy guard blocks files over 2 MB). Instead, it is published as a GitHub release asset and bundled into the packaged desktop app at build time.

## Fetching the weights

- **Release asset URL:** `https://github.com/Zihao-Qi/HearAlong/releases/download/dtln-aec-weights-v1/dtln_aec_512_fp16.bin`
- **Size:** `20,768,980` bytes
- **SHA-256:** `5cacba821f291f2996d86aabe361130027dfa74eef91ae7e475aa3f166b6158b`

Before running tests or packaging locally, download and verify the weights file:

```sh
cd app && npm run fetch:dtln
```

The script (`app/scripts/dtln/fetch-weights.ts`) is zero-dependency: it skips the network if `app/vendor/dtln-aec/dtln_aec_512_fp16.bin` already matches the expected size and SHA-256, verifies size and SHA-256 on download, and writes atomically via a temporary file and rename.

## Provenance

- **Upstream repository:** `https://github.com/breizhn/DTLN-aec`
- **Pinned commit:** `9d24e128b4f409db18227b8babb343016625921f`
- **License:** MIT License (Copyright (c) 2020 Nils L. Westhausen) — see [`LICENSE`](LICENSE) and [`THIRD-PARTY-LICENSES/LICENSE-dtln-aec.txt`](../../../THIRD-PARTY-LICENSES/LICENSE-dtln-aec.txt) (`sha256: aa95acd8c8a7341bfcdb2823694dcbb27a2a4143e860bb52db1ff0f29c85e5a1`).

### Upstream source files

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `pretrained_models/dtln_aec_512_1.tflite` | 17,358,136 | `569f7c3cfac96b1e093229c3ca10b5d892f5b1906105b644e457f8245b4f7383` |
| `pretrained_models/dtln_aec_512_2.tflite` | 24,163,668 | `fb423d867ab25d5f4716bd369c7126b6c84926175c019b832e71bf21de0e9907` |

### Vendored bundle

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `dtln_aec_512_fp16.bin` | 20,768,980 | `5cacba821f291f2996d86aabe361130027dfa74eef91ae7e475aa3f166b6158b` |

## Regenerating

From the repository root, using Python 3.12 and the conversion scripts in [`app/scripts/dtln/`](../../scripts/dtln/):

```sh
python3 -m venv app/artifacts/dtln/.venv
app/artifacts/dtln/.venv/bin/pip install -r app/scripts/dtln/requirements.txt
app/artifacts/dtln/.venv/bin/python app/scripts/dtln/fetch_models.py
app/artifacts/dtln/.venv/bin/python app/scripts/dtln/export_weights.py \
  --models-dir app/artifacts/dtln/models \
  --out-dir app/vendor/dtln-aec \
  --dtype fp16
```
