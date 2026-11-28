// Pure worker scheduling policy. An explicit clock makes long drift/sleep/rejoin simulations exact.
import { audioSpans, ECHO_BLOCK, type EchoProcessor, type TimedAudio } from './echo-timeline.ts';
type Pending = { id: string; receivedAt: number; spans: { pcm: Float32Array; wallMs: number | null }[]; span: number; pos: number; offset: number };
export class EchoScheduler {
  readonly processor: EchoProcessor;
  readonly waitMs: number;
  private yieldOnReady: boolean;
  private pending: Pending[] = [];
  private admitted = new Map<string, number>();
  private ended = false;
  constructor(processor: EchoProcessor, waitMs: number, options: { yieldOnReady?: boolean } = {}) {
    this.processor = processor; this.waitMs = waitMs; this.yieldOnReady = options.yieldOnReady ?? false;
  }
  admit(id: string, audio: TimedAudio, receivedAt: number) {
    this.processor.open(id, audio.pcm); this.admitted.set(id, receivedAt);
    const spans = audioSpans(audio);
    this.pending.push({ id, receivedAt, spans: spans.length ? spans : [{ pcm: audio.pcm, wallMs: null }], span: 0, pos: 0, offset: 0 });
  }
  private appendAllPending() {
    while (this.pending.length) {
      const next = this.pending[0], span = next.spans[next.span];
      const count = Math.min(ECHO_BLOCK, span.pcm.length - next.pos);
      const wall = span.wallMs === null ? null : span.wallMs + next.pos / 16;
      this.processor.append(next.id, next.offset, span.pcm.subarray(next.pos, next.pos + count), wall);
      next.pos += count; next.offset += count;
      if (next.pos === span.pcm.length) { next.pos = 0; next.span++; }
      if (next.span === next.spans.length) this.pending.shift();
    }
  }
  private appendCoveredPending() {
    while (this.pending.length) {
      const next = this.pending[0], span = next.spans[next.span];
      const wall = span.wallMs === null ? null : span.wallMs + next.pos / 16;
      if (wall === null) break;
      const available = Math.floor((this.processor.referenceEndMs - wall) * 16);
      if (available <= 0) break;
      const count = Math.min(ECHO_BLOCK, span.pcm.length - next.pos, available);
      this.processor.append(next.id, next.offset, span.pcm.subarray(next.pos, next.pos + count), wall);
      next.pos += count; next.offset += count;
      if (next.pos === span.pcm.length) { next.pos = 0; next.span++; }
      if (next.span === next.spans.length) this.pending.shift();
    }
  }
  reference(audio: TimedAudio) {
    if (this.ended) {
      // Drain pending frames against the old reference before resetting it, keeping completed frames queued for drain().
      this.appendAllPending();
      this.processor.resetReference();
      this.ended = false;
    } else if (this.processor.willRestartReference(audio)) {
      this.appendCoveredPending();
    }
    this.processor.reference(audio);
  }
  referenceEnded() { this.ended = true; }
  switchReference(audio: TimedAudio[], now: number) {
    const results = this.drain(now, true, true);
    this.processor.resetReference(); this.ended = false;
    for (const frame of audio) this.processor.reference(frame);
    return results;
  }
  hasRunnable(now: number): boolean {
    if (!this.pending.length) return false;
    const next = this.pending[0], span = next.spans[next.span];
    const wall = span.wallMs === null ? null : span.wallMs + next.pos / 16;
    if (this.ended || wall === null || now - next.receivedAt >= this.waitMs) return true;
    return Math.floor((this.processor.referenceEndMs - wall) * 16) > 0;
  }
  drain(now: number, force = false, fadeToRaw = false) {
    let yielded = false;
    while (this.pending.length) {
      const next = this.pending[0], span = next.spans[next.span];
      let count = Math.min(ECHO_BLOCK, span.pcm.length - next.pos);
      const wall = span.wallMs === null ? null : span.wallMs + next.pos / 16;
      if (!force && !this.ended && wall !== null && now - next.receivedAt < this.waitMs) {
        const available = Math.floor((this.processor.referenceEndMs - wall) * 16);
        if (available <= 0) break;
        count = Math.min(count, available);
      }
      this.processor.append(next.id, next.offset, span.pcm.subarray(next.pos, next.pos + count), wall);
      next.pos += count; next.offset += count;
      if (next.pos === span.pcm.length) { next.pos = 0; next.span++; }
      if (next.span === next.spans.length) this.pending.shift();
      if (!force && this.yieldOnReady && this.processor.hasReady()) { yielded = true; break; }
    }
    const expired = [...this.admitted.values()].some(at => now - at >= this.waitMs);
    // A timeout is a checkpoint, not EOF: its last samples must already fade to raw
    // in case the next capture has missing reference. Never cross an emitted clean/raw edge abruptly.
    // Once the reference has ended and nothing remains pending, flush immediately even if yieldOnReady broke out.
    if (force || (this.ended && !this.pending.length) || (!yielded && expired)) this.processor.flush(fadeToRaw || !force);
    const results = this.processor.takeReady();
    for (const result of results) this.admitted.delete(result.id);
    return results;
  }
  get deadline() { return this.admitted.size ? Math.min(...this.admitted.values()) + this.waitMs : Infinity; }
  buffered() { return { ...this.processor.buffered(), pending: this.pending.length, admitted: this.admitted.size }; }
}
