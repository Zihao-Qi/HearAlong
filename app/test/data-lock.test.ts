import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATA_LOCK, DataFolderInUse, lockDataDirectory } from '../src/data-lock.ts';
import { dataFolderFree, lockHolder } from './helpers/data-lock.ts';

function folder(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'data-lock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('a lock file left behind never blocks a start, whatever it says', t => {
  // The pid of a live process (this one), one of another user (1), a dead one, nothing, and no pid at all.
  for (const left of [String(process.pid), '1', '99999999', '', 'not a pid']) {
    const directory = folder(t), path = join(directory, DATA_LOCK);
    writeFileSync(path, left);
    const release = lockDataDirectory(directory);
    assert.equal(readFileSync(path, 'utf8'), String(process.pid), `after "${left}"`);
    release();
  }
});

test('one holder at a time; release can repeat and keeps the file', t => {
  const directory = folder(t), path = join(directory, DATA_LOCK);
  const release = lockDataDirectory(directory), inode = statSync(path).ino;
  assert.throws(() => lockDataDirectory(directory), (error: unknown) => error instanceof DataFolderInUse && error.pid === process.pid
    && /owns this data directory/.test(error.message));
  release();
  assert.equal(statSync(path).ino, inode, 'the file is never replaced, or two processes could each lock one');
  const next = lockDataDirectory(directory);
  release(); // A second release of the first lock must not touch the second one.
  assert.equal(dataFolderFree(directory), false);
  next();
  assert.equal(dataFolderFree(directory), true);
});

test('another process holds it until it dies, even by SIGKILL with a child of its own still running', async t => {
  const directory = folder(t), holder = await lockHolder(directory, true);
  t.after(async () => { await holder.kill(); if (holder.childPid) try { process.kill(holder.childPid, 'SIGKILL'); } catch { /* gone */ } });
  assert.equal(holder.held, true, holder.line);
  assert.throws(() => lockDataDirectory(directory), (error: unknown) => error instanceof DataFolderInUse && error.pid === holder.pid);
  await holder.kill();
  assert.doesNotThrow(() => process.kill(holder.childPid!, 0), 'its child outlived it');
  assert.equal(dataFolderFree(directory), true);
});

test('of several processes starting on the same left-behind file, exactly one gets it', async t => {
  const directory = folder(t);
  writeFileSync(join(directory, DATA_LOCK), '99999999');
  const starters = await Promise.all(Array.from({ length: 5 }, () => lockHolder(directory)));
  t.after(() => Promise.all(starters.map(s => s.kill())));
  assert.equal(starters.filter(s => s.held).length, 1, starters.map(s => s.line).join('; '));
});

test('a symbolic link in its place is refused and not followed', t => {
  const directory = folder(t), target = join(directory, 'elsewhere');
  symlinkSync(target, join(directory, DATA_LOCK));
  assert.throws(() => lockDataDirectory(directory), { code: 'ELOOP' });
  assert.equal(existsSync(target), false);
});
