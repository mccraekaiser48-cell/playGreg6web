'use strict';

// Browser-side GPU submission watchdog (browser twin of the native
// `runtime/gpu/native_exec/gpu_stall_model.h` GpuStallWatch).
//
// The native executor watches its own fence and reports a submit whose GPU work has completed
// nothing for `PG6_GPU_STALL_MS`; in the browser path there was only a *CPU-side* stall warning
// (`_maybeWarnGpuStall`, measured around a call that already returned). A submit whose GPU work
// never finishes is different: `queue.submit()` returns immediately, the tab keeps encoding
// frames, and nothing is ever attributed to the pass that hung - the reported in-world hang in
// compute pass `0x56d744a4394aeb41` (translator side) reaches the title's own 30 s watchdog
// exactly this way, and in the browser it looks like a frozen frame with no diagnostic.
//
// This module is the missing half: arm it with the submit's attribution (pass id, shader hash,
// frame, dispatch/draw counts), settle it when `queue.onSubmittedWorkDone()` resolves, and when
// the threshold passes with the fence still unresolved it reports the stall once (rate-limited)
// so the caller can log it, skip the offending pass, or start device recovery.
//
// Zero external dependencies. UMD export for classic Web Workers (importScripts +
// `globalThis.PlayGta6GpuSubmitWatchdog`) and Node.js CommonJS (`module.exports`). Pure logic:
// the clock and the timer are injected, so tests drive it deterministically. Nothing here
// touches GPU state, so it can never downgrade fidelity; it only observes and attributes.

