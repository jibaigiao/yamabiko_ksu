# Changelog

## v314.75 (2027-01-02)

- 同步上游 [AFK-in-RL/yamabiko v314.75](https://github.com/AFK-in-RL/yamabiko/releases/tag/v314.75)（SHA-256 已校验）。

## v314.72 (2027-01-01)

- 同步上游 [AFK-in-RL/yamabiko v314.72](https://github.com/AFK-in-RL/yamabiko/releases/tag/v314.72)（SHA-256 已校验）。

## v314.67 (2026-12-31)

- 同步上游 [AFK-in-RL/yamabiko v314.67](https://github.com/AFK-in-RL/yamabiko/releases/tag/v314.67)（SHA-256 已校验）。

## v314.03 (2026-12-30)

- 同步上游 [AFK-in-RL/yamabiko v314.03](https://github.com/AFK-in-RL/yamabiko/releases/tag/v314.03)（SHA-256 已校验）。

## v313.91 (2026-12-30)

- 同步上游 [AFK-in-RL/yamabiko v313.91](https://github.com/AFK-in-RL/yamabiko/releases/tag/v313.91)（SHA-256 已校验）。

## v313.71 (2026-12-29)

- 同步上游 [AFK-in-RL/yamabiko v313.71](https://github.com/AFK-in-RL/yamabiko/releases/tag/v313.71)（SHA-256 已校验）。

## v313.70 (2026-12-29)

- 同步上游 [AFK-in-RL/yamabiko v313.70](https://github.com/AFK-in-RL/yamabiko/releases/tag/v313.70)（SHA-256 已校验）。

## v313.43 (2026-12-28)

- 同步上游 [AFK-in-RL/yamabiko v313.43](https://github.com/AFK-in-RL/yamabiko/releases/tag/v313.43)（SHA-256 已校验）。

## v313.05-r2 (2026-12-27)

- 模块构建更新（基于上游 [v313.05](https://github.com/AFK-in-RL/yamabiko/releases/tag/v313.05)）。

## v313.05 (2026-12-27)

- 同步上游 [AFK-in-RL/yamabiko v313.05](https://github.com/AFK-in-RL/yamabiko/releases/tag/v313.05)（SHA-256 已校验）。

## v312.25 (2026-12-25)

- 同步上游 [AFK-in-RL/yamabiko v312.25](https://github.com/AFK-in-RL/yamabiko/releases/tag/v312.25)（SHA-256 已校验）。

## v310.34 (2026-12-24)

- 同步上游 [AFK-in-RL/yamabiko v310.34](https://github.com/AFK-in-RL/yamabiko/releases/tag/v310.34)（SHA-256 已校验）。

## v310.31 (2026-12-23)

- 兼容上游控制面板导出的纯 SOCKS 模式 `tun-mtu` 字段（用于用户态协议栈内层包长控制，同时继续拦截真实非空 `tun-addr`）。
- 保存 Raw TOML 时自动清洗空 `tun-addr = ""` 与占位 `tun = "yamabiko0"`。
- 配置仓库与 GitHub Actions 自动同步上游 Release 并发布模块更新。

## v310.30 (2026-12-23)

- 重写合一版静态 ARM64 Go 辅助程序 `ybhelper`，替换旧版 `controlclient` 与 `socksprobe`。
- 修复开机锁残留、PID 复用误杀、FBE 未解锁自启、运行配置属主丢失与控制面 Unix Socket 隔离。
- 全面修复 WebUI 样式脱节、三态表单字段、深色主题首击与日志无闪烁刷新。
- 新增默认关闭的「允许局域网接入」安全开关，打通设备密钥与二维码分享闭环。
