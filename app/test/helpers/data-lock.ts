import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataFolderInUse, lockDataDirectory } from '../../src/data-lock.ts';

/** Whether no process holds the folder's lock. The file stays after a close, so its presence says nothing. */
export function dataFolderFree(directory: string): boolean {
  try { lockDataDirectory(directory)(); return true; }
  catch (error) { if (error instanceof DataFolderInUse) return false; throw error; }
}
const MODULE = fileURLToPath(new URL('../../src/data-lock.ts', import.meta.url));
/** A separate process that tries for the lock and, with it, keeps it until killed. `sleeper` leaves a child of its own running. */
export async function lockHolder(directory: string, sleeper = false) {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', `
    import { spawn } from 'node:child_process';
    const { lockDataDirectory } = await import(${JSON.stringify(MODULE)});
    try { lockDataDirectory(${JSON.stringify(directory)}); } catch (error) { console.log('refused ' + error.message); process.exit(0); }
    const other = ${sleeper} ? spawn('/bin/sleep', ['60'], { stdio: 'ignore' }) : null;
    console.log('held ' + (other?.pid ?? ''));
    setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const line = await new Promise<string>((resolve, reject) => {
    let text = '';
    child.stdout.on('data', data => { text += data; if (text.includes('\n')) resolve(text.trim()); });
    child.once('error', reject); child.once('close', () => resolve(text.trim())); // close, not exit: its output has all arrived
  });
  return { pid: child.pid!, held: line.startsWith('held'), line, childPid: Number(line.split(' ')[1]) || null,
    async kill() { child.kill('SIGKILL'); await exited; } };
}
