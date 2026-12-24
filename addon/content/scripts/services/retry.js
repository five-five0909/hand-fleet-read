/*
 * Automatic retry for translation work.
 *
 * A page (or, in the background queue, a whole paper) that fails is retried by itself and is only
 * reported as failed after ATTEMPTS tries in total. Work a failed attempt already saved is kept, so a
 * retry only redoes what is still missing. Errors that waiting cannot fix (bad key, no credit, unknown
 * model) are reported at once, and a user's Stop is never retried.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead */

(function () {
  const ATTEMPTS = 3;
  // Wait before the 2nd and 3rd attempt; gives a rate limit or a short network outage time to pass.
  const DELAYS = [2000, 6000];
  const tr = (zh, en) => DeepRead.bilingual(zh, en);

  function retryable(error) {
    if (!error || error.name === "AbortError") return false;
    // Already retried by a lower level (for example a page inside a paper): do not multiply the attempts.
    if (error.exhausted) return false;
    // Setup problems such as a missing token or model: repeating the same call cannot help.
    if (error.noRetry) return false;
    // The window that was read from no longer exists; only a new one helps.
    if (/dead object/i.test(String(error.message))) return false;
    if ([401, 402, 403, 404].includes(Number(error.status))) return false;
    // Some providers report an empty balance or an unknown model as 400 or 429.
    return !(/^LLM /.test(String(error.message)) && DeepRead.util?.describeError?.(error).hold);
  }

  /** Resolves after `ms`, or as soon as `signal` aborts. */
  function pause(ms, signal) {
    return new Promise((resolve) => {
      if (!(ms > 0) || signal?.aborted) return resolve();
      let timer = 0;
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", done);
        resolve();
      };
      timer = setTimeout(done, ms);
      signal?.addEventListener?.("abort", done, { once: true });
    });
  }

  /**
   * Run `task(attempt)` (attempt starts at 1) until it succeeds or `attempts` tries have failed.
   * The final error is rethrown with `attempts` (how many tries were made) and `exhausted` set.
   */
  async function run(task, { signal, attempts = ATTEMPTS, delays = DELAYS, onRetry } = {}) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await task(attempt);
      } catch (error) {
        const last = !!signal?.aborted || attempt >= attempts || !retryable(error);
        if (last) {
          // Only the level that actually retried records how many tries were made.
          if (error && typeof error === "object" && !error.exhausted) {
            error.attempts = attempt;
            if (error.name !== "AbortError") error.exhausted = true;
          }
          throw error;
        }
        DeepRead.log?.(`Translation attempt ${attempt}/${attempts} failed; retrying`, String(error?.message || error));
        try { onRetry?.(attempt + 1, attempts, error); } catch {}
        await pause(delays[Math.min(attempt - 1, delays.length - 1)], signal);
        if (signal?.aborted) {
          if (error && typeof error === "object") error.attempts = attempt;
          throw error;
        }
      }
    }
  }

  /** "(已自动重试，共尝试 3 次)" for an error that was retried, otherwise an empty string. */
  function note(error) {
    const n = Number(error?.attempts);
    return n > 1 ? tr(`（已自动重试，共尝试 ${n} 次）`, ` (retried automatically, ${n} attempts in total)`) : "";
  }

  DeepRead.Retry = { ATTEMPTS, DELAYS, retryable, pause, run, note };
})();
