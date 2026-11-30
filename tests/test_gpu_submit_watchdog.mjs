// Browser GPU submission watchdog tests: the browser twin of the native GpuStallWatch
// (runtime/gpu/native_exec/gpu_stall_model.h). A hung compute submit must be attributed once,
// rate-limited, and must never leave a timer or throw out of the submit path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const {
  GpuSubmitWatchdog,
  createGpuSubmitWatchdog,
  attachToQueue,
  DEFAULT_SUBMIT_STALL_MS,
  DEFAULT_MIN_REPORT_INTERVAL_MS,
} = require('../web/workers/gpu_submit_watchdog.js');

function makeClock() {
  let now = 1000;
  const timers = [];
  return {
    now: () => now,
    schedule: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, at: now + ms, cancelled: false });
      return id;
    },
    cancel: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cancelled = true;
    },
    advance: (ms) => {
      now += ms;
      for (const t of timers) {
        if (!t.cancelled && t.at <= now && !t.done) {
          t.done = true;
          t.fn();
        }
      }
    },
    pending: () => timers.filter((t) => !t.done && !t.cancelled).length,
  };
}

function makeWatchdog(reports, extra = {}) {
  const clock = makeClock();
  const wd = new GpuSubmitWatchdog({
    thresholdMs: 8000,
    minReportIntervalMs: 30000,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
    onStall: (meta, stalledMs) => reports.push({ meta, stalledMs }),
    ...extra,
  });
  return { wd, clock };
}

test('defaults match the native stall watch', () => {
  assert.equal(DEFAULT_SUBMIT_STALL_MS, 8000);
  assert.equal(DEFAULT_MIN_REPORT_INTERVAL_MS, 30000);
  const wd = createGpuSubmitWatchdog();
  assert.equal(wd.thresholdMs, DEFAULT_SUBMIT_STALL_MS);
  assert.equal(wd.enabled, true);
});

test('a submit that settles before the threshold reports nothing', () => {
  const reports = [];
  const { wd, clock } = makeWatchdog(reports);
  assert.equal(wd.arm({ label: 'compute', passId: 7 }), true);
  clock.advance(4000);
  assert.equal(wd.settle(), true);
  clock.advance(20000);
  assert.equal(reports.length, 0);
  assert.equal(wd.stats().stalls, 0);
  assert.equal(clock.pending(), 0);
});

test('an unresolved compute submit is reported with its attribution', () => {
  const reports = [];
  const { wd, clock } = makeWatchdog(reports);
  const meta = { label: 'compute', passId: 0x56d744a4394aeb41, frame: 1234, dispatches: 91 };
  wd.arm(meta);
  clock.advance(7999);
  assert.equal(reports.length, 0);
  clock.advance(1);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].meta, meta);
  assert.equal(reports[0].stalledMs, 8000);
  assert.equal(wd.hasFired(), true);
  assert.equal(wd.stats().stalls, 1);
  assert.equal(wd.stats().reports, 1);
  assert.equal(wd.stats().maxStalledMs, 8000);
});

test('repeated stalls are rate-limited', () => {
  const reports = [];
  const { wd, clock } = makeWatchdog(reports);
  wd.arm({ label: 'compute' });
  clock.advance(8000);
  wd.settle();
  // Second hang inside the report interval: counted, not reported.
  wd.arm({ label: 'compute' });
  clock.advance(8000);
  assert.equal(reports.length, 1);
  assert.equal(wd.stats().stalls, 2);
  assert.equal(wd.stats().suppressed, 1);
  wd.settle();
  // After the interval the next hang reports again.
  clock.advance(30000);
  wd.arm({ label: 'compute' });
  clock.advance(8000);
  assert.equal(reports.length, 2);
});

test('the oldest pending submission wins and later arms are ignored', () => {
  const reports = [];
  const { wd, clock } = makeWatchdog(reports);
  assert.equal(wd.arm({ label: 'first' }), true);
  assert.equal(wd.arm({ label: 'second' }), false);
  assert.equal(wd.stats().armed, 1);
  clock.advance(8000);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].meta.label, 'first');
  assert.equal(wd.pendingMeta().label, 'first');
});

test('stalledMs tracks the pending submission and resets on settle', () => {
  const { wd, clock } = makeWatchdog([]);
  wd.arm(null);
  clock.advance(2500);
  assert.equal(wd.stalledMs(), 2500);
  wd.settle();
  assert.equal(wd.stalledMs(), 0);
  assert.equal(wd.pendingMeta(), null);
});

test('thresholdMs 0 disables the watchdog completely', () => {
  const reports = [];
  const { wd, clock } = makeWatchdog(reports, { thresholdMs: 0 });
  assert.equal(wd.enabled, false);
  assert.equal(wd.arm({ label: 'compute' }), false);
  clock.advance(60000);
  assert.equal(reports.length, 0);
  assert.equal(clock.pending(), 0);
});

test('a throwing onStall callback never escapes the timer', () => {
  const clock = makeClock();
  const wd = new GpuSubmitWatchdog({
    thresholdMs: 100,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
    onStall: () => {
      throw new Error('telemetry exploded');
    },
  });
  wd.arm({ label: 'compute' });
  assert.doesNotThrow(() => clock.advance(100));
  assert.equal(wd.stats().reports, 1);
});

test('destroy clears the pending timer and stops reporting', () => {
  const reports = [];
  const { wd, clock } = makeWatchdog(reports);
  wd.arm({ label: 'compute' });
  wd.destroy();
  clock.advance(20000);
  assert.equal(reports.length, 0);
  assert.equal(wd.enabled, false);
  assert.equal(clock.pending(), 0);
});

test('attachToQueue settles from the work-done fence and reports a hung queue', async () => {
  const reports = [];
  const { wd, clock } = makeWatchdog(reports);

  let resolveFence;
  const queue = { onSubmittedWorkDone: () => new Promise((r) => { resolveFence = r; }) };
  assert.equal(attachToQueue(wd, queue, { label: 'present' }), true);
  resolveFence();
  await new Promise((r) => setImmediate(r));
  assert.equal(wd.stats().settled, 1);

  const hungQueue = { onSubmittedWorkDone: () => new Promise(() => {}) };
  assert.equal(attachToQueue(wd, hungQueue, { label: 'compute', passId: 9 }), true);
  clock.advance(8000);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].meta.passId, 9);
});

test('attachToQueue refuses a queue without a fence and leaves no timer', () => {
  const { wd, clock } = makeWatchdog([]);
  assert.equal(attachToQueue(wd, {}, { label: 'compute' }), false);
  assert.equal(attachToQueue(wd, null, null), false);
  assert.equal(attachToQueue(wd, { onSubmittedWorkDone: () => { throw new Error('no device'); } }, null), false);
  assert.equal(clock.pending(), 0);
  assert.equal(wd.stats().armed, 0);
});

test('classic WorkerGlobalScope: importScripts-style load publishes the global', () => {
  const source = readFileSync(new URL('../web/workers/gpu_submit_watchdog.js', import.meta.url), 'utf8');
  const sandbox = { console, setTimeout, clearTimeout, performance };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  assert.ok(sandbox.PlayGta6GpuSubmitWatchdog);
  assert.equal(typeof sandbox.PlayGta6GpuSubmitWatchdog.GpuSubmitWatchdog, 'function');
  assert.equal(typeof sandbox.PlayGta6GpuSubmitWatchdog.createGpuSubmitWatchdog, 'function');
  const wd = sandbox.PlayGta6GpuSubmitWatchdog.createGpuSubmitWatchdog({ thresholdMs: 5 });
  assert.equal(wd.enabled, true);
  wd.destroy();
});
