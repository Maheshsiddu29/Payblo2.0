import assert from "node:assert/strict";
import test from "node:test";
import {
  browserHoldLease, FIRST_BACKOFF_MS, HELD_PAYOUT_INTERVAL_MS, HOLD_BUDGET_MS, HOLD_RETRY_MS, HOLD_WINDOW_MS, IDLE_INTERVAL_MS, MAX_BACKOFF_MS,
  startStatusPoll, type HoldLease, type PollEnvironment,
} from "../app/(glass)/v2/poll-core.ts";
import { longPollEnabled, longPollOf } from "../app/api/payblo-v2/proxy-policy.ts";

/** A virtual clock with timers, visibility and activity, and a status resource that can hold reads like the API. */
class Harness {
  time = 0;
  hiddenTab = false;
  timers: { at: number; id: number; callback: () => void }[] = [];
  nextId = 1;
  visibility = new Set<() => void>();
  activity = new Set<() => void>();
  version = 1;
  terminalAt = Infinity;
  /** 1 = the API holds; 0 = an API (c8dc605) or proxy (switch off) that answers held reads at once. */
  holds = true;
  failNext = 0;
  retryAfterMs = 0;
  heldInFlight = 0;
  maxHeldInFlight = 0;
  plainReads = 0;
  heldReads = 0;
  waiters = new Set<() => void>();
  random = 0.5;

  env(lease: HoldLease = browserHoldLease()): PollEnvironment {
    return {
      now: () => this.time,
      setTimer: (callback, ms) => {
        const timer = { at: this.time + ms, id: this.nextId++, callback };
        this.timers.push(timer);
        return timer.id;
      },
      clearTimer: (id) => { this.timers = this.timers.filter((timer) => timer.id !== id); },
      hidden: () => this.hiddenTab,
      onVisibility: (callback) => { this.visibility.add(callback); return () => this.visibility.delete(callback); },
      onActivity: (callback) => { this.activity.add(callback); return () => this.activity.delete(callback); },
      lease,
      random: () => this.random,
    };
  }

  view() {
    return { version: this.version };
  }

  async read(signal: AbortSignal) {
    this.plainReads += 1;
    await Promise.resolve();
    if (signal.aborted) throw new DOMException("aborted", "AbortError");
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw Object.assign(new Error("unavailable"), { retryAfterMs: this.retryAfterMs });
    }
    return this.view();
  }

  async heldRead(signal: AbortSignal, after: number) {
    this.heldReads += 1;
    if (!this.holds || this.version > after) return this.read(signal);
    this.heldInFlight += 1;
    this.maxHeldInFlight = Math.max(this.maxHeldInFlight, this.heldInFlight);
    try {
      await new Promise<void>((resolve, reject) => {
        const wake = () => { this.waiters.delete(wake); resolve(); };
        this.waiters.add(wake);
        const timer = this.env().setTimer(wake, 20_000);
        signal.addEventListener("abort", () => {
          this.waiters.delete(wake);
          this.env().clearTimer(timer);
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
      });
    } finally {
      this.heldInFlight -= 1;
    }
    return this.read(signal);
  }

  change() {
    this.version += 1;
    for (const wake of [...this.waiters]) wake();
  }

  /** Lets promise chains settle. */
  async settle() {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  }

  /** Advances the clock, firing due timers in order. */
  async advance(ms: number) {
    const end = this.time + ms;
    await this.settle();
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const due = this.timers[0];
      if (due === undefined || due.at > end) break;
      this.timers.shift();
      this.time = Math.max(this.time, due.at);
      due.callback();
      await this.settle();
    }
    this.time = end;
    await this.settle();
  }

  setHidden(hidden: boolean) {
    this.hiddenTab = hidden;
    for (const callback of [...this.visibility]) callback();
  }

  interact() {
    for (const callback of [...this.activity]) callback();
  }

  start(interval = 2_000, lease?: HoldLease) {
    const values: number[] = [];
    const errors: unknown[] = [];
    const poll = startStatusPoll({
      read: (signal) => this.read(signal),
      heldRead: (signal, after) => this.heldRead(signal, after),
      version: (value) => value.version,
      interval: (value) => value.version >= this.terminalAt ? Infinity : interval,
      onValue: (value) => values.push(value.version),
      onError: (error) => { if (error !== null) errors.push(error); },
      retryAfterMs: (error) => (error as { retryAfterMs?: number }).retryAfterMs ?? 0,
    }, this.env(lease));
    return { poll, values, errors };
  }
}

