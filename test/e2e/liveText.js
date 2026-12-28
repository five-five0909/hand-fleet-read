/* A page that is being read fills up passage by passage while the model still writes. Uses real streamed HTTP
 * replies (test/fake-faults.mjs, E2E_LLM_URL): what is complete is shown and saved, also when the page is stopped,
 * and the page is not painted once for every passage. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wait = async (fn, label, seconds = 20) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(20)) if (await fn()) return;
    throw Error("timeout: " + label);
  };
  const check = (name, ok, detail) => {
    E2E.result.steps.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) });
    if (!ok) throw Error(name);
  };
  await wait(() => Zotero.DeepRead?.prefPaneID, "plugin");
  const D = Zotero.DeepRead, win = Zotero.getMainWindow(), shots = E2E.env("DEEPREAD_E2E_SHOTS"), url = E2E.env("E2E_LLM_URL");
  const raw = (value) => Components.utils.waiveXrays(value), service = new URL(url).origin;
  const get = async (path) => (await win.fetch(service + path)).json();
  win.resizeTo(1600, 1000);
  for (const [key, value] of Object.entries({ "parser.provider": "builtin", "llm.baseURL": url, "llm.model": "fake", "llm.apiKey": "fake-key", "llm.concurrency": 1 })) D.prefs.set(key, value);
  const pdf = await D.ParallelPDF.create(), font = await pdf.embedFont("Times-Roman");
  for (let n = 1; n <= 4; n++) {
    const page = pdf.addPage();
    page.setSize(500, 760);
    for (let part = 0; part < 6; part++) for (let line = 0; line < 5; line++)
      page.drawText(`${["Alpha", "Beta", "Gamma", "Delta"][n - 1]} part ${part + 1}: reading systems matter to everyone who relies on them.`.slice(0, line === 4 ? 40 : 90) + (line === 4 ? "." : ""), { x: 60, y: 700 - part * 115 - line * 13, size: 10, font });
  }
  const path = PathUtils.join(shots, "live-text.pdf");
  await IOUtils.write(path, Uint8Array.from(await pdf.save()));
  const item = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(path), libraryID: Zotero.Libraries.userLibraryID });
  const zotero = await Zotero.Reader.open(item.id);
  await zotero._initPromise;
  const session = D.Session.forReader(zotero);
  await session.init();
  await raw(zotero._internalReader)._primaryView.initializedPromise;
  const reader = (session.comparison ||= new D.ParallelReader(session));
  const doc = zotero._iframeWindow.document;
  await reader.open(doc.querySelector(".dr-parallel-button"));
  await wait(() => reader.native?.ready && reader.page?.units?.length && reader.surface, "page");
  const total = reader.page.units.length, shownNow = () => reader.surface.target.stage.querySelectorAll(".dr-parallel-text").length;
  check("the page has several passages", total >= 5, { total });

  // One request for the page, a passage every 500 ms.
  await get("/__set?mode=ok&pace=500");
  const before = (await get("/__count")).count;
  const seen = [];
  let paints = 0;
  const paint = reader.paintSurface;
  reader.paintSurface = function (surface) { if (surface === this.surface) paints++; return paint.call(this, surface); };
  const began = Date.now();
  const timer = win.setInterval(() => { const n = shownNow(); while (seen.length < n) seen.push(Date.now() - began); }, 20);
  await reader.translatePage();
  const took = Date.now() - began;
  win.clearInterval(timer);
  const calls = (await get("/__count")).count - before;
  check("every passage is translated by one request", calls === 1 && reader.page.units.every((u) => u.translation), { calls, status: reader.status.textContent });
  check("the first passage is there long before the reply ends", seen.length === total && seen[0] < took - 1000, { seen, took });
  check("they come one after the other", new Set(seen).size >= Math.min(4, total - 1), { seen });
  const saved = async (index) => { const row = await D.Store.comparisonData(session.key, reader.page.fingerprint, reader.slotOf({ ...reader.page, index })); return (row?.translations ?? row ?? []).length; };
  check("all of them are saved", (await saved(0)) === total, { saved: await saved(0) });

  // A fast model: passages 20 ms apart are painted together.
  reader.native.navigate(1); reader.native.schedule();
  await wait(() => reader.pageIndex === 1 && reader.page?.units?.length, "second page");
  await get("/__set?mode=ok&pace=20");
  await sleep(400); paints = 0;
  await reader.translatePage();
  check("a fast reply does not paint the page for every passage", shownNow() === reader.page.units.length && paints <= 4, { paints, units: reader.page.units.length });

  // Stopped in the middle: what was complete stays, on the page and in the cache.
  reader.native.navigate(2); reader.native.schedule();
  await wait(() => reader.pageIndex === 2 && reader.page?.units?.length, "third page");
  await get("/__set?mode=ok&pace=500");
  const running = reader.translatePage();
  await wait(() => reader.page.units.filter((u) => u.translation).length >= 2, "two passages");
  reader.pageJob.abort();
  await running; await sleep(700);
  const kept = reader.page.units.filter((u) => u.translation).length;
  check("stopping keeps what was complete", kept >= 2 && kept < reader.page.units.length && shownNow() === kept && (await saved(2)) === kept, { kept, shown: shownNow(), saved: await saved(2) });
  await get("/__set?mode=ok");
  await reader.translatePage();
  check("the rest follows later, also from a service that does not stream", reader.page.units.every((u) => u.translation) && shownNow() === reader.page.units.length);

  // During a run the reader goes elsewhere. The page left behind is not painted meanwhile, and is there on return.
  const again = async (index) => {
    await D.Store.saveComparisonData(session.key, reader.page.fingerprint, reader.slotOf({ ...reader.page, index }), null);
    reader.close();
    await reader.open(doc.querySelector(".dr-parallel-button"));
    reader.native.navigate(index); reader.native.schedule();
    await wait(() => reader.pageIndex === index && reader.page?.units?.length && !reader.page.units.some((u) => u.translation), "page anew");
  };
  const painted = {}, painter = D.ParallelReader.prototype.paintSurface;
  D.ParallelReader.prototype.paintSurface = function (surface) { painted[surface.index] = (painted[surface.index] || 0) + 1; return painter.call(this, surface); };
  const blocks = (index) => reader.native.pages.get(index)?.target.stage.querySelectorAll(".dr-parallel-text").length || 0;
  await get("/__set?mode=ok&pace=500");
  await again(0);
  let whole = reader.translateBook([0]);
  await wait(() => reader.page.units.some((u) => u.translation), "text on the first page");
  reader.native.navigate(3); reader.native.schedule();
  await wait(() => reader.native.wanted.has(3) && !reader.native.wanted.has(1), "the last page"); await sleep(300);
  painted[0] = 0;
  await sleep(1200);
  const away = { painted: painted[0], done: reader.page.units.filter((u) => u.translation).length };
  reader.native.navigate(0); reader.native.schedule();
  await wait(() => blocks(0) >= away.done, "the text on return", 3);
  check("a page out of sight is not painted for every passage, and is up to date on return", away.painted === 0 && away.done >= 2 && away.done < total, away);
  reader.native.navigate(3); reader.native.schedule();
  await whole; await sleep(300);
  check("finished out of sight it is complete", blocks(0) === total, { shown: blocks(0), total });

  // The page the reader has gone to fills up passage by passage too, although the run began elsewhere.
  await again(3);
  reader.native.navigate(0); reader.native.schedule();
  await wait(() => reader.pageIndex === 0, "back on the first page");
  whole = reader.translateBook([3]);
  reader.native.navigate(3); reader.native.schedule();
  const steps = new Set();
  for (let done = false; !done; await sleep(30)) { steps.add(blocks(3)); done = !reader.book; }
  await whole; await sleep(300);
  check("the page the reader has gone to fills up while the run is under way", steps.size >= 4 && blocks(3) === reader.native.pages.get(3).page.units.length, { steps: [...steps], shown: blocks(3) });
  D.ParallelReader.prototype.paintSurface = painter;
  await again(3);

  // The view is closed while text comes in.
  await get("/__set?mode=ok&pace=300");
  const closing = reader.translatePage();
  await wait(() => reader.page?.units.some((u) => u.translation), "a passage");
  reader.close();
  await closing; await sleep(600);
  check("closing the view in the middle is quiet", !reader.root);
  await get("/__set?mode=ok");
  return { ok: true };
};
