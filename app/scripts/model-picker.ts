// Browser-check helpers for the AI dialog's model pickers (#su-ai-main, #su-ai-quick).
import type { Locator, Page } from 'playwright-core';

/** The picker's chosen model id (the trigger mirrors it in data-value). */
export async function modelValue(scope: Page | Locator, role: 'main' | 'quick'): Promise<string> {
  return await scope.locator(`#su-ai-${role}`).getAttribute('data-value') ?? '';
}

/** Open the picker, filter by the id and click its option, as a person would. */
export async function chooseModel(scope: Page | Locator, role: 'main' | 'quick', id: string): Promise<void> {
  const trigger = scope.locator(`#su-ai-${role}`);
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
  await scope.getByRole('combobox', { name: 'Filter models' }).fill(id);
  await scope.locator(`#su-ai-${role}-list [role=option][data-value="${id}"]`).click();
  await scope.locator(`#su-ai-${role}[aria-expanded="false"]`).waitFor();
}

/** Every model id the picker lists when opened with an empty filter (closes it again). */
export async function listedModels(scope: Page | Locator, role: 'main' | 'quick'): Promise<string[]> {
  const trigger = scope.locator(`#su-ai-${role}`);
  await trigger.click();
  const ids = await scope.locator(`#su-ai-${role}-list [role=option]`).evaluateAll(options => options.map(o => (o as HTMLElement).dataset.value ?? ''));
  await scope.getByRole('combobox', { name: 'Filter models' }).press('Escape');
  return ids;
}
