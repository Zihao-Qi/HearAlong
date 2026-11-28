// Zero-dependency downloader for the DTLN-aec 512 fp16 weights release asset.
// Skips the network when the target file already matches expected size and SHA-256;
// otherwise downloads to a sibling temporary file, verifies size and SHA-256, and renames atomically.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DTLN_WEIGHTS_BYTES,
  DTLN_WEIGHTS_SHA256,
  DTLN_WEIGHTS_URL,
  defaultDtlnWeightsPath,
  verifyDtlnWeightsFile,
} from '../../src/dtln-aec.ts';

export type FetchDtlnWeightsOptions = {
  dest?: string;
  url?: string;
  expectedBytes?: number;
  expectedSha256?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  log?: (message: string) => void;
};

export type FetchDtlnWeightsResult = {
  status: 'up-to-date' | 'downloaded';
  path: string;
  bytes: number;
  sha256: string;
};

export async function fetchDtlnWeights(options: FetchDtlnWeightsOptions = {}): Promise<FetchDtlnWeightsResult> {
  const dest = options.dest ?? defaultDtlnWeightsPath();
  const url = options.url ?? DTLN_WEIGHTS_URL;
  const expectedBytes = options.expectedBytes ?? DTLN_WEIGHTS_BYTES;
  const expectedSha256 = options.expectedSha256 ?? DTLN_WEIGHTS_SHA256;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const log = options.log ?? ((message: string) => console.log(message));

  let existingInfo;
  try {
    existingInfo = await stat(dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    existingInfo = null;
  }

  if (existingInfo !== null) {
    if (!existingInfo.isFile()) {
      throw new Error(`Refusing to overwrite non-file path: ${dest}.`);
    }
    try {
      const verified = await verifyDtlnWeightsFile(dest, expectedBytes, expectedSha256);
      log(`DTLN weights up to date (${verified.bytes} bytes, sha256 ${verified.sha256}): ${verified.path}`);
      return { status: 'up-to-date', ...verified };
    } catch {
      // File exists but size or SHA-256 differs; re-download below.
    }
  }

  await mkdir(dirname(dest), { recursive: true });
  const tempPath = `${dest}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  let renamed = false;

  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        redirect: 'follow',
        headers: {
          'User-Agent': 'HearAlong-fetch-dtln',
          'Accept-Encoding': 'identity',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to fetch DTLN weights from ${url}: ${reason}`, { cause: error });
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Failed to download DTLN weights from ${url}: HTTP ${response.status} ${response.statusText}`.trim());
    }
    if (!response.body) {
      throw new Error(`Failed to download DTLN weights from ${url}: empty response body.`);
    }

    const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase() ?? '';
    const hasContentEncoding = contentEncoding !== '' && contentEncoding !== 'identity';
    const contentLengthHeader = response.headers.get('content-length');
    if (!hasContentEncoding && contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader)) {
      const declared = Number(contentLengthHeader);
      if (declared !== expectedBytes) {
        await response.body.cancel().catch(() => {});
        throw new Error(
          `DTLN weights download size mismatch from ${url}: server declared ${declared} bytes, expected ${expectedBytes} bytes.`,
        );
      }
    }

    const hash = createHash('sha256');
    let writtenBytes = 0;
    const handle = await open(tempPath, 'w', 0o644);
    try {
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          writtenBytes += value.byteLength;
          if (writtenBytes > expectedBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(
              `DTLN weights download exceeded expected size (${expectedBytes} bytes) from ${url}.`,
            );
          }
          hash.update(value);
          let offset = 0;
          while (offset < value.byteLength) {
            const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
            offset += bytesWritten;
          }
        }
      } finally {
        reader.releaseLock();
      }
      await handle.sync();
    } finally {
      await handle.close();
    }

    if (writtenBytes !== expectedBytes) {
      throw new Error(
        `DTLN weights download size mismatch from ${url}: received ${writtenBytes} bytes, expected ${expectedBytes} bytes.`,
      );
    }

    const actualSha256 = hash.digest('hex');
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `DTLN weights download SHA-256 mismatch from ${url}: got ${actualSha256}, expected ${expectedSha256}.`,
      );
    }

    await rename(tempPath, dest);
    renamed = true;
    log(`Downloaded DTLN weights (${writtenBytes} bytes, sha256 ${actualSha256}): ${dest}`);
    return { status: 'downloaded', path: dest, bytes: writtenBytes, sha256: actualSha256 };
  } finally {
    if (!renamed) {
      await rm(tempPath, { force: true }).catch(() => {});
    }
  }
}

async function main(): Promise<void> {
  if (process.argv.length > 2) {
    throw new Error('Usage: node --experimental-strip-types scripts/dtln/fetch-weights.ts');
  }
  await fetchDtlnWeights();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
