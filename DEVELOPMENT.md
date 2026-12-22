# 开发过程文档 / Development Notes

## 项目结构 / Project Shape

```text
server.py             Python 标准库 HTTP 服务和 API / Python standard-library HTTP server and API
static/index.html     页面结构 / UI shell
static/app.js         前端交互 / frontend behavior
static/styles.css     页面样式 / UI styling
tests/test_server.py  后端回归测试 / backend regression tests
tests/test_file_picker_markup.py  文件选择器 HTML 契约 / file picker HTML contracts
tests/test_file_picker.cjs  文件选择和上传状态回归 / file selection and upload state regressions
DEPLOYMENT.md         部署文档 / deployment guide
DEVELOPMENT.md        开发过程文档 / development notes
SANITIZATION.md       脱敏检查记录 / sanitization review
TIMESTAMP_LOG.md      时间戳日志 / timestamp log
data/                 运行数据，已忽略 / runtime data, ignored by git
```

## 设计目标 / Design Goals

这个工具最初目标是解决同一内网不同电脑之间的临时文本和文件中转问题。

This tool was built to move temporary text and files between computers on the same LAN.

- 部署简单，尽量不引入依赖。Simple deployment with minimal dependencies.
- 在可信内网内快速可用。Fast to use in a trusted LAN.
- 支持大文件，但不把大文件默认读进内存。Support large files without loading disk-backed uploads fully into memory.
- 页面直接进入使用界面，不做营销页。Open directly into the usable app rather than a landing page.
- 运行数据和代码分离，方便发布到 GitHub。Keep runtime data separate from code for safe publishing.

## 后端接口 / API

服务提供 / The server exposes:

- `GET /`: 页面 / UI.
- `GET /api/config`: 前端配置、大小限制、默认保留时间、内存和硬盘容量状态 / frontend limits, defaults, memory state, and disk-capacity state.
- `GET /api/items`: 当前内容列表和服务器时间，用于统一倒计时基准 / current item list and server time for a shared countdown clock.
- `POST /api/text`: 新增文本 / create a text snippet.
- `POST /api/upload` 上传文件，可在同一批次附带文本。Upload files with optional text in the same batch.
- `POST /api/items/<id>/extend` 延长文本、图片或文件的保存时间。Extend text, image or file retention by an allowed increment.
- `GET /download/<id>`: 下载文件 / download a file.
- `DELETE /api/items/<id>`: 删除单条内容 / delete one item.
- `POST /api/clear`: 清空全部内容 / clear all items.
- `GET /health`: 健康检查 / health check.

首次请求 `GET /api/items` 取得完整列表和 `version`。后续请求使用 `GET /api/items?version=...`。版本基于写入顺序、条目 ID、类型和到期时间。版本相同时返回 `unchanged: true`、`serverTime`、`version` 和 `downloads`，其中包含文件 ID 和更新的下载地址。新增、删除、延期和过期会触发完整列表。

The first list response includes a version based on insertion order, item IDs, kinds and expiry times. Requests with a matching `?version=...` receive `unchanged: true`, `serverTime`, `version` and refreshed file URLs in `downloads`. Additions, deletions, extensions and expiry trigger a full list. Clients without a version still receive all items.

所有写接口要求 `X-CSRF-Token`，令牌由同源页面通过 `/api/config` 获取。默认不开放跨站 API。

All write endpoints require `X-CSRF-Token`, obtained by the same-origin UI from `/api/config`. Cross-origin API access is disabled by default.

## 存储模型 / Storage Model

SQLite 保存文本和文件元数据。文件内容有两种后端。

SQLite stores text and file metadata. File content has two storage backends.

- `memory`: 文件保存在当前服务进程内存里，重启后失效。Files live in the running process and disappear on restart.
- `disk`: 文件流式写入 `data/uploads/`。Files are streamed to `data/uploads/`.

服务启动时会清理数据库里旧的 `memory` 文件记录，避免出现“列表里有但下载不到”的假记录。

On startup, stale `memory` file records are removed from SQLite so the list does not show files that no longer exist.

后台清理线程按 `CLEANUP_INTERVAL_SECONDS` 周期删除过期记录和文件，并回收超过保护时间的孤儿文件。当前请求正在写入的硬盘路径由进程内集合保护，不参与孤儿文件清理；请求结束后立即解除保护，异常退出遗留文件仍会在保护时间后被回收。

A background cleanup thread removes expired records and files on the `CLEANUP_INTERVAL_SECONDS` schedule and reclaims orphan files after their grace period. Disk paths being written by active requests are kept in an in-process protection set and excluded from orphan cleanup. Protection is released when the request ends, while crash leftovers are still reclaimed after the grace period.

