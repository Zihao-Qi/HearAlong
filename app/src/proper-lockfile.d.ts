// The part of proper-lockfile 4.1.2 HearAlong uses: the same lock Pi takes on its auth.json.
declare module 'proper-lockfile' {
  type Retries = number | { retries?: number; factor?: number; minTimeout?: number; maxTimeout?: number; randomize?: boolean };
  type LockOptions = { realpath?: boolean; stale?: number; update?: number; retries?: Retries; onCompromised?: (error: Error) => void };
  export function lock(file: string, options?: LockOptions): Promise<() => Promise<void>>;
  const lockfile: { lock: typeof lock };
  export default lockfile;
}
