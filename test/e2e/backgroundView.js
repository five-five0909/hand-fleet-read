/* The parallel view opened, and closed again, while the same paper is translated in the background. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wait = async (fn, label, seconds = 15) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(40)) if (await fn()) return;
    throw Error("timeout: " + label);
  };
  const failed = [];
  const check = (name, ok, detail) => {
    E2E.result.steps.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) });
    if (!ok) failed.push(name);
  };
  await wait(() => Zotero.DeepRead?.prefPaneID, "plugin");
  const D = Zotero.DeepRead, Q = D.BatchQueue, win = Zotero.getMainWindow(), shots = E2E.env("DEEPREAD_E2E_SHOTS");
  D.bilingual = (zh) => zh;
  D.prefs.set("parser.provider", "builtin");
  D.prefs.set("llm.concurrency", 1);
  D.prefs.set("llm.models", JSON.stringify(["fake", "fake-2"]));
  D.Retry.DELAYS.fill(20);
  const pdf = await D.ParallelPDF.create(), roman = await pdf.embedFont("Times-Roman"), COUNT = 4;
  for (let n = 1; n <= COUNT; n++) {
    const page = pdf.addPage();
    page.setSize(500, 700);
    ["Page number " + "one two three four".split(" ")[n - 1] + " explains why the evaluation of a", "learning system matters to everyone who relies on it in daily", "work, and it shows how that evaluation is carried out."]
      .forEach((line, i) => page.drawText(line, { x: 60, y: 600 - i * 16, size: 12, font: roman }));
  }
  const path = PathUtils.join(shots, "background.pdf");
  await IOUtils.write(path, Uint8Array.from(await pdf.save()));
  const item = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(path), libraryID: Zotero.Libraries.userLibraryID });
  const zotero = await Zotero.Reader.open(item.id);
  await zotero._initPromise;
  const session = D.Session.forReader(zotero);
  await session.init();
  await Components.utils.waiveXrays(zotero._internalReader)._primaryView.initializedPromise;
  const errors = [], log = D.log;
  D.log = (...args) => { if (/is undefined|is null|dead object/u.test(args.join(" "))) errors.push(args.join(" ").slice(0, 200)); return log.apply(D, args); };
  let hold = null, release = () => {}, refused = "", asked = 0;
  D.LLM.complete = async (options) => {
    const text = options.messages[0].content, at = text.indexOf("[{");
    if (at < 0) return { content: JSON.stringify({ terms: [] }) };
    const rows = JSON.parse(text.slice(at));
    if (!rows[0].source_text) return { content: JSON.stringify({ terms: [] }) };
    asked++;
    await hold;
    return { content: JSON.stringify({ translations: rows.filter((r) => !refused || !r.source_text.includes(refused)).map((r) => ({ id: r.id,
      translation: "这一页说明了为什么对学习系统的评估对每天依赖它的人都很重要，并且展示了如何进行这种评估，以及它的结果。" })) }) };
  };
  const block = () => { hold = new Promise((resolve) => { release = () => { hold = null; resolve(); }; }); };
  const button = () => zotero._iframeWindow.document.querySelector(".dr-parallel-button");
  const task = () => Q.tasks().at(-1);
  const start = async (restart) => {
    block();
    const before = asked;
    Q.enqueue([await Q.inspectAttachment(item)], { restart, win });
    await wait(() => asked > before, "a request of the background run");
  };
  const ended = () => wait(() => ["done", "stopped"].includes(Q.getStatus().mode), "end of the background run", 30);
  const attempt = async (name, fn) => { try { await fn(); } catch (error) { check(name, false, String(error).slice(0, 200)); } };
  const works = async (when) => {
    const reader = session.comparison, status = () => reader.status?.textContent || "";
    check(when + ": the status line belongs to the view", reader.status?.isConnected);
    await attempt(when + ": the page is taken over without scrolling", async () => {
      await wait(() => reader.page?.units?.length && !reader.pageButton.disabled, "page", 5);
      check(when + ": the page is taken over without scrolling", /第 \d \/ 4 页/u.test(status()), status());
    });
    await attempt(when + ": turning the page", async () => {
      reader.native.navigate(3);
      reader.native.schedule();
      await wait(() => reader.page?.index === 3 && /第 4 \/ 4 页/u.test(status()), "page 4", 5);
      check(when + ": turning the page", true);
    });
    await attempt(when + ": translate page", async () => {
      await wait(() => reader.page && !reader.pageButton.disabled, "button", 5);
      const unit = reader.page.units.find((u) => !u.translation), before = asked;
      if (unit) {
        reader.pageButton.click();
        await wait(() => unit.translation || reader.page.units.every((u) => u.translation), "translation", 5);
        await wait(() => !reader.pageJob, "end", 5);
      }
      check(when + ": translate page", !unit || (asked > before && /已译 1\/1/u.test(status())), status());
    });
    await attempt(when + ": translate all", async () => {
      await reader.translateBook();
      check(when + ": translate all", !reader.book && /已经全部译完/u.test(status()), status());
    });
    await attempt(when + ": another model", async () => {
      const other = D.prefs.llmConfig().model === "fake" ? "fake-2" : "fake";
      await reader.useModel(other);
      check(when + ": another model", status().includes(other), status());
    });
    await attempt(when + ": settings changed", async () => {
      const page = { ...reader.page, language: "xx" };
      check(when + ": settings changed", reader.settingsChanged(page) && /已变更/u.test(status()), status());
    });
  };

  // 1. Opened in the middle, still open at the end. The last page fails and is translated by hand afterwards.
  refused = "Page number four";
  await start(false);
  await session.comparison.open(button());
  const first = session.comparison.status;
  await sleep(300);
  check("while it runs the view says so", /后台|第 \d\/4 页/u.test(first.textContent), first.textContent);
  release();
  await ended();
  refused = "";
  await sleep(300);
  await works("opened midway");

  // 2. Opened and closed again in the middle: the background run goes on.
  session.comparison.close();
  await start(true);
  await session.comparison.open(button());
  await sleep(200);
  session.comparison.close();
  release();
  await ended();
  check("closing the view does not end the background run", task()?.state === "done", { state: task()?.state, failure: task()?.failure?.reason });
  check("a closed view still has a status to write to", !!session.comparison.status && !session.comparison.status.isConnected);
  await session.comparison.open(button());
  await works("closed midway, opened again");

  // 3. Open before it starts, closed in the middle.
  await start(true);
  session.comparison.close();
  release();
  await ended();
  check("a view that was open before can be closed as well", task()?.state === "done", { state: task()?.state, failure: task()?.failure?.reason });
  await session.comparison.open(button());
  await works("open before, closed midway, opened again");
  check("nothing was read from a missing object", !errors.length, errors);
  if (failed.length) throw Error(failed.length + " failed: " + failed.join("; "));
};