过期清理、超额淘汰、孤儿检查和手动删除在读取相关元数据前执行 `BEGIN IMMEDIATE`，与延期和上传记录提交串行化，避免按延期提交前的旧到期时间误删文件。数据库连接在上下文退出时提交或回滚并关闭，HTTP 成功或错误响应均在事务结束后发送，慢客户端不会在接收响应期间占用数据库写锁。

Expiry cleanup, retention trimming, orphan scans, and manual deletion acquire `BEGIN IMMEDIATE` before reading metadata. This serializes them with extensions and upload commits so cleanup cannot delete files based on pre-extension expiry snapshots. Database contexts commit or roll back and close their connections before sending either successful or error HTTP responses, keeping slow response readers outside write transactions.

启动先独占数据目录并绑定端口，再初始化存储。列表和淘汰按 `rowid DESC` 使用写入顺序。取得写锁后确定创建时间，超过 `MAX_ITEMS` 的批次整批拒绝，合法批次提交前逐项检查。淘汰、过期、删除和清空仅在事务提交后回收旧内容。回滚时只清理未提交的新文件。

Startup locks the data directory and binds the port before initializing storage. Listing and trimming follow insertion order using `rowid DESC`. Writers assign timestamps after acquiring the write lock. Batches over `MAX_ITEMS` are rejected and accepted batches are checked before commit. Trimming, expiry, deletion and clearing reclaim old payloads only after commit. Rollback discards only uncommitted uploads.

## 内存/硬盘自动策略 / Memory-or-Disk Strategy

上传时按以下条件判断是否进入内存：

Uploads use memory when all of these are true:

- `MEMORY_STORE_ENABLED` 已启用。`MEMORY_STORE_ENABLED` is enabled.
- 同批文件的净字节总和受 `MAX_UPLOAD_MB` 限制。The combined file payload is limited by `MAX_UPLOAD_MB`.
- `MEMORY_STORE_MAX_MB` 未设置，或请求大小没有超过该值。`MEMORY_STORE_MAX_MB` is unset or large enough.
- 系统可用内存已反映已分配的文件，仍须保留 `MEMORY_RESERVE_MB`。The OS memory sample already reflects resident files. The server preserves `MEMORY_RESERVE_MB`.
- 剩余可用内存大于请求大小乘以 `MEMORY_SAFETY_MULTIPLIER`。Remaining available memory is larger than request size times `MEMORY_SAFETY_MULTIPLIER`.
- 当前没有其他上传预留掉同一份容量。No in-flight upload has already reserved the same capacity.

不满足时自动走硬盘流式写入。

Otherwise, uploads are streamed to disk.

## 硬盘容量保护 / Disk Capacity Protection

硬盘落盘前会检查 `data/` 所在文件系统：

Before disk-backed writes, the server checks the filesystem that contains `data/`:

- `diskFreeBytes`: 文件系统实际剩余空间。Actual free filesystem space.
- `diskReserveBytes`: 按 `DISK_RESERVE_MB` 保留给系统的空间。Space reserved for the system through `DISK_RESERVE_MB`.
- `diskUsableBytes` = `max(0, diskFreeBytes - diskReserveBytes - diskReservedBytes)`.
- `diskReservedBytes` 随文件分块写入递减，请求结束后释放剩余预留。Disk reservations decrease with each block written. The remainder is released when the request finishes.
- `diskWarning`: 当 `diskUsableBytes` 低于 `MAX_UPLOAD_MB` 时为 `true`，前端显示提示。`true` when `diskUsableBytes` is below `MAX_UPLOAD_MB`, which makes the UI show a warning.

无法分配存储空间、文件写入遇到满盘或 SQLite 返回空间不足时，服务端返回 `507`，页面立即弹框。轮询时若剩余空间仅被其他上传预留，页面显示临时占用提示。实际空间达到系统预留下限时弹框，关闭后直到空间恢复才重新提醒。

Storage allocation failures, full-disk writes and SQLite capacity errors return `507` and trigger the alert. Polls show a temporary warning for capacity held by other uploads. Reaching the system reserve triggers a modal, with repeat polling alerts suppressed after dismissal until capacity recovers.

## 大文件上传 / Large Uploads

图文混发沿用 `POST /api/upload`。每张图片使用一个 `file` 部分，正文使用可选的 `text` 字段。服务端将表单中的 CRLF 恢复为 LF，再按 UTF-8 校验 `MAX_TEXT_MB`。正文和文件共享 `expiresInSeconds`，文件总大小仍受 `MAX_UPLOAD_MB` 限制。非空正文也占一条 `MAX_ITEMS` 配额。全部记录一起提交，`items` 按上传顺序返回文件，最后附带文本记录。纯文本仍使用 `POST /api/text`。

