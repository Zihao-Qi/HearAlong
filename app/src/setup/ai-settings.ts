import { isLocalModel, type AiMode } from '../pi-command.ts';

export type CloudConsent = { providers: string[]; time: number; legacy?: true };
export type ModeSettings = {
  aiMode?: AiMode;
  setupSeen?: boolean;
  localMainModel?: string | null;
  localQuickModel?: string | null;
  cloudMainModel?: string | null;
  cloudQuickModel?: string | null;
  cloudConsent?: CloudConsent;
  cloudNotice?: boolean;
  /** false once the user chose Later on the one-time "sign in to ChatGPT in HearAlong" notice. */
  chatgptNotice?: boolean;
};
export const providerSet = (ids: string[]) => [...new Set(ids.map(id => id.split('/')[0]))].sort();
export function consentCovers(consent: CloudConsent | undefined, ids: string[]): boolean {
  const providers = providerSet(ids);
  return !!consent && providers.length > 0 && (consent.legacy ? providers.every(provider => consent.providers.includes(provider)) : JSON.stringify([...consent.providers].sort()) === JSON.stringify(providers));
}
export function migrateAi(settings: ModeSettings, ids: string[], forcedOff: boolean, time = Date.now()): ModeSettings {
  if (settings.aiMode) return settings;
  const cloud = ids.filter(id => !isLocalModel(id));
  const legacy = !forcedOff && settings.setupSeen === true && cloud.length > 0;
  return { ...settings, aiMode: forcedOff ? 'off' : legacy ? 'cloud' : ids.some(isLocalModel) ? 'local' : 'off',
    cloudNotice: legacy, ...(legacy ? { cloudConsent: { providers: providerSet(cloud), time, legacy: true } } : {}) };
}

/** The provider the old route (Pi's own ChatGPT sign-in, Codex OAuth) used, and the one Sign in with ChatGPT uses. */
export const OLD_CHATGPT_PROVIDER = 'openai-codex';
/**
 * The first Sign in with ChatGPT in HearAlong moves the old route's models and consent to the new provider: the same models
 * from the same company, now through api.openai.com. Returns only the fields that change.
 */
export function moveToChatGpt(settings: ModeSettings & { mainModel?: string | null; quickModel?: string | null }, provider: string) {
  const prefix = `${OLD_CHATGPT_PROVIDER}/`;
  const change: Partial<typeof settings> = {};
  for (const key of ['mainModel', 'quickModel', 'cloudMainModel', 'cloudQuickModel'] as const) {
    const id = settings[key];
    if (typeof id === 'string' && id.startsWith(prefix)) change[key] = `${provider}/${id.slice(prefix.length)}`;
  }
  const consent = settings.cloudConsent;
  if (consent?.providers.includes(OLD_CHATGPT_PROVIDER)) change.cloudConsent = { ...consent, providers: [...new Set(consent.providers.map(p => p === OLD_CHATGPT_PROVIDER ? provider : p))].sort() };
  return change;
}
