const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { File } = require("node:buffer");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../static/app.js"), "utf8");

class Element {
  constructor() {
    this.listeners = new Map();
    this.dataset = {};
    this.files = [];
    this.attributes = {};
    this.textContent = "";
    this.disabled = false;
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  set value(value) {
    this._value = value;
    if (value === "") this.files = [];
  }
  get value() { return this._value || ""; }
  append(...elements) { this.children = [...(this.children || []), ...elements]; }
  remove() { this.removed = true; }
  focus() { this.focused = true; }
  setRangeText(text, start, end) { this.value = this.value.slice(0, start) + text + this.value.slice(end); }
  click() { this.clickCount = (this.clickCount || 0) + 1; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, callback) {
    const listeners = this.listeners.get(name) || [];
    listeners.push(callback);
    this.listeners.set(name, listeners);
  }
  async emit(name, event = {}) {
    for (const listener of this.listeners.get(name) || []) {
      await listener({ preventDefault() {}, ...event });
    }
  }
}

function setup({ legacyFilters = false } = {}) {
  const elements = new Map();
  const get = (selector) => {
    if (!legacyFilters && ["#documentInput", "#chooseFileBtn", "#fileType"].includes(selector)) return null;
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector);
  };
  const uploads = [];
  class XHR extends Element {
    constructor() {
      super();
      this.upload = new Element();
      this.headers = {};
    }
    open(method, path) { this.method = method; this.path = path; }
    setRequestHeader(name, value) { this.headers[name] = value; }
    getResponseHeader() { return "application/json"; }
    send(form) { this.form = form; uploads.push(this); }
    async finish(status = 201, body = { items: this.form.getAll("file").map((file, index) => ({
      kind: "file", id: String(index), size: file.size, downloadUrl: "/download/" + index,
    })) }) {
      this.status = status;
      this.responseText = JSON.stringify(body);
      await this.emit("load");
    }
  }
  const revoked = [];
  let nextUrl = 0;
  const context = vm.createContext({
    CSS: { escape: (value) => value },
    document: Object.assign(new Element(), {
      querySelector: selector => selector === "dialog[open]" ? null : get(selector),
      querySelectorAll: () => [],
      createElement: () => new Element(),
    }),
    URL: { createObjectURL: () => "blob:" + ++nextUrl, revokeObjectURL: url => revoked.push(url) },
    localStorage: { getItem: () => "", setItem() {} },
    window: { matchMedia: () => ({ matches: false }) },
    Headers, FormData, TextEncoder,
    XMLHttpRequest: XHR,
    // Leave the startup config request pending; each test controls config and uploads.
    fetch: () => new Promise(() => {}),
    setTimeout() {}, clearTimeout() {}, setInterval() {},
  });
  vm.runInContext(source, context);
  const refresh = context.refreshItems;
  const loadConfig = context.loadConfig;
  vm.runInContext(`
    loadConfig = async () => {};
    refreshItems = async () => {};
    state.config = { maxUploadBytes: 1024, csrfToken: "test-csrf" };
  `, context);
  get("#fileTtl").value = "1800";
  get("#textTtl").value = "1800";
  return {
    get, uploads, context, refresh, loadConfig, revoked,
    run: (code) => vm.runInContext(code, context),
    async choose(id, files) {
      const input = get(id);
      input.files = files;
      await input.emit("change");
    },
    selected: () => Array.from(vm.runInContext("state.selectedFiles", context)),
    submit: () => get("#uploadForm").emit("submit"),
  };
}

function picture(name = "screen.png", type = "image/png", data = "pixels") {
  return new File([data], name, { type });
}

async function paste(app, clipboardData, target = app.get("#textInput")) {
  let intercepted = false;
  await app.context.document.emit("paste", {
    target, clipboardData, preventDefault() { intercepted = true; },
  });
  return intercepted;
}

test("text and files share expiry controls and omit extensions for permanent items", () => {
  const app = setup();
  for (const kind of ["text", "file"]) {
    const item = { id: "one", kind, filename: kind === "file" ? "file.png" : undefined, size: 12 };
    const permanent = app.context.retentionControls(item);
    assert.equal(permanent.children.length, 2);
    assert.equal(permanent.children[1].dataset.expiresAt, "0");
    const limited = app.context.retentionControls({ ...item, expiresAt: 12345 }, "7200");
    assert.equal(limited.children[1].dataset.expiresAt, "12345");
    const [select, button] = limited.children[2].children;
    assert.deepEqual(select.children.map(o => o.value), ["1800", "7200", "28800", "86400"]);
    assert.equal(select.children[1].selected, true);
    assert.ok(select.attributes["aria-label"].includes(item.filename || "文本"));
    assert.equal(button.textContent, "延长");
  }
});

