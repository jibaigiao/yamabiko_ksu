# yamabiko_ksu

适用于 **KernelSU / APatch / Magisk（ARM64）** 的 [AFK-in-RL/yamabiko](https://github.com/AFK-in-RL/yamabiko) 纯本地 SOCKS5 模块。

## 特性

- **纯数据层、无 TUN**：声明 `skip_mount`，不挂载系统分区、不创建内核网卡、不修改系统路由；默认监听 `127.0.0.1:10809`，控制面默认使用 `0700` 运行目录内的 `unix:yamabiko.sock` 隔离本机普通 App。
- **合一静态辅助程序 `ybhelper`**（源码位于 [`cmd/ybhelper/`](cmd/ybhelper)）：集成控制面 HTTP/Unix 客户端、RFC 1928 SOCKS5 探针（兼容 Android 14+ Conscrypt APEX 证书目录）、TOML 状态机校验与 `composeTOML` 占位字段清洗。
- **BoxProxy 兼容与启动保护**：支持标准 `10999:3003` 与 BoxProxy `0:3005` 身份切换；冷启动自动清理残留锁/PID、校验 `/proc/<pid>/cmdline` 防 PID 复用误杀；FBE 未解锁即可开机自启，连续开机失败达阈值仅禁用模块并保留日志。
- **完整 WebUI**：服务看板、节点切换与测速、实时流量与路径图、原版七区表单 / Raw TOML 编辑、Names 分流判定、独立核心/模块日志、设备密钥与二维码分享（需在安全页手动开启「允许局域网接入」）。
- **自动更新**：通过 GitHub Actions 每 6 小时自动检测上游 `AFK-in-RL/yamabiko` 最新 Release，校验官方 `SHA256SUMS`、交叉编译 `ybhelper`、运行全部单元测试与跨层校验后自动发布 Release 并更新 `update.json`（KernelSU 管理器可直接检测更新）。

## 安装与使用

1. 前往 [Releases](https://github.com/jibaigiao/yamabiko_ksu/releases/latest) 下载 `yamabiko_ksu-*.zip`。
2. 在 KernelSU / APatch / Magisk 管理器中刷入（无需重启，或按提示重启）。
3. 打开模块 WebUI → **设置 → Raw TOML**，将 `REPLACE_ME` 替换为你的 PSK 和服务器地址（或直接导入控制面板导出的纯 SOCKS 配置），保存后启动即可。
4. 持久数据目录：`/data/adb/yamabiko`（覆盖升级或卸载默认保留 `yamabiko.toml`、`yamabiko.toml.bak` 与 `safety.conf`）。

## 自动更新工作流

工作流文件：`.github/workflows/auto-update.yml`（调用 [`scripts/sync_upstream.py`](scripts/sync_upstream.py)）。

- **定时触发**：每 6 小时检查 `AFK-in-RL/yamabiko` 最新正式 Release；无新版本时直接跳过。
- **推送触发**：向 `main` 分支推送模块代码改动时自动构建并递增为 `v<上游>-r<N>` 发布。
- **手动触发**：可在 Actions 页面点击 *Run workflow*，并可勾选 `force` 强制重新打包发布当前上游版本。

## 本地构建与测试

需要 Go 1.24+、Python 3.10+、Node.js（用于 WebUI 单元测试），并在 `bin/yamabiko` 放置对应 ARM64 上游二进制：

```bash
python3 build_and_test.py
```

输出文件默认为上级目录 `yamabiko_ksu-<version>.zip`（可通过环境变量 `YAMABIKO_OUT_ZIP` 指定输出路径）。

## 许可

上游 `yamabiko` 二进制与许可文本均原样取自 [AFK-in-RL/yamabiko](https://github.com/AFK-in-RL/yamabiko) 官方 Release，参见 [`bin/LICENSE.upstream`](bin/LICENSE.upstream)、[`bin/NOTICE.upstream`](bin/NOTICE.upstream) 与 [`bin/THIRD-PARTY-LICENSES.txt`](bin/THIRD-PARTY-LICENSES.txt)。
