import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Only these stable IDs are saved in settings. Absolute GGUF paths remain unchanged.
export const APPLE_SPEECH = 'apple-speech:en-US';
export const APPLE_NAME = 'Apple Speech (US English)';
export const APPLE_CHINESE = 'apple-speech:zh-CN';
export const APPLE_BILINGUAL = 'apple-speech:zh-CN+en-US';
export const ULTRA = 'coreml:parakeet-ultra';
export const nativeModels = [
  { id: APPLE_BILINGUAL, name: 'Apple Speech (Mandarin + English · 中英双语)', locales: ['zh-CN', 'en-US'] },
  { id: APPLE_SPEECH, name: APPLE_NAME, locales: ['en-US'] },
  { id: APPLE_CHINESE, name: 'Apple Speech (Mandarin Chinese · 简体中文)', locales: ['zh-CN'] },
  { id: ULTRA, name: 'Parakeet Ultra (Core ML)', locales: null },
] as const;
export type NativeModel = typeof nativeModels[number];
export const ultraDirectory = (directory: string) => join(directory, 'models', 'parakeet-ultra-coreml');
export const bin = fileURLToPath(new URL(process.env.HEARALONG_PACKAGED === '1' ? '../../bin/' : '../artifacts/bin/', import.meta.url));
export function helper(model: NativeModel) { return join(bin, model.id === ULTRA ? 'parakeet-ultra' : 'apple-speech'); }
export function hasHelper(model: NativeModel) {
  return process.platform === 'darwin' && process.arch === 'arm64' && existsSync(helper(model));
}
// Carry the server's data root to both kinds of isolated worker, not a process-wide setting.
export function workerKey(model: NativeModel, directory: string) {
  return model.id === ULTRA ? `${ULTRA}:${ultraDirectory(directory)}` : model.id;
}
export function nativeWorker(selection: string) {
  const prefix = `${ULTRA}:`;
  const directory = selection.startsWith(prefix) ? selection.slice(prefix.length) : '';
  const model = nativeModels.find(m => m.id === ULTRA ? isAbsolute(directory) : m.id === selection);
  return model && { ...model, executable: helper(model), inputs: model.locales ?? [directory] };
}
export function speechWorker(selection: string, fallback: URL) {
  return nativeWorker(selection) ? new URL('./apple-worker.ts', import.meta.url) : fallback;
}
