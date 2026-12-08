import type { TranscribeModel, TranscribeOptions } from 'transcribe-cpp';

/** Per model: a multilingual model that detects language runs without one (auto); a model with a clean style drops fillers. */
export function passOptions(model: Pick<TranscribeModel, 'capabilities' | 'supports'>): TranscribeOptions {
  const { languages, supportsLanguageDetect } = model.capabilities;
  const auto = languages.length > 1 && supportsLanguageDetect;
  return { ...(auto ? {} : { language: languages.includes('en') || !languages.length ? 'en' : languages[0] }), timestamps: 'auto',
    ...(model.supports('transcript_style') ? { transcriptStyle: 'clean' as const } : {}) };
}