test("image viewer uses the refreshed download URL and closes when the entry disappears", async () => {
  const app = setup();
  const dialog = app.get("#imageDialog");
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const items = app.get("#items");
  items.querySelectorAll = () => [];
  items.replaceChildren = () => { items.children = []; };
  let url = "/download/a?old";
  const preview = app.context.imageButton("big.png", () => url, 13 * 1024 * 1024, "a");
  assert.equal(preview.children, undefined);
  url = "/download/a?new";
  await preview.emit("click");
  assert.equal(app.get("#fullImage").src, url);
  assert.equal(dialog.open, true);
  app.context.renderItems([]);
  assert.equal(dialog.open, false);
  await app.context.imageButton("draft.png", () => "blob:draft", 123).emit("click");
  app.context.renderItems([]);
  assert.equal(dialog.open, true);
});

test("paste leaves plain text, password fields and non-image files to the browser", async () => {
  const app = setup();
  const file = picture();
  assert.equal(await paste(app, { getData: () => "plain text" }), false);
  assert.equal(await paste(app, { files: [file] }, { closest: () => app.get("#accessCode") }), false);
  assert.equal(await paste(app, { files: [picture("test.svg", "image/svg+xml")] }), false);
  assert.equal(await paste(app, { items: [{ kind: "file", getAsFile: () => null }] }), false);
  assert.equal(app.run("state.pastedImages.length"), 0);
  assert.equal(app.uploads.length, 0);
});

test("paste previews repeated images once each and removing a preview revokes only its own URL", async () => {
  const app = setup();
  const file = picture();
  app.context.window.matchMedia = () => ({ matches: true });
  const items = [{ kind: "file", getAsFile: () => file }];
  assert.equal(await paste(app, { files: [file], items }), true);
  assert.equal(app.get(".app-shell").dataset.mobileView, "text");
  assert.equal(app.run("state.pastedImages.length"), 1);
  await paste(app, { items });
  assert.equal(app.run("state.pastedImages.length"), 2);
  assert.equal(app.get("#draftImages").hidden, false);
  assert.equal(app.uploads.length, 0);
  const first = app.run("state.pastedImages[0]");
  await first.remove.emit("click");
  assert.equal(first.node.removed, true);
  assert.deepEqual(app.revoked, ["blob:1"]);
  await app.run("state.pastedImages[0]").remove.emit("click");
  assert.equal(app.get("#draftImages").hidden, true);
  assert.deepEqual(app.revoked, ["blob:1", "blob:2"]);
  assert.equal(app.get("#textForm button[type='submit']").textContent, "发送文本");
});

test("image send uses the composer TTL and keeps the file picker and next draft separate", async () => {
  const app = setup();
  const other = new File(["abc"], "doc.zip");
  await app.choose("#fileInput", [other]);
  app.get("#textTtl").value = "28800";
  await paste(app, { files: [picture("", "image/png"), picture("other.jpg", "image/jpeg")] });
  const button = app.get("#textForm button[type='submit']");
  assert.equal(button.textContent, "发送图片");
  const form = app.get("#textForm");
  const done = form.emit("submit");
  const upload = app.uploads[0];
  assert.equal(upload.path, "/api/upload");
  assert.equal(upload.form.get("expiresInSeconds"), "28800");
  assert.equal(upload.form.get("text"), null);
  assert.deepEqual(upload.form.getAll("file").map(f => f.name), ["image-1.png", "other.jpg"]);
  assert.equal(upload.form.get("file").type, "image/png");
  assert.equal(await upload.form.get("file").text(), "pixels");
  assert.equal(upload.headers["X-CSRF-Token"], "test-csrf");
  assert.equal(app.run("state.pastedImages[0].remove.disabled"), true);
  await form.emit("submit");
  assert.equal(app.uploads.length, 1);
  await paste(app, { files: [picture("next.png")] });
  const field = app.get("#textInput");
  field.value = "next draft";
  await field.emit("input");
  await upload.finish();
  await done;
  assert.equal(app.run("state.pastedImages.length"), 1);
  assert.equal(app.run("state.pastedImages[0].file.name"), "next.png");
  assert.deepEqual(app.revoked, ["blob:1", "blob:2"]);
  assert.equal(field.value, "next draft");
  assert.equal(button.disabled, false);
  assert.deepEqual(app.selected(), [other]);
});