test("holds after the first read, answers a change at once, and stops at a terminal state", async () => {
  const h = new Harness();
  h.terminalAt = 3;
  const { poll, values } = h.start();
  await h.advance(0);
  assert.deepEqual(values, [1]);
  assert.equal(h.heldInFlight, 1, "the second read is held");
  await h.advance(5_000);
  assert.equal(h.plainReads, 1, "a held read waits; it does not poll");
  h.change();
  await h.advance(0);
  assert.deepEqual(values, [1, 2]);
  h.change();
  await h.advance(0);
  assert.deepEqual(values, [1, 2, 3]);
  const reads = h.plainReads + h.heldReads;
  await h.advance(120_000);
  assert.equal(h.plainReads + h.heldReads, reads, "terminal: nothing more is read");
  assert.equal(h.timers.length, 0, "terminal: no timer left");
  assert.equal(poll.stats.failures, 0);
  poll.stop();
});

test("against an API or proxy that does not hold (c8dc605, or the switch off) it reads at intervals and re-probes", async () => {
  const h = new Harness();
  h.holds = false;
  const { poll, values } = h.start(2_000);
  await h.advance(0);
  await h.advance(0);
  assert.equal(h.heldReads, 1, "one hold is tried");
  const afterProbe = h.plainReads;
  await h.advance(10_000);
  assert.equal(h.heldReads, 1, "no hold while suspended");
  assert.equal(h.plainReads - afterProbe, 5, "interval reads every 2 s");
  h.change();
  await h.advance(2_000);
  assert.ok(values.includes(2), "a change is still seen at the interval");
  await h.advance(HOLD_RETRY_MS);
  assert.ok(h.heldReads >= 2, "holding is tried again after the suspension");
  assert.ok(h.heldReads <= 3, "but at most once per suspension period");
  poll.stop();
});

test("a hidden tab aborts its held read, reads nothing while hidden, and reads at once when visible", async () => {
  const h = new Harness();
  const { poll, values } = h.start();
  await h.advance(0);
  assert.equal(h.heldInFlight, 1);
  h.setHidden(true);
  await h.advance(0);
  assert.equal(h.heldInFlight, 0, "the held read was aborted");
  const reads = h.plainReads + h.heldReads;
  h.change();
  await h.advance(300_000);
  assert.equal(h.plainReads + h.heldReads, reads, "nothing is read while hidden");
  assert.equal(poll.stats.failures, 0, "an abort is not a failure");
  h.setHidden(false);
  await h.advance(0);
  assert.deepEqual(values, [1, 2], "the change is read as soon as the tab is visible");
  poll.stop();
});

test("holds only within the activity window; idle reads slow down; interaction resumes holding", async () => {
  const h = new Harness();
  const { poll } = h.start(2_000);
  await h.advance(0);
  // Every hold times out unchanged: the poll re-holds until the window since start closes.
  await h.advance(HOLD_WINDOW_MS + 20_000);
  assert.equal(h.heldInFlight, 0, "no hold after the window");
  const heldBefore = h.heldReads;
  const plainBefore = h.plainReads;
  await h.advance(60_000);
  assert.equal(h.heldReads, heldBefore, "idle: no holds");
  assert.equal(h.plainReads - plainBefore, 60_000 / IDLE_INTERVAL_MS, "idle: reads slowed to the idle interval");
  h.interact();
  await h.advance(0);
  await h.advance(0);
  assert.equal(h.heldInFlight, 1, "interaction reads now and holds again");
  poll.stop();
});

