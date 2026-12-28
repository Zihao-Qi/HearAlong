import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { bin } from '../apple-speech.ts';
import { installPinned, pinnedBytes, pinnedWhole, type PinnedModel } from './pinned-files.ts';

// Nemotron 3 Diarization by NVIDIA, Core ML conversion by FluidInference, OpenMDW 1.1. Run by native/voices.swift.
const model: PinnedModel = {
  name: 'speaker names', stage: '.voices-', folder: 'monolithic/v2/', replace: true,
  base: 'https://huggingface.co/FluidInference/nemotron-3-diarization-coreml/resolve/25a90f97f254428d4b30374b76af9c74fdee8327/',
  files: [
    ['learnable_sil_emb.bin', 2048, 'd4417b3c0eabdf7c47032fac2b5b5a7ee83d819a6ddda8fd8eaf74e2b5cc4ac7'],
    ['monolithic/v2/Nemotron3Diarizer_fast128.mlmodelc/analytics/coremldata.bin', 243, 'a71e06616a3ae7bddef06ce5dfc7fe523a286e489f63a8da2fc4f1e940d560a4'],
    ['monolithic/v2/Nemotron3Diarizer_fast128.mlmodelc/coremldata.bin', 758, 'ebcca7245d8d774305752b9f2b79433ad1858f8a06df3b326e0ae6305d981d25'],
    ['monolithic/v2/Nemotron3Diarizer_fast128.mlmodelc/model.mil', 502794, 'e7c029a46d9f327bec4c47fc34e5d32ee2cec9ce596950af0c403d05146b4ead'],
    ['monolithic/v2/Nemotron3Diarizer_fast128.mlmodelc/weights/weight.bin', 198590592, 'e8c90d2d0e16787a420de6805fd5b7a95c116fac0163208b5bc4d8a9ae459ca4'],
  ],
};
export const voicesBytes = pinnedBytes(model);
export const voicesDirectory = (directory: string) => join(directory, 'models', 'nemotron-3-diarization-fast128');

export type VoicesModelStatus = { on: boolean; available: boolean; installed: boolean; megabytes: number; percent: number | null; error: string | null };
export type VoicesModelOptions = { helper?: string; helperArgs?: string[]; root?: string; fetchFile?: Parameters<typeof installPinned>[3] };

/** The model behind speaker names: downloaded when the user turns them on, used while they are on. */
export class VoicesModel {
  private directory: string;
  private on: () => boolean;
  private options: VoicesModelOptions;
  private installing: { stop: AbortController; done: Promise<void>; bytes: number } | null = null;
  private error: string | null = null;
  private closed = false;
  constructor(directory: string, on: () => boolean, options: VoicesModelOptions = {}) { this.directory = directory; this.on = on; this.options = options; }
  private get root() { return this.options.root ?? voicesDirectory(this.directory); }
  private get helper() { return this.options.helper ?? join(bin, 'voices'); }
  /** Verified when it was put in place; here only whether its files are still whole. */
  installed(): boolean {
    return this.options.root ? existsSync(this.options.root) : pinnedWhole(model, this.root);
  }
  command(): { file: string; args: string[] } | null {
    return this.on() && !this.closed && existsSync(this.helper) && this.installed() ? { file: this.helper, args: [...this.options.helperArgs ?? [], this.root] } : null;
  }
  get downloading() { return this.installing !== null; }
  status(): VoicesModelStatus {
    return { on: this.on(), available: existsSync(this.helper), installed: this.installed(), megabytes: Math.round(voicesBytes / 1_000_000),
      percent: this.installing ? Math.floor(this.installing.bytes / voicesBytes * 100) : null, error: this.error };
  }
  /** Turned on: its download, if it is still missing. Turned off: a download still running stops. */
  apply() {
    this.error = null;
    if (!this.on()) { this.installing?.stop.abort(); return; }
    if (this.closed || this.installing || this.installed()) return;
    const job = { stop: new AbortController(), bytes: 0, done: Promise.resolve() };
    this.installing = job;
    job.done = installPinned(model, this.root, job.stop.signal, this.options.fetchFile, bytes => { job.bytes = bytes; })
      .catch(error => { if (!job.stop.signal.aborted) this.error = `The download stopped: ${(error as Error).message.replace(/\.?$/, '.')}`; })
      .finally(() => { this.installing = null; if (job.stop.signal.aborted && this.on() && !this.closed) this.apply(); });
  }
  async close() { this.closed = true; this.installing?.stop.abort(); await this.installing?.done; }
}
