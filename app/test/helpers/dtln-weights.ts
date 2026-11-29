import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { defaultDtlnWeightsPath } from '../../src/dtln-aec.ts';

/** Fail with an actionable message if the DTLN weights release asset has not been fetched yet. */
export async function requireDtlnWeights(weightsPath = defaultDtlnWeightsPath()): Promise<string> {
  try {
    await access(weightsPath);
  } catch {
    assert.fail(
      `DTLN weights file is missing (${weightsPath}). Run "npm run fetch:dtln" in app/ to download it.`,
    );
  }
  return weightsPath;
}
