# LAN Clipboard / 内网中转站

一个轻量的局域网页面，用来在同一内网的不同电脑之间临时传递文本和文件。后端只使用 Python 标准库，前端是普通 HTML/CSS/JavaScript，适合部署在一台内网服务器、办公室电脑或临时中转机上。

LAN Clipboard is a lightweight local-network web tool for moving short text and temporary files between computers on the same LAN. It uses only the Python standard library on the backend and plain HTML/CSS/JavaScript on the frontend.

## 功能 / Features

- 文字和截图可以单独发送，也可以一起粘贴到图文区，预览后发送。
- 文件临时中转：上传、列表、下载、删除。
- 通用“选择文件”入口，不限制格式，支持多选和拖放，兼容内网 HTTP。
- 文本、图片和文件均显示剩余时间，并区分长期保留和等待清理状态。
- 可从原到期时间追加 `30 分钟`、`2 小时`、`8 小时` 或 `24 小时`。
- 移动端使用“最近内容 / 发图文 / 发文件”视图切换，默认优先展示最近内容。
- 默认保留 30 分钟，并保留 `2 小时`、`8 小时`、`24 小时`、`不自动删除` 选项。
- 支持大文件上传，上传上限可配置。
- 设置条数上限时，超出 `MAX_ITEMS` 的上传会整批拒绝并清理临时文件，已有内容不受影响。
- 文件名最多保留 160 个字符、255 个 UTF-8 字节。超长时优先保留扩展名。
- 自动存储策略：内存足够时存在服务进程内存中，内存不足时流式写入硬盘。
- 并发上传会预留内存或硬盘容量，避免多个请求重复使用同一份可用空间。
- 正在写入硬盘的文件会受到清理保护，慢速多文件上传不会被误判为孤儿文件。
- 后台定时删除过期内容和孤儿文件；硬盘可用空间耗尽或上传返回 `507` 时显示顶部告警并弹出提示框。
- 大文件下载支持 HTTP Range 和断点续传。
- 写操作带 CSRF 保护，访问码下载使用短时文件令牌。
- 页面会定时刷新磁盘状态，并在服务重启导致安全令牌变化时自动恢复写操作。
- 可选访问码，适合小范围可信内网使用。
- 无第三方 Python 依赖。

- Paste text and screenshots into the same composer, preview the images and send them together or separately.
- Upload, list, download, and delete temporary files.
- One unrestricted file picker supports multiple files and drag-and-drop over LAN HTTP.
- Text, images and files show a live countdown, with separate states for permanent retention and pending cleanup.
- Add 30 minutes, 2 hours, 8 hours or 24 hours to the current expiry.
- Mobile views cover recent content, text and images, and file uploads. Recent content opens first.
- Default retention is 30 minutes, with options for 2 hours, 8 hours, 24 hours, or no automatic deletion.
- Configurable large-file upload support.
- When a count limit is set, batches exceeding `MAX_ITEMS` are rejected and cleaned up without evicting existing items.
- Filenames are limited to 160 characters and 255 UTF-8 bytes. Shortening preserves the extension when possible.
- Automatic storage strategy: keep files in process memory when enough memory is available, otherwise stream them to disk.
- Concurrent uploads reserve memory or disk capacity so requests cannot claim the same free space.
- Active disk writes are protected from orphan cleanup so slow multi-file uploads are not removed mid-request.
- Background cleanup removes expired items and orphan files; exhausted disk capacity or a `507` upload response triggers both a warning banner and a modal alert.
- HTTP Range support for resumable large-file downloads.
- CSRF protection for writes and short-lived per-file download tokens when an access code is enabled.
- The UI refreshes disk status periodically and automatically recovers write requests after a server restart rotates the CSRF token.
- Optional access code for small trusted LAN deployments.
- No third-party Python package is required.

## 快速启动 / Quick Start

```bash
git clone https://github.com/bd4rex/tool_lan-clipboard.git lan-clipboard
cd lan-clipboard
python3 server.py --host 0.0.0.0 --port 8765
```

同一内网的其他电脑访问：

Open the page from another device on the same LAN:

```text
http://SERVER_LAN_IP:8765
```

## 粘贴图片 / Image Paste

在图文区粘贴剪贴板中的图片，可连续添加、查看或移除。点击发送前，图片仅保存在本页。文字和每张图片分别占一条记录，初始保留时间相同，之后可独立延期或删除。接收端可查看大图、下载图片或复制文字。

Paste one or more clipboard images into the composer. Review or remove them locally before sending. Text and each image become separate entries with the same initial expiry. Each entry can be extended or deleted independently. Recipients can enlarge or download images and copy the text.

保留内网 HTTP。粘贴依赖浏览器在粘贴事件中提供实际图片数据，支持 PNG、JPEG、GIF、WebP、AVIF 和 BMP。若手机键盘或浏览器只提供链接，请用原来的文件入口。超过 12 MiB 的图片点击后才加载预览。

LAN HTTP remains supported. Pasting requires actual image data from the browser paste event. PNG, JPEG, GIF, WebP, AVIF and BMP are supported. Use file selection if the device supplies only a link. Images over 12 MiB load on demand.

## 手机文件选择 / Mobile File Selection

