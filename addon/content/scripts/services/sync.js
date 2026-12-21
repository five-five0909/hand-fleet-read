/*
 * Sharded incremental cross-device cache sync over WebDAV (reuses Zotero's own
 * WebDAV configuration by default, with optional custom override credentials).
 *
 * Layout under <baseURL>/hand-fleet-read/:
 *   manifest.json                    — compact index of papers & glossary timestamp
 *   glossary.json                    — merged personal glossary
 *   papers/<primaryFP>/<slot>.json   — individual page / parse / terms / figure shard
 *
 * Never syncs the live deepread.sqlite file and never modifies Zotero attachments.
 * Transport abstraction (test/ensureDir/getText/putText/delete) is ready for
 * future S3 / OSS / R2 adapters.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, Services, fetch, TextEncoder, TextDecoder, CompressionStream, DecompressionStream */

(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const REMOTE_SUBDIR = "hand-fleet-read";
  const MANIFEST_VERSION = 1;

  function trimSlash(url) {
    return String(url || "").trim().replace(/\/+$/, "");
  }

  function encodeSlot(slot) {
    return encodeURIComponent(String(slot || "")).replace(/%/g, "_");
  }

  function decodeSlot(fileName) {
    const base = String(fileName || "").replace(/\.json(?:\.gz)?$/i, "");
    return decodeURIComponent(base.replace(/_/g, "%"));
  }

  function safeFP(fp) {
    return String(fp || "").replace(/[^A-Za-z0-9._-]/g, "_");
  }

  function primaryFP(fp) {
    if (!fp) return "";
    return DeepRead.Store?._primaryFingerprint?.(fp) || String(fp).split("/")[0] || String(fp);
  }

  function base64Encode(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  function zoteroWebDAVInfo() {
    try {
      const protocol = String(Zotero?.Prefs?.get?.("sync.storage.protocol") || "");
      const url = trimSlash(Zotero?.Prefs?.get?.("sync.storage.url") || "");
      const username = String(Zotero?.Prefs?.get?.("sync.storage.username") || "").trim();
      let password = "";
      if (url && username && typeof Services !== "undefined" && Services.logins) {
        try {
          const parsed = new URL(url);
          const origin = parsed.origin;
          const candidates = [
            ...(Services.logins.findLogins(origin, null, "Zotero WebDAV") || []),
            ...(Services.logins.findLogins(origin, null, "") || []),
          ];
          const match = candidates.find((l) => l.username === username) || candidates[0];
          if (match) password = String(match.password || "");
        } catch {}
      }
      return {
        enabled: protocol === "webdav" && !!url,
        protocol,
        url,
        username,
        password,
        hasPassword: !!password,
      };
    } catch {
      return { enabled: false, protocol: "", url: "", username: "", password: "", hasPassword: false };
    }
  }

  function resolveConfig(override = null) {
    if (override) {
      return {
        source: "override",
        url: trimSlash(override.url),
        username: String(override.username || "").trim(),
        password: String(override.password || ""),
      };
    }
    const mode = String(DeepRead.prefs?.get?.("sync.webdav.mode") || "zotero");
    const customUrl = trimSlash(DeepRead.prefs?.get?.("sync.webdav.url") || "");
    const customUser = String(DeepRead.prefs?.get?.("sync.webdav.username") || "").trim();
    const customPass = String(DeepRead.prefs?.get?.("sync.webdav.password") || "");
    const zInfo = zoteroWebDAVInfo();
    if (mode === "custom" || (!zInfo.enabled && customUrl)) {
      return {
        source: "custom",
        url: customUrl,
        username: customUser,
        password: customPass,
        zoteroDetected: zInfo.enabled,
      };
    }
    return {
      source: "zotero",
      url: zInfo.url,
      username: customUser || zInfo.username,
      password: customPass || zInfo.password,
      zoteroDetected: zInfo.enabled,
      missingPassword: zInfo.enabled && !customPass && !zInfo.password,
    };
  }

  function createWebDAVTransport(config, { fetchFn = null, rootDir = REMOTE_SUBDIR } = {}) {
    const base = trimSlash(config.url);
    if (!base) throw new Error(tr("未配置 WebDAV 地址。", "WebDAV URL is not configured."));
    const rootURL = `${base}/${rootDir}`;
    const doFetch = fetchFn || fetch;
    const headers = (extra = {}) => {
      const h = { ...extra };
      if (config.username || config.password) {
        h.Authorization = "Basic " + base64Encode(`${config.username || ""}:${config.password || ""}`);
      }
      return h;
    };
    const joinURL = (relPath) => {
      const clean = String(relPath || "").replace(/^\/+/, "");
      return clean ? `${rootURL}/${clean}` : rootURL;
    };

    const transport = {
      rootURL,
      async ensureDir(relPath = "", signal) {
        const parts = String(relPath || "").split("/").filter(Boolean);
        let cur = rootURL;
        const targets = [cur];
        for (const p of parts) {
          cur += "/" + p;
          targets.push(cur);
        }
        for (const target of targets) {
          const res = await doFetch(target, { method: "MKCOL", headers: headers(), signal });
          // 201 Created, 301/405 Already Exists, 200 OK
          if (![200, 201, 204, 301, 405].includes(res.status)) {
            if (res.status === 401 || res.status === 403) {
              throw new Error(tr(`WebDAV 鉴权失败（HTTP ${res.status}），请检查账号和密码。`, `WebDAV auth failed (HTTP ${res.status}).`));
            }
            if (res.status === 409) {
              throw new Error(tr(`WebDAV 父目录不存在（HTTP 409）：${target}`, `WebDAV parent folder missing (HTTP 409): ${target}`));
            }
            throw new Error(tr(`WebDAV 创建目录失败（HTTP ${res.status}）：${target}`, `WebDAV MKCOL failed (HTTP ${res.status}): ${target}`));
          }
        }
      },
      async getText(relPath, signal) {
        const res = await doFetch(joinURL(relPath), { method: "GET", headers: headers(), signal });
        if (res.status === 404) return null;
        if (!res.ok) {
          if (res.status === 401 || res.status === 403) {
            throw new Error(tr(`WebDAV 鉴权失败（HTTP ${res.status}）。`, `WebDAV auth failed (HTTP ${res.status}).`));
          }
          throw new Error(tr(`WebDAV 读取失败（HTTP ${res.status}）：${relPath}`, `WebDAV GET failed (HTTP ${res.status}): ${relPath}`));
        }
        return res.text();
      },
      async putText(relPath, text, { contentType = "application/json; charset=utf-8", signal } = {}) {
        const dir = relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : "";
        let res = await doFetch(joinURL(relPath), {
          method: "PUT",
          headers: headers({ "Content-Type": contentType }),
          body: text,
          signal,
        });
        if (res.status === 409 || res.status === 404) {
          await transport.ensureDir(dir, signal);
          res = await doFetch(joinURL(relPath), {
            method: "PUT",
            headers: headers({ "Content-Type": contentType }),
            body: text,
            signal,
          });
        }
        if (!res.ok) {
          if (res.status === 401 || res.status === 403) {
            throw new Error(tr(`WebDAV 写入鉴权失败（HTTP ${res.status}）。`, `WebDAV PUT auth failed (HTTP ${res.status}).`));
          }
          throw new Error(tr(`WebDAV 上传失败（HTTP ${res.status}）：${relPath}`, `WebDAV PUT failed (HTTP ${res.status}): ${relPath}`));
        }
      },
      async delete(relPath, signal) {
        const res = await doFetch(joinURL(relPath), { method: "DELETE", headers: headers(), signal });
        if (res.status === 404) return;
        if (!res.ok) throw new Error(tr(`WebDAV 删除失败（HTTP ${res.status}）：${relPath}`, `WebDAV DELETE failed (HTTP ${res.status}): ${relPath}`));
      },
      async test(signal) {
        const res = await doFetch(base + "/", {
          method: "PROPFIND",
          headers: headers({ Depth: "0" }),
          signal,
        });
        if (res.status === 401 || res.status === 403) {
          throw new Error(tr(`WebDAV 鉴权失败（HTTP ${res.status}），请检查账号或应用密码。`, `WebDAV auth failed (HTTP ${res.status}).`));
        }
        if (![200, 204, 207, 405].includes(res.status)) {
          throw new Error(tr(`WebDAV 连接异常（HTTP ${res.status}）。`, `WebDAV connection error (HTTP ${res.status}).`));
        }
        await transport.ensureDir("", signal);
        return { ok: true, rootURL };
      },
    };
    return transport;
  }

  function mergeGlossaryLists(localList, remoteList) {
    const merged = [];
    const seen = new Set();
    let added = 0;
    const localKeys = new Set();
    const remoteKeys = new Set();
    for (const e of Array.isArray(remoteList) ? remoteList : []) {
      if (!e?.source || !e?.target) continue;
      remoteKeys.add(`${e.language || ""}\n${String(e.source).toLowerCase()}`);
    }
    for (const e of Array.isArray(localList) ? localList : []) {
      if (!e?.source || !e?.target) continue;
      const k = `${e.language || ""}\n${String(e.source).toLowerCase()}`;
      if (seen.has(k)) continue;
      seen.add(k);
      localKeys.add(k);
      merged.push(e);
    }
    for (const e of Array.isArray(remoteList) ? remoteList : []) {
      if (!e?.source || !e?.target) continue;
      const k = `${e.language || ""}\n${String(e.source).toLowerCase()}`;
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(e);
      if (!localKeys.has(k)) added++;
    }
    const remoteMissing = [...localKeys].some((k) => !remoteKeys.has(k));
    return { list: merged, added, changed: remoteMissing };
  }

  function isSyncableSlot(slot) {
    const s = String(slot || "");
    if (!s || s.startsWith("backup:") || s.startsWith("mineru-download:") || s.startsWith("export:")) return false;
    return s.startsWith("page:") || s.startsWith("parse:") || s.startsWith("terms:") || s.startsWith("figure-labels:");
  }

  async function readLocalShards(store) {
    const rows = (await store.db.queryAsync(
      "SELECT attachment_key, slot, fingerprint, payload, updated_at FROM comparison_cache ORDER BY updated_at DESC"
    )) || [];
    const map = new Map();
    for (const r of rows) {
      if (!isSyncableSlot(r.slot)) continue;
      const fp = primaryFP(r.fingerprint);
      if (!fp) continue;
      const key = `${fp}\0${r.slot}`;
      const existing = map.get(key);
      const ts = Number(r.updated_at) || 0;
      if (existing && existing.updated_at >= ts) continue;
      map.set(key, {
        attachment_key: r.attachment_key,
        slot: r.slot,
        fingerprint: r.fingerprint,
        primaryFP: fp,
        payload: r.payload,
        updated_at: ts,
        size: String(r.payload || "").length,
      });
    }
    return map;
  }

  function buildManifest(localShards, existingRemote = null, glossaryUpdatedAt = 0, excludeFiles = null) {
    const papers = {};
    for (const shard of localShards.values()) {
      const fp = shard.primaryFP;
      const file = `papers/${safeFP(fp)}/${encodeSlot(shard.slot)}.json`;
      if (excludeFiles?.has(file)) continue;
      if (!papers[fp]) papers[fp] = { shards: {} };
      papers[fp].shards[shard.slot] = {
        file,
        updated_at: shard.updated_at,
        size: shard.size,
      };
    }
    // Preserve remote entries we didn't overwrite or remove.
    if (existingRemote?.papers) {
      for (const [fp, info] of Object.entries(existingRemote.papers)) {
        if (!papers[fp]) papers[fp] = { shards: {} };
        for (const [slot, meta] of Object.entries(info?.shards || {})) {
          const cur = papers[fp].shards[slot];
          if (!cur || (Number(meta?.updated_at) || 0) > (Number(cur.updated_at) || 0)) {
            papers[fp].shards[slot] = meta;
          }
        }
      }
    }
    return {
      version: MANIFEST_VERSION,
      updatedAt: Math.floor(Date.now() / 1000),
      glossaryUpdatedAt: Math.max(glossaryUpdatedAt, Number(existingRemote?.glossaryUpdatedAt) || 0),
      papers,
    };
  }

  function planDiff(localShards, remoteManifest) {
    const toUpload = [];
    const toDownload = [];
    const toMerge = [];
    const remoteShards = new Map();
    for (const [fp, info] of Object.entries(remoteManifest?.papers || {})) {
      for (const [slot, meta] of Object.entries(info?.shards || {})) {
        if (!isSyncableSlot(slot)) continue;
        remoteShards.set(`${fp}\0${slot}`, { primaryFP: fp, slot, meta });
      }
    }
    for (const [key, local] of localShards.entries()) {
      const remote = remoteShards.get(key);
      if (!remote) {
        toUpload.push({ key, local, file: `papers/${safeFP(local.primaryFP)}/${encodeSlot(local.slot)}.json` });
      } else if (local.updated_at > (Number(remote.meta?.updated_at) || 0)) {
        toMerge.push({ key, local, remote, preferred: "local" });
      } else if ((Number(remote.meta?.updated_at) || 0) > local.updated_at) {
        toMerge.push({ key, local, remote, preferred: "remote" });
      }
    }
    for (const [key, remote] of remoteShards.entries()) {
      if (!localShards.has(key)) {
        toDownload.push({ key, remote });
      }
    }
    return { toUpload, toDownload, toMerge };
  }

  function syncAbortCheck(signal) {
    if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
  }

  async function syncNow({ direction = "both", dryRun = false, transport = null, onStage = null, signal = null, config = null } = {}) {
    const startedAt = Date.now();
    const store = DeepRead.Store;
    if (!store?.db) throw new Error(tr("本地数据库尚未初始化。", "Local database is not ready."));
    const emit = (step, label, detail = "", extra = {}) => {
      onStage?.({ step, label, detail, elapsedMs: Date.now() - startedAt, ...extra });
    };
    const cfg = config || resolveConfig();
    if (!transport) {
      if (!cfg.url) throw new Error(tr("尚未检测到 WebDAV 地址。请先在 Zotero 同步设置中启用 WebDAV，或在下方填写自定义 WebDAV 地址。", "No WebDAV URL configured. Enable WebDAV in Zotero Sync settings or enter a custom URL below."));
      if (cfg.missingPassword) throw new Error(tr("已检测到 Zotero WebDAV 地址，但未能从系统钥匙串自动读取密码，请在下方补充 WebDAV 密码。", "Detected Zotero WebDAV URL, but could not read password from keychain. Please enter it below."));
      transport = createWebDAVTransport(cfg);
    }

    syncAbortCheck(signal);
    emit(1, tr("连接 WebDAV 并准备目录", "Connecting to WebDAV"), transport.rootURL || cfg.url);
    await transport.ensureDir("", signal);

    syncAbortCheck(signal);
    emit(2, tr("读取远端清单与本地缓存索引", "Reading remote manifest & local index"));
    const remoteRaw = await transport.getText("manifest.json", signal);
    let remoteManifest = { version: MANIFEST_VERSION, updatedAt: 0, glossaryUpdatedAt: 0, papers: {} };
    if (remoteRaw) {
      try {
        const parsed = JSON.parse(remoteRaw);
        if (parsed && typeof parsed === "object" && parsed.papers) remoteManifest = parsed;
      } catch {}
    }
    const localShards = await readLocalShards(store);
    const diff = planDiff(localShards, remoteManifest);
    const summary = {
      dryRun,
      toUpload: diff.toUpload.length,
      toDownload: diff.toDownload.length,
      toMerge: diff.toMerge.length,
      uploaded: 0,
      downloaded: 0,
      merged: 0,
      conflictsKeptManual: 0,
      glossaryAdded: 0,
      failed: 0,
      failures: [],
      elapsedMs: 0,
    };

    emit(
      3,
      tr("差异分析完成", "Diff calculated"),
      tr(
        `本地待上传 ${diff.toUpload.length} 片 · 远端待下载 ${diff.toDownload.length} 片 · 冲突合并 ${diff.toMerge.length} 片`,
        `Upload ${diff.toUpload.length} · Download ${diff.toDownload.length} · Merge ${diff.toMerge.length}`
      ),
      { diff: { toUpload: diff.toUpload.length, toDownload: diff.toDownload.length, toMerge: diff.toMerge.length } }
    );
    if (dryRun) {
      summary.elapsedMs = Date.now() - startedAt;
      return summary;
    }

    // Step 4: Upload new local shards
    const failedFiles = new Set();
    if (direction === "both" || direction === "push") {
      for (let i = 0; i < diff.toUpload.length; i++) {
        syncAbortCheck(signal);
        const item = diff.toUpload[i];
        emit(4, tr(`上传分片 ${i + 1}/${diff.toUpload.length}`, `Uploading ${i + 1}/${diff.toUpload.length}`), item.local.slot);
        try {
          await transport.putText(item.file, JSON.stringify({
            attachment_key: item.local.attachment_key,
            slot: item.local.slot,
            fingerprint: item.local.fingerprint,
            updated_at: item.local.updated_at,
            payload: item.local.payload,
          }), { signal });
          summary.uploaded++;
        } catch (e) {
          if (e?.name === "AbortError" || signal?.aborted) throw e;
          failedFiles.add(item.file);
          summary.failed++;
          summary.failures.push({ file: item.file, error: String(e?.message || e) });
        }
      }
    }

    // Step 5: Download new remote shards
    if (direction === "both" || direction === "pull") {
      for (let i = 0; i < diff.toDownload.length; i++) {
        syncAbortCheck(signal);
        const item = diff.toDownload[i];
        const file = item.remote.meta?.file || `papers/${safeFP(item.remote.primaryFP)}/${encodeSlot(item.remote.slot)}.json`;
        emit(5, tr(`下载分片 ${i + 1}/${diff.toDownload.length}`, `Downloading ${i + 1}/${diff.toDownload.length}`), item.remote.slot);
        try {
          const text = await transport.getText(file, signal);
          if (!text) continue;
          const shard = JSON.parse(text);
          if (!shard || typeof shard.slot !== "string" || typeof shard.payload !== "string") continue;
          if (store._parseJSON(shard.payload, "sync:" + shard.slot) === null) continue;
          await store.db.queryAsync(
            "INSERT OR REPLACE INTO comparison_cache (attachment_key, slot, fingerprint, payload, updated_at) VALUES (?, ?, ?, ?, ?)",
            [shard.attachment_key || shard.fingerprint, shard.slot, shard.fingerprint, shard.payload, Number(shard.updated_at) || Math.floor(Date.now() / 1000)]
          );
          summary.downloaded++;
        } catch (e) {
          if (e?.name === "AbortError" || signal?.aborted) throw e;
          summary.failed++;
          summary.failures.push({ file, error: String(e?.message || e) });
        }
      }
    }

    // Step 6: Smart segment-level conflict merge
    for (let i = 0; i < diff.toMerge.length; i++) {
      syncAbortCheck(signal);
      const item = diff.toMerge[i];
      const file = item.remote.meta?.file || `papers/${safeFP(item.local.primaryFP)}/${encodeSlot(item.local.slot)}.json`;
      emit(6, tr(`智能合并 ${i + 1}/${diff.toMerge.length}`, `Merging ${i + 1}/${diff.toMerge.length}`), item.local.slot);
      try {
        const remoteText = await transport.getText(file, signal);
        const remoteShard = remoteText ? JSON.parse(remoteText) : null;
        if (!remoteShard) continue;
        let finalPayload = item.local.payload;
        let finalUpdatedAt = Math.max(item.local.updated_at, Number(remoteShard.updated_at) || 0);
        let pushBack = item.local.updated_at > (Number(remoteShard.updated_at) || 0);
        let pullIn = false;
        if (item.local.slot.startsWith("page:")) {
          const lData = store._parseJSON(item.local.payload, "sync-local:" + item.local.slot);
          const rData = store._parseJSON(remoteShard.payload, "sync-remote:" + item.local.slot);
          const merged = store.mergePagePayloads(lData, rData, item.local.updated_at, Number(remoteShard.updated_at) || 0);
          summary.conflictsKeptManual += merged.conflictsKeptManual;
          finalPayload = JSON.stringify(merged.value);
          if (merged.changed) pullIn = true;
          if (merged.conflictsKeptManual > 0 || finalPayload !== remoteShard.payload) pushBack = true;
        } else if ((Number(remoteShard.updated_at) || 0) > item.local.updated_at) {
          finalPayload = remoteShard.payload;
          pullIn = true;
          pushBack = false;
        }
        if (pullIn && (direction === "both" || direction === "pull")) {
          await store.db.queryAsync(
            "UPDATE comparison_cache SET payload=?, updated_at=? WHERE attachment_key=? AND slot=?",
            [finalPayload, finalUpdatedAt, item.local.attachment_key, item.local.slot]
          );
          item.local.payload = finalPayload;
          item.local.updated_at = finalUpdatedAt;
        }
        if (pushBack && (direction === "both" || direction === "push")) {
          await transport.putText(file, JSON.stringify({
            attachment_key: item.local.attachment_key,
            slot: item.local.slot,
            fingerprint: item.local.fingerprint,
            updated_at: finalUpdatedAt,
            payload: finalPayload,
          }), { signal });
        }
        summary.merged++;
      } catch (e) {
        if (e?.name === "AbortError" || signal?.aborted) throw e;
        failedFiles.add(file);
        summary.failed++;
        summary.failures.push({ file, error: String(e?.message || e) });
      }
    }

    // Step 7: Sync glossary
    syncAbortCheck(signal);
    emit(7, tr("同步个人术语表", "Syncing glossary"));
    let glossaryUpdatedAt = Number(remoteManifest?.glossaryUpdatedAt) || 0;
    try {
      const localGlossary = DeepRead.prefs?.json?.("translation.glossary", []) || [];
      const remoteGlossaryRaw = await transport.getText("glossary.json", signal);
      const remoteGlossary = remoteGlossaryRaw ? JSON.parse(remoteGlossaryRaw) : [];
      const merged = mergeGlossaryLists(localGlossary, Array.isArray(remoteGlossary) ? remoteGlossary : []);
      if (merged.added > 0 && (direction === "both" || direction === "pull")) {
        DeepRead.prefs?.set?.("translation.glossary", JSON.stringify(merged.list));
        summary.glossaryAdded = merged.added;
      }
      if ((merged.changed || !remoteGlossaryRaw) && merged.list.length > 0 && (direction === "both" || direction === "push")) {
        await transport.putText("glossary.json", JSON.stringify(merged.list), { signal });
        glossaryUpdatedAt = Math.floor(Date.now() / 1000);
      }
    } catch (e) {
      if (e?.name === "AbortError" || signal?.aborted) throw e;
      summary.failed++;
      summary.failures.push({ file: "glossary.json", error: String(e?.message || e) });
    }

    // Step 8: Write updated manifest
    if (direction === "both" || direction === "push") {
      syncAbortCheck(signal);
      emit(8, tr("更新远端同步清单", "Updating remote manifest"));
      const refreshedShards = await readLocalShards(store);
      const nextManifest = buildManifest(refreshedShards, remoteManifest, glossaryUpdatedAt, failedFiles);
      await transport.putText("manifest.json", JSON.stringify(nextManifest), { signal });
    }

    if (summary.downloaded > 0 || summary.merged > 0 || summary.glossaryAdded > 0) {
      DeepRead.prefs?.set?.("cache.revision", String(Date.now()));
    }
    DeepRead.prefs?.set?.("sync.lastAt", new Date().toISOString());
    summary.elapsedMs = Date.now() - startedAt;
    emit(8, tr("同步完成", "Sync complete"), tr(
      `上传 ${summary.uploaded} · 下载 ${summary.downloaded} · 合并 ${summary.merged} · 保留校译 ${summary.conflictsKeptManual} · 失败 ${summary.failed}`,
      `Up ${summary.uploaded} · Down ${summary.downloaded} · Merged ${summary.merged} · Kept manual ${summary.conflictsKeptManual} · Failed ${summary.failed}`
    ));
    return summary;
  }

  DeepRead.Sync = {
    REMOTE_SUBDIR,
    zoteroWebDAVInfo,
    resolveConfig,
    createWebDAVTransport,
    mergeGlossaryLists,
    planDiff,
    syncNow,
  };
})();
