// Draws the HearAlong icon: a hare listens, and its pencil writes behind the edge.
// icon.svg is the drawing; icon-32.svg and icon-16.svg are the same picture redrawn on whole pixels for the small sizes.
// Usage: MEETING_TEST_CHROME=<path to a Chromium> node scripts/make-icons.mjs   (writes public/icons/icon-<size>.png)
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ executablePath: process.env.MEETING_TEST_CHROME, headless: true });
try {
  for (const [size, drawing] of [[16, 'icon-16'], [32, 'icon-32'], [192, 'icon'], [512, 'icon'], [1024, 'icon']]) {
    const svg = await readFile(new URL(`icon/${drawing}.svg`, import.meta.url), 'utf8');
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(`<style>body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
    await page.screenshot({ path: fileURLToPath(new URL(`../public/icons/icon-${size}.png`, import.meta.url)), omitBackground: true });
    await page.close();
  }
} finally { await browser.close(); }
