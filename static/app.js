const state = {
  accessCode: localStorage.getItem("lanClipboardAccessCode") || "",
  config: null,
  sendingText: false,
  draftRevision: 0,
  pastedImages: [],
  extending: new Set(),
  uploading: false,
  selectedFiles: [],
  toastTimer: null,
  serverTimeOffsetSeconds: 0,
  itemsVersion: "",
  refreshSequence: 0,
  refreshing: false,
  diskFullAcknowledged: false,
};

const CONFIG_REFRESH_INTERVAL_MS = 10000;
const IMAGE_TYPES = new Map([
  ["image/png", "png"], ["image/jpeg", "jpg"], ["image/gif", "gif"],
  ["image/webp", "webp"], ["image/avif", "avif"], ["image/bmp", "bmp"],
]);
const AUTO_PREVIEW_BYTES = 12 * 1024 * 1024;

const $ = (selector) => document.querySelector(selector);
const appShell = $(".app-shell");
const itemsEl = $("#items");
const textInput = $("#textInput");
const textCount = $("#textCount");
const textForm = $("#textForm");
const textButton = $("#textForm button[type='submit']");
const textTtl = $("#textTtl");
const draftImages = $("#draftImages");
const imageDialog = $("#imageDialog");
const fullImage = $("#fullImage");
const uploadForm = $("#uploadForm");
const fileInput = $("#fileInput");
// Optional controls keep older HTML functional during a static update.
const documentInput = $("#documentInput");
const filePickers = [fileInput, documentInput].filter(Boolean);
const chooseFileButton = $("#chooseFileBtn");
const fileType = $("#fileType");
const fileTtl = $("#fileTtl");
const dropZone = $("#dropZone");
const selectedFiles = $("#selectedFiles");
const fileHint = $("#fileHint");
const uploadButton = $("#uploadForm button[type='submit']");
const accessCodeInput = $("#accessCode");
const codeBox = $("#codeBox");
const serverMeta = $("#serverMeta");
const syncState = $("#syncState");
const diskWarning = $("#diskWarning");
const diskAlertDialog = $("#diskAlertDialog");
const diskAlertMessage = $("#diskAlertMessage");
const diskAlertFree = $("#diskAlertFree");
const diskAlertUsable = $("#diskAlertUsable");
const diskAlertReserve = $("#diskAlertReserve");
const toast = $("#toast");
const mobileViewButtons = [...document.querySelectorAll(".mobile-view-switch button[data-mobile-view]")];

function setMobileView(view) {
  if (!appShell || !["feed", "text", "file"].includes(view)) return;
  appShell.dataset.mobileView = view;
  mobileViewButtons.forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.mobileView === view));
  });
}

function showRecentContentOnMobile() {
  if (window.matchMedia("(max-width: 820px)").matches) {
    setMobileView("feed");
  }
}

mobileViewButtons.forEach((button) => {
  button.addEventListener("click", () => setMobileView(button.dataset.mobileView));
});

setMobileView("feed");

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("is-visible");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 2200);
}

