/* OpenAI-compatible Chat Completions client. License: AGPL-3.0-or-later */
/* global DeepRead, Services, fetch, AbortController, TextDecoder, setTimeout, clearTimeout */

DeepRead.LLM = (function () {
  const DEFAULT_TIMEOUT_MS = 240000;
  const MODES = ["json_schema", "json_object", "none"];
  // Session cache of downgraded json modes, keyed by "baseURL\nmodel".
  const modeCache = new Map();
  const unsupportedEffort = new Set();
  const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"];
  // OpenAI reasoning families, with or without a gateway prefix such as "vendor/gpt-6-luna".
  const REASONING_MODEL = /(?:^|\/)(?:gpt-[56](?:[-.]|$)|o[134](?:[-.]|$))/i;
  // DeepSeek V4 and later think at "high" unless told otherwise. The older deepseek-chat does not
  // think, and naming a level would switch that on, so it is left out.
  const THINKS_BY_DEFAULT = /(?:^|\/)deepseek-(?:flash|pro|v[4-9])(?:[-.:]|$)/i;
  const unsupportedSubmission = new Set();
  const unsupportedStream = new Set(); // models whose replies have to be asked for in one piece

  function cfgOf(config) {
    return config || DeepRead.prefs.llmConfig();
  }

  function isConfigured(config) {
    const c = cfgOf(config) || {};
    return !!(String(c.baseURL || "").trim() && String(c.model || "").trim());
  }

  /**
   * Gecko opens 6 connections to a server and 32 to a proxy. Over HTTP/1.1 each carries one request, so with a
   * higher concurrency the others would wait inside Zotero, with their time running. Raised for as long as the
   * plugin runs, in the default branch: nothing is written to the profile, and a value of the user's own wins.
   */
  const CONNECTIONS = ["server", "proxy"].map((end) => "network.http.max-persistent-connections-per-" + end);
  const connections = new Map(); // preference -> its value before
  function allowConnections(wanted) {
    if (typeof Services === "undefined" || !Services.prefs?.getDefaultBranch) return;
    const defaults = Services.prefs.getDefaultBranch("");
    for (const name of CONNECTIONS) {
      try {
        const now = defaults.getIntPref(name);
        if (now >= wanted) continue;
        if (!connections.has(name)) connections.set(name, now);
        defaults.setIntPref(name, wanted);
      } catch (e) { DeepRead.log("Could not raise the number of connections", String(e)); }
    }
  }
  function shutdown() {
    for (const [name, value] of connections) try { Services.prefs.getDefaultBranch("").setIntPref(name, value); } catch {}
    connections.clear();
  }

  function abortError() {
    const e = new Error("The operation was aborted");
    e.name = "AbortError";
    return e;
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(abortError());
      let onAbort;
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      if (signal) {
        onAbort = () => {
          clearTimeout(timer);
          reject(abortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  function effectiveMode(config) {
    const configured = MODES.includes(config.jsonMode) ? config.jsonMode : "json_object";
    const cached = modeCache.get(`${config.baseURL}\n${config.model}`);
    if (!cached) return configured;
    return MODES.indexOf(cached) > MODES.indexOf(configured) ? cached : configured;
  }

  function formatFor(mode, responseFormat) {
    if (!responseFormat || mode === "none") return undefined;
    if (mode === "json_object") return { type: "json_object" };
    return responseFormat;
  }

  function buildMessages(messages, system) {
    const list = Array.isArray(messages) ? messages.slice() : [];
    if (system) list.unshift({ role: "system", content: system });
    return list;
  }

  function buildHeaders(config) {
    const headers = { "Content-Type": "application/json" };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    Object.assign(headers, config.extraHeaders || {});
    return headers;
  }

  function stripThink(text) {
    const s = String(text || "");
    const m = /^\s*<think>[\s\S]*?<\/think>\s*/.exec(s);
    return m ? s.slice(m[0].length) : s;
  }

  function contentToString(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((p) => (typeof p === "string" ? p : (p && (p.type === "text" || p.text !== undefined) ? p.text || "" : "")))
        .join("");
    }
    return "";
  }

  async function makeError(response) {
    let body = "";
    try {
      body = await response.text();
    }
    catch (e) { /* ignore */ }
    const err = new Error(`LLM HTTP ${response.status} ${response.statusText || ""}: ${body.slice(0, 500)}`.replace(/ +:/, ":"));
    err.status = response.status;
    err.body = body;
    return err;
  }

  function retryAfterMs(response) {
    const raw = response.headers && response.headers.get && response.headers.get("retry-after");
    let ms = 1000;
    if (raw !== null && raw !== undefined && raw !== "") {
      const n = Number(raw);
      if (Number.isFinite(n)) ms = n * 1000;
      else {
        const d = Date.parse(raw);
        if (Number.isFinite(d)) ms = d - Date.now();
      }
    }
    return Math.max(0, Math.min(20000, ms));
  }

  /**
   * Core request with retry / downgrade handling.
   * `handle(response, ctx)` consumes a successful response and returns the result;
   * it runs while the timeout is still armed.
   */
  async function request({ body, config, signal, timeoutMs, responseFormat, onLimited }, handle) {
    const url = `${config.baseURL}/chat/completions`;
    const headers = buildHeaders(config);
    // Twice: a paper in the reader can be translated beside the queue, each with this many requests.
    allowConnections((Number(config.concurrency) || 1) * 2);
    const modelKey = `${config.baseURL}\n${config.model}`;
    const terminalTool = body.tool_choice?.type === "function" && !!responseFormat;
    // PDF translation has a complete schema. Honour the selected response mode
    // without forcing a tool call that would bypass response_format.
    let retryAsJSON = responseFormat?.type === "json_schema";
    let mode = effectiveMode(config);
    let netRetries = 0;
    let rateRetries = 0;
    const netBackoff = [1000, 3000];

    for (;;) {
      if (signal && signal.aborted) throw abortError();
      const payload = Object.assign({}, body);
      if (terminalTool && (retryAsJSON || unsupportedSubmission.has(modelKey))) {
        delete payload.tools;
        delete payload.tool_choice;
      }
      // Named submission and JSON response formatting are alternative transports.
      const rf = terminalTool && payload.tool_choice ? undefined : formatFor(mode, responseFormat);
      if (unsupportedEffort.has(`${modelKey}\n${payload.reasoning_effort}`)) delete payload.reasoning_effort;
      if (rf) payload.response_format = rf;

      const controller = new AbortController();
      let timedOut = false;
      let timer = null;
      const onAbort = () => controller.abort();
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      }
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      let response;
      let failure = null;
      try {
        response = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (response.ok) {
          const result = await handle(response);
          cleanup();
          return result;
        }
        failure = await makeError(response);
      }
      catch (e) {
        cleanup();
        if (signal && signal.aborted) throw abortError();
        if (timedOut) {
          const te = new Error(`LLM request timeout after ${Math.round(timeoutMs / 1000)}s`);
          te.name = "TimeoutError";
          throw te;
        }
        if (e && e.status) throw e; // error raised by handler (e.g. in-stream error)
        failure = e instanceof Error ? e : new Error(String(e));
        failure.isNetwork = true;
      }
      cleanup();

      const status = failure.status;
      if ((status === 400 || status === 422) && payload.temperature !== undefined &&
          /temperature/i.test(failure.body || "")) {
        delete body.temperature;
        DeepRead.log("Model rejected temperature; retrying without it");
        continue;
      }
      if ((status === 400 || status === 422) && payload.reasoning_effort &&
          /reasoning[ _-]?effort/i.test(failure.body || "")) {
        unsupportedEffort.add(`${modelKey}\n${payload.reasoning_effort}`);
        DeepRead.log(`LLM reasoning_effort=${payload.reasoning_effort} rejected by ${config.model}; omitted`);
        continue;
      }
      if ((status === 400 || status === 422) && payload.stream && responseFormat && /\bstream/i.test(failure.body || "")) {
        unsupportedStream.add(modelKey);
        body.stream = false;
        DeepRead.log(`LLM streaming rejected by ${config.model}; asking for whole replies`);
        continue;
      }
      if (terminalTool && payload.tool_choice && (status === 400 || status === 422)) {
        retryAsJSON = true;
        if (/\btools?\b|tool[ _-]choice|function[ _-]call/i.test(failure.body || "")) {
          unsupportedSubmission.add(modelKey);
        }
        continue;
      }
      if ((status === 400 || status === 422) && rf
        && /response_format|json_schema|json_object/i.test(failure.body || "")) {
        const next = MODES[MODES.indexOf(mode) + 1];
        if (next) {
          mode = next;
          modeCache.set(`${config.baseURL}\n${config.model}`, mode);
          DeepRead.log(`LLM json mode downgraded to ${mode} for ${config.model}`);
          continue;
        }
      }
      if (status === 429) onLimited?.();
      if (status === 429 && rateRetries < 3) {
        rateRetries++;
        const wait = retryAfterMs(response);
        DeepRead.log(`LLM 429, retry ${rateRetries} in ${wait}ms`);
        await sleep(wait, signal);
        continue;
      }
      if ((failure.isNetwork || status >= 500) && netRetries < netBackoff.length) {
        const wait = netBackoff[netRetries++];
        DeepRead.log(`LLM ${status || "network error"}, retry ${netRetries} in ${wait}ms`);
        await sleep(wait, signal);
        continue;
      }
      if (failure.isNetwork) failure.message = `LLM network error: ${failure.message}`;
      throw failure;
    }
  }

  function baseBody(config, { messages, system, temperature, maxTokens, reasoningEffort, tools, toolChoice }, stream) {
    const body = {
      model: config.model,
      messages: buildMessages(messages, system),
      temperature: temperature !== undefined ? temperature : config.temperature,
      stream,
    };
    if (body.temperature === undefined) delete body.temperature;
    if (maxTokens) body.max_tokens = maxTokens;
    if (tools?.length) {
      body.tools = tools;
      if (toolChoice) body.tool_choice = toolChoice;
    }
    // A level chosen for this model wins; "auto" keeps each task's own default.
    if (EFFORTS.includes(config.reasoningEffort)) body.reasoning_effort = config.reasoningEffort;
    else if (reasoningEffort && (REASONING_MODEL.test(config.model) || THINKS_BY_DEFAULT.test(config.model))) body.reasoning_effort = reasoningEffort;
    return body;
  }

  /** Calls `take` with the data of each server-sent event until it returns true or the reply ends. */
  async function readEvents(response, take) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "", done = false;
    const processEvent = (eventText) => {
      const data = eventText.split("\n").filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, "")).join("\n").trim();
      if (!data) return;
      if (data === "[DONE]") {
        done = true;
        return;
      }
      let json;
      try {
        json = JSON.parse(data);
      }
      catch (e) {
        return;
      }
      if (json && json.error) {
        const err = new Error(`LLM stream error: ${typeof json.error === "string" ? json.error : (json.error.message || JSON.stringify(json.error))}`);
        err.status = Number(json.error.code) || 500;
        throw err;
      }
      take(json);
    };
    const drain = (final) => {
      buffer = buffer.replace(/\r\n?/g, "\n");
      let idx;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const ev = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        processEvent(ev);
        if (done) return;
      }
      if (final && buffer.trim()) {
        processEvent(buffer);
        buffer = "";
      }
    };
    try {
      while (!done) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        drain(false);
      }
      if (!done) {
        buffer += decoder.decode();
        drain(true);
      }
    }
    finally {
      try {
        await reader.cancel();
      }
      catch (e) { /* ignore */ }
    }
  }

  /** The reply of a stream in the form a whole one has. `onText` gets what is written so far. */
  async function gather(response, onText) {
    let content = "", finish = null;
    const calls = [];
    await readEvents(response, (json) => {
      const choice = json?.choices?.[0], delta = choice?.delta || choice?.message;
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (!delta) return;
      content += contentToString(delta.content);
      for (const [i, part] of [...(delta.tool_calls || []), ...(delta.function_call ? [{ index: 0, function: delta.function_call }] : [])].entries()) {
        const call = (calls[part.index ?? i] ||= { type: "function", function: { name: "", arguments: "" } });
        if (part.id) call.id = part.id;
        if (part.function?.name && call.function.name !== part.function.name) call.function.name += part.function.name;
        if (typeof part.function?.arguments === "string") call.function.arguments += part.function.arguments;
      }
      const written = calls.length ? calls.filter(Boolean).map((call) => call.function.arguments).join("\n") : visibleText(content).text;
      if (written) onText(written);
    });
    const tools = calls.filter(Boolean);
    return { choices: [{ message: { role: "assistant", content, ...(tools.length ? { tool_calls: tools } : {}) }, finish_reason: finish }] };
  }

  /**
   * One whole reply. With `onText` it is streamed where the service can do that: onText gets the text of the
   * reply, or of its tool call, as it grows. Nothing else changes, and a new try starts from the beginning.
   * `onLimited` is called whenever the service refuses the request because there are too many (429).
   */
  async function complete(opts = {}) {
    const config = cfgOf(opts.config), modelKey = `${config.baseURL}\n${config.model}`;
    const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    const ask = (streamed) => {
      const body = baseBody(config, opts, streamed);
      return request({ body, config, signal: opts.signal, timeoutMs, responseFormat: opts.responseFormat, onLimited: opts.onLimited }, async (response) => {
        const whole = !body.stream || /\bjson\b/i.test(response.headers?.get?.("content-type") || "");
        const raw = whole ? await response.json() : await gather(response, opts.onText);
        const message = raw && raw.choices && raw.choices[0] && raw.choices[0].message;
        const content = stripThink(contentToString(message && message.content));
        const result = { content, raw };
        if (raw && raw.usage) result.usage = raw.usage;
        if (!whole && !content && !message.tool_calls) result.empty = true;
        return result;
      });
    };
    if (typeof opts.onText !== "function" || unsupportedStream.has(modelKey)) return ask(false);
    try {
      const result = await ask(true);
      if (!result.empty) return result;
      unsupportedStream.add(modelKey);
      DeepRead.log(`LLM stream of ${config.model} was empty; asking for whole replies`);
    }
    catch (error) {
      // Reported inside the stream, where it could not be tried again.
      if (!/^LLM stream error/.test(error?.message || "") || opts.signal?.aborted) throw error;
      DeepRead.log("LLM stream broke off; asking for the whole reply", error.message);
    }
    return ask(false);
  }

  /** Visible text of a (possibly partial) stream, hiding a leading <think> block. */
  function visibleText(full) {
    const trimmed = full.replace(/^\s+/, "");
    const open = "<think>";
    if (trimmed.length < open.length) {
      if (open.startsWith(trimmed)) return { pending: true, text: "" };
      return { pending: false, text: full };
    }
    if (!trimmed.startsWith(open)) return { pending: false, text: full };
    const end = trimmed.indexOf("</think>");
    if (end < 0) return { pending: true, text: "" };
    return { pending: false, text: trimmed.slice(end + 8).replace(/^\s+/, "") };
  }

  async function stream(opts = {}) {
    const config = cfgOf(opts.config);
    const body = baseBody(config, opts, true);
    const onDelta = typeof opts.onDelta === "function" ? opts.onDelta : null;
    return request({ body, config, signal: opts.signal, timeoutMs: opts.timeoutMs || 0 }, async (response) => {
      let full = "";
      let emitted = "";

      const emit = () => {
        const v = visibleText(full);
        if (v.pending) return;
        if (v.text.length > emitted.length && v.text.startsWith(emitted)) {
          const delta = v.text.slice(emitted.length);
          emitted = v.text;
          if (onDelta) onDelta(delta, emitted);
        }
      };

      await readEvents(response, (json) => {
        const delta = json && json.choices && json.choices[0] && json.choices[0].delta;
        const piece = delta && contentToString(delta.content);
        if (piece) {
          full += piece;
          emit();
        }
      });

      // Flush: if still pending (unclosed <think> or short prefix), expose the raw text.
      const v = visibleText(full);
      const finalText = v.pending ? full : v.text;
      if (finalText.length > emitted.length && finalText.startsWith(emitted)) {
        const delta = finalText.slice(emitted.length);
        emitted = finalText;
        if (onDelta) onDelta(delta, emitted);
      }
      return finalText;
    });
  }

  /** Context window advertised by a /models row, in tokens (0 when the server says nothing). */
  function contextOf(row) {
    for (const v of [row?.context_length, row?.context_window, row?.max_context_length,
      row?.context_size, row?.max_input_tokens, row?.top_provider?.context_length]) {
      if (Number.isFinite(Number(v)) && Number(v) > 0) return Math.floor(Number(v));
    }
    return 0;
  }

  const CONTEXT_CHOICES = [8192, 32768, 128000, 200000, 400000, 1000000];

  /** 128000 -> "128K", 1048576 -> "1M". */
  function formatTokens(n) {
    if (!(n > 0)) return "";
    if (n >= 1000000) return `${Math.round(n / 100000) / 10}M`;
    return n >= 1000 ? `${Math.round(n / (n % 1000 ? 1024 : 1000))}K` : String(n);
  }

  function effortLabel(effort) {
    const [zh, en] = {
      none: ["关闭", "Off"], minimal: ["极低", "Minimal"], low: ["低", "Low"],
      medium: ["中", "Medium"], high: ["高", "High"], xhigh: ["极高", "Extra high"],
    }[effort] || ["自动", "Auto"];
    return DeepRead.bilingual(zh, en);
  }

  /** How much text one translation request carries, for a given context window. */
  function batchLimits({ contextWindow = 0, detectedContext = 0 } = {}) {
    const small = (n) => n > 0 && n < 16000;
    if (small(contextWindow) || (!contextWindow && small(detectedContext))) return { units: 3, chars: 1800 };
    if (contextWindow >= 400000) return { units: 14, chars: 9000 };
    if (contextWindow >= 100000) return { units: 10, chars: 6000 };
    return { units: 6, chars: 3600 };
  }

  async function listModels(config) {
    return (await modelCatalog(config)).map((m) => m.id);
  }

  async function modelCatalog(config) {
    const c = cfgOf(config);
    if (!/^https?:\/\//i.test(c.baseURL)) throw new Error("Base URL: https://…/v1");
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 15000);
    try {
      const response = await fetch(c.baseURL + "/models", {
        headers: buildHeaders(c), signal: ctrl.signal, redirect: "error", credentials: "omit"
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const body = await response.json();
      const rows = Array.isArray(body) ? body : body.data;
      const models = new Map();
      for (const row of Array.isArray(rows) ? rows : []) {
        const id = typeof row === "string" ? row : row?.id;
        if (typeof id === "string" && id.trim()) models.set(id, contextOf(row));
      }
      if (!models.size) throw new Error("GET /models: no model IDs");
      return [...models.keys()].sort().map(id => ({ id, context: models.get(id) }));
    } finally {
      clearTimeout(timeout);
    }
  }

  async function testConnection(config) {
    try {
      const c = cfgOf(config);
      if (!isConfigured(c)) return { ok: false, message: "Base URL and model are required" };
      const effortKey = `${c.baseURL}\n${c.model}\n${c.reasoningEffort}`;
      unsupportedEffort.delete(effortKey);
      const t0 = Date.now();
      const res = await complete({
        config: c,
        messages: [{ role: "user", content: "Reply with OK" }],
        // Reasoning tokens count against max_tokens, so leave it open when a level is set.
        maxTokens: c.reasoningEffort ? undefined : 8,
        temperature: 0,
        timeoutMs: 30000,
      });
      const ms = Date.now() - t0;
      const effort = !c.reasoningEffort ? ""
        : unsupportedEffort.has(effortKey) ? ` - reasoning_effort=${c.reasoningEffort} not supported, omitted`
          : ` - reasoning_effort=${c.reasoningEffort}`;
      return { ok: true, message: `OK: ${c.model} (${ms} ms)${effort}${res.content ? ` - ${res.content.slice(0, 40)}` : ""}` };
    }
    catch (e) {
      return { ok: false, message: (e && e.message) || String(e) };
    }
  }

  return { complete, stream, shutdown, testConnection, listModels, modelCatalog, batchLimits, isConfigured, EFFORTS, CONTEXT_CHOICES, formatTokens, effortLabel, _modeCache: modeCache };
})();
