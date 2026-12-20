/* End-to-end check for automatic retries: a failed page or paper is retried by itself and only reported as
 * failed after three tries. Runs offline with a stubbed model. License: AGPL-3.0-or-later */
E2E.run = async function () {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const check = (name, ok) => { E2E.result.steps.push({ name, ok: !!ok }); if (!ok) throw new Error(name); };
  async function until(fn, timeoutMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fn()) return;
      await sleep(50);
    }
    throw new Error("Timed out waiting for condition");
  }
  await until(() => Zotero.DeepRead?.prefPaneID);
  const D = Zotero.DeepRead;
  const win = Zotero.getMainWindow();

  // Keep the real policy (3 tries) but shrink the waits so the test does not sit idle.
  const realDelays = [...D.Retry.DELAYS];
  D.Retry.DELAYS[0] = 30;
  D.Retry.DELAYS[1] = 30;
  check("the retry policy allows three tries in total", D.Retry.ATTEMPTS === 3);

  const item = await Zotero.Attachments.importFromFile({
    file: Zotero.File.pathToFile(E2E.env("DEEPREAD_E2E_PDF")),
    libraryID: Zotero.Libraries.userLibraryID
  });

  const origLLM = D.LLM.complete;
  const origParser = D.prefs.parserConfig;
  const origCfg = D.LLM.isConfigured;
  const origRun = D.Retry.run;
  const origBook = D.ParallelReader.prototype.runBackgroundBook;
  // `broken`: every translation request fails. `healOnRetry`: the first automatic retry fixes it.
  let broken = false, muted = false, healOnRetry = false, translationCalls = 0, retries = 0, bookRuns = 0;
  D.LLM.isConfigured = () => true;
  D.prefs.parserConfig = () => ({ provider: "builtin" });
  D.Retry.run = (task, opts = {}) => origRun(task, {
    ...opts,
    onRetry: (...args) => {
      retries++;
      if (healOnRetry) broken = muted = false;
      opts.onRetry?.(...args);
    }
  });
  D.ParallelReader.prototype.runBackgroundBook = function (...args) {
    bookRuns++;
    return origBook.apply(this, args);
  };
  D.LLM.complete = async (args) => {
    const payload = args.messages[0].content;
    const start = payload.indexOf("[");
    const list = start >= 0 ? JSON.parse(payload.slice(start)) : [];
    if (Array.isArray(list) && list.length && list[0]?.id) {
      translationCalls++;
      // The model answers, but without any usable translation: the page is reported incomplete.
      if (muted) return { content: JSON.stringify({ translations: [] }) };
      if (broken) throw Object.assign(new Error("LLM HTTP 500 Internal Server Error: simulated outage"), { status: 500 });
      return {
        content: JSON.stringify({
          translations: list.map((u) => ({ id: u.id, translation: "自动重试译文：" + String(u.source_text || "").slice(0, 18) }))
        })
      };
    }
    return { content: JSON.stringify({ terms: [] }) };
  };
  const reset = () => { broken = muted = false; healOnRetry = false; translationCalls = 0; retries = 0; bookRuns = 0; };
  const runQueue = async () => {
    const entry = await D.BatchQueue.inspectAttachment(item);
    D.BatchQueue.enqueue([entry], { restart: false, exportDual: false, sourceLabel: "retry test", win });
    await until(() => { const s = D.BatchQueue.getStatus(); return s.mode === "done" || s.mode === "stopped"; }, 60000);
    return D.BatchQueue.getStatus();
  };

  let reader, comparison, session, button;
  const reopen = async () => {
    comparison?.root && comparison.close(false);
    button.click();
    await until(() => session.comparison?.root && session.comparison.page?.units?.length);
    comparison = session.comparison;
  };
  try {
    // 0. Baseline: a run without any failure, to know how many pages a complete translation stores.
    reset();
    await D.Store.clearCache({ keepParse: false });
    let status = await runQueue();
    const baseline = await D.BatchQueue.inspectAttachment(item);
    check("baseline run without failures finishes and stores translated pages",
      status.mode === "done" && status.completed === 1 && status.failed === 0 && retries === 0 && baseline.translatedPages > 0);

    // 1. Background queue: the model fails at first and recovers; the paper finishes without being reported failed.
    reset();
    await D.Store.clearCache({ keepParse: false });
    broken = true; healOnRetry = true;
    status = await runQueue();
    check("background run: pages that failed once are retried automatically and finish",
      status.mode === "done" && status.completed === 1 && status.failed === 0 && retries >= 1);
    const healed = await D.BatchQueue.inspectAttachment(item);
    check("background run: the retried run stored every page the baseline did",
      healed.translatedPages === baseline.translatedPages && healed.status === baseline.status);

    // 2. Background queue: the model never recovers; the paper is reported failed after three tries, not more.
    reset();
    await D.Store.clearCache({ keepParse: false });
    broken = true;
    status = await runQueue();
    check("background run: a page that keeps failing is reported as failed", status.mode === "done" && status.failed === 1 && status.completed === 0);
    check("background run: the failed page was tried three times, then the paper was not retried again",
      retries >= 2 && translationCalls >= 3 && bookRuns === 1);
    const failedText = status.failedMessages.join("\n");
    check("background run: the failure message says it was retried automatically",
      /3/.test(failedText) && /自动重试|retried automatically/.test(failedText));
    D.BatchQueue.shutdown();

    // 2b. The model answers without usable translations: pages stay incomplete, are retried, then reported.
    reset();
    await D.Store.clearCache({ keepParse: false });
    muted = true; healOnRetry = true;
    status = await runQueue();
    const mutedHealed = await D.BatchQueue.inspectAttachment(item);
    check("background run: pages left incomplete are retried automatically and finish",
      status.mode === "done" && status.completed === 1 && status.failed === 0 && retries >= 1 &&
      mutedHealed.translatedPages === baseline.translatedPages);
    reset();
    await D.Store.clearCache({ keepParse: false });
    muted = true;
    status = await runQueue();
    const mutedText = status.failedMessages.join("\n");
    check("background run: pages that stay incomplete are reported after three tries, without retrying the paper",
      status.mode === "done" && status.failed === 1 && retries >= 2 && bookRuns === 1 &&
      /未完成|incomplete/.test(mutedText) && /3/.test(mutedText));
    D.BatchQueue.shutdown();

    // 3. Interactive page translation: same rules in the reader.
    reset();
    await D.Store.clearCache({ keepParse: false });
    reader = await Zotero.Reader.open(item.id);
    await reader._initPromise;
    session = D.Session.forReader(reader);
    await session.init();
    button = session.overlay.readerDoc.querySelector(".dr-parallel-button");
    button.click();
    await until(() => session.comparison?.page?.units?.length);
    comparison = session.comparison;
    const pending = () => comparison.page.units.some((u) => !u.translation);
    check("page translation starts with untranslated passages", pending());

    broken = true; healOnRetry = true;
    await comparison.translatePage();
    check("page translation: a failed try is retried automatically and the page completes",
      retries >= 1 && !pending() && !comparison.exportControl.disabled);

    reset();
    await D.Store.clearCache({ keepParse: false });
    await reopen();
    check("page translation: the page is untranslated again before the failing run", pending());
    broken = true;
    await comparison.translatePage();
    const message = comparison.status.textContent || "";
    check("page translation: three tries are made before giving up", retries === 2 && translationCalls >= 3);
    check("page translation: the status explains the failure and the automatic retries",
      /失败|failed/i.test(message) && /自动重试|retried automatically/.test(message));
    check("page translation: the page stays retryable", pending() && !comparison.page.busy && !comparison.exportControl.disabled);

    // 4. Interactive whole-document translation retries the failed pages too.
    reset();
    await D.Store.clearCache({ keepParse: false });
    await reopen();
    broken = true; healOnRetry = true;
    await comparison.translateBook();
    const bookHealed = await D.BatchQueue.inspectAttachment(item);
    check("whole document: failed pages are retried automatically and every page is stored",
      retries >= 1 && !comparison.book && bookHealed.translatedPages === baseline.translatedPages);
    check("whole document: the status does not report a failure after the retry",
      !/失败|未完成|failed|incomplete/i.test(comparison.status.textContent || ""));

    // 5. Retranslating resets each page once; a retry continues from what the failed try saved.
    const resets = [];
    const origRestart = D.Store.restartComparisonTranslations;
    D.Store.restartComparisonTranslations = function (...args) {
      resets.push(String(args[3]));
      return origRestart.apply(this, args);
    };
    try {
      reset();
      broken = true; healOnRetry = true;
      await comparison.translateBook(null, { restart: true });
    } finally {
      D.Store.restartComparisonTranslations = origRestart;
    }
    const redone = await D.BatchQueue.inspectAttachment(item);
    const savedRows = async (index) => {
      const saved = await D.Store.comparisonData(session.key, comparison.page.fingerprint, `page:${index}:zh`);
      return saved?.translations || saved || [];
    };
    const [rows0, rows1] = [await savedRows(0), await savedRows(1)];
    check("retranslation: failed pages are retried and every page with text is stored again",
      retries >= 1 && redone.translatedPages >= baseline.translatedPages &&
      rows0.length > 0 && rows1.length > 0 && [...rows0, ...rows1].every((r) => r.text) &&
      !/失败|未完成|failed|incomplete/i.test(comparison.status.textContent || ""));
    check("retranslation: each page is reset exactly once, retries do not wipe the saved work",
      resets.length > 0 && new Set(resets).size === resets.length);
  } finally {
    D.LLM.complete = origLLM;
    D.LLM.isConfigured = origCfg;
    D.prefs.parserConfig = origParser;
    D.Retry.run = origRun;
    D.ParallelReader.prototype.runBackgroundBook = origBook;
    D.Retry.DELAYS[0] = realDelays[0];
    D.Retry.DELAYS[1] = realDelays[1];
    try { comparison?.root && comparison.close(false); } catch {}
    D.BatchQueue.shutdown();
    await item.eraseTx().catch(() => {});
  }
  return { checks: E2E.result.steps.length };
};
