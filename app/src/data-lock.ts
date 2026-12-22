import { closeSync, constants, fstatSync, ftruncateSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/** macOS <fcntl.h>: open the file and take its flock in one step. Node passes the flag through but has no name for it. */
const O_EXLOCK = 0x20;
export const DATA_LOCK = 'server.lock';

/** Another process holds the lock. `pid` is what it wrote there, for the message only; null when it cannot be read. */
export class DataFolderInUse extends Error {
  pid: number | null;
  constructor(pid: number | null) {
    super(`Another process${pid ? ` (${pid})` : ''} owns this data directory. Stop it first.`);
    this.pid = pid;
  }
}

/**
 * One process at a time may use a data folder: the server, or the offline delete tool. The system holds the lock for as long as
 * the file is open and drops it however the process ends (crash, SIGKILL, power loss), so a file left behind never blocks a start.
 * The file itself is never removed: removing it would let two processes each lock a file of the same name. install.sh asks for
 * the same lock with lockf. Returns the release.
 */
export function lockDataDirectory(directory: string): () => void {
  // Elsewhere the flag means something else, and the folder would silently be unlocked.
  if (process.platform !== 'darwin') throw new Error('HearAlong needs macOS to lock its data folder.');
  const path = join(directory, DATA_LOCK);
  let fd: number;
  try { fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_EXLOCK, 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EAGAIN') throw new DataFolderInUse(writtenPid(path));
    throw error;
  }
  try { if (!fstatSync(fd).isFile()) throw new Error(`Not a regular data file: ${DATA_LOCK}`); }
  catch (error) { closeSync(fd); throw error; }
  // The pid only names the owner in a message, so a full disk must not stop the app from opening.
  try { ftruncateSync(fd); writeSync(fd, String(process.pid), 0); } catch { /* the lock is held all the same */ }
  let held = true;
  return () => { if (held) { held = false; closeSync(fd); } };
}
function writtenPid(path: string): number | null {
  try {
    const pid = Number(readFileSync(path, 'utf8'));
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}
