import type { TranscribeModel, TranscribeOptions } from 'transcribe-cpp';

/** Families run with auto language and a clean transcript (user decision 2026-12-07); every other model keeps a fixed language. */
const AUTO_CLEAN_FAMILIES = new Set(['cohere_v2']);

/** Per model: a chosen multilingual family that detects language runs without one (auto) and drops fillers (clean style). */
export function passOptions(model: Pick<TranscribeModel, 'capabilities' | 'supports'>, family: string): TranscribeOptions {
  const { languages = [], supportsLanguageDetect = false } = model.capabilities ?? {};
  const chosen = AUTO_CLEAN_FAMILIES.has(family);
  const auto = chosen && languages.length > 1 && supportsLanguageDetect;
  return { ...(auto ? {} : { language: languages.includes('en') || !languages.length ? 'en' : languages[0] }), timestamps: 'auto',
    ...(chosen && model.supports('transcript_style') ? { transcriptStyle: 'clean' as const } : {}) };
}
