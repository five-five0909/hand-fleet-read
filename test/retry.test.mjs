import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const logs = [];
const scope = vm.createContext({
  DeepRead: { bilingual: (zh, en) => en, log: (...a) => logs.push(a.join(" ")) },
  setTimeout,
  clearTimeout
});
vm.runInContext(readFileSync(new URL("../addon/content/scripts/services/retry.js", import.meta.url), "utf8"), scope);
const Retry = scope.DeepRead.Retry;
const fast = { delays: [0, 0] };
const fail = (message, props = {}) => Object.assign(new Error(message), props);

// 1. A first-try success runs once and is never delayed.
{
  let calls = 0;
  const value = await Retry.run(async () => { calls++; return "ok"; }, fast);
  assert.equal(value, "ok");
  assert.equal(calls, 1);
}

// 2. Two failures and then a success: the task gets attempt numbers 1, 2, 3 and the caller is told about each retry.
{
  const seen = [], notified = [];
  const value = await Retry.run(async (attempt) => {
    seen.push(attempt);
    if (attempt < 3) throw fail("flaky", { incomplete: true });
    return "done";
  }, { ...fast, onRetry: (next, total) => notified.push([next, total]) });
  assert.equal(value, "done");
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual(notified, [[2, 3], [3, 3]]);
}

// 3. Three failures: the last error is reported once, marked as tried three times, and keeps its own flags.
{
  let calls = 0;
  await assert.rejects(
    () => Retry.run(async () => { calls++; throw fail("still missing", { incomplete: true }); }, fast),
    (error) => error.attempts === 3 && error.exhausted === true && error.incomplete === true && error.message === "still missing"
  );
  assert.equal(calls, 3);
}

// 4. Network errors, timeouts, rate limits and server errors are retried.
for (const props of [
  { isNetwork: true },
  { name: "TimeoutError" },
  { status: 429 },
  { status: 500 },
  { status: 503 }
]) {
  let calls = 0;
  const value = await Retry.run(async () => { if (++calls < 2) throw fail("transient", props); return calls; }, fast);
  assert.equal(value, 2, JSON.stringify(props));
}

// 5. Errors that waiting cannot fix are reported at once.
for (const status of [401, 402, 403, 404]) {
  let calls = 0;
  await assert.rejects(
    () => Retry.run(async () => { calls++; throw fail("denied", { status }); }, fast),
    (error) => error.attempts === 1 && error.exhausted === true
  );
  assert.equal(calls, 1, `status ${status}`);
}

// 5b. Setup errors flagged by the caller (missing token, no model) are reported at once.
{
  let calls = 0;
  await assert.rejects(
    () => Retry.run(async () => { calls++; throw fail("Enter the token", { noRetry: true }); }, fast),
    (error) => error.attempts === 1 && error.exhausted === true
  );
  assert.equal(calls, 1);
}

// 6. A user's Stop is never retried and is not reported as a failed attempt.
{
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    () => Retry.run(async () => {
      calls++;
      controller.abort();
      throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    }, { ...fast, signal: controller.signal }),
    (error) => error.name === "AbortError" && !error.exhausted
  );
  assert.equal(calls, 1);
}

// 7. Stopping during the wait between attempts returns at once instead of sleeping the full delay.
{
  const controller = new AbortController();
  let calls = 0;
  const started = Date.now();
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(
    () => Retry.run(async () => { calls++; throw fail("flaky"); }, { delays: [60000, 60000], signal: controller.signal }),
    (error) => error.message === "flaky"
  );
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 3000, "the abort cut the 60 s pause short");
}

// 8. The delay between attempts grows and is actually waited.
{
  const times = [];
  await assert.rejects(
    () => Retry.run(async () => { times.push(Date.now()); throw fail("x"); }, { delays: [40, 80] }),
    (error) => error.attempts === 3
  );
  assert.ok(times[1] - times[0] >= 35, "first retry waits");
  assert.ok(times[2] - times[1] >= 75, "second retry waits longer");
}

// 9. A level that already retried (a page inside a paper) is not retried again by the level above.
{
  let paperCalls = 0, pageCalls = 0;
  await assert.rejects(
    () => Retry.run(async () => {
      paperCalls++;
      await Retry.run(async () => { pageCalls++; throw fail("page keeps failing"); }, fast);
    }, fast),
    (error) => error.attempts === 3 && error.exhausted === true
  );
  assert.equal(pageCalls, 3);
  assert.equal(paperCalls, 1, "three tries in total, not 3 x 3");
}
// ...whereas a paper-level failure that was not a page failure is retried on its own.
{
  let paperCalls = 0;
  const value = await Retry.run(async (attempt) => { paperCalls++; if (attempt < 3) throw fail("open timed out"); return "ok"; }, fast);
  assert.equal(value, "ok");
  assert.equal(paperCalls, 3);
}

// 10. A custom number of attempts is honoured.
{
  let calls = 0;
  await assert.rejects(() => Retry.run(async () => { calls++; throw fail("x"); }, { ...fast, attempts: 2 }));
  assert.equal(calls, 2);
}

// 11. The status suffix only appears for errors that were retried.
assert.equal(Retry.note(Object.assign(new Error("x"), { attempts: 3 })), " (retried automatically, 3 attempts in total)");
assert.equal(Retry.note(Object.assign(new Error("x"), { attempts: 1 })), "");
assert.equal(Retry.note(new Error("x")), "");
assert.equal(Retry.note(null), "");

// 12. Retries are logged for diagnosis.
assert.ok(logs.some((line) => /attempt 1\/3 failed/.test(line)));

console.log("PASS retry: three attempts, transient vs fatal errors, Stop, no multiplied retries, delays and status notes");
