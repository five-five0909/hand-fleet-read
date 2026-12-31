/* Local translation review for the facing-page reader. AGPL-3.0-or-later */
(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);

  function open(reader) {
    const page=reader.page, doc=reader.doc;
    if (!page?.units || page.busy || reader.book || reader.exportJob || reader.reviewDialog) return;
    const el = (tag,props,...children) => DeepRead.util.h(doc,tag,props,...children);
    const { shown } = DeepRead.ParallelReader; // also what an older edition says where this one has nothing
    const units = page.units.filter(unit => shown(unit).translation && !unit.verbatim && page.fingerprint);
    const title = tr(`校译第 ${page.index+1} 页`, `Review page ${page.index+1}`);
    const dialog = reader.reviewDialog = el("dialog",{class:"dr-translation-options dr-translation-review","aria-label":title});
    const heading = el("h2",{},title);
    const emptyHint = el("p",{class:"dr-review-empty",hidden:!!units.length},
      tr("本页尚无已译段落，可先在下方管理个人术语表。", "No translated passages on this page yet. You can manage your personal glossary below."));
    const status = el("p",{class:"dr-options-status",role:"status"});
    const view = el("fieldset",{hidden:!units.length});
    const picker = el("select",{name:"passage"});
    for (const [i,unit] of units.entries()) {
      const source = unit.source.trim();
      picker.append(el("option",{value:i},`${i+1} · ${source.slice(0,64)}${source.length>64 ? "…" : ""}`));
    }
    const marked = reader.native?.marked;
    if (marked && !Components.utils?.isDeadWrapper?.(marked) && reader.target?.stage?.contains(marked)) {
      const i = units.indexOf(page.units[Number(marked.dataset.sourceUnit)]);
      if (i >= 0) picker.value = String(i);
    }
    const source = el("blockquote",{class:"dr-review-original"});
    const draft = el("textarea",{name:"translation",rows:"6",lang:page.language});
    const tokens = el("p",{class:"dr-review-tokens"});
    const undo = el("button",{type:"button",name:"undo"},tr("撤销上次校译", "Undo last edit"));
    const save = el("button",{type:"button",name:"save-translation",class:"dr-primary"},tr("保存并重排", "Save and reflow"));
    view.append(
      el("label",{class:"dr-export-field"},tr("段落", "Passage"),picker),source,
      el("label",{class:"dr-review-draft"},tr("译文", "Translation"),draft),tokens,
      el("div",{class:"dr-review-actions"},undo,save)
    );

    function populatePassage() {
      const unit = units[Number(picker.value)];
      if (!unit) return;
      source.textContent = unit.source;
      draft.value = shown(unit).translation;
      undo.disabled = !shown(unit).revisions?.length;
      tokens.hidden = !unit.tokens?.length;
      tokens.textContent = unit.tokens?.length ? tr("请保留下列标记。", "Keep these protected markers. ") +
        unit.tokens.map(token => `${token.id} ${token.display}`).join(" · ") : "";
      // Still right although the source reads differently now: saving it as it is settles that.
      const changed = shown(unit).review === "changed";
      save.disabled = !changed;
      if (changed) status.textContent = DeepRead.ParallelInline.reasonText("changed") + tr("。没有问题就直接保存。", ". Save it as it is if it still fits.");
    }
    // What was typed is kept when another passage is looked at, and asked about before closing.
    const drafts = new Map();
    let at = picker.value, agreed = false;
    const edited = (i) => { const unit = units[Number(i)], text = draft.value.trim(); return !!unit && !!text && text !== shown(unit).translation.trim(); };
    const keepDraft = () => { if (edited(at)) drafts.set(at,draft.value); else drafts.delete(at); };
    picker.addEventListener("change",() => {
      keepDraft();
      at = picker.value;
      status.textContent = "";
      populatePassage();
      if (drafts.has(at)) {
        draft.value = drafts.get(at);
        draft.dispatchEvent(new (doc.defaultView.Event)("input"));
      }
    });
    function leave() {
      if (view.disabled) return;
      keepDraft();
      if (drafts.size && !agreed) {
        agreed = true;
        const first = [...drafts.keys()][0];
        if (first !== at) { picker.value = first; picker.dispatchEvent(new (doc.defaultView.Event)("change")); }
        status.textContent = tr(`有 ${drafts.size} 段修改还没保存。先保存，或再点一次「关闭」放弃。`, `${drafts.size} passage(s) are not saved. Save them, or close again to discard.`);
        return;
      }
      dialog.close();
    }
    draft.addEventListener("input",() => {
      agreed = false;
      const unit = units[Number(picker.value)];
      const dirty = !!draft.value.trim() && (draft.value.trim() !== (unit && shown(unit).translation) || shown(unit).review === "changed");
      save.disabled = !dirty;
      if (dirty) status.textContent = tr("有未保存的修改（Ctrl+Enter 可直接保存）", "Unsaved edits (Ctrl+Enter to save)");
    });
    draft.addEventListener("keydown",(event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !save.disabled && !view.disabled) {
        event.preventDefault();
        revise(false);
      }
    });
    async function revise(restore) {
      view.disabled = true;
      try {
        await reader.reviseTranslation(page,units[Number(picker.value)],draft.value,restore);
        drafts.delete(picker.value);
        populatePassage();
        status.textContent = restore ? tr("已撤销。", "Edit undone.") : tr("已保存并重排本页。", "Saved and reflowed this page.");
      } catch (error) {
        status.textContent = DeepRead.util.formatError(error);
      } finally {
        view.disabled = false;
      }
    }
    save.addEventListener("click",() => revise(false));
    undo.addEventListener("click",() => revise(true));
    populatePassage();

    const terms = DeepRead.ParallelTerms;
    const glossary = el("details",{open:!units.length});
    const list = el("select",{name:"term"});
    const original = el("input",{name:"term-source",type:"text"});
    const target = el("input",{name:"term-target",type:"text"});
    const add = el("button",{type:"button",name:"save-term"},tr("保存术语", "Save term"));
    const remove = el("button",{type:"button",name:"remove-term"},tr("删除术语", "Remove term"));
    function selectTerm() {
      const selected = terms.userTerms(page.language).find(entry => entry.source === list.value);
      original.value = selected?.source || "";
      target.value = selected?.target || "";
      remove.disabled = !selected;
    }
    function populateTerms(selected = "") {
      list.replaceChildren(el("option",{value:""},tr("新术语", "New term")),...terms.userTerms(page.language)
        .map(entry => el("option",{value:entry.source},`${entry.source} → ${entry.target}`)));
      list.value = selected;
      selectTerm();
    }
    list.addEventListener("change",selectTerm);
    add.addEventListener("click",() => {
      if (!original.value.trim() || !target.value.trim()) {
        status.textContent = tr("请填写原词和译法。", "Enter both the source term and its translation.");
        return;
      }
      try {
        const key = original.value.trim().replace(/\s+/gu," ");
        terms.setUserTerm(page.language,key,target.value,list.value || key);
        populateTerms(key);
        status.textContent = tr("已保存术语，之后的翻译会优先使用。", "Saved. Future translations will prefer this term.");
      } catch (error) {
        status.textContent = DeepRead.util.formatError(error);
      }
    });
    const submitTermOnEnter = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        add.click();
      }
    };
    original.addEventListener("keydown", submitTermOnEnter);
    target.addEventListener("keydown", submitTermOnEnter);
    remove.addEventListener("click",() => {
      terms.setUserTerm(page.language,list.value,"");
      populateTerms();
      status.textContent = tr("已删除术语。", "Term removed.");
    });
    glossary.append(el("summary",{},tr("术语表", "Glossary")),el("fieldset",{},
      el("label",{class:"dr-export-field"},tr("本译文语言的术语", "Terms for this target language"),list),
      el("label",{class:"dr-export-field"},tr("原词", "Source term"),original),
      el("label",{class:"dr-export-field"},tr("译法", "Preferred translation"),target),
      el("div",{class:"dr-review-actions"},remove,add)));
    populateTerms();

    const footer = el("div",{class:"dr-options-actions"},
      el("button",{type:"button",onclick:leave},tr("关闭", "Close")));
    dialog.append(heading,emptyHint,view,glossary,status,footer);
    DeepRead.util.wireDialogBackdrop(dialog, leave);
    dialog.addEventListener("cancel",(event) => {
      event.preventDefault();
      event.stopPropagation();
      leave();
    });
    dialog.addEventListener("close",() => {
      dialog.remove();
      if (reader.reviewDialog === dialog) { reader.reviewDialog = null; reader.queueAuto(); }
      if (reader.root) reader.focusControl(reader.reviewButton);
    },{once:true});
    reader.root.append(dialog);
    dialog.showModal();
    (units.length ? picker : original).focus();
  }

  DeepRead.TranslationReview = { open };
})();