(function (root) {
  // 8000 ms matches the native default (kDefaultGpuStallNs): long enough that a slow integrated
  // GPU compiling pipelines is not called a hang, short enough to fire before the title's 30 s
  // main-loop watchdog.
  const DEFAULT_SUBMIT_STALL_MS = 8000;
  // One report per offending submit burst; a hung pass that runs every frame must not flood the
  // console (and the worker's log channel) once per frame.
  const DEFAULT_MIN_REPORT_INTERVAL_MS = 30000;

  function defaultNow() {
    return typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  function defaultSchedule(fn, ms) {
    return setTimeout(fn, ms);
  }

  function defaultCancel(id) {
    clearTimeout(id);
  }

  function resolveThreshold(value) {
    if (value === undefined || value === null) {
      return DEFAULT_SUBMIT_STALL_MS;
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) {
      return 0; // 0 = off
    }
    return Math.floor(n);
  }

  function resolveInterval(value) {
    if (value === undefined || value === null) {
      return DEFAULT_MIN_REPORT_INTERVAL_MS;
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      return DEFAULT_MIN_REPORT_INTERVAL_MS;
    }
    return Math.floor(n);
  }

  class GpuSubmitWatchdog {
    /**
     * @param {{
     *   thresholdMs?: number,
     *   minReportIntervalMs?: number,
     *   now?: () => number,
     *   schedule?: (fn: () => void, ms: number) => unknown,
     *   cancel?: (id: unknown) => void,
     *   onStall?: (meta: object | null, stalledMs: number) => void,
     * }} [options]
     */
    constructor(options) {
      const opts = options && typeof options === 'object' ? options : {};
      this._thresholdMs = resolveThreshold(opts.thresholdMs);
      this._minReportIntervalMs = resolveInterval(opts.minReportIntervalMs);
      this._now = typeof opts.now === 'function' ? opts.now : defaultNow;
      this._schedule = typeof opts.schedule === 'function' ? opts.schedule : defaultSchedule;
      this._cancel = typeof opts.cancel === 'function' ? opts.cancel : defaultCancel;
      this._onStall = typeof opts.onStall === 'function' ? opts.onStall : null;
      this._timer = null;
      this._pending = null;
      this._lastReportMs = 0;
      this._destroyed = false;
      this._stats = {
        armed: 0,
        settled: 0,
        stalls: 0,
        reports: 0,
        suppressed: 0,
        maxStalledMs: 0,
      };
    }

    /** False when the watchdog is disabled (`thresholdMs` 0) or destroyed. */
    get enabled() {
      return !this._destroyed && this._thresholdMs > 0;
    }

    get thresholdMs() {
      return this._thresholdMs;
    }

    /**
     * Arm the watchdog for one submission. The oldest unresolved submission wins: while one is
     * pending further arms return false, because the oldest is what the GPU is stuck behind.
     *
     * @param {{ label?: string, passId?: number|null, shaderHash?: string|null,
     *           frame?: number, draws?: number, dispatches?: number } | null} [meta]
     * @returns {boolean} True when this call armed the watchdog.
     */
    arm(meta) {
      if (!this.enabled || this._pending) {
        return false;
      }
      const token = { since: this._now(), meta: meta || null, fired: false };
      this._pending = token;
      this._stats.armed += 1;
      this._timer = this._schedule(() => this._fire(token), this._thresholdMs);
      return true;
    }

    /**
     * The submitted work completed (or the fence could not be awaited): stop watching.
     *
     * @returns {boolean} True when a pending submission was cleared.
     */
    settle() {
      if (!this._pending) {
        return false;
      }
      this._clearTimer();
      this._pending = null;
      this._stats.settled += 1;
      return true;
    }

    /** Milliseconds the oldest pending submission has been unresolved, or 0. */
    stalledMs() {
      if (!this._pending) {
        return 0;
      }
      return Math.max(0, this._now() - this._pending.since);
    }

    /** Attribution of the oldest pending submission, or null. */
    pendingMeta() {
      return this._pending ? this._pending.meta : null;
    }

    /** True once the pending submission has passed the threshold and been reported. */
    hasFired() {
      return Boolean(this._pending && this._pending.fired);
    }

    stats() {
      return {
        armed: this._stats.armed,
        settled: this._stats.settled,
        stalls: this._stats.stalls,
        reports: this._stats.reports,
        suppressed: this._stats.suppressed,
        maxStalledMs: this._stats.maxStalledMs,
      };
    }

    destroy() {
      this._destroyed = true;
      this._clearTimer();
      this._pending = null;
      this._onStall = null;
    }

    _clearTimer() {
      if (this._timer !== null && this._timer !== undefined) {
        try {
          this._cancel(this._timer);
        } catch (_) {
          // A cancelled timer is best-effort; never let teardown throw.
        }
      }
      this._timer = null;
    }

    _fire(token) {
      if (this._pending !== token || token.fired) {
        return;
      }
      token.fired = true;
      this._timer = null;
      // The submission is still unresolved; `settle()` (from the fence) clears the token. Until
      // then `hasFired()` keeps reporting the same stall.
      const stalledMs = Math.max(0, this._now() - token.since);
      this._stats.stalls += 1;
      if (stalledMs > this._stats.maxStalledMs) {
        this._stats.maxStalledMs = Math.floor(stalledMs);
      }
      const nowMs = this._now();
      if (this._lastReportMs !== 0 && nowMs - this._lastReportMs < this._minReportIntervalMs) {
        this._stats.suppressed += 1;
        return;
      }
      this._lastReportMs = nowMs;
      this._stats.reports += 1;
      if (this._onStall) {
        try {
          this._onStall(token.meta, stalledMs);
        } catch (_) {
          // A reporting callback must never break the worker's submit path.
        }
      }
    }
  }

  /**
   * Arm a watchdog and settle it from the queue's work-done fence.
   *
   * @param {GpuSubmitWatchdog} watchdog
   * @param {{ onSubmittedWorkDone?: () => Promise<unknown> } | null} queue
   * @param {object | null} [meta]
   * @returns {boolean} True when the watchdog was armed (a fence is awaited).
   */
  function attachToQueue(watchdog, queue, meta) {
    if (!watchdog || !watchdog.enabled) {
      return false;
    }
    let fence = null;
    try {
      fence =
        queue && typeof queue.onSubmittedWorkDone === 'function'
          ? queue.onSubmittedWorkDone()
          : null;
    } catch (_) {
      return false;
    }
    // Without a fence the submission cannot be observed, so never arm: an unobservable submit
    // would look like a stall on every frame.
    if (!fence || typeof fence.then !== 'function') {
      return false;
    }
    if (!watchdog.arm(meta || null)) {
      return false;
    }
    try {
      Promise.resolve(fence).then(
        () => watchdog.settle(),
        () => watchdog.settle()
      );
    } catch (_) {
      watchdog.settle();
      return false;
    }
    return true;
  }

  function createGpuSubmitWatchdog(options) {
    return new GpuSubmitWatchdog(options);
  }

  const exportedApi = {
    GpuSubmitWatchdog,
    createGpuSubmitWatchdog,
    attachToQueue,
    DEFAULT_SUBMIT_STALL_MS,
    DEFAULT_MIN_REPORT_INTERVAL_MS,
  };

  if (root && typeof root === 'object') {
    root.PlayGta6GpuSubmitWatchdog = exportedApi;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportedApi;
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
