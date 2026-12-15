// clock.ts: the PKFare fake's clock (X-058 step 4). One object gives the time (the `Date` header of every answer and
// the `receivedAt` of the request log) and runs the timers of the answers a test holds back (a slow answer, a
// time-out). The process runs on the system clock; a test passes a `ManualClock`, which it sets and moves: a held
// answer is sent, or a held connection dropped, when the test moves the clock past its time, never by waiting.

/** The time and the timers of one fake. */
export interface FakeClock {
  now(): Date;
  /** Runs `callback` once, `ms` milliseconds from now on this clock; returns a handle for `clearTimeout`. */
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The system clock and Node's timers: the clock of `pnpm stub:pkfare`. */
export const SYSTEM_CLOCK: FakeClock = Object.freeze({
  now: () => new Date(),
  setTimeout: (callback: () => void, ms: number): unknown => setTimeout(callback, ms),
  clearTimeout: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
});

interface ManualTimer {
  readonly id: number;
  readonly dueAt: number;
  readonly callback: () => void;
}

function timeOf(date: Date): number {
  const time = date.getTime();
  if (!Number.isFinite(time)) {
    throw new TypeError("the clock needs a valid date");
  }
  return time;
}

/**
 * A clock that moves only when the test moves it: `set` to a date, `advance` by milliseconds. Each move runs, in the
 * order of their times, the timers whose time has come, so an answer held for 5 s is sent by `advance(5_000)`.
 */
export class ManualClock implements FakeClock {
  #now: number;
  #nextId = 1;
  readonly #timers = new Map<number, ManualTimer>();

  constructor(start: Date) {
    this.#now = timeOf(start);
  }

  now(): Date {
    return new Date(this.#now);
  }

  setTimeout(callback: () => void, ms: number): unknown {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new TypeError("a timer needs a delay of 0 ms or more");
    }
    const id = this.#nextId++;
    this.#timers.set(id, { id, dueAt: this.#now + ms, callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === "number") {
      this.#timers.delete(handle);
    }
  }

  /** How many timers wait: the answers this clock holds back. */
  pending(): number {
    return this.#timers.size;
  }

  /** Sets the time to `date` (later or earlier) and runs the timers whose time has come. */
  set(date: Date): void {
    this.#now = timeOf(date);
    this.#runDue();
  }

  /** Moves the time forward by `ms` milliseconds and runs the timers whose time has come. */
  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new TypeError("the clock moves forward by 0 ms or more");
    }
    this.#now += ms;
    this.#runDue();
  }

  #runDue(): void {
    for (;;) {
      const due = [...this.#timers.values()]
        .filter((timer) => timer.dueAt <= this.#now)
        .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id)[0];
      if (due === undefined) {
        return;
      }
      this.#timers.delete(due.id);
      due.callback();
    }
  }
}