test("mixed paste inserts plain text at the caret and keeps all draft data until a verified reply", async () => {
  const app = setup();
  const field = app.get("#textInput");
  field.value = "aXXb";
  field.selectionStart = 1;
  field.selectionEnd = 3;
  await paste(app, { files: [picture()], getData: type => type === "text/plain" ? "中\n" : "" });
  assert.equal(field.value, "a中\nb");
  assert.equal(app.get("#textForm button[type='submit']").textContent, "发送图文");
  const send = () => app.get("#textForm").emit("submit");
  const first = send();
  assert.equal(app.uploads[0].form.get("text"), field.value);
  await app.uploads[0].emit("error");
  await first;
  assert.equal(app.run("state.pastedImages[0].remove.disabled"), false);
  const partial = send();
  await app.uploads[1].finish();
  await partial;
  assert.equal(field.value, "a中\nb");
  assert.match(app.get("#toast").textContent, /核对/);
  assert.deepEqual(app.revoked, []);
  const retry = send();
  await app.uploads[2].finish(201, { items: [
    { kind: "file", size: 6, id: "picture", downloadUrl: "/download/picture" },
    { kind: "text", content: field.value, id: "message" },
  ] });
  await retry;
  assert.equal(field.value, "");
  assert.equal(app.run("state.pastedImages.length"), 0);
  assert.deepEqual(app.revoked, ["blob:1"]);
});

test("paste enforces the image budget and checks the combined item count on send", async () => {
  const app = setup();
  await paste(app, { files: [picture()] });
  await paste(app, { files: [picture("big.png", "image/png", new Uint8Array(1020))] });
  assert.equal(app.run("state.pastedImages.length"), 1);
  assert.match(app.get("#toast").textContent, /总大小/);
  app.get("#textInput").value = "message";
  app.run("state.config.maxItems = 1");
  await app.get("#textForm").emit("submit");
  assert.match(app.get("#toast").textContent, /最多发送/);
  assert.equal(app.uploads.length, 0);
  assert.equal(app.run("state.pastedImages.length"), 1);
});

test("retention label distinguishes an unlimited count from a positive limit", async () => {
  const app = setup();
  for (const [maxItems, label] of [[0, "不限制条数"], [-1, "不限制条数"], [200, "最多保留 200 条"]]) {
    app.context.api = async () => ({ maxItems, defaultTtlSeconds: 1800, maxUploadBytes: 1024 });
    await app.loadConfig();
    assert.equal(app.get("#serverMeta").textContent, label + "，默认 30 分钟");
  }
});

test("unrestricted picker replaces selection and accepts unknown and extensionless types", async () => {
  const app = setup();
  const doc = new File(["document"], "report.docx");
  await app.choose("#fileInput", [doc]);
  assert.deepEqual(app.selected(), [doc]);
  const files = [new File(["a"], "custom.xyz"), new File(["b"], "README")];
  await app.choose("#fileInput", files);
  assert.deepEqual(app.selected(), files);
  assert.match(app.get("#selectedFiles").textContent, /custom.xyz.*README/);
});

test("previous HTML keeps its optional choose button functional during a static update", async () => {
  const app = setup({ legacyFilters: true });
  await app.get("#chooseFileBtn").emit("click");
  assert.equal(app.get("#fileInput").clickCount, 1);
  assert.equal(app.get("#documentInput").clickCount, undefined);
  app.get("#fileType").value = "documents";
  await app.get("#chooseFileBtn").emit("click");
  assert.equal(app.get("#documentInput").clickCount, 1);
  app.get("#fileType").value = "all";
  await app.get("#chooseFileBtn").emit("click");
  assert.equal(app.get("#fileInput").clickCount, 2);
});

test("previous HTML can change its optional filter without clearing the pending batch", async () => {
  const app = setup({ legacyFilters: true });
  const file = new File(["binary"], "custom.xyz");
  await app.choose("#fileInput", [file]);
  app.get("#fileType").value = "documents";
  await app.get("#fileType").emit("change");
  await app.choose("#documentInput", []);
  assert.deepEqual(app.selected(), [file]);
});

