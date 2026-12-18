/* Page selection and native PDF output in the Zotero reader. AGPL-3.0-or-later */
(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);

  function open(reader, { retranslate = false } = {}) {
    if (!reader.page?.units || reader.page.busy || reader.book || reader.exportJob || reader.optionsDialog) return;
    const doc = reader.doc,
      current = reader.pageIndex;
    const el = (tag, cls, value) => DeepRead.util.h(doc, tag, { class: cls }, value);
    const panel = (reader.optionsDialog = el("dialog", "dr-translation-options"));
    const heading = el("h2", "", retranslate ? tr("重新翻译", "Retranslate") : tr("页码与导出", "Pages and export"));
    panel.setAttribute("aria-label", heading.textContent);
    const fields = el("fieldset", "");
    const row = (label, control) => {
      const wrap = el("label", "dr-export-field");
      wrap.append(el("span", "", label), control);
      fields.append(wrap);
      return wrap;
    };
    const select = (label, key, choices) => {
      const control = el("select", "");
      control.name = key;
      for (const [value, text] of choices) {
        const option = el("option", "", text);
        option.value = value;
        control.append(option);
      }
      row(label, control);
      return control;
    };
    const scope = select(tr("页码", "Pages"), "scope", [
      ["current", tr("当前页", "Current page") + " (" + (current + 1) + ")"],
      ["range", tr("自选页码", "Custom range")],
      ["all", tr("全文", "Entire paper") + " (" + reader.count + ")"]
    ]);
    const range = el("input", "");
    range.type = "text";
    range.name = "range";
    range.placeholder = "1,3-5,8-";
    const custom = row(tr("PDF 页码（从 1 开始）", "PDF page numbers (starting at 1)"), range);
    let modelPick, effortPick, promptPick;
    if (retranslate) {
      const cfg = DeepRead.prefs.llmConfig();
      const options = DeepRead.prefs.modelOptions();
      const models = DeepRead.prefs.enabledModels();
      modelPick = select(tr("翻译模型", "Model"), "model", models.map((id) => {
        const size = DeepRead.LLM.formatTokens(options[id]?.context || options[id]?.detected);
        return [id, size ? `${id} · ${size}` : id];
      }));
      modelPick.value = cfg.model;
      effortPick = select(tr("思考强度", "Reasoning"), "effort",
        ["", ...DeepRead.LLM.EFFORTS].map((e) => [e, DeepRead.LLM.effortLabel(e)]));
      effortPick.value = options[cfg.model]?.effort || "";
      modelPick.addEventListener("change", () => {
        const nextOpts = DeepRead.prefs.modelOptions();
        effortPick.value = nextOpts[modelPick.value]?.effort || "";
      });
      const promptKeys = DeepRead.TranslationPrompts?.PRESET_KEYS || ["standard", "academic", "faithful", "fluent", "custom"];
      const promptLabel = (k) => DeepRead.TranslationPrompts?.presetLabel ? DeepRead.TranslationPrompts.presetLabel(k) : k;
      promptPick = select(tr("翻译提示词", "Prompt"), "prompt", promptKeys.map((k) => [k, promptLabel(k)]));
      promptPick.value = DeepRead.prefs.get("translation.promptPreset") || "standard";
    }
    const layout = select(tr("PDF 版式", "PDF layout"), "layout", [
      ["parallel", tr("原译文左右并排", "Side by side")],
      ["alternating", tr("原译文逐页交替", "Alternating pages")],
      ["mono", tr("仅译文", "Translation only")]
    ]);
    const order = select(tr("阅读顺序", "Reading order"), "order", [
      ["original", tr("原文在先", "Original first")],
      ["translated", tr("译文在先", "Translation first")]
    ]);
    const destination = select(tr("导出到", "Destination"), "destination", [
      ["file", tr("保存文件", "Save to file")],
      ["library", tr("Zotero 文库并打开", "Zotero library and open")]
    ]);
    const check = (name, text, checked) => {
      const input = el("input", "");
      input.type = "checkbox";
      input.name = name;
      input.checked = checked;
      const label = el("label", "dr-options-check");
      label.append(input, text);
      fields.append(label);
      return input;
    };
    const scopeOptions = reader.translationScope;
    const figures = check("figure-text", tr("翻译图内文字", "Translate figure labels"), scopeOptions.figures);
    const tables = check("table-text", tr("翻译表格单元格", "Translate table cells"), scopeOptions.tables);
    const redo = check("retranslate", tr("从头翻译所选页", "Retranslate selected pages from scratch"), retranslate);
    const redoLabel = redo.parentElement;
    const status = el("p", "dr-options-status");
    status.setAttribute("role", "status");
    const actions = el("div", "dr-options-actions");
    const button = (key, label) => {
      const b = el("button", "", label);
      b.type = "button";
      b.name = key;
      actions.append(b);
      return b;
    };
    const close = button("close", tr("关闭", "Close")),
      translate = button("translate", tr("翻译所选页", "Translate selected pages")),
      save = button("save", tr("导出已有译文", "Export translated pages"));
    layout.parentElement.hidden = destination.parentElement.hidden = redoLabel.hidden = save.hidden = retranslate;
    const progress = el("progress", "dr-translation-progress");
    progress.hidden = true;
    progress.setAttribute("aria-label", tr("翻译进度", "Translation progress"));
    panel.append(heading, fields, progress, status, actions);
    reader.root.append(panel);
    let busy = false,
      observer;
    const pages = () =>
      scope.value === "current"
        ? [current]
        : DeepRead.PageRange.parse(scope.value === "all" ? "1-" : range.value, reader.count);
    function refresh() {
      custom.hidden = scope.value !== "range";
      order.parentElement.hidden = retranslate || layout.value === "mono";
      translate.textContent = !redo.checked ? tr("翻译所选页", "Translate selected pages")
        : scope.value === "current" ? tr("重新翻译本页", "Retranslate current page")
        : scope.value === "all" ? tr("重新翻译全文", "Retranslate entire paper")
        : tr("重新翻译所选页", "Retranslate selected pages");
      if (busy) return;
      try {
        const indices = pages();
        if (retranslate && modelPick && !modelPick.options.length) {
          status.textContent = tr("请先在设置中配置翻译模型。", "Configure a translation model in settings first.");
          translate.disabled = save.disabled = true;
          return;
        }
        status.textContent = tr("已选 ", "Selected ") + indices.length + tr(" 页", " pages");
        if (redo.checked) {
          if (DeepRead.prefs.get("cache.separateModels") === true) {
            status.textContent += tr("（按模型与提示词独立缓存）", " (isolated cache per model/prompt)");
          }
          status.textContent += DeepRead.prefs.get("cache.backupOnRetranslate") !== false
            ? tr("。逐页备份；未生成新译文的失败页自动恢复，部分完成的页可手动恢复。", ". Empty failed pages are restored automatically. Restore partial pages manually.")
            : tr("。旧译文将被清除，且不会备份。", ". Previous translations will be cleared without backup.");
        }
        range.removeAttribute("aria-invalid");
        translate.disabled = save.disabled = false;
      } catch (error) {
        status.textContent = error.message;
        range.setAttribute("aria-invalid", "true");
        translate.disabled = save.disabled = true;
      }
    }
    fields.addEventListener("input", refresh);
    fields.addEventListener("change", refresh);
    scope.addEventListener("change", () => {
      if (scope.value === "range") range.focus();
    });
    range.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !translate.disabled && !busy) {
        event.preventDefault();
        run(false);
      }
    });
    const saveScope = async () => {
      if (busy) return;
      busy = fields.disabled = translate.disabled = save.disabled = true;
      let error;
      try {
        await reader.setTranslationScope({ figures: figures.checked, tables: tables.checked });
      } catch (failure) {
        error = DeepRead.util.formatError(failure);
      } finally {
        busy = fields.disabled = false;
        refresh();
        if (error) status.textContent = error;
      }
    };
    figures.addEventListener("change", saveScope);
    tables.addEventListener("change", saveScope);
    function dismiss() {
      if (busy) {
        reader.book?.abort();
        reader.exportJob?.abort();
      } else panel.close();
    }
    close.addEventListener("click", dismiss);
    DeepRead.util.wireDialogBackdrop(panel, () => { if (!busy) panel.close(); });
    panel.addEventListener("cancel", (event) => {
      event.stopPropagation();
      event.preventDefault();
      dismiss();
    });
    panel.addEventListener("close", () => {
      observer?.disconnect();
      panel.remove();
      if (reader.optionsDialog === panel) {
        reader.optionsDialog = null;
        reader.queueAuto();
      }
      if (reader.root) (retranslate ? reader.retranslateButton : reader.exportControl).focus({ preventScroll: true });
    });
    async function run(exporting) {
      if (busy || reader.book || reader.exportJob) return;
      const indices = pages();
      busy = fields.disabled = translate.disabled = save.disabled = true;
      close.textContent = tr("停止", "Stop");
      observer = new doc.defaultView.MutationObserver(() => {
        status.textContent = reader.status.textContent;
      });
      observer.observe(reader.status, { subtree: true, childList: true, characterData: true });
      let message;
      try {
        if (retranslate && modelPick && effortPick && promptPick) {
          const prevCfg = DeepRead.prefs.llmConfig();
          const prevPrompt = DeepRead.prefs.get("translation.promptPreset") || "standard";
          const pickedModel = modelPick.value || prevCfg.model;
          const pickedEffort = effortPick.value;
          const pickedPrompt = promptPick.value;
          const promptChanged = pickedPrompt !== prevPrompt;
          if (promptChanged) DeepRead.prefs.set("translation.promptPreset", pickedPrompt);
          if (pickedModel && (pickedModel !== prevCfg.model || pickedEffort !== prevCfg.reasoningEffort)) {
            await reader.useModel(pickedModel, { effort: pickedEffort });
          } else if (promptChanged && reader.cacheMode) {
            await reader.syncExternalPrefs();
          }
        }
        if (exporting) {
          const result = await reader.savePDF("selection", null, {
            indices,
            layout: layout.value,
            translationFirst: order.value === "translated",
            destination: destination.value
          });
          if (result && destination.value === "library" && panel.open && reader.root) {
            panel.close();
            await Zotero.Reader.open(result.id);
          }
        } else await reader.translateBook(indices, { restart: redo.checked });
      } catch (error) {
        message = DeepRead.util.formatError(error);
        if (reader.root) reader.status.textContent = message;
      } finally {
        observer.disconnect();
        busy = fields.disabled = false;
        if (panel.open) {
          close.textContent = tr("关闭", "Close");
          refresh();
          status.textContent = message || reader.status.textContent;
        }
      }
    }
    translate.addEventListener("click", () => run(false));
    save.addEventListener("click", () => run(true));
    refresh();
    panel.showModal();
    scope.focus();
  }
  DeepRead.TranslationOptions = { open };
})();