test("failures back off exponentially with jitter, honour Retry-After, cap, and recover", async () => {
  const h = new Harness();
  h.failNext = 1;
  h.random = 1;
  const { poll, errors, values } = h.start();
  await h.advance(0);
  assert.equal(errors.length, 1);
  const delays: number[] = [];
  h.failNext = 6;
  for (let i = 0; i < 6; i += 1) {
    const before = h.time;
    const timer = h.timers.sort((a, b) => a.at - b.at)[0]!;
    delays.push(timer.at - before);
    await h.advance(timer.at - before);
  }
  assert.deepEqual(delays, [FIRST_BACKOFF_MS * 1, FIRST_BACKOFF_MS * 2, FIRST_BACKOFF_MS * 4, FIRST_BACKOFF_MS * 8, FIRST_BACKOFF_MS * 16, MAX_BACKOFF_MS]);
  h.random = 0;
  h.failNext = 1;
  h.retryAfterMs = 45_000;
  await h.advance(MAX_BACKOFF_MS);
  const timer = h.timers.sort((a, b) => a.at - b.at)[0]!;
  assert.equal(timer.at - h.time, 45_000, "Retry-After beats a shorter backoff");
  h.retryAfterMs = 0;
  await h.advance(45_000);
  assert.deepEqual(values, [1], "recovered");
  assert.equal(h.heldInFlight, 1, "and holding again after recovery");
  poll.stop();
});

test("jitter spreads many viewers recovering together", async () => {
  const delays = new Set<number>();
  for (const random of [0, 0.25, 0.5, 0.75, 1]) {
    const h = new Harness();
    h.random = random;
    h.failNext = 1;
    const { poll } = h.start();
    await h.advance(0);
    delays.add(h.timers[0]!.at - h.time);
    poll.stop();
  }
  assert.equal(delays.size, 5);
  for (const delay of delays) assert.ok(delay >= FIRST_BACKOFF_MS / 2 && delay <= FIRST_BACKOFF_MS);
});

test("one held read per viewer: two polls on one page never hold two connections", async () => {
  const h = new Harness();
  const lease = browserHoldLease();
  const a = h.start(2_000, lease);
  const b = h.start(2_000, lease);
  for (let i = 0; i < 40; i += 1) {
    await h.advance(1_000);
    if (i % 7 === 0) h.change();
  }
  assert.equal(h.maxHeldInFlight, 1);
  assert.ok(b.values.at(-1) === h.version && a.values.at(-1) === h.version, "both still see every change");
  a.poll.stop();
  b.poll.stop();
});

test("one screen in constant use stops holding after its hold budget", async () => {
  const h = new Harness();
  const { poll } = h.start(2_000);
  for (let elapsed = 0; elapsed < HOLD_BUDGET_MS + 60_000; elapsed += 30_000) {
    h.interact();
    await h.advance(30_000);
  }
  assert.equal(h.heldInFlight, 0, "no hold after the budget");
  const held = h.heldReads;
  for (let i = 0; i < 4; i += 1) { h.interact(); await h.advance(30_000); }
  assert.equal(h.heldReads, held, "still interval reads only");
  assert.ok(poll.stats.heldReads * 20_000 <= HOLD_BUDGET_MS + 20_000, "held time stayed within the budget");
  poll.stop();
});

test("a resource read slowly (a held payout) is never held", async () => {
  const h = new Harness();
  const { poll } = h.start(HELD_PAYOUT_INTERVAL_MS);
  await h.advance(120_000);
  assert.equal(h.heldReads, 0);
  assert.equal(h.plainReads, 1 + 120_000 / HELD_PAYOUT_INTERVAL_MS);
  poll.stop();
});

