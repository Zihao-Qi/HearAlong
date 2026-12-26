// What the desktop hare (launcher/hare-main.swift, by way of desktop/hare.cjs) is told about the recording now: whether somebody
// talks, and at most one line to act on. Read twice a second while recording, so it is computed from what LiveCapture already holds.

/** A pause between sentences is not the end of talking: the hare goes on writing through it. */
export const TALKING_MS = 4000;
export type HareSource = { source: string; quiet: boolean; late: boolean; soundAt: number | null };
export type HareNote = 'mic' | 'call' | 'call-ended' | 'saving';

export function hareRecording(now: number, sources: HareSource[], callEnded: boolean, savingBehind: boolean): { talking: boolean; quiet: boolean; note: HareNote | null } {
  const talking = sources.some(s => s.soundAt !== null && now - s.soundAt < TALKING_MS);
  const mic = sources.find(s => s.source.startsWith('mic:')), calls = sources.filter(s => !s.source.startsWith('mic:'));
  // Listening to a call without a word is how most meetings go: a quiet microphone is said only when the call is quiet too.
  const quietMic = Boolean(mic?.quiet) && calls.every(s => s.quiet), quietCall = calls.some(s => s.quiet);
  const note = savingBehind ? 'saving' : callEnded ? 'call-ended' : quietMic ? 'mic' : quietCall ? 'call' : null;
  return { talking, quiet: !talking && (quietMic || quietCall), note };
}
