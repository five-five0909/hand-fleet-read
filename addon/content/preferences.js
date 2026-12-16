/*
 * hand-fleet-read preferences pane script (runs in the preferences window scope).
 * License: AGPL-3.0-or-later
 */
(function () {
  var PREFIX = "extensions.zotero.deepread.";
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

  function getPref(key, fallback) {
    try {
      var v = Zotero.Prefs.get(PREFIX + key, true);
      return v === undefined || v === null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function setPref(key, value) {
    try {
      Zotero.Prefs.set(PREFIX + key, value, true);
    } catch (e) {
      Zotero.debug("[hand-fleet-read] pref set failed: " + e);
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
  }

  function saveProfiles() {
    setPref("llm.profiles", JSON.stringify(profiles));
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
  }

  function refreshControls() {
    var p = activeProfile();
    if (!p) return;
    PROFILE_FIELDS.forEach(function (f) {
      var el = $(f[2]);
      if (el) el.value = String(getPref(f[1], ""));
    });
    var preset = $("deepread-pref-llm-preset");
    if (preset) preset.value = p.preset || guessPreset();
    var name = $("deepread-pref-profile-name");
    if (name) name.value = p.name || "";
  }

  var modelRequest = 0;
  function resetModels() {
    modelRequest++;
    var list = $("deepread-pref-model-list");
    list.hidden = true;
    list.textContent = "";
    $("deepread-pref-model-fetch").disabled = false;
    $("deepread-pref-model-status").textContent = "";
  }

  function markModel(value) {
    var list = $("deepread-pref-model-list");
    var previous = list.querySelector('[aria-pressed="true"]');
    if (previous) previous.setAttribute("aria-pressed", "false");
    for (var item of list.children) {
      if (item.value === value) {
        item.setAttribute("aria-pressed", "true");
        return item;
      }
    }
  }

  function wireModelList() {
    var button = $("deepread-pref-model-fetch");
    var list = $("deepread-pref-model-list");
    var status = $("deepread-pref-model-status");
    var tr = Zotero.DeepRead.bilingual;
    button.addEventListener("command", async function () {
      resetModels();
      var request = modelRequest;
      button.disabled = true;
      status.textContent = tr("正在获取模型…", "Fetching models…");
      try {
        var ids = await Zotero.DeepRead.LLM.listModels();
        if (request !== modelRequest) return;
        var rows = document.createDocumentFragment();
        for (var id of ids) {
          var option = document.createElementNS("http://www.w3.org/1999/xhtml", "button");
          option.type = "button";
          option.value = option.textContent = id;
          option.setAttribute("aria-pressed", "false");
          rows.appendChild(option);
        }
        list.appendChild(rows);
        status.textContent = tr("点击模型名即可保存", "Select a model to save it") + " (" + ids.length + ")";
        list.hidden = false;
        (markModel(activeProfile().model) || list.firstElementChild)?.focus();
      } catch (e) {
        if (request === modelRequest) status.textContent = tr("未获取到模型，可手动输入 ID。", "Enter the model ID manually. ") + e.message;
      } finally {
        if (request === modelRequest) button.disabled = false;
      }
    });
    list.addEventListener("click", function (event) {
      var option = event.target.closest("button");
      if (!option || option.parentElement !== list) return;
      var model = $("deepread-pref-llm-model");
      model.value = option.value;
      model.dispatchEvent(new Event("input", { bubbles: true }));
    });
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
      return { value: p.id, title: p.name || "—", desc: p.model || "—" };
    }), activeId, switchProfile);
    var del = $("deepread-pref-profile-delete");
    if (del) del.disabled = profiles.length <= 1;
  }

  function switchProfile(id) {
    var p = null;
    profiles.forEach(function (x) { if (x.id === id) p = x; });
    if (!p) return;
    resetModels();
    $("deepread-pref-llm-status").value = "";
    activeId = id;
    applyProfileToFlat(p);
    saveProfiles();
    refreshControls();
    renderProfiles();
  }

  function addProfile(copyName) {
    var base = activeProfile() || readFlatProfile();
    var p = copyName ? { ...base } : {
      preset: "custom", baseURL: "", apiKey: "", model: "", extraHeaders: "",
      jsonMode: "json_object", temperature: "0.6", concurrency: 8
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
        renderProfiles();
      });
    }
    PROFILE_FIELDS.forEach(function ([key, pref, id]) {
      var el = $(id);
      function commit() {
        var p = activeProfile();
        var value = key === "concurrency" ? Math.min(64, Math.max(1, Math.floor(Number(el.value) || 8))) : el.value;
        if (value === p[key]) return;
        setPref(pref, value);
        p[key] = value;
        if (key === "baseURL") $("deepread-pref-llm-preset").value = p.preset = guessPreset();
        if (["baseURL", "apiKey", "extraHeaders"].includes(key)) resetModels();
        if (key === "model") {
          markModel(value);
          renderProfiles();
        }
        $("deepread-pref-llm-status").value = "";
        saveProfiles();
      }
      el.addEventListener(key === "jsonMode" ? "command" : "input", commit);
      el.addEventListener("change", commit);
    });
    wireModelList();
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
    function select(key) {
      current = key;
      markCards(group, key);
      fields.hidden = key === "standard";
      editor.value = Zotero.DeepRead.TranslationPrompts.template(key);
      status.textContent = "";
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
    });
    $("deepread-pref-prompt-reset").addEventListener("command", function () {
      if (!window.confirm(tr("恢复此模板并丢弃修改？", "Discard changes to this preset?"))) return;
      setPref("translation.prompt." + current, "");
      select(current);
    });
    select(getPref("translation.promptPreset", "standard"));
  }

  function init() {
    var root = $("deepread-pref-root");
    if (!root || root.dataset.deepreadInit === "1") return;
    root.dataset.deepreadInit = "1";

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
          profile.baseURL = p[0];
          profile.model = p[1];
          switchProfile(profile.id);
        } else saveProfiles();
      });
    }


    wireProfiles();
    wireParserCards();
    wirePrompts();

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