Mixed submissions send each image as a `file` part and optional plain text as `text`. Form CRLF is normalized to LF before applying the UTF-8 text limit. The batch shares `expiresInSeconds`. The combined file payload stays within `MAX_UPLOAD_MB`, and a nonblank text entry counts toward `MAX_ITEMS`. All entries commit together. The response lists files in submission order followed by the optional text entry. Text-only submissions still use `POST /api/text`.

`POST /api/upload` 使用自定义 multipart 读取流程：

`POST /api/upload` uses a custom multipart reader:

- 请求体按有界分块读取，不越过 `Content-Length`，跨块保留分隔符前的两个字节。The reader bounds each read by `Content-Length` and retains the two bytes before a possible delimiter across chunks.
- 仅在真实行首匹配完整 multipart 分隔行，文件中的边界前缀或分块起点不会被误判；文本字段、内存文件和硬盘文件共用解析逻辑。Only complete multipart delimiter lines at actual line boundaries are recognized, not boundary prefixes or artificial chunk starts inside files. Fields and both storage backends share the same parser.
- 硬盘路径边收边写，不把完整文件放入内存。Disk-backed uploads are written while being received.
- 内存路径只在存储策略允许时使用。Memory-backed uploads are used only when the storage strategy allows it.
- 文件大小超过限制会中止并清理已写入的临时文件。Oversized uploads are rejected and partial files are cleaned up.
- 硬盘路径在开始写入前加入异常清理列表，上传中断或 `ENOSPC` 会清理当前残片及同批已写完的文件，并释放容量预留。Disk paths are registered for failure cleanup before writing; interrupted uploads and `ENOSPC` remove the current partial file and earlier files in the batch, then release capacity reservations.
- 多文件请求中的已写入路径在整批元数据提交前保持“上传中”保护，避免后续大文件耗时较长时被后台清理。Written paths in a multi-file request remain protected until the batch metadata is committed, preventing cleanup while a later large file is still being received.

## 前端行为 / Frontend Behavior

- 文本按完整 UTF-8 字节数校验。发送期间可继续编辑，响应只清空原草稿。复制失败时保留手动复制选区。Text limits apply to the complete UTF-8 payload. Edits made during sending survive the response. A failed copy leaves the source selected for manual copying.
- 上传成功须收到完整的 `201` 文件列表。响应异常时保留选择并刷新列表供核对。上传、文本提交和列表同步分别管理，过时的列表响应会被忽略。Uploads require a complete `201` file list. An unexpected response preserves the selection and refreshes the list for verification. Uploads, text submission and polling run independently. Stale list responses are ignored.

- 文件区恢复为单一原生标签区域，点击“选择文件”或区域空白处均可激活 `input[type=file]`。不设置 `accept` 或 `capture`，不提供类型筛选，不依赖安全上下文 API。The file area is restored to one native label: clicking its text or empty space activates the file input. It has no `accept`, `capture`, or type filter and needs no secure-context API.
- 脚本对旧版可选控件保留空值检查和事件绑定，以兼容静态更新时尚未刷新的旧 HTML；当前页面不再渲染这些控件。The script retains null checks and event bindings for optional older controls during static updates; the current page no longer renders them.
- 待上传文件由 `state.selectedFiles` 保存，不需要给另一输入框赋值 `FileList`。选择后清空原生输入值以支持同文件重选，取消选择不清空待上传列表。`state.selectedFiles` owns the pending batch without assigning a `FileList` to another input. Native input values reset after selection to permit same-file reselection; cancellation preserves the batch.
- 上传期间锁定文件选择和保留时间，忽略拖放和重复提交；失败后保留文件并恢复名称显示，允许重试。Uploads lock file selection and retention, ignoring drops and duplicate submissions. Failures retain files and restore their names for retry.
- 文本和文件表单各自有保留时间选择。Text and file forms each have a retention selector.
- 默认选中 `30 分钟`。Default selection is `30 分钟`.
- 上传使用 `XMLHttpRequest`，用于显示进度。Uploads use `XMLHttpRequest` for progress reporting.
- 下载使用原生 `<a download>` 触发，避免大文件先被 `fetch` 读进浏览器内存。Downloads use native `<a download>` behavior to avoid preloading large files into browser memory.
- 下载支持单区间 HTTP Range，返回 `206 Partial Content`，可用于断点续传。Downloads support single HTTP byte ranges with `206 Partial Content` for resume support.
- 启用访问码时，列表返回短时文件令牌；访问码不会进入下载 URL。When an access code is enabled, item listings return short-lived file tokens and the access code is not placed in download URLs.
- 页面会根据 `/api/config.defaultTtlSeconds` 选中真实默认保留时间；自定义值会动态加入下拉框。The UI selects the real default retention from `/api/config.defaultTtlSeconds`, adding a custom option when needed.
- 文件卡片会显示存储后端：`内存` 或 `硬盘`。File cards show `内存` or `硬盘` for the storage backend.
- 文本、图片和文件共用倒计时和延期控件。按 `/api/items.serverTime` 校时，每秒更新剩余时间。Text, image and file entries share countdowns and extension controls. The list uses server time and updates once per second.
- 延期从原到期时间累加，最晚到当前时间后 365 天。长期保留内容没有延期操作。Extensions add to the current expiry, capped at 365 days from now. Permanent entries omit these controls.
- 最近内容仅在数据实际变化时重建；普通的 3 秒同步会保留延长时长的选择和控件焦点，同时更新短时下载地址。Recent content is rebuilt only when item data changes; ordinary three-second syncs preserve extension selections and focus while refreshing short-lived download targets.
- `/api/config` 每 10 秒后台刷新磁盘状态，但不会重置文本或文件表单中用户当前选择的保留时间。`/api/config` refreshes disk status every ten seconds without resetting the user's current text or file retention selections.
- 写请求遇到服务重启产生的旧 CSRF 令牌时，会刷新配置并自动重试一次；上传请求使用相同的一次性恢复逻辑。When a write request encounters a stale CSRF token after a server restart, the UI refreshes configuration and retries once; uploads use the same one-time recovery behavior.
- 窄屏使用“最近内容 / 发文本 / 发文件”分段切换，发送成功后自动回到最近内容。Narrow screens use a segmented switch for recent content, text, and files, returning to recent content after a successful send.
- 键盘焦点始终可见，移动端操作控件的最小触控高度为 `44px`。Keyboard focus remains visible, and mobile controls use a minimum `44px` touch height.