function bytes(value) {
  if (!Number.isFinite(value)) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${units[unit]}`;
}

function capacityLabel(value) {
  return Number.isFinite(value) ? bytes(Math.max(0, value)) : "未知";
}

function showDiskAlert(message, { force = false, config = state.config } = {}) {
  if (!diskAlertDialog || (!force && state.diskFullAcknowledged)) return;
  const free = Number(config?.diskFreeBytes);
  const usable = Number(config?.diskUsableBytes);
  const reserve = Number(config?.diskReserveBytes);
  diskAlertMessage.textContent = message;
  diskAlertFree.textContent = capacityLabel(free);
  diskAlertUsable.textContent = capacityLabel(usable);
  diskAlertReserve.textContent = capacityLabel(reserve);

  if (typeof diskAlertDialog.showModal === "function") {
    if (!diskAlertDialog.open) diskAlertDialog.showModal();
  } else {
    window.alert(message);
    state.diskFullAcknowledged = true;
  }
}

function acknowledgeDiskAlert() {
  state.diskFullAcknowledged = true;
  if (diskAlertDialog?.open) diskAlertDialog.close();
}

function formatTime(seconds) {
  if (!seconds) return "不自动删除";
  return new Date(seconds * 1000).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return "不自动删除";
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
  return `${seconds} 秒`;
}

function formatCountdown(seconds) {
  const remaining = Math.max(0, Math.ceil(seconds));
  if (remaining <= 0) return "等待清理";

  const days = Math.floor(remaining / 86400);
  const hours = Math.floor((remaining % 86400) / 3600);
  const minutes = Math.floor((remaining % 3600) / 60);
  const secs = remaining % 60;
  const twoDigits = (value) => String(value).padStart(2, "0");
  if (days > 0) return `剩余 ${days} 天 ${twoDigits(hours)}:${twoDigits(minutes)}:${twoDigits(secs)}`;
  if (hours > 0) return `剩余 ${twoDigits(hours)}:${twoDigits(minutes)}:${twoDigits(secs)}`;
  return `剩余 ${twoDigits(minutes)}:${twoDigits(secs)}`;
}

function updateCountdowns() {
  const now = Date.now() / 1000 + state.serverTimeOffsetSeconds;
  document.querySelectorAll(".expiry-countdown").forEach((countdown) => {
    const expiresAt = Number(countdown.dataset.expiresAt || 0);
    if (!expiresAt) {
      countdown.textContent = "长期保留";
      countdown.classList.remove("is-expired");
      countdown.setAttribute("aria-label", "不自动删除");
      return;
    }

    const remaining = expiresAt - now;
    const formatted = formatCountdown(remaining);
    countdown.textContent = formatted;
    countdown.classList.toggle("is-expired", remaining <= 0);
    countdown.setAttribute(
      "aria-label",
      remaining > 0 ? `距离自动删除还有 ${formatted.replace("剩余 ", "")}` : "正在等待自动清理",
    );
  });
}

function applyDefaultTtl(select, seconds) {
  const value = String(seconds > 0 ? Math.round(seconds) : 0);
  select.querySelectorAll("option.server-default").forEach((option) => option.remove());
  let option = [...select.options].find((candidate) => candidate.value === value);
  if (!option) {
    option = document.createElement("option");
    option.className = "server-default";
    option.value = value;
    option.textContent = `默认 ${formatDuration(Number(value))}`;
    select.prepend(option);
  }
  select.value = value;
}

function updateDiskWarning(config) {
  if (!diskWarning || !config) return;
  const free = Number(config.diskFreeBytes);
  const reserve = Number(config.diskReserveBytes || 0);
  const usable = Number(config.diskUsableBytes);
  const maxUpload = Number(config.maxUploadBytes || 0);
  let message = "";

  if (usable <= 0 && free > reserve && config.diskReservedBytes > 0) {
    message = "剩余硬盘空间已被正在进行的上传预留，请稍后再试。";
    state.diskFullAcknowledged = false;
  } else if (Number.isFinite(usable) && usable <= 0) {
    message = `硬盘剩余 ${bytes(free)}，已达到系统预留下限 ${bytes(reserve)}。请删除旧文件、等待自动清理，或扩容后再上传。`;
    showDiskAlert("可用于上传的硬盘空间已经用完。请删除旧文件、等待自动清理，或扩容后再上传。", {
      config,
    });
  } else if (Number.isFinite(usable) && maxUpload > 0 && usable < maxUpload) {
    message = `硬盘空间偏低：可用于落盘约 ${bytes(usable)}，低于单次上传上限 ${bytes(maxUpload)}。大文件可能会失败。`;
    state.diskFullAcknowledged = false;
  } else {
    state.diskFullAcknowledged = false;
  }

  diskWarning.textContent = message;
  diskWarning.hidden = !message;
}

function ttlFrom(selectId) {
  return Number($(selectId).value || 0);
}

function calibrateServerTime(serverTime, requestedAt, receivedAt) {
  if (!Number.isFinite(serverTime)) return;
  state.serverTimeOffsetSeconds = serverTime - (requestedAt + receivedAt) / 2;
}

function isCsrfFailure(status, payload) {
  return status === 403 && String(payload?.error || "").includes("令牌");
}

async function api(path, options = {}, retryCsrf = true) {
  const headers = new Headers(options.headers || {});
  const method = String(options.method || "GET").toUpperCase();
  if (state.accessCode) headers.set("X-Access-Code", state.accessCode);
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && state.config?.csrfToken) {
    headers.set("X-CSRF-Token", state.config.csrfToken);
  }
  const requestedAt = Date.now() / 1000;
  const response = await fetch(path, { ...options, headers });
  const receivedAt = Date.now() / 1000;
  if (!path.startsWith("/api/items")) {
    const responseDate = Date.parse(response.headers.get("Date") || "") / 1000;
    calibrateServerTime(responseDate, requestedAt, receivedAt);
  }
  const contentType = response.headers.get("Content-Type") || "";
  const payload = contentType.includes("application/json") ? await response.json() : await response.text();
  if (response.status === 401) {
    codeBox.classList.add("is-visible");
    accessCodeInput.focus();
  }
  if (!response.ok) {
    if (retryCsrf && !["GET", "HEAD", "OPTIONS"].includes(method) && isCsrfFailure(response.status, payload)) {
      await loadConfig();
      return api(path, options, false);
    }
    if (response.status === 507) {
      showDiskAlert(payload.error || "硬盘空间不足，无法完成操作。", { force: true });
    }
    const error = new Error(payload.error || `请求失败: ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

async function loadConfig({ syncTtl = false } = {}) {
  state.config = await api("/api/config");
  if (state.config.requiresAccessCode || state.accessCode) {
    codeBox.classList.add("is-visible");
  }
  fileHint.textContent = `单次上传上限 ${bytes(state.config.maxUploadBytes)}`;
  const limit = state.config.maxItems > 0 ? `最多保留 ${state.config.maxItems} 条` : "不限制条数";
  serverMeta.textContent = `${limit}，默认 ${formatDuration(state.config.defaultTtlSeconds)}`;
  if (syncTtl) {
    applyDefaultTtl(textTtl, state.config.defaultTtlSeconds);
    applyDefaultTtl(fileTtl, state.config.defaultTtlSeconds);
  }
  updateDiskWarning(state.config);
}

function sendUploadFormData(path, form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    if (state.accessCode) xhr.setRequestHeader("X-Access-Code", state.accessCode);
    if (state.config?.csrfToken) xhr.setRequestHeader("X-CSRF-Token", state.config.csrfToken);
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) onProgress(event.loaded, event.total);
    });
    xhr.addEventListener("load", () => {
      const contentType = xhr.getResponseHeader("Content-Type") || "";
      let payload;
      if (contentType.includes("application/json")) {
        try {
          payload = JSON.parse(xhr.responseText);
        } catch {
          if (xhr.status !== 507) {
            reject(new Error("上传结果无法确认，请先核对最近内容"));
            return;
          }
        }
      }
      if (xhr.status === 401) {
        codeBox.classList.add("is-visible");
        accessCodeInput.focus();
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        const files = form.getAll("file");
        const text = form.get("text");
        const items = payload?.items;
        if (xhr.status !== 201 || !Array.isArray(items) || items.length !== files.length + (text ? 1 : 0) ||
            !items.every((item) => typeof item?.id === "string" && item.id.trim()) ||
            !files.every((file, index) => items[index].kind === "file" &&
              items[index].size === file.size && items[index].downloadUrl) ||
            (text && (items[files.length].kind !== "text" || items[files.length].content !== text)) ||
            new Set(items.map((item) => item.id)).size !== items.length) {
          reject(new Error("上传结果无法确认，请先核对最近内容"));
          return;
        }
        resolve(payload);
      } else {
        if (xhr.status === 507) {
          showDiskAlert(payload?.error || "硬盘空间不足，无法保存这次上传。", { force: true });
        }
        const error = new Error(payload?.error || `上传失败: ${xhr.status}`);
        error.status = xhr.status;
        error.csrfRejected = isCsrfFailure(xhr.status, payload);
        reject(error);
      }
    });
    xhr.addEventListener("error", () => reject(new Error("上传失败，请检查网络")));
    xhr.addEventListener("abort", () => reject(new Error("上传已取消")));
    xhr.send(form);
  });
}