test("a failed hold falls back to a plain read in the same turn and suspends holding", async () => {
  const g = new Harness();
  let failHold = true;
  const original = g.heldRead.bind(g);
  g.heldRead = async (signal, after) => {
    if (failHold) {
      failHold = false;
      throw new Error("proxy 502");
    }
    return original(signal, after);
  };
  const run = g.start();
  await g.advance(0);
  await g.advance(0);
  assert.equal(run.errors.length, 0, "the plain read answered");
  assert.equal(g.heldInFlight, 0, "holding suspended");
  await g.advance(HOLD_RETRY_MS + 2_000);
  assert.equal(g.heldInFlight, 1, "held again later");
  assert.deepEqual(run.values, [1]);
  run.poll.stop();
});

test("a hold whose connection fails backs off instead of reading again at once", async () => {
  const g = new Harness();
  let failHold = true;
  const original = g.heldRead.bind(g);
  g.heldRead = async (signal, after) => {
    if (failHold) {
      failHold = false;
      throw new TypeError("Load failed");
    }
    return original(signal, after);
  };
  const run = g.start();
  await g.advance(0);
  const plainBefore = g.plainReads;
  await g.advance(0);
  assert.equal(run.errors.length, 1, "reported as a read failure");
  assert.equal(g.plainReads, plainBefore, "no immediate plain read on a failed connection");
  await g.advance(FIRST_BACKOFF_MS);
  assert.equal(g.plainReads, plainBefore + 1, "read again after the backoff, plainly (holding suspended)");
  assert.equal(g.heldInFlight, 0);
  run.poll.stop();
});

test("stop aborts the read in flight and leaves nothing scheduled", async () => {
  const h = new Harness();
  const { poll } = h.start();
  await h.advance(0);
  assert.equal(h.heldInFlight, 1);
  poll.stop();
  await h.advance(0);
  assert.equal(h.heldInFlight, 0);
  assert.equal(h.timers.length, 0);
  assert.equal(h.visibility.size + h.activity.size, 0, "listeners removed");
});

test("the proxy switch turns holds into plain reads", () => {
  assert.equal(longPollEnabled(undefined), true);
  assert.equal(longPollEnabled("on"), true);
  assert.equal(longPollEnabled("OFF"), false);
  assert.equal(longPollOf(new URLSearchParams("afterVersion=4&waitMs=20000"), "off"), null);
  assert.deepEqual(longPollOf(new URLSearchParams("afterVersion=4&waitMs=20000"), undefined), { afterVersion: 4, waitMs: 20_000 });
});

test("the cross-tab lease: one holder per browser, a refused tab reads plainly, and a failed hold never rejects the lock", async () => {
  const held = new Set<string>();
  const callbackOutcomes: string[] = [];
  const locks = {
    async request(name: string, _options: { ifAvailable: boolean }, callback: (lock: { name: string } | null) => Promise<unknown>) {
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        const result = callback({ name });
        // A real lock manager holds the callback's promise; record whether it ever rejects.
        result.then(() => callbackOutcomes.push("fulfilled"), () => callbackOutcomes.push("rejected"));
        return await result;
      } finally {
        held.delete(name);
      }
    },
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
  try {
    // Two tabs: separate module-level tab flags are modelled by two leases sharing one lock manager.
    const tabA = browserHoldLease();
    let release!: () => void;
    const first = tabA.run(() => new Promise<string>((resolve) => { release = () => resolve("held A"); }), async () => "plain A");
    await Promise.resolve();
    held.add("payblo-v2-status-hold"); // tab B sees the browser-wide lock taken
    const tabB = browserHoldLease();
    assert.equal(await tabB.run(async () => "held B", async () => "plain B"), "plain B");
    held.delete("payblo-v2-status-hold");
    release();
    assert.equal(await first, "held A");
    await assert.rejects(tabA.run(async () => { throw new TypeError("Load failed"); }, async () => "plain"), /Load failed/);
    await Promise.resolve();
    assert.ok(!callbackOutcomes.includes("rejected"), "the lock callback never rejected");
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
});
