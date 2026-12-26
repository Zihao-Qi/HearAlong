'use strict';
const { resolve, join, dirname } = require('node:path');
const { accessSync, constants, existsSync } = require('node:fs');

function findNode(env) {
  if (env.HEARALONG_NODE) return resolve(env.HEARALONG_NODE);
  for (const directory of (env.PATH || '').split(require('node:path').delimiter)) {
    const candidate = join(directory, 'node');
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* Next PATH entry. */ }
  }
  throw new Error('Node 22 was not found. Set HEARALONG_NODE to its path.');
}
/** The line to the desktop hare. A socket's path has room for 103 bytes; a longer one moves to the user's own temporary folder. */
function hareSocket(path) {
  return Buffer.byteLength(path) <= 103 ? path : join(require('node:os').tmpdir(), `hearalong-${require('node:crypto').createHash('sha256').update(path).digest('hex').slice(0, 16)}.sock`);
}
function locations(env = process.env, packaged = false, resources = process.resourcesPath, home = require('node:os').homedir()) {
  if (packaged) {
    const root = join(resources, 'server');
    const base = join(home, 'Library/Application Support/HearAlong');
    const data = join(base, 'data');
    return {
      packaged: true, testing: false, root, data, port: 4318,
      node: join(resources, 'bin/node'), pdfText: join(resources, 'bin/pdf-text'), footprint: join(resources, 'bin/footprint'), captureBinary: join(resources, 'bin/hearalong-capture'),
      hareBinary: join(resources, 'bin/hearalong-hare'), hareSocket: hareSocket(join(base, 'hare.sock')), hareSettings: join(base, 'hare.json'), hareOpens: ['--app', resolve(resources, '../..')],
      entry: join(root, 'src/server.ts'), log: join(data, 'logs/launcher.log'), userData: join(base, 'Electron'),
      origin: 'http://127.0.0.1:4318', starting: join(__dirname, 'starting.html'), preload: join(__dirname, 'preload.cjs'),
      icon: join(root, 'public/icons/icon-512.png'),
    };
  }
  const root = resolve(__dirname, '..');
  const data = resolve(root, env.MEETING_DATA_DIR || 'data');
  const port = Number(env.PORT ?? 4318);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
  if (data === join(root, 'data') && existsSync(resolve(root, '../prototype/data')) && !existsSync(data)) {
    throw new Error('Your meetings are still in prototype/data — move that folder to app/data, then restart');
  }
  const testing = !packaged && env.HEARALONG_DESKTOP_TEST === '1';
  const userData = join(dirname(data), data.endsWith('/Electron') ? 'HearAlong-Electron' : 'Electron');
  return {
    packaged: false, root, data, port, testing, node: findNode(env),
    captureBinary: testing && env.HEARALONG_DESKTOP_TEST_CAPTURE ? resolve(env.HEARALONG_DESKTOP_TEST_CAPTURE) : null,
    hareBinary: testing && env.HEARALONG_DESKTOP_TEST_HARE ? resolve(env.HEARALONG_DESKTOP_TEST_HARE) : null,
    hareSocket: hareSocket(join(userData, 'hare.sock')), hareSettings: join(userData, 'hare.json'), hareOpens: ['--command', testing && env.HEARALONG_DESKTOP_TEST_HARE_OPENS || JSON.stringify([process.execPath, __dirname])],
    entry: join(root, testing ? 'desktop/fixture-server.ts' : 'src/server.ts'),
    log: join(data, 'logs/launcher.log'), userData,
    origin: `http://127.0.0.1:${port}`,
    starting: join(__dirname, 'starting.html'), preload: join(__dirname, 'preload.cjs'),
    icon: join(root, 'public/icons/icon-512.png'),
  };
}
module.exports = { locations, findNode };
