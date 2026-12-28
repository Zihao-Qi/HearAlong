import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isAudioRetention, type AudioRetentionSetting } from './audio-retention.ts';
import { syncDirectory } from './store.ts';
import type { ModeSettings } from './setup/ai-settings.ts';
import { isKeyProvider, type KeyProvider } from './pi-command.ts';
import { errorText } from './settle.ts';

export type BoardModel = 'quick' | 'main';
export const isBoardModel = (v: unknown): v is BoardModel => v === 'quick' || v === 'main';
export type Settings = ModeSettings & {
  boardModel: BoardModel; autoAnswers: boolean; miniOpensItself: boolean; audioRetention: AudioRetentionSetting;
  speechModelPath: string | null; setupSeen: boolean;
  /** The sample meeting is in the list of meetings (sample-meeting.ts). */
  sample: boolean;
  /** Tell voices apart in a room, for speaker names. Turning it on the first time downloads its model. */
  speakerNames: boolean;
  mainModel: string | null; quickModel: string | null;
  /** Providers with a key in the Keychain, and those whose key a failed change may have altered: names only, never a key. */
  apiKeys: KeyProvider[]; apiKeysUnconfirmed: KeyProvider[];
};

/** Every value this version understands; anything else in the file is left out. */
function understood(saved: Record<string, any>): Partial<Settings> {
  const settings: Partial<Settings> = {};
  if (isAudioRetention(saved.audioRetention)) settings.audioRetention = saved.audioRetention;
  if (isBoardModel(saved.boardModel)) settings.boardModel = saved.boardModel;
  else if (saved.boardModel === 'luna') settings.boardModel = 'quick';
  else if (saved.boardModel === 'sol') settings.boardModel = 'main';
  for (const key of ['mainModel', 'quickModel', 'speechModelPath'] as const) if (typeof saved[key] === 'string' && saved[key].trim()) settings[key] = saved[key];
  for (const key of ['autoAnswers', 'miniOpensItself', 'setupSeen', 'cloudNotice', 'sample', 'speakerNames'] as const) if (typeof saved[key] === 'boolean') settings[key] = saved[key];
  if (['local', 'cloud', 'off'].includes(saved.aiMode)) settings.aiMode = saved.aiMode;
  for (const key of ['localMainModel', 'localQuickModel', 'cloudMainModel', 'cloudQuickModel'] as const) if (typeof saved[key] === 'string') settings[key] = saved[key];
  if (Array.isArray(saved.cloudConsent?.providers) && saved.cloudConsent.providers.every((p: unknown) => typeof p === 'string') && Number.isFinite(saved.cloudConsent.time)) settings.cloudConsent = saved.cloudConsent;
  for (const key of ['apiKeys', 'apiKeysUnconfirmed'] as const) if (Array.isArray(saved[key])) settings[key] = [...new Set((saved[key] as unknown[]).filter(isKeyProvider))];
  return settings;
}

/**
 * settings.json. How long to keep audio decides what is deleted, so a lost choice is never guessed as a short one: only an
 * installation without any recordings starts with 1 day; otherwise audio is kept (Always) until the user chooses again.
 * The value found or decided at startup is saved at once, so the next start does not have to decide again.
 */
export async function openSettings(directory: string, options: { hasRecordings: boolean; log?: (message: string) => void }) {
  const path = join(directory, 'settings.json'), log = options.log ?? (message => console.warn(message));
  let saved: Partial<Settings> = {}, unreadable = false;
  try {
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('it is not a settings object');
    saved = understood(value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { unreadable = true; log(`Settings could not be read: ${errorText(error)}`); }
  }
  const keep = options.hasRecordings || unreadable; // a file that was there is no new installation
  let settings: Settings = {
    boardModel: 'quick', autoAnswers: true, miniOpensItself: false, speechModelPath: null, setupSeen: false, sample: false, speakerNames: false, mainModel: null, quickModel: null,
    apiKeys: [], apiKeysUnconfirmed: [], audioRetention: keep ? 'always' : 'day', ...saved,
  };
  let writing: Promise<unknown> = Promise.resolve();
  /** One at a time; applied only once saved. Each change applies to the settings as the save before it left them. */
  const save = async (change: Partial<Settings>) => {
    const write = writing.catch(() => {}).then(async () => {
      const candidate = { ...settings, ...change }, tmp = `${path}.${randomUUID()}.tmp`;
      try {
        const file = await open(tmp, 'wx', 0o600);
        // On the disk before it takes the old file's place, so a power loss cannot leave an empty settings file.
        try { await file.writeFile(JSON.stringify(candidate)); await file.sync(); } finally { await file.close(); }
        // A file that could not be read is moved aside, never overwritten: it may still hold the user's choices.
        if (unreadable) {
          const aside = join(directory, `settings.unreadable-${randomUUID()}.json`);
          const moved = await rename(path, aside).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
          unreadable = false;
          if (moved) log(`The settings file that could not be read was kept as ${aside}`);
        }
        await rename(tmp, path);
      } catch (error) { await rm(tmp, { force: true }).catch(() => {}); throw error; }
      await syncDirectory(directory);
      settings = candidate;
    });
    writing = write;
    await write;
  };
  if (saved.audioRetention === undefined) {
    if (keep) log('The choice of how long to keep audio was not found: audio is kept until it is chosen again.');
    await save({}).catch(error => { log(`Settings could not be saved: ${errorText(error)}`); writing = Promise.resolve(); }); // reported here, once
  }
  return { current: () => settings, save, settled: () => writing };
}