test("canceling keeps the previous selection and same-file reselection works", async () => {
  const app = setup();
  const file = new File(["pdf"], "report.pdf", { type: "application/pdf" });
  await app.choose("#fileInput", [file]);
  assert.equal(app.get("#fileInput").value, "");
  assert.equal(app.get("#fileInput").files.length, 0);
  await app.choose("#fileInput", []);
  assert.deepEqual(app.selected(), [file]);
  await app.choose("#fileInput", [file]);
  assert.deepEqual(app.selected(), [file]);
});

test("drop accepts any type, replaces the selection, and ignores an empty drop", async () => {
  const app = setup();
  const file = new File(["binary"], "custom.bin");
  await app.get("#dropZone").emit("drop", { dataTransfer: { files: [file] } });
  await app.get("#dropZone").emit("drop", { dataTransfer: { files: [] } });
  assert.deepEqual(app.selected(), [file]);
});

test("upload preserves file bytes, names, TTL and CSRF; locks selection until success", async () => {
  const app = setup();
  const files = [new File(["doc bytes"], "report.pdf"), new File(["zip bytes"], "archive.zip")];
  await app.choose("#fileInput", files);
  const pending = app.submit();
  const upload = app.uploads[0];
  assert.equal(upload.method, "POST");
  assert.equal(upload.path, "/api/upload");
  assert.equal(upload.headers["X-CSRF-Token"], "test-csrf");
  assert.equal(upload.form.get("expiresInSeconds"), "1800");
  assert.deepEqual(upload.form.getAll("file").map((file) => file.name), ["report.pdf", "archive.zip"]);
  assert.equal(await upload.form.get("file").text(), "doc bytes");
  for (const id of ["#fileInput", "#fileTtl"]) assert.equal(app.get(id).disabled, true);
  assert.equal(app.get("#uploadForm").attributes["aria-busy"], "true");
  await app.choose("#fileInput", [new File(["new"], "new.txt")]);
  await app.get("#dropZone").emit("drop", { dataTransfer: { files: [] } });
  await app.submit();
  assert.equal(app.uploads.length, 1);
  assert.deepEqual(app.selected(), files);
  await upload.finish();
  await pending;
  assert.deepEqual(app.selected(), []);
  assert.equal(app.get("#selectedFiles").textContent, "未选择文件");
  for (const id of ["#fileInput", "#fileTtl"]) assert.equal(app.get(id).disabled, false);
  assert.equal(app.get("#uploadForm").attributes["aria-busy"], "false");
});

test("failed upload restores selected names and permits retry without reselection", async () => {
  const app = setup();
  const file = new File(["content"], "retry.txt");
  await app.choose("#fileInput", [file]);
  const pending = app.submit();
  await app.uploads[0].upload.emit("progress", { lengthComputable: true, loaded: 1, total: 2 });
  assert.match(app.get("#selectedFiles").textContent, /50%/);
  await app.uploads[0].emit("error");
  await pending;
  assert.deepEqual(app.selected(), [file]);
  assert.match(app.get("#selectedFiles").textContent, /retry.txt/);
  assert.equal(app.get("#fileInput").disabled, false);
  const retry = app.submit();
  await app.uploads[1].finish();
  await retry;
  assert.deepEqual(app.selected(), []);
});

test("an empty selection is not uploaded", async () => {
  const app = setup();
  await app.submit();
  assert.equal(app.uploads.length, 0);
});

test("per-file and aggregate limits apply to current and previous HTML", async () => {
  for (const [id, legacyFilters] of [["#fileInput", false], ["#documentInput", true]]) {
    const app = setup({ legacyFilters });
    await app.choose(id, [new File([new Uint8Array(1025)], "large.pdf")]);
    await app.submit();
    assert.equal(app.uploads.length, 0);
    await app.choose(id, [new File([new Uint8Array(600)], "a.pdf"), new File([new Uint8Array(600)], "b.pdf")]);
    await app.submit();
    assert.equal(app.uploads.length, 0);
    assert.equal(app.selected().length, 2);
  }
});

