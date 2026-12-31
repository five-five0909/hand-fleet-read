/*
 * hand-fleet-read preferences pane script (runs in the preferences window scope).
 * License: AGPL-3.0-or-later
 */
(function () {
  var PREFIX = "extensions.zotero.deepread.";
  var HTML_NS = "http://www.w3.org/1999/xhtml";
  var XUL_NS = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";
  var PRESETS = {
    deepseek: ["https://api.deepseek.com/v1", "deepseek-chat"],
    dashscope: ["https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus"],
    zhipu: ["https://open.bigmodel.cn/api/paas/v4", "glm-4-flash"],
    ark: ["https://ark.cn-beijing.volces.com/api/v3", ""],
    siliconflow: ["https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V3"],
    openrouter: ["https://openrouter.ai/api/v1", "deepseek/deepseek-chat"],
    openai: ["https://api.openai.com/v1", "gpt-4o-mini"],
    ollama: ["http://127.0.0.1:11434/v1", "qwen2.5:7b"],
  };

  function $(id) {
    return document.getElementById(id);
  }


  var PRESET_NAMES = {
    deepseek: "DeepSeek",
    dashscope: "阿里云百炼 / 通义",
    zhipu: "智谱 GLM",
    ark: "火山方舟 / 豆包",
    siliconflow: "SiliconFlow",
    openrouter: "OpenRouter",
    openai: "OpenAI",
    ollama: "Ollama",
  };
  // Flat pref key -> [profile field, control id, kind]
  var PROFILE_FIELDS = [
    ["baseURL", "llm.baseURL", "deepread-pref-llm-baseurl"],
    ["apiKey", "llm.apiKey", "deepread-pref-llm-apikey"],
    ["model", "llm.model", "deepread-pref-llm-model"],
    ["jsonMode", "llm.jsonMode", "deepread-pref-llm-jsonmode"],
    ["temperature", "llm.temperature", "deepread-pref-llm-temperature"],
    ["concurrency", "llm.concurrency", "deepread-pref-llm-concurrency"],
    ["extraHeaders", "llm.extraHeaders", "deepread-pref-llm-extraheaders"],
  ];
  var profiles = [];
  var activeId = "";
  var savedProfiles = "";
  var pickerOpen = false;
  var writingPrefs = 0;

  function getPref(key, fallback) {
    try {
      var v = Zotero.Prefs.get(PREFIX + key, true);
      return v === undefined || v === null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function setPref(key, value) {
    writingPrefs++;
    try {
      Zotero.Prefs.set(PREFIX + key, value, true);
    } catch (e) {
      Zotero.debug("[hand-fleet-read] pref set failed: " + e);
    } finally {
      writingPrefs--;
    }
  }

  function newId() {
    return "p_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function readFlatProfile() {
    var p = { preset: guessPreset() };
    PROFILE_FIELDS.forEach(function (f) {
      p[f[0]] = getPref(f[1], "");
    });
    p.concurrency = Number(p.concurrency) || 8;
    p.temperature = String(p.temperature);
    p.models = parseJSON(getPref("llm.models", "[]"), []);
    p.modelOptions = parseJSON(getPref("llm.modelOptions", "{}"), {});
    return normalizeModels(p);
  }

  function parseJSON(text, fallback) {
    try {
      return JSON.parse(String(text)) || fallback;
    } catch (e) {
      return fallback;
    }
  }

  // The model in use is always one of the ticked ones.
  function normalizeModels(p) {
    var list = Array.isArray(p.models) ? p.models : [];
    p.models = [...new Set(list.filter(function (m) { return typeof m === "string" && m.trim(); }))];
    if (p.model && !p.models.includes(p.model)) p.models.unshift(p.model);
    if (!p.modelOptions || typeof p.modelOptions !== "object") p.modelOptions = {};
    if (!Array.isArray(p.catalog)) p.catalog = [];
    return p;
  }

  function loadProfiles() {
    try {
      var list = JSON.parse(String(getPref("llm.profiles", "[]")) || "[]");
      profiles = Array.isArray(list) ? list.filter(function (p) { return p && p.id; }) : [];
    } catch (e) {
      profiles = [];
    }
    activeId = String(getPref("llm.activeProfile", "") || "");
    if (!profiles.length) {
      // Migration: wrap the current flat llm.* prefs into the first profile.
      var p = readFlatProfile();
      p.id = newId();
      p.name = PRESET_NAMES[p.preset] || "默认";
      profiles = [p];
      activeId = p.id;
      saveProfiles();
    } else if (!profiles.some(function (p) { return p.id === activeId; })) {
      activeId = profiles[0].id;
      setPref("llm.activeProfile", activeId);
      applyProfileToFlat(profiles[0]);
    }
    profiles.forEach(normalizeModels);
    savedProfiles = String(getPref("llm.profiles", "[]"));
  }

  function saveProfiles() {
    savedProfiles = JSON.stringify(profiles);
    setPref("llm.profiles", savedProfiles);
    setPref("llm.activeProfile", activeId);
  }

  function activeProfile() {
    for (var i = 0; i < profiles.length; i++) if (profiles[i].id === activeId) return profiles[i];
    return null;
  }

  function applyProfileToFlat(p) {
    PROFILE_FIELDS.forEach(function (f) {
      var v = p[f[0]];
      if (v === undefined || v === null) v = f[0] === "concurrency" ? 8 : "";
      if (f[0] === "concurrency") v = Number(v) || 8;
      else v = String(v);
      setPref(f[1], v);
    });
    normalizeModels(p);
    setPref("llm.models", JSON.stringify(p.models));
    setPref("llm.modelOptions", JSON.stringify(p.modelOptions));
  }

  /** Keep a number saved by an older version or another computer selectable, in its place. */
  function offerConcurrency(menu, value) {
    var popup = menu.querySelector && menu.querySelector("menupopup");
    if (!popup || !(Number(value) > 0)) return;
    var items = Array.prototype.slice.call(popup.children);
    items.forEach(function (item) { if (item.hasAttribute("data-extra")) item.remove(); });
    items = Array.prototype.slice.call(popup.children);
    if (items.some(function (item) { return item.getAttribute("value") === value; })) return;
    var extra = document.createXULElement("menuitem");
    extra.setAttribute("label", value);
    extra.setAttribute("value", value);
    extra.setAttribute("data-extra", "true");
    popup.insertBefore(extra, items.find(function (item) { return Number(item.getAttribute("value")) > Number(value); }) || null);
  }

  function refreshControls(skipFocused) {
    var p = activeProfile();
    if (!p) return;
    var active = skipFocused ? document.activeElement : null;
    PROFILE_FIELDS.forEach(function (f) {
      var el = $(f[2]);
      if (!el || el === active) return;
      var value = String(getPref(f[1], ""));
      if (f[0] === "concurrency") offerConcurrency(el, value);
      el.value = value;
    });
    var preset = $("deepread-pref-llm-preset");
    if (preset && preset !== active) preset.value = p.preset || guessPreset();
    var name = $("deepread-pref-profile-name");
    if (name && name !== active) name.value = p.name || "";
  }

  var modelRequest = 0;
  function resetModels() {
    modelRequest++;
    $("deepread-pref-model-fetch").disabled = false;
    $("deepread-pref-model-status").textContent = "";
  }

  function html(tag, cls, text) {
    var el = document.createElementNS(HTML_NS, tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function xul(tag) {
    return document.createElementNS(XUL_NS, tag);
  }

  function detectedContext(p, id) {
    var row = p.catalog.find(function (m) { return m.id === id; });
    return (row && row.context) || 0;
  }

  function candidateIds(p) {
    if (!p) return [];
    return [...new Set([...p.catalog.map(function (m) { return m.id; }), ...p.models])];
  }

  function updateModelToggle(p) {
    var toggle = $("deepread-pref-model-toggle");
    if (!toggle) return;
    var ids = candidateIds(p);
    var show = p && (p.catalog.length > 0 || ids.length > 1);
    toggle.hidden = !show;
    if (!show) return;
    var tr = Zotero.DeepRead.bilingual;
    var count = " (" + p.models.length + "/" + ids.length + ")";
    var label = (pickerOpen ? tr("收起列表", "Hide list") : tr("选择模型", "Choose models")) + count;
    toggle.setAttribute("label", label);
    toggle.label = label;
    toggle.setAttribute("aria-expanded", String(pickerOpen));
  }

  function setPickerOpen(open) {
    var p = activeProfile();
    var ids = candidateIds(p);
    var next = !!open && ids.length > 0;
    var wasOpen = pickerOpen;
    pickerOpen = next;
    var picker = $("deepread-pref-model-picker");
    if (picker) picker.hidden = !pickerOpen;
    if (wasOpen && !pickerOpen) {
      var filter = $("deepread-pref-model-filter");
      if (filter && filter.value) filter.value = "";
      var status = $("deepread-pref-model-status");
      if (status && status.dataset && status.dataset.pickerHint === "1") {
        status.textContent = "";
        delete status.dataset.pickerHint;
      }
    }
    updateModelToggle(p);
    if (pickerOpen) renderModelChips();
  }

  function updateChipBadge(p, id) {
    var list = $("deepread-pref-model-list");
    if (!list) return;
    var format = Zotero.DeepRead.LLM.formatTokens;
    for (var i = 0; i < list.children.length; i++) {
      var chip = list.children[i];
      if (chip.value !== id) continue;
      var badge = chip.querySelector(".deepread-model-badge");
      var context = (p.modelOptions[id] && p.modelOptions[id].context) || detectedContext(p, id);
      if (context) {
        if (!badge) {
          badge = html("span", "deepread-model-badge");
          chip.append(badge);
        }
        badge.textContent = format(context);
      } else if (badge) {
        badge.remove();
      }
      break;
    }
  }

  function renderModelChips() {
    var p = activeProfile();
    if (!p) return;
    var tr = Zotero.DeepRead.bilingual;
    var ids = candidateIds(p);
    var filter = $("deepread-pref-model-filter");
    var query = filter ? filter.value.trim().toLowerCase() : "";
    var list = $("deepread-pref-model-list");
    var focused = document.activeElement && document.activeElement.parentElement === list
      ? document.activeElement.value : null;
    var scroll = list.scrollTop;
    list.textContent = "";
    var format = Zotero.DeepRead.LLM.formatTokens;
    var visible = ids.filter(function (id) { return id.toLowerCase().includes(query); });
    visible.forEach(function (id) {
      var on = p.models.includes(id);
      var chip = html("button", "deepread-model-chip");
      chip.type = "button";
      chip.value = id;
      chip.setAttribute("aria-pressed", String(on));
      chip.append(html("span", "", (on ? "✓ " : "") + id));
      var context = (p.modelOptions[id] && p.modelOptions[id].context) || detectedContext(p, id);
      if (context) chip.append(html("span", "deepread-model-badge", format(context)));
      list.append(chip);
      if (id === focused) chip.focus();
    });
    if (!visible.length && query) {
      list.append(html("div", "deepread-model-empty", tr("没有匹配的模型", "No matching models")));
    } else if (query && pickerOpen) {
      var st = $("deepread-pref-model-status");
      if (st) {
        st.textContent = tr("匹配 " + visible.length + " / " + ids.length + " 个模型" + (visible.length === 1 ? "（按回车切换）" : ""),
          "Matched " + visible.length + " / " + ids.length + (visible.length === 1 ? " (press Enter to toggle)" : ""));
        st.dataset.pickerHint = "1";
      }
    }
    list.scrollTop = scroll;
    if (filter) filter.hidden = ids.length < 2 && !query;
    var allBtn = $("deepread-pref-model-all");
    var noneBtn = $("deepread-pref-model-none");
    if (allBtn) {
      allBtn.hidden = ids.length < 2;
      allBtn.disabled = !visible.length || visible.every(function (id) { return p.models.includes(id); });
    }
    if (noneBtn) {
      noneBtn.hidden = ids.length < 2;
      var visibleEnabled = visible.filter(function (id) { return p.models.includes(id); });
      noneBtn.disabled = !visibleEnabled.length || (p.models.length <= 1 && visibleEnabled.length <= 1);
    }
    if (!ids.length && pickerOpen) pickerOpen = false;
    var picker = $("deepread-pref-model-picker");
    if (picker) picker.hidden = !pickerOpen;
    updateModelToggle(p);
  }

  // Fetched and ticked models as toggle chips; the ticked ones also get a settings row.
  function renderModels() {
    var p = activeProfile();
    if (!p) return;
    renderModelChips();
    renderModelSettings();
  }

  // Native XUL <menulist> opens reliably in Zotero's chrome preferences window,
  // unlike <html:select> which fails to pop open in XUL documents.
  function choice(label, options, value, onPick) {
    var wrap = html("div", "deepread-model-choice");
    wrap.append(html("span", "deepread-model-choice-label", label));
    var menulist = xul("menulist");
    menulist.setAttribute("native", "true");
    menulist.setAttribute("aria-label", label);
    var popup = xul("menupopup");
    var selectedLabel = "";
    options.forEach(function (o) {
      var item = xul("menuitem");
      item.setAttribute("label", o[1]);
      item.setAttribute("value", o[0]);
      if (o[0] === value) {
        item.setAttribute("selected", "true");
        selectedLabel = o[1];
      }
      popup.append(item);
    });
    menulist.setAttribute("value", value);
    if (selectedLabel) menulist.setAttribute("label", selectedLabel);
    menulist.append(popup);
    var currentValue = value;
    var handlePick = function (event) {
      var target = event && event.target;
      var v = target && target.localName === "menuitem"
        ? (target.getAttribute("value") || "")
        : String(menulist.value !== undefined && menulist.value !== null ? menulist.value : "");
      if (v === currentValue) return;
      currentValue = v;
      onPick(v);
    };
    menulist.addEventListener("command", handlePick);
    menulist.addEventListener("change", handlePick);
    wrap.append(menulist);
    return { wrap: wrap, menulist: menulist, value: value };
  }

  function saveModelOption(id, patch) {
    var p = activeProfile();
    if (!p) return;
    p.modelOptions[id] = { ...p.modelOptions[id], ...patch };
    applyProfileToFlat(p);
    saveProfiles();
    $("deepread-pref-llm-status").value = "";
    updateChipBadge(p, id);
  }

  function renderModelSettings() {
    var p = activeProfile();
    var box = $("deepread-pref-model-settings");
    var tr = Zotero.DeepRead.bilingual;
    var LLM = Zotero.DeepRead.LLM;
    var scroll = box.scrollTop;
    box.textContent = "";
    box.hidden = !p.models.length;
    if (!p.models.length) return;
    box.append(html("div", "deepread-pref-hint deepread-model-settings-head",
      tr("已启用的模型（" + p.models.length + "）· 点击设为默认",
        "Enabled models (" + p.models.length + ") · click a row to set default")));
    var pendingValues = [];
    p.models.forEach(function (id) {
      var options = p.modelOptions[id] || {};
      var active = id === p.model;
      var row = html("div", "deepread-model-row" + (active ? " is-active" : ""));
      row.dataset.model = id;
      var name = html("label", "deepread-model-name");
      var radio = html("input");
      radio.type = "radio";
      radio.name = "deepread-model-current";
      radio.value = id;
      radio.checked = active;
      radio.addEventListener("change", function () {
        if (activeProfile().model !== id) setModels(activeProfile().models, id);
      });
      name.append(radio, html("span", "", id));
      row.addEventListener("click", function (event) {
        if (event.target.closest(".deepread-model-choice, menulist, menupopup, menuitem, select, button, input")) return;
        if (activeProfile().model !== id) setModels(activeProfile().models, id);
      });
      var detected = detectedContext(p, id) || options.detected || 0;
      var sizes = [...new Set([...LLM.CONTEXT_CHOICES, ...(options.context ? [options.context] : [])])]
        .sort(function (a, b) { return a - b; });
      var ctxChoice = choice(tr("上下文", "Context"), [
        ["0", detected ? tr("自动", "Auto") + " (" + LLM.formatTokens(detected) + ")" : tr("自动", "Auto")],
        ...sizes.map(function (n) { return [String(n), LLM.formatTokens(n)]; })
      ], String(options.context || 0), function (v) { saveModelOption(id, { context: Number(v), detected: detected }); });
      var effortChoice = choice(tr("思考强度", "Reasoning"), [
        ["", LLM.effortLabel("")],
        ...LLM.EFFORTS.map(function (e) { return [e, LLM.effortLabel(e)]; })
      ], options.effort || "", function (v) { saveModelOption(id, { effort: v }); });
      var removeBtn = html("button", "deepread-model-remove", "×");
      removeBtn.type = "button";
      removeBtn.setAttribute("aria-label", tr("移除模型 " + id, "Remove model " + id));
      removeBtn.disabled = p.models.length <= 1;
      removeBtn.title = p.models.length <= 1
        ? tr("至少保留一个已启用模型", "Keep at least one enabled model")
        : tr("移除此模型", "Remove this model");
      removeBtn.addEventListener("click", function (event) {
        event.stopPropagation();
        toggleModel(id);
      });
      row.append(name, ctxChoice.wrap, effortChoice.wrap, removeBtn);
      box.append(row);
      pendingValues.push(ctxChoice, effortChoice);
    });
    // Sync menulist .value after insertion so XUL MozMenuList upgrades reflect the selected item.
    pendingValues.forEach(function (c) {
      try { c.menulist.value = c.value; } catch (e) {}
    });
    box.scrollTop = scroll;
  }

  function setModels(models, current) {
    var p = activeProfile();
    if (!models.includes(current)) current = models[0] || "";
    p.models = models;
    p.model = current;
    models.forEach(function (id) {
      var detected = detectedContext(p, id);
      if (detected) p.modelOptions[id] = { ...p.modelOptions[id], detected: detected };
    });
    applyProfileToFlat(p);
    saveProfiles();
    $("deepread-pref-llm-model").value = p.model;
    $("deepread-pref-llm-status").value = "";
    renderModels();
    renderProfiles();
  }

  function toggleModel(id) {
    var p = activeProfile();
    var tr = Zotero.DeepRead.bilingual;
    if (p.models.includes(id)) {
      if (p.models.length === 1) {
        $("deepread-pref-model-status").textContent = tr("至少保留一个已启用模型", "Keep at least one enabled model");
        return;
      }
      $("deepread-pref-model-status").textContent = "";
      setModels(p.models.filter(function (m) { return m !== id; }), p.model);
      return;
    }
    var models = [...p.models, id];
    var current = p.model;
    // A preset's placeholder model that this server does not list gives way to the first real pick.
    var placeholder = Object.values(PRESETS).some(function (v) { return v[1] === current; });
    if (p.catalog.length && placeholder && !detectedRow(p, current)) {
      models = models.filter(function (m) { return m !== current; });
      current = id;
    }
    $("deepread-pref-model-status").textContent = "";
    setModels(models, current || id);
  }

  function detectedRow(p, id) {
    return p.catalog.some(function (m) { return m.id === id; });
  }

  function visibleModels() {
    return [...$("deepread-pref-model-list").children]
      .filter(function (el) { return el.tagName && el.tagName.toLowerCase() === "button" && el.value; })
      .map(function (chip) { return chip.value; });
  }

  function commitModelInput(explicitAdd) {
    var input = $("deepread-pref-llm-model");
    var p = activeProfile();
    if (!input || !p) return;
    var tr = Zotero.DeepRead.bilingual;
    var value = String(input.value || "").trim();
    if (!value) {
      if (p.models.length) {
        input.value = p.model;
      } else if (p.model) {
        setModels([], "");
      }
      if (explicitAdd) {
        input.focus();
        input.select();
      }
      return;
    }
    if (p.models.includes(value)) {
      if (p.model !== value) {
        setModels(p.models, value);
        if (explicitAdd) {
          $("deepread-pref-model-status").textContent = tr("已设为默认模型：", "Set as default model: ") + value;
        }
      } else {
        input.value = value;
        if (explicitAdd) {
          input.focus();
          input.select();
          $("deepread-pref-model-status").textContent = tr("请输入新的模型 ID，按回车或再点「+ 添加」", "Type a new model ID, then press Enter or click + Add");
        }
      }
      return;
    }
    setModels([...p.models, value], value);
    $("deepread-pref-model-status").textContent = tr("已添加并启用模型：", "Added and enabled: ") + value;
  }

  var prefObservers = [];
  var syncTimer = 0;
  var showPrompt = null, showSync = null; // redraw a section after settings arrived

  function syncFromExternalPrefs() {
    if (writingPrefs > 0) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () {
      if (writingPrefs > 0) return;
      var currentProfiles = String(getPref("llm.profiles", "[]"));
      var currentModel = String(getPref("llm.model", ""));
      var currentModels = String(getPref("llm.models", "[]"));
      var currentOptions = String(getPref("llm.modelOptions", "{}"));
      var p = activeProfile();
      var unchanged = currentProfiles === savedProfiles && p &&
        p.model === currentModel &&
        JSON.stringify(p.models) === currentModels &&
        JSON.stringify(p.modelOptions) === currentOptions;
      if (unchanged) return;
      loadProfiles();
      refreshControls(true);
      renderProfiles();
      renderModels();
    }, 0);
  }

  function wireBlankSpaceHandlers() {
    var interactiveSelector = "input, textarea, select, button, menulist, menuitem, menupopup, checkbox, radio, a, .deepread-card, .deepread-model-chip, .deepread-model-row";
    var onMouseDown = function (event) {
      var target = event.target;
      var root = $("deepread-pref-root");
      if (!root) return;
      if (pickerOpen) {
        var keepOpen = target && target.closest && target.closest(
          "#deepread-pref-model-picker, #deepread-pref-model-fetch, #deepread-pref-model-toggle, #deepread-pref-model-add, #deepread-pref-llm-model, #deepread-pref-model-status"
        );
        if (!keepOpen) setPickerOpen(false);
      }
      var active = document.activeElement;
      if (active && root.contains(active) && (active.localName === "input" || active.localName === "textarea")) {
        var hitInteractive = target && target.closest && target.closest(interactiveSelector);
        if (!hitInteractive) active.blur();
      }
    };
    var onKeyDown = function (event) {
      if (event.key !== "Escape") return;
      var filter = $("deepread-pref-model-filter");
      if (filter && document.activeElement === filter && filter.value) {
        filter.value = "";
        renderModelChips();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (pickerOpen) {
        setPickerOpen(false);
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("unload", function () {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("focus", syncFromExternalPrefs);
      clearTimeout(syncTimer);
      prefObservers.splice(0).forEach(function (id) {
        try { Zotero.Prefs.unregisterObserver(id); } catch (e) {}
      });
    }, { once: true });
  }

  function wireModelList() {
    var button = $("deepread-pref-model-fetch");
    var status = $("deepread-pref-model-status");
    var tr = Zotero.DeepRead.bilingual;
    button.addEventListener("command", async function () {
      resetModels();
      var request = modelRequest;
      button.disabled = true;
      status.textContent = tr("正在获取模型…", "Fetching models…");
      try {
        var catalog = await Zotero.DeepRead.LLM.modelCatalog();
        if (request !== modelRequest) return;
        var p = activeProfile();
        p.catalog = catalog;
        setModels(p.models, p.model);
        setPickerOpen(true);
        status.textContent = tr("点击模型名勾选（可多选），点击空白处收起", "Click names to enable (multi-select); click blank space to collapse") + " (" + catalog.length + ")";
        status.dataset.pickerHint = "1";
        var filter = $("deepread-pref-model-filter");
        if (filter && !filter.hidden) filter.focus();
        else ($("deepread-pref-model-list").querySelector('[aria-pressed="true"]')
          || $("deepread-pref-model-list").firstElementChild)?.focus();
      } catch (e) {
        if (request === modelRequest) status.textContent = tr("未获取到模型，可手动输入 ID。", "Enter the model ID manually. ") + e.message;
      } finally {
        if (request === modelRequest) button.disabled = false;
      }
    });
    var toggle = $("deepread-pref-model-toggle");
    if (toggle) toggle.addEventListener("command", function () {
      setPickerOpen(!pickerOpen);
      if (pickerOpen) {
        var filter = $("deepread-pref-model-filter");
        if (filter && !filter.hidden) filter.focus();
      }
    });
    var done = $("deepread-pref-model-done");
    if (done) done.addEventListener("command", function () { setPickerOpen(false); });
    var addBtn = $("deepread-pref-model-add");
    if (addBtn) addBtn.addEventListener("command", function () { commitModelInput(true); });
    $("deepread-pref-model-list").addEventListener("click", function (event) {
      var chip = event.target.closest("button");
      if (chip) toggleModel(chip.value);
    });
    var filterEl = $("deepread-pref-model-filter");
    filterEl.addEventListener("input", renderModelChips);
    filterEl.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        var vis = visibleModels();
        if (vis.length === 1) {
          event.preventDefault();
          event.stopPropagation();
          toggleModel(vis[0]);
        }
      }
    });
    $("deepread-pref-model-all").addEventListener("command", function () {
      var p = activeProfile();
      var vis = visibleModels();
      if (!vis.length) return;
      status.textContent = "";
      setModels([...new Set([...p.models, ...vis])], p.model);
    });
    $("deepread-pref-model-none").addEventListener("command", function () {
      var p = activeProfile();
      var hidden = new Set(visibleModels());
      var keep = p.models.filter(function (m) { return !hidden.has(m); });
      // One model must stay enabled.
      if (!keep.length && p.model) {
        status.textContent = tr("已保留默认模型：", "Kept default model: ") + p.model;
      } else {
        status.textContent = "";
      }
      setModels(keep.length ? keep : [p.model].filter(Boolean), p.model);
    });
    var modelInput = $("deepread-pref-llm-model");
    modelInput.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        commitModelInput(true);
      }
    });
    modelInput.addEventListener("change", function () { commitModelInput(false); });
    modelInput.addEventListener("blur", function (event) {
      if (event.relatedTarget && event.relatedTarget.id === "deepread-pref-model-add") return;
      commitModelInput(false);
    });
    // Live two-way sync when the reader switches models or reasoning effort.
    if (typeof Zotero !== "undefined" && Zotero.Prefs && typeof Zotero.Prefs.registerObserver === "function") {
      ["llm.model", "llm.models", "llm.modelOptions", "llm.profiles", "llm.activeProfile"].forEach(function (key) {
        prefObservers.push(Zotero.Prefs.registerObserver("deepread." + key, syncFromExternalPrefs));
      });
    }
    window.addEventListener("focus", syncFromExternalPrefs);
    wireBlankSpaceHandlers();
  }

  function renderCards(container, items, activeValue, onPick) {
    container.textContent = "";
    items.forEach(function (it) {
      var card = document.createElementNS("http://www.w3.org/1999/xhtml", "div");
      card.className = "deepread-card";
      card.setAttribute("role", "radio");
      card.setAttribute("tabindex", "0");
      card.dataset.value = it.value;
      card.setAttribute("aria-checked", it.value === activeValue ? "true" : "false");
      var t = document.createElementNS("http://www.w3.org/1999/xhtml", "span");
      t.className = "deepread-card-title";
      t.textContent = it.title;
      var d = document.createElementNS("http://www.w3.org/1999/xhtml", "span");
      d.className = "deepread-card-desc";
      d.textContent = it.desc;
      var b = document.createElementNS("http://www.w3.org/1999/xhtml", "span");
      b.className = "deepread-card-badge";
      var tpl = $("deepread-pref-current-tpl");
      b.textContent = (tpl && tpl.textContent) || "当前";
      card.appendChild(t);
      card.appendChild(d);
      card.appendChild(b);
      card.addEventListener("click", function () { onPick(it.value); });
      card.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onPick(it.value);
        }
      });
      container.appendChild(card);
    });
  }

  function renderProfiles() {
    var box = $("deepread-pref-profiles");
    if (!box) return;
    renderCards(box, profiles.map(function (p) {
      var more = p.models && p.models.length > 1 ? " +" + (p.models.length - 1) : "";
      return { value: p.id, title: p.name || "—", desc: (p.model || "—") + more };
    }), activeId, switchProfile);
    var del = $("deepread-pref-profile-delete");
    if (del) del.disabled = profiles.length <= 1;
  }

  function switchProfile(id) {
    var p = null;
    profiles.forEach(function (x) { if (x.id === id) p = x; });
    if (!p) return;
    resetModels();
    resetSecretToggles();
    pickerOpen = false;
    $("deepread-pref-llm-status").value = "";
    activeId = id;
    applyProfileToFlat(p);
    saveProfiles();
    refreshControls();
    renderProfiles();
    $("deepread-pref-model-filter").value = "";
    renderModels();
  }

  function addProfile(copyName) {
    var base = activeProfile() || readFlatProfile();
    var p = copyName ? JSON.parse(JSON.stringify(base)) : {
      preset: "custom", baseURL: "", apiKey: "", model: "", extraHeaders: "",
      jsonMode: "json_object", temperature: "0.6", concurrency: 8,
      models: [], modelOptions: {}, catalog: []
    };
    p.id = newId();
    var label = copyName ? base.name || base.model : Zotero.DeepRead.bilingual("新配置", "New profile");
    p.name = label;
    for (var i = 2; profiles.some(x => x.name === p.name); i++) p.name = label + " " + i;
    profiles.push(p);
    switchProfile(p.id);
    var nameEl = $("deepread-pref-profile-name");
    if (nameEl) { nameEl.focus(); nameEl.select(); }
  }

  function deleteProfile() {
    if (profiles.length <= 1) return;
    if (!window.confirm(Zotero.DeepRead.bilingual("删除此配置？", "Delete this profile?") + "\n" + activeProfile().name)) return;
    profiles = profiles.filter(function (p) { return p.id !== activeId; });
    switchProfile(profiles[0].id);
  }

  function setSecretButtonState(btn, reveal) {
    var tr = Zotero.DeepRead.bilingual;
    btn.setAttribute("data-l10n-id", reveal ? "deepread-pref-hide" : "deepread-pref-show");
    var label = reveal ? tr("隐藏", "Hide") : tr("显示", "Show");
    btn.setAttribute("label", label);
    btn.label = label;
  }

  function resetSecretToggles() {
    var root = $("deepread-pref-root");
    if (!root) return;
    root.querySelectorAll(".deepread-secret-toggle").forEach(function (btn) {
      var targetId = btn.dataset ? btn.dataset.target : btn.getAttribute("data-target");
      var input = targetId ? $(targetId) : null;
      if (input) input.type = "password";
      setSecretButtonState(btn, false);
    });
  }

  function wireSecretToggles() {
    var root = $("deepread-pref-root");
    if (!root) return;
    root.querySelectorAll(".deepread-secret-toggle").forEach(function (btn) {
      btn.addEventListener("command", function () {
        var targetId = btn.dataset ? btn.dataset.target : btn.getAttribute("data-target");
        var input = targetId ? $(targetId) : null;
        if (!input) return;
        var reveal = input.type === "password";
        input.type = reveal ? "text" : "password";
        setSecretButtonState(btn, reveal);
      });
    });
  }

  function wireProfiles() {
    loadProfiles();
    refreshControls();
    renderProfiles();
    var add = $("deepread-pref-profile-add");
    if (add) add.addEventListener("command", function () { addProfile(false); });
    var copy = $("deepread-pref-profile-copy");
    if (copy) copy.addEventListener("command", function () { addProfile(true); });
    var del = $("deepread-pref-profile-delete");
    if (del) del.addEventListener("command", deleteProfile);
    var name = $("deepread-pref-profile-name");
    if (name) {
      name.addEventListener("input", function () {
        var p = activeProfile();
        if (!p) return;
        p.name = name.value;
        saveProfiles();
        var box = $("deepread-pref-profiles");
        var activeCard = box && box.querySelector('[aria-checked="true"] .deepread-card-title');
        if (activeCard) activeCard.textContent = p.name || "—";
        else renderProfiles();
      });
    }
    PROFILE_FIELDS.forEach(function ([key, pref, id]) {
      if (key === "model") return;
      var el = $(id);
      var tr = Zotero.DeepRead.bilingual;
      function commit(finalize) {
        var p = activeProfile();
        var value = el.value;
        if (key === "baseURL" && finalize) {
          value = String(value || "").trim();
          el.value = value;
        } else if (key === "concurrency") {
          value = Math.min(64, Math.max(1, Math.floor(Number(el.value) || 8)));
        } else if (key === "temperature" && finalize) {
          var t = Number(String(value).trim());
          value = Number.isFinite(t) ? String(Math.min(2, Math.max(0, t))) : "0.6";
          el.value = value;
        } else if (key === "extraHeaders" && finalize) {
          var trimmed = String(value || "").trim();
          var status = $("deepread-pref-llm-status");
          if (trimmed) {
            try {
              var parsed = JSON.parse(trimmed);
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
              if (status) {
                status.className = "deepread-pref-status";
                status.value = "";
                status.setAttribute("value", "");
              }
            } catch (e) {
              if (status) {
                status.className = "deepread-pref-status error";
                status.value = tr("额外请求头需为有效 JSON 对象，例如 {\"X-Title\": \"hand-fleet-read\"}",
                  "Extra headers must be a valid JSON object, e.g. {\"X-Title\": \"hand-fleet-read\"}");
                status.setAttribute("value", status.value);
              }
            }
          } else if (status) {
            status.className = "deepread-pref-status";
            status.value = "";
            status.setAttribute("value", "");
          }
        }
        if (value === p[key]) return;
        if (key === "baseURL") {
          // Credentials belong to the old endpoint. Clear them before publishing the new URL.
          p.apiKey = "";
          p.extraHeaders = "";
          $("deepread-pref-llm-apikey").value = "";
          $("deepread-pref-llm-extraheaders").value = "";
          setPref("llm.apiKey", "");
          setPref("llm.extraHeaders", "");
        }
        setPref(pref, value);
        p[key] = value;
        if (key === "baseURL") $("deepread-pref-llm-preset").value = p.preset = guessPreset();
        if (["baseURL", "apiKey", "extraHeaders"].includes(key)) resetModels();
        if (key === "baseURL" && p.catalog.length) {
          p.catalog = [];
          pickerOpen = false;
          $("deepread-pref-model-filter").value = "";
          renderModels();
        }
        if (key !== "extraHeaders") $("deepread-pref-llm-status").value = "";
        saveProfiles();
      }
      el.addEventListener(key === "jsonMode" || key === "concurrency" ? "command" : "input", function () { commit(false); });
      el.addEventListener("change", function () { commit(true); });
    });
    wireModelList();
    renderModels();
  }

  // ---- channel 2: parser cards ----
  function wireParserCards() {
    var box = $("deepread-pref-parser-cards");
    if (!box) return;
    var select = function (v) {
      setPref("parser.provider", v);
      var menu = $("deepread-pref-parser-provider");
      if (menu) menu.value = v;
      markCards(box, v);
      updateProviderVisibility();
    };
    bindStaticCards(box, select);
    markCards(box, getPref("parser.provider", "paddleocr"));
  }

  function markCards(box, value) {
    box.querySelectorAll(".deepread-card").forEach(function (c) {
      c.setAttribute("aria-checked", c.dataset.value === value ? "true" : "false");
    });
  }

  function bindStaticCards(box, onPick) {
    box.querySelectorAll(".deepread-card").forEach(function (c) {
      c.addEventListener("click", function () { onPick(c.dataset.value); });
      c.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onPick(c.dataset.value);
        }
      });
    });
  }

  function guessPreset() {
    var url = "";
    try {
      url = String(Zotero.Prefs.get(PREFIX + "llm.baseURL", true) || "").replace(/\/+$/, "");
    } catch (e) {}
    for (var k in PRESETS) {
      if (PRESETS[k][0] === url) return k;
    }
    return "custom";
  }

  function updateProviderVisibility() {
    var menu = $("deepread-pref-parser-provider");
    var provider = menu && menu.value;
    if (!provider) {
      try {
        provider = Zotero.Prefs.get(PREFIX + "parser.provider", true);
      } catch (e) {}
    }
    var known = ["builtin", "grobid", "mineru", "selfhost", "paddleocr"];
    if (known.indexOf(provider) < 0) provider = "paddleocr";
    var cards = $("deepread-pref-parser-cards");
    if (cards) markCards(cards, provider);
    var blocks = {
      paddleocr: "deepread-pref-parser-paddleocr",
      builtin: "deepread-pref-parser-builtin",
      grobid: "deepread-pref-parser-grobid",
      mineru: "deepread-pref-parser-mineru",
      selfhost: "deepread-pref-parser-selfhost",
    };
    for (var k in blocks) {
      var el = $(blocks[k]);
      if (el) el.hidden = k !== provider;
    }
  }

  function wireTest(btnId, statusId, getTarget) {
    var btn = $(btnId);
    var status = $(statusId);
    if (!btn || !status) return;
    btn.addEventListener("command", async function () {
      var target = getTarget();
      var setStatus = function (cls, text) {
        status.className = "deepread-pref-status" + (cls ? " " + cls : "");
        status.setAttribute("value", text);
        status.value = text;
      };
      if (!target || typeof target.testConnection !== "function") {
        setStatus("error", "hand-fleet-read is not loaded");
        return;
      }
      btn.disabled = true;
      setStatus("", "…");
      try {
        // Make sure typed-but-unblurred values are committed to prefs.
        if (document.activeElement && document.activeElement.blur) {
          document.activeElement.blur();
        }
        var res = await target.testConnection();
        setStatus(res && res.ok ? "ok" : "error", (res && res.message) || "");
      } catch (e) {
        setStatus("error", String((e && e.message) || e));
      } finally {
        btn.disabled = false;
      }
    });
  }

  function wirePrompts() {
    var group = $("deepread-pref-prompts");
    var fields = $("deepread-pref-prompt-fields");
    var editor = $("deepread-pref-prompt-text");
    var status = $("deepread-pref-prompt-status");
    var tr = Zotero.DeepRead.bilingual;
    var current;
    var resetBtn = $("deepread-pref-prompt-reset");
    function updateResetState() {
      if (!resetBtn) return;
      var customized = Zotero.DeepRead.TranslationPrompts.isCustomized
        ? Zotero.DeepRead.TranslationPrompts.isCustomized(current)
        : !!String(getPref("translation.prompt." + current, "") || "").trim();
      resetBtn.disabled = !customized;
    }
    function select(key) {
      current = key;
      markCards(group, key);
      fields.hidden = key === "standard";
      editor.value = Zotero.DeepRead.TranslationPrompts.template(key);
      status.textContent = "";
      updateResetState();
    }
    bindStaticCards(group, function (key) {
      setPref("translation.promptPreset", key);
      select(key);
    });
    editor.addEventListener("input", function () {
      var text = editor.value;
      setPref("translation.prompt." + current, text.trim() ? text : "");
      status.textContent = !text.trim() ? tr("空白时使用预设", "Empty: preset in use")
        : text.includes("${sourceText}") ? tr("已保存", "Saved")
        : tr("已保存，原文将自动附在末尾", "Saved. Source text will be appended.");
      updateResetState();
    });
    resetBtn.addEventListener("command", function () {
      if (!window.confirm(tr("恢复此模板并丢弃修改？", "Discard changes to this preset?"))) return;
      setPref("translation.prompt." + current, "");
      select(current);
    });
    showPrompt = function () { select(getPref("translation.promptPreset", "standard")); };
    showPrompt();
    if (typeof Zotero !== "undefined" && Zotero.Prefs && typeof Zotero.Prefs.registerObserver === "function") {
      prefObservers.push(Zotero.Prefs.registerObserver("deepread.translation.promptPreset", function () {
        if (writingPrefs > 0) return;
        var next = getPref("translation.promptPreset", "standard");
        if (next !== current) select(next);
      }));
    }
  }

  function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / (1024 * 1024)).toFixed(2) + " MB";
  }

  function wireCacheTools() {
    var statsEl = $("deepread-cache-stats");
    var statusEl = $("deepread-cache-action-status");
    if (!statsEl) return;
    var tr = Zotero.DeepRead.bilingual;
    var store = function () { return Zotero.DeepRead && Zotero.DeepRead.Store; };
    var buttons = [
      "deepread-cache-refresh",
      "deepread-cache-prune",
      "deepread-cache-clear-trans",
      "deepread-cache-clear-all",
      "deepread-cache-export",
      "deepread-cache-import"
    ].map($).filter(Boolean);
    var lastStats = null;
    function applyCacheButtonStates(busy) {
      buttons.forEach(function (b) { b.disabled = !!busy; });
      if (busy || !lastStats) return;
      var hasAny = lastStats.papers > 0 || lastStats.translatedPages > 0 || lastStats.parseEntries > 0 || lastStats.backups > 0;
      var hasTrans = lastStats.translatedPages > 0 || lastStats.backups > 0;
      if ($("deepread-cache-prune")) $("deepread-cache-prune").disabled = !hasAny;
      if ($("deepread-cache-clear-trans")) $("deepread-cache-clear-trans").disabled = !hasTrans;
      if ($("deepread-cache-clear-all")) $("deepread-cache-clear-all").disabled = !hasAny;
    }
    async function refreshStats() {
      var s = store();
      if (!s || typeof s.cacheStats !== "function") {
        statsEl.textContent = tr("缓存服务尚未就绪。", "Cache store not ready.");
        return;
      }
      try {
        var info = await s.cacheStats();
        lastStats = info;
        var hasAny = info.papers > 0 || info.translatedPages > 0 || info.parseEntries > 0 || info.backups > 0;
        var bk = info.byKind || {};
        statsEl.textContent = hasAny
          ? tr(
              "已缓存 " + info.papers + " 篇文献 · 译文 " + (bk.pages ?? info.translatedPages) +
                " 页 · 解析 " + (bk.parses ?? info.parseEntries) +
                (bk.rangeParses ? "（分段残余 " + bk.rangeParses + "）" : "") +
                (bk.figures ? " · 图内 " + bk.figures : "") +
                (bk.terms ? " · 术语 " + bk.terms : "") +
                (bk.backups ? " · 备份 " + bk.backups : "") +
                " · 约 " + formatBytes(info.bytes),
              info.papers + " papers · " + (bk.pages ?? info.translatedPages) +
                " pages · " + (bk.parses ?? info.parseEntries) + " parses" +
                (bk.rangeParses ? " (" + bk.rangeParses + " range)" : "") +
                (bk.figures ? " · " + bk.figures + " figures" : "") +
                (bk.backups ? " · " + bk.backups + " backups" : "") +
                " · ~" + formatBytes(info.bytes)
            )
          : tr("暂无本地缓存", "No local cache yet");
        applyCacheButtonStates(false);
      } catch (e) {
        statsEl.textContent = tr("读取缓存统计失败：", "Could not read cache stats: ") + String((e && e.message) || e);
      } finally {
        applyCacheButtonStates(false);
      }
    }
    async function runAction(fn) {
      applyCacheButtonStates(true);
      try {
        await fn();
      } catch (e) {
        if (statusEl) statusEl.textContent = String((e && e.message) || e);
      } finally {
        await refreshStats();
      }
    }
    var refreshBtn = $("deepread-cache-refresh");
    if (refreshBtn) refreshBtn.addEventListener("command", function () {
      runAction(async function () {
        if (statusEl) statusEl.textContent = tr("已刷新统计。", "Stats refreshed.");
      });
    });
    var pruneBtn = $("deepread-cache-prune");
    if (pruneBtn) pruneBtn.addEventListener("command", function () {
      runAction(async function () {
        var res = await store().pruneOrphanCache();
        if (statusEl) statusEl.textContent = res.removedPapers
          ? tr("已清理 " + res.removedPapers + " 篇已删文献（" + res.removedRows + " 条记录）。",
            "Pruned " + res.removedPapers + " deleted items (" + res.removedRows + " rows).")
          : tr("没有需要清理的无效缓存。", "No orphan cache found.");
      });
    });
    var clearTransBtn = $("deepread-cache-clear-trans");
    if (clearTransBtn) clearTransBtn.addEventListener("command", function () {
      if (!window.confirm(tr("仅清空全部译文缓存（保留 PaddleOCR / MinerU 解析缓存）？",
        "Clear all cached translations while keeping OCR/layout parses?"))) return;
      runAction(async function () {
        var res = await store().clearCache({ keepParse: true });
        if (statusEl) statusEl.textContent = tr("已清理 " + res.removedRows + " 条译文记录，解析缓存已保留。",
          "Cleared " + res.removedRows + " translation rows; parse cache kept.");
      });
    });
    var clearAllBtn = $("deepread-cache-clear-all");
    if (clearAllBtn) clearAllBtn.addEventListener("command", function () {
      if (!window.confirm(tr("清空全部本地翻译与 OCR 解析缓存？此操作不可撤销。",
        "Clear all local translation and OCR parse cache? This cannot be undone."))) return;
      runAction(async function () {
        var res = await store().clearCache({ keepParse: false });
        if (statusEl) statusEl.textContent = tr("已清空全部缓存（" + res.removedRows + " 条记录）。",
          "Cleared all cache (" + res.removedRows + " rows).");
      });
    });
    var exportBtn = $("deepread-cache-export");
    if (exportBtn) exportBtn.addEventListener("command", function () {
      runAction(async function () {
        var snapshot = await store().exportCacheSnapshot();
        if (!snapshot.rows.length && !(snapshot.glossary && snapshot.glossary.length)) {
          if (statusEl) statusEl.textContent = tr("当前没有可导出的缓存记录。", "No cached data to export.");
          return;
        }
        var { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
        var picker = new FilePicker();
        picker.init(window, tr("导出翻译缓存", "Export translation cache"), picker.modeSave);
        picker.defaultString = "hand-fleet-read-cache-" + new Date().toISOString().slice(0, 10) + ".json";
        picker.defaultExtension = "json";
        picker.appendFilter("JSON", "*.json");
        var rv = await picker.show();
        if (rv !== picker.returnOK && rv !== picker.returnReplace) return;
        await IOUtils.writeUTF8(picker.file, JSON.stringify(snapshot));
        if (statusEl) statusEl.textContent = tr("已导出 " + snapshot.rows.length + " 条缓存记录。",
          "Exported " + snapshot.rows.length + " cache entries.");
      });
    });
    var importBtn = $("deepread-cache-import");
    if (importBtn) importBtn.addEventListener("command", function () {
      runAction(async function () {
        var { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
        var picker = new FilePicker();
        picker.init(window, tr("导入翻译缓存", "Import translation cache"), picker.modeOpen);
        picker.appendFilter("JSON", "*.json");
        var rv = await picker.show();
        if (rv !== picker.returnOK) return;
        var raw = await IOUtils.readUTF8(picker.file);
        var parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (e) {
          throw new Error(tr("缓存文件不是有效的 JSON 格式。", "The selected file is not valid JSON."));
        }
        var res = await store().importCacheSnapshot(parsed);
        if (statusEl) statusEl.textContent = tr(
          "已导入新增 " + res.importedRows + " 条 · 智能合并 " + (res.mergedRows || 0) +
            " 条 · 保留人工校译 " + (res.conflictsKeptManual || 0) +
            " 处 · 跳过 " + res.skippedRows + " 条" +
            (res.glossaryAdded ? " · 术语 +" + res.glossaryAdded : "") + "。",
          "Imported " + res.importedRows + " · Merged " + (res.mergedRows || 0) +
            " · Kept manual " + (res.conflictsKeptManual || 0) +
            " · Skipped " + res.skippedRows +
            (res.glossaryAdded ? " · Glossary +" + res.glossaryAdded : "") + "."
        );
      });
    });

    // Granular 6-step database health inspection & selective repair.
    var checkBtn = $("deepread-cache-check");
    var healthEl = $("deepread-cache-health");
    var lastReport = null;
    function renderHealthReport(report, running) {
      if (!healthEl) return;
      healthEl.hidden = false;
      healthEl.textContent = "";
      var icons = { ok: "✓", warn: "!", error: "×", info: "i" };
      (report.steps || []).forEach(function (st) {
        var row = document.createElementNS(HTML_NS, "div");
        row.className = "deepread-health-row";
        row.dataset.status = st.status || "info";
        var icon = document.createElementNS(HTML_NS, "span");
        icon.className = "deepread-health-icon";
        icon.textContent = icons[st.status] || "•";
        var txt = document.createElementNS(HTML_NS, "span");
        txt.textContent = "[" + st.step + "/" + st.totalSteps + "] " + st.label + "：" + st.detail;
        row.append(icon, txt);
        healthEl.append(row);
      });
      if (running) return;
      var fixable = [];
      if (report.corruptRows && report.corruptRows.length) fixable.push(["corrupt", tr("损坏 JSON (" + report.corruptRows.length + ")", "Corrupt JSON (" + report.corruptRows.length + ")"), true]);
      if (report.redundantRows && report.redundantRows.length) fixable.push(["redundant", tr("冗余分段/句柄 (" + report.redundantRows.length + ")", "Redundant rows (" + report.redundantRows.length + ")"), true]);
      if (report.orphanKeys && report.orphanKeys.length) fixable.push(["orphans", tr("孤儿附件 (" + report.orphanKeys.length + " 篇)", "Orphans (" + report.orphanKeys.length + ")"), false]);
      if (report.backupRows && report.backupRows.length) fixable.push(["backups", tr("旧备份 (" + report.backupRows.length + ")", "Backups (" + report.backupRows.length + ")"), false]);
      if (report.brokenFingerprints && report.brokenFingerprints.length) fixable.push(["brokenFingerprints", tr("缺少指纹 (" + report.brokenFingerprints.length + ")", "Missing FP (" + report.brokenFingerprints.length + ")"), false]);
      if (!fixable.length) return;
      var bar = document.createElementNS(HTML_NS, "div");
      bar.className = "deepread-health-repair";
      var checks = {};
      fixable.forEach(function (item) {
        var lbl = document.createElementNS(HTML_NS, "label");
        lbl.style.cssText = "display:inline-flex;align-items:center;gap:4px;cursor:pointer;";
        var box = document.createElementNS(HTML_NS, "input");
        box.type = "checkbox";
        box.checked = item[2];
        checks[item[0]] = box;
        lbl.append(box, document.createTextNode(item[1]));
        bar.append(lbl);
      });
      var fixBtn = document.createElementNS(HTML_NS, "button");
      fixBtn.type = "button";
      fixBtn.textContent = tr("修复选中项", "Repair selected");
      fixBtn.addEventListener("click", function () {
        var opts = {};
        Object.keys(checks).forEach(function (k) { opts[k] = !!checks[k].checked; });
        runAction(async function () {
          var res = await store().repairDatabase(lastReport, opts);
          if (statusEl) statusEl.textContent = tr("已修复并清理 " + res.removedRows + " 条记录。", "Repaired and removed " + res.removedRows + " row(s).");
          var nextReport = await store().inspectDatabase();
          lastReport = nextReport;
          renderHealthReport(nextReport, false);
          if (papersDetails && papersDetails.open) await refreshPapers();
        });
      });
      bar.append(fixBtn);
      healthEl.append(bar);
    }
    if (checkBtn) checkBtn.addEventListener("command", function () {
      runAction(async function () {
        var live = { steps: [] };
        renderHealthReport(live, true);
        var report = await store().inspectDatabase({
          onStep: function (st) {
            live.steps.push(st);
            renderHealthReport(live, true);
          }
        });
        lastReport = report;
        renderHealthReport(report, false);
        if (statusEl) statusEl.textContent = tr("数据库体检完成（共 " + report.totalRows + " 条记录）。", "DB inspection done (" + report.totalRows + " rows).");
      });
    });

    // Per-paper granular cache management list.
    var papersDetails = $("deepread-cache-papers-details");
    var papersList = $("deepread-cache-papers-list");
    async function refreshPapers() {
      var s = store();
      if (!s || typeof s.listCachedPapers !== "function" || !papersList) return;
      papersList.textContent = "";
      var items = await s.listCachedPapers();
      if (!items.length) {
        var empty = document.createElementNS(HTML_NS, "div");
        empty.className = "deepread-paper-row";
        empty.textContent = tr("暂无可管理的单篇缓存。", "No cached papers.");
        papersList.append(empty);
        return;
      }
      items.forEach(function (p) {
        var row = document.createElementNS(HTML_NS, "div");
        row.className = "deepread-paper-row";
        var meta = document.createElementNS(HTML_NS, "div");
        meta.className = "deepread-paper-meta";
        var title = document.createElementNS(HTML_NS, "div");
        title.className = "deepread-paper-title";
        title.textContent = p.title + (p.deleted ? tr("（原条目已删）", " (deleted)") : p.cloud ? tr("（云端取回）", " (from the cloud)") : "");
        var sub = document.createElementNS(HTML_NS, "div");
        sub.className = "deepread-paper-sub";
        sub.textContent = tr(
          "译文 " + p.pages + " 页 · 解析 " + p.parseCount +
            (p.manualCount ? " · 校译 " + p.manualCount : "") +
            (p.retainedCount ? " · 代码保留 " + p.retainedCount : "") +
            " · " + formatBytes(p.bytes),
          p.pages + " pages · " + p.parseCount + " parses" +
            (p.manualCount ? " · " + p.manualCount + " manual" : "") +
            " · " + formatBytes(p.bytes)
        );
        meta.append(title, sub);
        var actions = document.createElementNS(HTML_NS, "div");
        actions.className = "deepread-paper-actions";
        var expB = document.createElementNS(HTML_NS, "button");
        expB.type = "button";
        expB.textContent = tr("导出", "Export");
        expB.addEventListener("click", function () {
          runAction(async function () {
            var snap = await store().exportPaperSnapshot(p.attachmentKey);
            var { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
            var picker = new FilePicker();
            picker.init(window, tr("导出单篇缓存", "Export paper cache"), picker.modeSave);
            picker.defaultString = "paper-cache-" + p.attachmentKey + ".json";
            picker.defaultExtension = "json";
            picker.appendFilter("JSON", "*.json");
            var rv = await picker.show();
            if (rv !== picker.returnOK && rv !== picker.returnReplace) return;
            await IOUtils.writeUTF8(picker.file, JSON.stringify(snap));
            if (statusEl) statusEl.textContent = tr("已导出 " + snap.rows.length + " 条记录。", "Exported " + snap.rows.length + " rows.");
          });
        });
        var clrB = document.createElementNS(HTML_NS, "button");
        clrB.type = "button";
        clrB.textContent = tr("清译文", "Clear text");
        clrB.addEventListener("click", function () {
          if (!window.confirm(tr("清空《" + p.title + "》的译文缓存（保留 OCR 解析）？", "Clear translations for this paper (keep OCR)?"))) return;
          runAction(async function () {
            var res = await store().deletePaperCache(p.attachmentKey, { keepParse: true });
            if (statusEl) statusEl.textContent = tr("已清理 " + res.removedRows + " 条译文记录。", "Cleared " + res.removedRows + " rows.");
            await refreshPapers();
          });
        });
        var delB = document.createElementNS(HTML_NS, "button");
        delB.type = "button";
        delB.textContent = tr("删除", "Delete");
        delB.addEventListener("click", function () {
          if (!window.confirm(tr("删除《" + p.title + "》的全部本地缓存？", "Delete all cached data for this paper?"))) return;
          runAction(async function () {
            var res = await store().deletePaperCache(p.attachmentKey, { keepParse: false });
            if (statusEl) statusEl.textContent = tr("已删除 " + res.removedRows + " 条缓存记录。", "Deleted " + res.removedRows + " rows.");
            await refreshPapers();
          });
        });
        actions.append(expB, clrB, delB);
        row.append(meta, actions);
        papersList.append(row);
      });
    }
    if (papersDetails) papersDetails.addEventListener("toggle", function () {
      if (papersDetails.open) refreshPapers();
    });

    refreshStats();
    var onFocusStats = function () { refreshStats(); };
    window.addEventListener("focus", onFocusStats);
    window.addEventListener("unload", function () {
      window.removeEventListener("focus", onFocusStats);
    }, { once: true });
  }

  function wireCloudSync() {
    var testBtn = $("deepread-sync-test"), previewBtn = $("deepread-sync-preview"), syncBtn = $("deepread-sync-now"), stopBtn = $("deepread-sync-stop");
    var statusEl = $("deepread-sync-status"), logEl = $("deepread-sync-log");
    var providerEl = $("deepread-sync-provider"), kindEl = $("deepread-sync-oss-kind"), modeEl = $("deepread-sync-mode");
    if (!testBtn || !syncBtn) return;
    var api = Zotero.DeepRead, tr = api.bilingual, controller = null, fields = [];
    [["oss-bucket", "oss.bucket"], ["oss-region", "oss.region"], ["oss-endpoint", "oss.endpoint"], ["oss-id", "oss.accessKeyId"], ["oss-secret", "oss.accessKeySecret"],
      ["oss-prefix", "oss.prefix"], ["webdav-url", "webdav.url"], ["webdav-username", "webdav.username"], ["webdav-password", "webdav.password"]].forEach(function (pair) {
      var el = $("deepread-sync-" + pair[0]);
      if (!el) return;
      fields.push(function () { el.value = String(Zotero.Prefs.get("deepread.sync." + pair[1]) || ""); });
      el.addEventListener("input", function () {
        Zotero.Prefs.set("deepread.sync." + pair[1], el.value.trim());
        showState();
      });
    });
    function showState() {
      var config = api.CloudStorage.resolveConfig(), problem = api.CloudStorage.missing(config);
      $("deepread-sync-oss").hidden = config.provider !== "oss";
      $("deepread-sync-webdav").hidden = config.provider !== "webdav";
      $("deepread-sync-oss-hint").textContent = config.kind === "s3"
        ? tr("访问域名填服务商给的 S3 地址，如 https://<账号>.r2.cloudflarestorage.com；腾讯云 COS 填带 Bucket 的完整域名。地域不确定时留空。",
          "Enter the S3 endpoint of your provider. Tencent COS needs the full host name including the bucket. Leave the region empty if unsure.")
        : tr("访问域名一般留空。2025-03-20 之后开通的阿里云账号，中国内地 Bucket 必须绑定自定义域名并填在这里（直接绑定 Bucket，不要套 CDN 缓存）。建议新建只能访问这个 Bucket 的 RAM 子账号，不要用主账号密钥。",
          "Usually leave the endpoint empty. Alibaba Cloud accounts opened after 2025-03-20 must bind a custom domain to a mainland bucket and enter it here (no CDN cache in front). Use a RAM user limited to this bucket.");
      $("deepread-sync-mode-hint").textContent = Zotero.Prefs.get("deepread.sync.mode") === "auto"
        ? tr("自动同步的时机：① 启动 Zotero 后同步一次全部论文；② 打开对照时取回这篇的最新译文；③ 译完或校译后约半分钟、以及关闭对照时上传这篇。平时不定时轮询；断网或失败会稍后再试，没传完的下次启动补上。清空本机缓存后，下次同步会从云端取回。",
          "Syncs by itself: 1) all papers once after Zotero starts; 2) this paper when you open the comparison; 3) this paper about half a minute after a translation or correction, and when you close the comparison. No periodic polling. Failures are retried later and the rest is sent after the next start. A cleared local cache comes back from the cloud with the next sync.")
        : tr("只在你点「全部同步」，或在文献库右键「同步译文缓存（云端）」时同步，其他时候不联网。译完记得点一次，换电脑后先点一次再读。",
          "Syncs only when you press “Sync all” or use “Sync translation cache (cloud)” in the library's context menu. Press it after translating, and once on the other computer before reading.");
      [testBtn, previewBtn, syncBtn].forEach(function (b) { b.disabled = !!problem || !!controller; });
      stopBtn.hidden = !controller;
      if (controller) return;
      var last = String(Zotero.Prefs.get("deepread.sync.lastAt") || "");
      var when = last ? new Date(last).toLocaleString() : "";
      statusEl.textContent = problem || api.AutoSync.status() || (when ? tr("上次全部同步：" + when, "Last full sync: " + when) : "");
    }
    function log(line, status) {
      logEl.hidden = false;
      var row = document.createElementNS(HTML_NS, "div");
      row.className = "deepread-health-row";
      row.dataset.status = status || "info";
      var icon = document.createElementNS(HTML_NS, "span");
      icon.className = "deepread-health-icon";
      icon.textContent = status === "ok" ? "✓" : status === "error" ? "×" : "•";
      var text = document.createElementNS(HTML_NS, "span");
      text.textContent = line;
      row.append(icon, text);
      logEl.append(row);
      logEl.scrollTop = logEl.scrollHeight;
    }
    async function act(task) {
      if (controller) return;
      controller = new AbortController();
      logEl.textContent = "";
      showState();
      var message = "";
      try { message = await task(controller.signal); }
      catch (e) {
        message = e && e.name === "AbortError" ? tr("已停止，已同步的部分有效。", "Stopped. What was synced so far is kept.") : String((e && e.message) || e);
        log(message, "error");
      }
      controller = null;
      showState();
      statusEl.textContent = message;
    }
    var stage = function (ev) {
      if (ev.total) statusEl.textContent = (ev.done || 0) + "/" + ev.total;
      log(ev.text, ev.tone);
    };
    testBtn.addEventListener("command", function () {
      act(async function (signal) {
        statusEl.textContent = tr("正在测试…", "Testing…");
        var res = await api.CloudStorage.open().test(signal);
        log(tr("写入、读取、删除都正常：", "Write, read and delete work: ") + res.root, "ok");
        api.AutoSync.now();
        return tr("连接成功，可以同步。", "Connected. Ready to sync.");
      });
    });
    previewBtn.addEventListener("command", function () {
      act(async function (signal) {
        var res = await api.Sync.run({ dryRun: true, onStage: stage, signal: signal });
        res.papers.slice(0, 30).forEach(function (p) {
          log((p.push && p.pull ? tr("合并", "Merge") : p.pull ? tr("下载", "Download") : tr("上传", "Upload")) + " · " + p.title);
        });
        if (res.papers.length > 30) log(tr("……还有 " + (res.papers.length - 30) + " 篇", "… and " + (res.papers.length - 30) + " more"));
        res.failures.forEach(function (f) { log(f.title + ": " + f.error, "error"); });
        if (res.settings.note) log(res.settings.note, "error");
        if (res.settings.pulled || res.settings.pushed) log(tr("插件设置：取回 " + res.settings.pulled + " 项，上传 " + res.settings.pushed + " 项", "Settings: fetch " + res.settings.pulled + ", send " + res.settings.pushed));
        return tr("待下载 " + res.toDownload + " 篇 · 待上传 " + res.toUpload + " 篇 · 待合并 " + res.toMerge + " 篇 · 云端共 " + res.cloud + " 篇（尚未改动任何内容）",
          "Download " + res.toDownload + " · upload " + res.toUpload + " · merge " + res.toMerge + " · " + res.cloud + " in the cloud (nothing changed yet)");
      });
    });
    syncBtn.addEventListener("command", function () {
      act(async function (signal) {
        var res = await api.Sync.run({ onStage: stage, signal: signal });
        var text = api.Sync.describe(res);
        if (res.settings.note) log(res.settings.note, "error");
        log(text, res.failures.length ? "error" : "ok");
        return text;
      });
    });
    stopBtn.addEventListener("command", function () { if (controller) controller.abort(); });
    [providerEl, kindEl, modeEl].forEach(function (el) {
      if (!el) return;
      // The bound preference is written after this event.
      ["command", "change"].forEach(function (type) { el.addEventListener(type, function () { setTimeout(showState, 0); }); });
    });
    window.addEventListener("unload", function () { if (controller) controller.abort(); }, { once: true });
    showSync = function () {
      fields.forEach(function (fill) { fill(); });
      [[providerEl, "provider"], [kindEl, "oss.kind"], [modeEl, "mode"]].forEach(function (pair) { if (pair[0]) pair[0].value = String(Zotero.Prefs.get("deepread.sync." + pair[1]) || ""); });
      showState();
    };
    fields.forEach(function (fill) { fill(); });
    showState();
  }

  function wireSettingsFile() {
    var api = Zotero.DeepRead, tr = api.bilingual, file = api.Settings;
    var fileEl = $("deepread-settings-file"), statusEl = $("deepread-settings-status"), secretsEl = $("deepread-settings-secrets"), syncEl = $("deepread-settings-sync");
    if (!fileEl || !file) return;
    function show() {
      var state = file.status();
      fileEl.textContent = tr("本机备份：", "Local file: ") + file.path +
        (state.savedAt ? tr("（" + state.savedAt.toLocaleTimeString() + " 已保存）", " (saved at " + state.savedAt.toLocaleTimeString() + ")") : "") +
        (state.note ? "\n" + state.note : "");
      secretsEl.disabled = Zotero.Prefs.get("deepread.sync.settings") === false;
    }
    function report(error) { statusEl.textContent = String((error && error.message) || error); }
    function picker(title, mode) {
      var { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
      var fp = new FilePicker();
      fp.init(window, title, fp[mode]);
      fp.appendFilter("JSON", "*.json");
      return fp;
    }
    $("deepread-settings-export").addEventListener("command", async function () {
      try {
        var keys = $("deepread-settings-export-keys").checked;
        var fp = picker(tr("导出设置", "Export settings"), "modeSave");
        fp.defaultString = "hand-fleet-read-settings-" + new Date().toISOString().slice(0, 10) + ".json";
        fp.defaultExtension = "json";
        var rv = await fp.show();
        if (rv !== fp.returnOK && rv !== fp.returnReplace) return;
        await IOUtils.writeUTF8(fp.file, file.exportText({ keys: keys }));
        statusEl.textContent = keys
          ? tr("已导出，文件里有明文密钥，请妥善保管。", "Exported. The file contains your keys in plain text; keep it safe.")
          : tr("已导出，不含 API Key、Token 和同步账号。", "Exported without API keys, tokens and the sync account.");
      } catch (e) { report(e); }
    });
    $("deepread-settings-import").addEventListener("command", async function () {
      try {
        var fp = picker(tr("导入设置", "Import settings"), "modeOpen");
        if ((await fp.show()) !== fp.returnOK) return;
        var plan = file.prepareImport(await IOUtils.readUTF8(fp.file));
        if (!plan.count) {
          statusEl.textContent = tr("文件里的设置和现在一样，没有改动。", "The file matches the current settings. Nothing changed.");
          return;
        }
        if (!window.confirm(tr("将用文件覆盖 " + plan.count + " 项设置" + (plan.keys ? "（含密钥）" : "") + "，文件里没有的保持不变。导入前的设置会另存为 settings.previous.json。继续？",
          "Replace " + plan.count + " settings" + (plan.keys ? " (including keys)" : "") + " with those in the file? Others stay as they are. The current settings are kept in settings.previous.json."))) return;
        var count = await plan.apply();
        statusEl.textContent = tr("已导入 " + count + " 项设置。", "Imported " + count + " settings.") + (file.status().note ? " " + file.status().note : "");
      } catch (e) { report(e); }
    });
    $("deepread-settings-reveal").addEventListener("command", function () {
      Promise.resolve(Zotero.File.reveal(file.path)).catch(report);
    });
    // Settings that arrived from a file or another computer.
    var refresh = function () {
      loadProfiles();
      refreshControls();
      renderProfiles();
      renderModels();
      var provider = $("deepread-pref-parser-provider");
      if (provider) provider.value = getPref("parser.provider", "paddleocr");
      updateProviderVisibility();
      if (showPrompt) showPrompt();
      if (showSync) showSync();
      show();
    };
    file.listeners.add(refresh);
    [syncEl, secretsEl].forEach(function (el) { el.addEventListener("command", function () { setTimeout(show, 0); }); });
    var timer = setInterval(show, 2000);
    window.addEventListener("unload", function () { clearInterval(timer); file.listeners.delete(refresh); }, { once: true });
    show();
  }

  /** Papers at a time: the same option as in the task window. */
  function wireParallel() {
    var menu = $("deepread-pref-tasks-parallel"), queue = Zotero.DeepRead && Zotero.DeepRead.BatchQueue;
    if (!menu || !queue) return;
    var tr = Zotero.DeepRead.bilingual;
    var popup = menu.querySelector("menupopup");
    for (var n = queue.PARALLEL.min; n <= queue.PARALLEL.max; n++) {
      var item = document.createXULElement("menuitem");
      item.setAttribute("label", n === queue.PARALLEL.preset ? tr(n + "（默认）", n + " (default)") : String(n));
      item.setAttribute("value", String(n));
      popup.append(item);
    }
    var show = function () { menu.value = String(queue.papersAtOnce()); };
    menu.addEventListener("command", function () { queue.setPapersAtOnce(Number(menu.value)); });
    prefObservers.push(Zotero.Prefs.registerObserver("deepread.tasks.parallel", show));
    show();
  }

  function goTo(id) {
    var heading = $(id), nav = $("deepread-pref-nav");
    if (!heading) return;
    heading.style.scrollMarginTop = ((nav ? nav.offsetHeight : 0) + 8) + "px";
    heading.scrollIntoView({ block: "start" });
  }
  /** The page is long: its sections in one row that stays in view. */
  function wireSections() {
    var nav = $("deepread-pref-nav"), root = $("deepread-pref-root");
    if (!nav || !Zotero.DeepRead) return;
    var tr = Zotero.DeepRead.bilingual;
    [["deepread-pref-llm-title", tr("翻译 API", "Translation API")], ["deepread-pref-parser-title", tr("文档解析", "Parsing")], ["deepread-pref-prompt-title", tr("提示词", "Prompt")],
      ["deepread-pref-reading-title", tr("阅读", "Reading")], ["deepread-cache-title", tr("缓存", "Cache")], ["deepread-sync-title", tr("云端同步", "Cloud sync")],
      ["deepread-settings-title", tr("设置备份", "Settings backup")]].forEach(function (entry) {
      if (!$(entry[0])) return;
      var link = html("button", "deepread-pref-nav-item", entry[1]);
      link.type = "button";
      link.addEventListener("click", function () { goTo(entry[0]); });
      nav.append(link);
    });
    var title = root.querySelector("h1");
    if (title && !title.closest("groupbox")) nav.before(title);
    // Opened because something has to be corrected: show that part.
    var follow = function () {
      var D = Zotero.DeepRead, target = D && D.prefSection;
      if (!target || !root.getClientRects().length) return;
      D.prefSection = "";
      setTimeout(function () { goTo(target); }, 60);
    };
    window.addEventListener("focus", follow);
    window.addEventListener("unload", function () { window.removeEventListener("focus", follow); }, { once: true });
    setTimeout(follow, 0);
    setTimeout(follow, 400);
  }

  function init() {
    var root = $("deepread-pref-root");
    if (!root || root.dataset.deepreadInit === "1") return;
    root.dataset.deepreadInit = "1";
    wireSections();
    wireParallel();

    var preset = $("deepread-pref-llm-preset");
    if (preset) {
      preset.value = guessPreset();
      preset.addEventListener("command", function () {
        var profile = activeProfile();
        profile.preset = preset.value;
        var p = PRESETS[preset.value];
        if (p) {
          if (profile.baseURL !== p[0]) {
            profile.apiKey = "";
            profile.extraHeaders = "";
          }
          var defaultNames = ["", "默认", "新配置", "New profile"].concat(Object.values(PRESET_NAMES));
          var curName = String(profile.name || "").trim();
          if (defaultNames.includes(curName) || defaultNames.some(function (n) { return n && curName.startsWith(n + " "); })) {
            var nextName = PRESET_NAMES[preset.value] || preset.value;
            var candidate = nextName;
            for (var n = 2; profiles.some(function (x) { return x.id !== profile.id && x.name === candidate; }); n++) {
              candidate = nextName + " " + n;
            }
            profile.name = candidate;
          }
          profile.baseURL = p[0];
          profile.model = p[1];
          profile.models = [];
          profile.modelOptions = {};
          profile.catalog = [];
          switchProfile(profile.id);
        } else saveProfiles();
      });
    }


    wireProfiles();
    wireSecretToggles();
    wireParserCards();
    wirePrompts();
    wireCacheTools();

    var provider = $("deepread-pref-parser-provider");
    if (provider) {
      provider.addEventListener("command", updateProviderVisibility);
      provider.addEventListener("change", updateProviderVisibility);
    }
    updateProviderVisibility();
    // Menulist value is synced from the pref slightly after load.
    setTimeout(updateProviderVisibility, 0);
    setTimeout(updateProviderVisibility, 300);

    wireTest("deepread-pref-llm-test", "deepread-pref-llm-status", function () {
      return Zotero.DeepRead && Zotero.DeepRead.LLM;
    });
    wireTest("deepread-pref-parser-test", "deepread-pref-parser-status", function () {
      return Zotero.DeepRead && Zotero.DeepRead.Parser;
    });
    wireCloudSync();
    wireSettingsFile();
  }

  // Zotero loads this script before inserting the pane fragment, then dispatches a
  // (non-bubbling) "load" event on the pane root: catch it in the capture phase.
  document.addEventListener("load", function (event) {
    if (event.target && event.target.id === "deepread-pref-root") init();
  }, true);
  // Fallback: poll briefly in case the event was missed.
  var tries = 0;
  (function poll() {
    if ($("deepread-pref-root")) {
      init();
      return;
    }
    if (++tries < 50) setTimeout(poll, 100);
  })();
})();