async function uploadFormData(path, form, onProgress, retryCsrf = true) {
  try {
    return await sendUploadFormData(path, form, onProgress);
  } catch (error) {
    if (retryCsrf && error.csrfRejected) {
      await loadConfig();
      return uploadFormData(path, form, onProgress, false);
    }
    throw error;
  }
}

function updateDownloadTargets(items) {
  const itemsById = new Map(items.map((item) => [item.id, item]));
  itemsEl.querySelectorAll(".item[data-id]").forEach((card) => {
    const item = itemsById.get(card.dataset.id);
    const button = card.querySelector(".download-btn");
    if (!item || !button) return;
    button.dataset.downloadUrl = item.downloadUrl || "";
  });
}

function refreshPage() {
  loadConfig().catch(() => {});
  return refreshItems();
}

async function refreshItems({ background = false } = {}) {
  if (background && state.refreshing) return;
  const sequence = ++state.refreshSequence;
  const version = state.itemsVersion;
  state.refreshing = true;
  syncState.textContent = "同步中";
  try {
    const requestedAt = Date.now() / 1000;
    const data = await api(version ? `/api/items?version=${encodeURIComponent(version)}` : "/api/items");
    if (sequence !== state.refreshSequence) return;
    const receivedAt = Date.now() / 1000;
    const serverTime = Number(data.serverTime);
    calibrateServerTime(serverTime, requestedAt, receivedAt);
    if (data.unchanged && version && data.version === version) {
      updateDownloadTargets(data.downloads || []);
      updateCountdowns();
    } else if (Array.isArray(data.items)) {
      renderItems(data.items);
      state.itemsVersion = data.version || "";
    } else {
      throw new Error("同步响应格式不正确");
    }
    syncState.textContent = `已同步 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
  } catch (error) {
    if (sequence !== state.refreshSequence) return;
    syncState.textContent = "同步失败";
    showToast(error.message);
  } finally {
    if (sequence === state.refreshSequence) state.refreshing = false;
  }
}

function isPreviewable(type) {
  return IMAGE_TYPES.has(type);
}

function imageButton(name, currentUrl, size, itemId = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "image-preview";
  button.title = "查看大图";
  button.setAttribute("aria-label", `查看图片 ${name}`);
  if (size <= AUTO_PREVIEW_BYTES) {
    const thumbnail = document.createElement("img");
    thumbnail.alt = name;
    thumbnail.loading = "lazy";
    thumbnail.decoding = "async";
    thumbnail.addEventListener("error", () => { button.textContent = "查看图片"; });
    thumbnail.src = currentUrl();
    button.append(thumbnail);
  } else {
    button.textContent = "查看图片";
  }
  button.addEventListener("click", () => {
    $("#imageTitle").textContent = name;
    imageDialog.dataset.itemId = itemId;
    fullImage.alt = name;
    // Use the latest signed URL if the list refreshed while this card was open.
    fullImage.src = currentUrl();
    imageDialog.showModal();
  });
  return button;
}

$("#closeImage")?.addEventListener("click", () => imageDialog.close());
imageDialog?.addEventListener("close", () => {
  if (imageDialog.open) return;
  delete imageDialog.dataset.itemId;
  fullImage.removeAttribute("src");
});
fullImage?.addEventListener("error", () => {
  if (imageDialog.open) {
    imageDialog.close();
    showToast("图片无法预览，请刷新后重试或下载原文件");
  }
});

function retentionControls(item, selectedValue) {
  const details = document.createElement("div");
  details.className = "item-details";
  const size = document.createElement("span");
  size.className = "item-size";
  size.textContent = bytes(item.size || 0);
  const countdown = document.createElement("span");
  countdown.className = "expiry-countdown";
  countdown.dataset.expiresAt = String(item.expiresAt || 0);
  countdown.title = "自动删除倒计时";
  details.append(size, countdown);
  if (!item.expiresAt) return details;

  const extension = document.createElement("div");
  extension.className = "expiry-extension";
  const select = document.createElement("select");
  select.setAttribute("aria-label", `延长${item.filename || "文本"}的保存时间`);
  for (const [seconds, label] of [
    [1800, "+30 分钟"],
    [7200, "+2 小时"],
    [28800, "+8 小时"],
    [86400, "+24 小时"],
  ]) {
    const option = document.createElement("option");
    option.value = String(seconds);
    option.textContent = label;
    option.selected = selectedValue === option.value;
    select.append(option);
  }
  const button = document.createElement("button");
  button.type = "button";
  button.disabled = state.extending.has(item.id);
  button.textContent = "延长";
  button.addEventListener("click", () => extendItem(item.id, Number(select.value), button));
  extension.append(select, button);
  details.append(extension);
  return details;
}

function renderItems(items) {
  const previewId = imageDialog?.dataset.itemId;
  if (previewId && !items.some((item) => item.id === previewId)) imageDialog.close();
  const selectedExtensions = new Map();
  let focusedExtensionId = null;
  itemsEl.querySelectorAll(".item[data-id]").forEach((card) => {
    const select = card.querySelector(".expiry-extension select");
    if (!select) return;
    selectedExtensions.set(card.dataset.id, select.value);
    if (document.activeElement === select) focusedExtensionId = card.dataset.id;
  });
  itemsEl.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "暂无内容";
    itemsEl.append(empty);
    return;
  }

  for (const item of items) {
    const image = item.kind === "file" && isPreviewable(item.mimeType);
    const card = document.createElement("article");
    card.className = "item";
    card.dataset.id = item.id;

    const head = document.createElement("div");
    head.className = "item-head";

    const meta = document.createElement("div");
    meta.className = "item-meta";
    const badge = document.createElement("span");
    badge.className = `badge ${item.kind === "file" ? "file" : ""}`;
    badge.textContent = image ? "图片" : item.kind === "file" ? "文件" : "文本";
    const created = document.createElement("span");
    created.textContent = `发布 ${formatTime(item.createdAt)}`;
    const expires = document.createElement("span");
    expires.className = "item-expiry";
    expires.textContent = `保留 ${formatTime(item.expiresAt)}`;
    meta.append(badge, created, expires);
    if (item.kind === "file") {
      const storage = document.createElement("span");
      storage.textContent = item.storageBackend === "memory" ? "内存" : "硬盘";
      meta.append(storage);
    }

    const actions = document.createElement("div");
    actions.className = "item-actions";

    if (item.kind === "text") {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.textContent = "复制";
      copyBtn.addEventListener("click", () => copyText(item.content || "", card.querySelector(".text-body")));
      actions.append(copyBtn);
    } else {
      const downloadBtn = document.createElement("button");
      downloadBtn.type = "button";
      downloadBtn.className = "download-btn";
      downloadBtn.textContent = "下载";
      downloadBtn.dataset.downloadUrl = item.downloadUrl || "";
      downloadBtn.dataset.filename = item.filename || "download";
      downloadBtn.addEventListener("click", () =>
        downloadFile({
          downloadUrl: downloadBtn.dataset.downloadUrl,
          filename: downloadBtn.dataset.filename,
        }),
      );
      actions.append(downloadBtn);
    }

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "delete-btn";
    deleteBtn.textContent = "删除";
    deleteBtn.addEventListener("click", () => deleteItem(item.id));
    actions.append(deleteBtn);
    head.append(meta, actions);
    card.append(head);

    const details = retentionControls(item, selectedExtensions.get(item.id));
    if (item.kind === "text") {
      const body = document.createElement("pre");
      body.className = "text-body";
      body.textContent = item.content || "";
      card.append(body, details);
    } else {
      const body = document.createElement("div");
      body.className = "file-body";
      const name = document.createElement("div");
      name.className = "file-name";
      name.textContent = item.filename || "download";
      if (image) {
        const download = actions.querySelector(".download-btn");
        const preview = imageButton(item.filename, () => download.dataset.downloadUrl, item.size, item.id);
        body.append(preview);
      }
      body.append(name, details);
      card.append(body);
    }
    itemsEl.append(card);
  }
  if (focusedExtensionId) {
    itemsEl.querySelector(`.item[data-id="${CSS.escape(focusedExtensionId)}"] .expiry-extension select`)?.focus();
  }
  updateCountdowns();
}

async function copyText(content, source) {
  try {
    await navigator.clipboard.writeText(content);
    showToast("已复制");
  } catch {
    const area = document.createElement("textarea");
    area.value = content;
    document.body.append(area);
    let copied = false;
    try {
      area.select();
      copied = document.execCommand("copy");
    } catch {
      // Keep the original text selected for manual copying below.
    } finally {
      area.remove();
    }
    if (!copied && source) {
      window.getSelection()?.selectAllChildren(source);
    }
    showToast(copied ? "已复制" : "自动复制失败，请手动复制");
  }
}

function downloadFile(item) {
  const url = new URL(item.downloadUrl, window.location.href);

  const link = document.createElement("a");
  link.href = url.toString();
  link.download = item.filename || "download";
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  showToast("已开始下载");
}

async function deleteItem(id) {
  try {
    await api(`/api/items/${encodeURIComponent(id)}`, { method: "DELETE" });
    showToast("已删除");
    await refreshPage();
  } catch (error) {
    showToast(error.message);
  }
}

async function extendItem(id, seconds, button) {
  if (state.extending.has(id)) return;
  state.extending.add(id);
  button.disabled = true;
  const selector = `.item[data-id="${CSS.escape(id)}"]`;
  try {
    const result = await api(`/api/items/${encodeURIComponent(id)}/extend`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seconds }),
    });
    const card = itemsEl.querySelector(selector);
    if (card) {
      card.querySelector(".expiry-countdown").dataset.expiresAt = String(result.item.expiresAt);
      card.querySelector(".item-expiry").textContent = `保留 ${formatTime(result.item.expiresAt)}`;
      updateCountdowns();
    }
    showToast(`已延长 ${formatDuration(seconds)}`);
  } catch (error) {
    showToast(error.message);
    return;
  } finally {
    state.extending.delete(id);
    button.disabled = false;
    const current = itemsEl.querySelector(`${selector} .expiry-extension button`);
    if (current) current.disabled = false;
  }
  await refreshItems();
}

function updateDraft() {
  const images = state.pastedImages;
  const textSize = new TextEncoder().encode(textInput.value).length;
  const size = images.reduce((total, image) => total + image.file.size, textSize);
  if (draftImages) draftImages.hidden = !images.length;
  textCount.textContent = images.length ? `${images.length} 张图片 · ${bytes(size)}` : bytes(textSize);
  textButton.textContent = images.length ? (textInput.value.trim() ? "发送图文" : "发送图片") : "发送文本";
}

function removeDraftImage(image) {
  const index = state.pastedImages.indexOf(image);
  if (index < 0) return;
  state.pastedImages.splice(index, 1);
  if (imageDialog.open && fullImage.src === image.url) imageDialog.close();
  URL.revokeObjectURL(image.url);
  image.node.remove();
}

function addDraftImage(file) {
  const url = URL.createObjectURL(file);
  const node = document.createElement("div");
  node.className = "draft-image";
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "remove-image";
  remove.title = "移除图片";
  remove.setAttribute("aria-label", `移除图片 ${file.name}`);
  remove.textContent = "×";
  const image = { file, url, node, remove };
  remove.addEventListener("click", () => {
    removeDraftImage(image);
    updateDraft();
    textInput.focus();
  });
  node.append(imageButton(file.name, () => url, file.size), remove);
  draftImages.append(node);
  state.pastedImages.push(image);
}

function handleImagePaste(event) {
  const clipboard = event.clipboardData;
  if (!clipboard || !draftImages || event.defaultPrevented || document.querySelector("dialog[open]")) return;
  if (event.target !== textInput && event.target?.closest?.("input, textarea, [contenteditable]")) return;
  let files = Array.from(clipboard.files || []);
  if (!files.length) {
    files = Array.from(clipboard.items || [])
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile()).filter(Boolean);
  }
  const images = files.filter((file) => isPreviewable(file.type));
  if (!images.length) return;
  event.preventDefault();
  const pending = state.pastedImages.filter((image) => !image.remove.disabled);
  const batch = [...pending.map((image) => image.file), ...images];
  const error = uploadLimitError(batch);
  if (error) {
    showToast(error);
    return;
  }
  if (window.matchMedia("(max-width: 820px)").matches) setMobileView("text");
  const text = clipboard.getData?.("text/plain");
  if (text && event.target === textInput) {
    textInput.setRangeText(text, textInput.selectionStart, textInput.selectionEnd, "end");
    state.draftRevision++;
  }
  for (const file of images) addDraftImage(file);
  updateDraft();
  textInput.focus();
}

document.addEventListener("paste", handleImagePaste);
textInput.addEventListener("input", () => {
  state.draftRevision++;
  updateDraft();
});

textForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.sendingText) return;
  const draft = textInput.value;
  const content = draft.trim() ? draft : "";
  const revision = state.draftRevision;
  const images = [...state.pastedImages];
  if (!content && !images.length) {
    showToast("请添加文本或图片");
    return;
  }
  const limit = state.config?.maxTextBytes;
  if (Number.isFinite(limit) && new TextEncoder().encode(content).length > limit) {
    showToast(`文本超过 ${bytes(limit)} 上限，内容已保留`);
    return;
  }
  const files = images.map((image) => image.file);
  const error = uploadLimitError(files, Boolean(content));
  if (error) {
    showToast(error);
    return;
  }
  const expiresInSeconds = ttlFrom("#textTtl");
  state.sendingText = true;
  textButton.disabled = true;
  textTtl.disabled = true;
  images.forEach((image) => { image.remove.disabled = true; });
  try {
    if (images.length) {
      const form = new FormData();
      files.forEach((file, index) => {
        const name = file.name || `image-${index + 1}.${IMAGE_TYPES.get(file.type)}`;
        form.append("file", file, name);
      });
      if (content) form.append("text", content);
      form.append("expiresInSeconds", expiresInSeconds);
      await uploadFormData("/api/upload", form, (loaded, total) => {
        textCount.textContent = `发送中 ${Math.round(loaded / total * 100)}%`;
      });
      images.forEach(removeDraftImage);
    } else {
      const response = await api("/api/text", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, expiresInSeconds }),
      });
      if (response?.item?.content !== content) throw new Error("发送结果无法确认，请先核对最近内容");
    }
    if (revision === state.draftRevision && textInput.value === draft) {
      textInput.value = "";
      if (!state.pastedImages.length && appShell?.dataset.mobileView === "text") showRecentContentOnMobile();
    }
    showToast("已发送");
  } catch (error) {
    showToast(error.message);
  } finally {
    state.sendingText = false;
    textButton.disabled = false;
    textTtl.disabled = false;
    images.forEach((image) => { image.remove.disabled = false; });
    updateDraft();
    if (images.length) loadConfig().catch(() => {});
    await refreshItems();
  }
});

function updateSelectedFiles() {
  const files = state.selectedFiles;
  selectedFiles.textContent = files.length
    ? files.map((file) => `${file.name} (${bytes(file.size)})`).join("，")
    : "未选择文件";
}

function selectFiles(files) {
  if (state.uploading || !files.length) return;
  state.selectedFiles = [...files];
  updateSelectedFiles();
}

filePickers.forEach((input) => {
  input.addEventListener("change", () => {
    selectFiles(input.files);
    // Keep the selection outside the input so cancel and same-file reselection are safe.
    input.value = "";
  });
});

chooseFileButton?.addEventListener("click", () => {
  if (state.uploading) return;
  const picker = fileType?.value === "documents" && documentInput ? documentInput : fileInput;
  picker.click();
});

function setUploading(uploading) {
  state.uploading = uploading;
  uploadButton.disabled = uploading;
  filePickers.forEach((input) => { input.disabled = uploading; });
  fileTtl.disabled = uploading;
  if (chooseFileButton) chooseFileButton.disabled = uploading;
  if (fileType) fileType.disabled = uploading;
  dropZone.setAttribute("aria-disabled", String(uploading));
  uploadForm.setAttribute("aria-busy", String(uploading));
}

for (const eventName of ["dragenter", "dragover"]) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    if (state.uploading) return;
    dropZone.classList.add("is-dragging");
  });
}

for (const eventName of ["dragleave", "drop"]) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.remove("is-dragging");
  });
}

dropZone.addEventListener("drop", (event) => {
  selectFiles(event.dataTransfer.files);
});

function uploadLimitError(files, includeText = false) {
  const config = state.config;
  if (files.some((file) => !file.size)) return "不能上传空文件";
  if (!config) return "";
  if (config.maxItems > 0 && files.length + Number(includeText) > config.maxItems) {
    return `单次最多发送 ${config.maxItems} 条内容`;
  }
  if (files.some((file) => file.size > config.maxUploadBytes)) return "有文件超过大小限制";
  const totalSize = files.reduce((sum, file) => sum + file.size, 0);
  return totalSize > config.maxUploadBytes ? "单次上传总大小超过限制" : "";
}

uploadForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.uploading) return;
  const files = [...state.selectedFiles];
  if (!files.length) {
    showToast("请选择文件");
    return;
  }
  const error = uploadLimitError(files);
  if (error) {
    showToast(error);
    return;
  }
  const form = new FormData();
  files.forEach((file) => form.append("file", file));
  form.append("expiresInSeconds", ttlFrom("#fileTtl"));
  try {
    setUploading(true);
    await uploadFormData("/api/upload", form, (loaded, total) => {
      const percent = Math.round((loaded / total) * 100);
      selectedFiles.textContent = `上传中 ${percent}% · ${bytes(loaded)} / ${bytes(total)}`;
    });
    state.selectedFiles = [];
    filePickers.forEach((input) => { input.value = ""; });
    updateSelectedFiles();
    showToast("已上传");
    if (appShell?.dataset.mobileView === "file") showRecentContentOnMobile();
  } catch (error) {
    updateSelectedFiles();
    showToast(error.message);
  } finally {
    setUploading(false);
    await refreshPage();
  }
});

$("#refreshBtn").addEventListener("click", refreshPage);

$("#clearBtn").addEventListener("click", async () => {
  if (!confirm("清空所有内容？")) return;
  try {
    await api("/api/clear", { method: "POST" });
    showToast("已清空");
    await refreshPage();
  } catch (error) {
    showToast(error.message);
  }
});

accessCodeInput.value = state.accessCode;
accessCodeInput.addEventListener("input", () => {
  state.accessCode = accessCodeInput.value.trim();
  localStorage.setItem("lanClipboardAccessCode", state.accessCode);
});

$("#diskAlertClose")?.addEventListener("click", acknowledgeDiskAlert);
$("#diskAlertAcknowledge")?.addEventListener("click", acknowledgeDiskAlert);
diskAlertDialog?.addEventListener("close", () => {
  state.diskFullAcknowledged = true;
});

loadConfig({ syncTtl: true })
  .then(refreshItems)
  .catch((error) => showToast(error.message));

setInterval(() => refreshItems({ background: true }), 3000);
setInterval(() => loadConfig().catch(() => {}), CONFIG_REFRESH_INTERVAL_MS);
setInterval(updateCountdowns, 1000);