test("previous HTML still uploads from its document input during a static update", async () => {
  const app = setup({ legacyFilters: true });
  await app.choose("#documentInput", [new File(["content"], "legacy.txt")]);
  const pending = app.submit();
  await app.uploads[0].finish();
  await pending;
  assert.equal(app.uploads.length, 1);
});

test("unconfirmed upload responses restore the selection, release controls and refresh", async () => {
  const file = new File(["x"], "doc.txt");
  const item = { id: "ok", kind: "file", size: 1, downloadUrl: "/download/ok" };
  for (const [status, body, files] of [
    [200, "<html>login</html>"], [200, "{}"], [502, "{"], [201, "null"], [201, "{}"],
    [201, '{"items":[]}'], [201, JSON.stringify({ items: [{ ...item, id: "" }] })],
    [201, JSON.stringify({ items: [{ ...item, size: 0 }] })],
    [201, JSON.stringify({ items: [item, item] }), [file, file]],
  ]) {
    const app = setup();
    let refreshes = 0;
    app.context.refreshItems = async () => { refreshes++; };
    await app.choose("#fileInput", files || [file]);
    const pending = app.submit();
    const upload = app.uploads[0];
    if (body.startsWith("<")) upload.getResponseHeader = () => "text/html";
    upload.status = status;
    upload.responseText = body;
    await upload.emit("load");
    await pending;
    assert.equal(app.uploads.length, 1);
    assert.equal(refreshes, 1);
    assert.deepEqual(app.selected(), files || [file]);
    assert.match(app.get("#toast").textContent, /核对/);
    assert.equal(app.get("#fileInput").disabled, false);
    assert.equal(app.get("#uploadForm button[type='submit']").disabled, false);
  }
});

test("temporary reservation and actual disk exhaustion have distinct feedback", async () => {
  const app = setup();
  const dialog = app.get("#diskAlertDialog");
  let opened = 0;
  dialog.showModal = () => { opened++; };
  app.context.updateDiskWarning({ diskUsableBytes: 0, diskFreeBytes: 500, diskReservedBytes: 400, diskReserveBytes: 100 });
  assert.equal(opened, 0);
  assert.match(app.get("#diskWarning").textContent, /正在进行的上传/);
  app.context.updateDiskWarning({ diskUsableBytes: 0, diskFreeBytes: 50, diskReserveBytes: 100 });
  assert.equal(opened, 1);
  await app.choose("#fileInput", [new File(["x"], "a.txt")]);
  const pending = app.submit();
  await app.uploads[0].finish(507, { error: "数据库空间不足" });
  await pending;
  assert.equal(opened, 2);
  assert.equal(app.get("#diskAlertMessage").textContent, "数据库空间不足");
  assert.equal(app.selected().length, 1);
});

test("text checks the entire UTF-8 draft against the configured byte limit", async () => {
  const app = setup();
  const field = app.get("#textInput");
  const submit = () => app.get("#textForm").emit("submit");
  const sent = [];
  app.context.api = async (_, options) => {
    const item = JSON.parse(options.body);
    sent.push(item.content);
    return { item };
  };
  app.run("state.config.maxTextBytes = 5");
  field.value = "中AB!";
  await submit();
  assert.equal(field.value, "中AB!");
  assert.match(app.get("#toast").textContent, /超过/);
  assert.deepEqual(sent, []);
  field.value = "中AB";
  await submit();
  assert.deepEqual(sent, ["中AB"]);
  assert.equal(field.value, "");
  app.run("state.config.maxTextBytes = 2097152");
  field.value = "a".repeat(2097165) + "end";
  await submit();
  assert.equal(field.value.length, 2097168);
  assert.ok(field.value.endsWith("end"));
  assert.equal(sent.length, 1);
});

test("slow text send blocks duplicate submissions and preserves the next mobile draft", async () => {
  const app = setup();
  app.context.window.matchMedia = () => ({ matches: true });
  app.context.setMobileView("text");
  const field = app.get("#textInput");
  const submit = () => app.get("#textForm").emit("submit");
  const button = app.get("#textForm button[type='submit']");
  let complete, requests = 0;
  app.context.api = () => new Promise((resolve) => { requests++; complete = resolve; });
  field.value = "first";
  const pending = submit();
  assert.equal(button.disabled, true);
  await submit();
  assert.equal(requests, 1);
  field.value = "draft!";
  await field.emit("input");
  complete({ item: { content: "first" } });
  await pending;
  assert.equal(field.value, "draft!");
  assert.equal(app.get("#textCount").textContent, "6 B");
  assert.equal(app.get(".app-shell").dataset.mobileView, "text");
  assert.equal(button.disabled, false);
  app.context.api = async () => { throw new Error("offline"); };
  await submit();
  assert.equal(button.disabled, false);
  assert.equal(field.value, "draft!");
});