页面保留原来的“选择文件”区域，点击整个区域即可选择文件，不提供额外的类型按钮或下拉框，也不限制文件格式。支持多选和桌面拖放；取消选择保留待上传列表，新选择替换上一批文件。

The original Choose file area opens the picker when clicked, without extra type buttons, dropdowns, or format restrictions. Multiple selection and desktop drag-and-drop are supported. Canceling preserves the pending batch; a new selection replaces it.

选择器使用普通文件输入框，不设置 `accept` 或 `capture`，不依赖 HTTPS 或 `showOpenFilePicker()`。系统弹框仍由浏览器和手机系统决定；在用户反馈的小米 Chrome 环境中，可从“照片和视频”进入后选择“浏览”查看文件。恢复通用入口不代表改变或跳过该系统菜单。

The picker uses an ordinary file input without `accept`, `capture`, HTTPS, or `showOpenFilePicker()` requirements. Native dialogs remain controlled by the browser and operating system. In the reported Xiaomi Chrome environment, file browsing is reached through Photos and videos followed by Browse. Restoring the universal entry does not change or bypass that system menu.

## 常用配置 / Configuration

示例 / Example:

```bash
ACCESS_CODE=your-access-code MAX_UPLOAD_MB=5120 DEFAULT_TTL_HOURS=0.5 python3 server.py --host 0.0.0.0 --port 8765
```

常用环境变量 / Common environment variables:

- `ACCESS_CODE`: 可选访问码；为空则内网直接访问。Optional access code; leave empty for open LAN access.
- `MAX_UPLOAD_MB`: 单次上传大小上限，默认 `50`。Upload size limit per request. Default: `50`.
- `MAX_TEXT_MB`: 单条文本大小上限，默认 `2`。Text size limit per item. Default: `2`.
- `DEFAULT_TTL_HOURS`: 默认保留小时数，默认 `0.5`。Default retention in hours. Default: `0.5`.
- `MAX_ITEMS` 默认最多保留 `200` 条，设为 `0` 时不限制条数。The default limit is `200` items. Set it to `0` for unlimited items.
- `MEMORY_STORE_ENABLED`: 是否启用内存优先存储，默认 `1`。Enable memory-first file storage. Default: `1`.
- `MEMORY_RESERVE_MB`: 至少给系统预留的可用内存，默认 `1024`。Keep at least this much available memory for the system. Default: `1024`.
- `MEMORY_STORE_MAX_MB`: 允许进入内存的单次上传上限，默认 `0`，表示只按可用内存判断。Maximum upload size allowed for memory storage. Default: `0`, meaning no separate cap beyond available memory.
- `MEMORY_SAFETY_MULTIPLIER`: 内存判断安全系数，默认 `1.25`。Safety multiplier for memory decisions. Default: `1.25`.
- `DISK_RESERVE_MB`: 至少给系统预留的可用硬盘空间，默认 `1024`。Keep at least this much free disk space for the system. Default: `1024`.
- `CLEANUP_INTERVAL_SECONDS`: 后台清理间隔，默认 `60` 秒。Background cleanup interval. Default: `60` seconds.
- `ORPHAN_GRACE_SECONDS`: 孤儿文件删除前的保护时间，默认 `300` 秒。Grace period before orphan-file deletion. Default: `300` seconds.
- `DOWNLOAD_TOKEN_TTL_SECONDS`: 文件下载令牌有效期，默认 `300` 秒。Per-file download token lifetime. Default: `300` seconds.
- `CORS_ALLOWED_ORIGINS`: 可选跨站来源白名单，逗号分隔；默认不允许跨站 API。Optional comma-separated cross-origin allowlist; cross-origin API access is disabled by default.
- `HOST`: 监听地址，默认 `0.0.0.0`。Listen address. Default: `0.0.0.0`.
- `PORT`: 监听端口，默认 `8765`。Listen port. Default: `8765`.

## 数据位置 / Data

- SQLite 元数据 / SQLite metadata: `data/clipboard.sqlite`
- 硬盘文件 / Disk-backed uploads: `data/uploads/`
- 内存文件 / Memory-backed uploads: 只保存在当前运行中的服务进程里 / kept only inside the running server process

`data/` 目录已加入 `.gitignore`，不会提交到 GitHub。

The `data/` directory is intentionally ignored by git.

## 测试 / Tests

```bash
python3 -m unittest discover -s tests -v
node --test tests/test_file_picker.cjs
```

前端回归测试需要 Node.js 20 或更新版本，不需要安装 npm 包；生产服务仍只需要 Python。

Frontend regression tests require Node.js 20 or newer and no npm packages; the production service still requires only Python.

## 文档 / Documentation

- [部署文档 / Deployment Guide](./DEPLOYMENT.md)
- [开发过程文档 / Development Notes](./DEVELOPMENT.md)
- [脱敏检查记录 / Sanitization Review](./SANITIZATION.md)
- [时间戳日志 / TIMESTAMP_LOG](./TIMESTAMP_LOG.md)

## 使用边界 / Intended Use

这个项目面向可信内网临时中转。如果要暴露到公网，请放在 HTTPS、认证、反向代理和合理上传限制之后使用。

This project is designed for trusted local networks. If you expose it outside a LAN, put it behind HTTPS, authentication, and a real reverse proxy with request-size limits that match your intended upload size.