## 本地检查 / Local Checks

提交前运行 / Run before committing:

```bash
python3 -m py_compile server.py
node --check static/app.js
python3 -m unittest discover -s tests -v
node --test tests/test_file_picker.cjs
```

前端测试在 Node.js 20+ 中执行真实 `app.js`，用最小 DOM/XHR 替身验证选择、取消、拖放、大小限制、上传锁定、字节/名称/TTL/CSRF 保留和失败重试。HTML 契约测试确保通用入口永远不限格式。浏览器验收另外检查真实文件上传、键盘焦点和桌面/窄屏布局。以上测试不能模拟小米的系统 Intent 选择菜单，真机弹框验收应单独记录。

Frontend tests execute the actual `app.js` under Node.js 20+ with minimal DOM/XHR doubles, covering selection, cancel, drops, size limits, upload locking, bytes/names/TTL/CSRF, and retry. HTML contracts keep the general picker unrestricted. Browser acceptance separately checks real uploads, keyboard focus, and desktop/narrow layouts. These checks do not emulate Xiaomi's native Intent menu; record real-device picker acceptance separately.

回归测试使用临时数据库、临时文件和仅监听回环地址的 HTTP 服务，不操作运行数据。覆盖跨分块字节及 SHA-256 一致性、内存和硬盘延期与清理并发、慢响应期间另一个客户端的写入、模拟满盘和中断清理、同秒淘汰顺序及批量数量上限。满盘通过注入 `ENOSPC` 模拟，不会填满真实硬盘。

Regression tests use temporary databases, temporary files, and loopback-only HTTP servers without touching runtime data. They cover byte and SHA-256 integrity across chunk boundaries, cleanup racing with extensions in both storage backends, concurrent writes during slow responses, injected disk-full and interrupted-upload cleanup, same-second eviction order, and batch limits. Disk-full tests inject `ENOSPC` rather than filling a real disk.

可选冒烟测试 / Optional smoke test:

```bash
python3 server.py --host 127.0.0.1 --port 8765
curl -fsS http://127.0.0.1:8765/health
```

## 提交前规则 / Sensitive Data Rules

不要提交 / Do not commit:

- `.env`
- `data/`
- 上传文件 / uploaded files
- 日志 / logs
- 本地或内网 IP / local or private deployment IPs
- 用户名、密码、令牌 / usernames, passwords, tokens
- 带真实主机和凭据的 SSH/SCP/expect 命令 / SSH/SCP/expect commands with real hosts or credentials
- 个人电脑绝对路径 / personal-machine absolute paths

文档里用 `SERVER_LAN_IP`、`USERNAME`、`/path/to/lan-clipboard` 这类占位符。

Use placeholders such as `SERVER_LAN_IP`, `USERNAME`, and `/path/to/lan-clipboard` in docs.

## 发布流程 / Release Workflow

1. 运行本地检查。Run local checks.
2. 按 `SANITIZATION.md` 复扫脱敏。Run the sanitization scan from `SANITIZATION.md`.
3. 更新 `TIMESTAMP_LOG.md`。Update `TIMESTAMP_LOG.md`.
4. 只暂存本项目文件。Stage only intended project files.
5. 提交并推送到 GitHub。Commit and push to GitHub.