test("copy fallback checks the result, removes temporary nodes and selects on failure", async () => {
  for (const result of [true, false, "throw"]) {
    const { context, get } = setup();
    const source = new Element();
    let removed = false, selected;
    context.navigator = {};
    context.document.body = { append() {} };
    context.document.createElement = () => ({ select() {}, remove() { removed = true; } });
    context.document.execCommand = () => {
      if (result === "throw") throw new Error("unsupported");
      return result;
    };
    context.window.getSelection = () => ({ selectAllChildren(node) { selected = node; } });
    await context.copyText("sample", source);
    assert.equal(removed, true);
    assert.equal(selected, result === true ? undefined : source);
    assert.equal(get("#toast").textContent === "已复制", result === true);
  }
});

test("polling during uploads keeps new data, ignores late responses and renews URLs", async () => {
  const app = setup();
  const requests = [], renders = [];
  const button = new Element();
  button.dataset.filename = "original.txt";
  app.get("#items").querySelectorAll = () => [{ dataset: { id: "a" }, querySelector: () => button }];
  app.context.renderItems = (items) => renders.push(items);
  app.context.api = (path) => new Promise((resolve, reject) => requests.push({ path, resolve, reject }));
  app.context.setUploading(true);
  const earlier = app.refresh({ background: true });
  await app.refresh({ background: true });
  const manual = app.refresh();
  assert.equal(requests.length, 2);
  requests[1].resolve({ version: "current", items: [{ id: "a" }] });
  await manual;
  requests[0].resolve({ version: "old", items: [{ id: "deleted" }] });
  await earlier;
  assert.deepEqual(renders, [[{ id: "a" }]]);
  const check = app.refresh({ background: true });
  assert.equal(requests[2].path, "/api/items?version=current");
  requests[2].resolve({ unchanged: true, version: "current", downloads: [{ id: "a", downloadUrl: "/download/new" }] });
  await check;
  assert.equal(button.dataset.downloadUrl, "/download/new");
  assert.equal(button.dataset.filename, "original.txt");
  assert.equal(renders.length, 1);
  const lateFailure = app.refresh();
  const update = app.refresh();
  requests[4].resolve({ version: "latest", items: [] });
  await update;
  requests[3].reject(new Error("old"));
  await lateFailure;
  assert.match(app.get("#syncState").textContent, /已同步/);
});

test("extension during upload updates immediately and unlocks even if refresh is pending", async () => {
  const app = setup();
  app.context.setUploading(true);
  const button = new Element();
  const card = { querySelector: app.get };
  app.get("#items").querySelector = (selector) => selector.endsWith("button") ? button : card;
  let release, requests = 0;
  app.context.api = async () => { requests++; return { item: { expiresAt: 3456 } }; };
  app.context.refreshItems = () => new Promise(resolve => { release = resolve; });
  const pending = app.context.extendItem("a", 1800, button);
  await app.context.extendItem("a", 1800, button);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 1);
  assert.equal(app.get(".expiry-countdown").dataset.expiresAt, "3456");
  assert.equal(button.disabled, false);
  release();
  await pending;
  app.context.api = async () => { throw new Error("connection lost"); };
  await app.context.extendItem("a", 1800, button);
  assert.equal(button.disabled, false);
});

test("manual refresh does not wait for config and file completion leaves the mobile text view alone", async () => {
  const app = setup();
  app.context.window.matchMedia = () => ({ matches: true });
  app.context.setMobileView("file");
  app.context.loadConfig = () => new Promise(() => {});
  let refreshes = 0;
  app.context.refreshItems = async () => { refreshes++; };
  await app.choose("#fileInput", [new File(["a"], "a.txt")]);
  const pending = app.submit();
  await app.get("#refreshBtn").emit("click");
  assert.equal(refreshes, 1);
  app.context.setMobileView("text");
  await app.uploads[0].finish();
  await pending;
  assert.equal(refreshes, 2);
  assert.equal(app.get(".app-shell").dataset.mobileView, "text");
});
