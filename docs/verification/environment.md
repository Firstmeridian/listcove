# 本机验收环境

2026-12-06 从 `/Users/frank/program/listcove` 开始。起点为 `main@146de0e`，无未提交修改。产品代码此前尚未建立。开发及验收使用 `codex/listcove-desktop`。

| 检查 | 命令 | 实测 |
| --- | --- | --- |
| 操作系统 | `sw_vers`、`uname -m` | macOS 26.1（25B78），arm64 |
| 编译环境 | `xcode-select -p`、`pkgutil --pkg-info=com.apple.pkg.CLTools_Executables` | /Library/Developer/CommandLineTools，26.2.0.0.1.1764812424 |
| 编译器与 SDK | `clang --version`、`xcrun --show-sdk-version` | Apple clang 17.0.0（1700.6.3.2），SDK 26.2 |
| Rust | `rustc -Vv`、`cargo -V` | rustc 1.100.1（20ddd0171），cargo 1.100.1（3acc79c0c），aarch64-apple-darwin，LLVM 23.1.5 |
| 前端 | `node -v`、`npm -v` | Node.js 24.23.0，npm 11.21.3 |
| 构建前空间 | `df -h .` | APFS 数据卷可用 46 GiB |

Cargo 解析期间使用了临时缓存，最终的离线构建与复验使用 `.verify/resolver-cache` 和正式锁文件。已安装版本使用系统 WebKit。原生表单验收程序只编入 examples，它和交付二进制复用相同窗口、Tauri 命令及应用服务。浏览器交互测试使用实际 Rust 工作区和独立测试传输，记录与原生窗口实测分开。


## 本机工作副本

专用打包工作树及一次性升级、恢复工作区均已回收。用于用户授权通知的已安装应用另存于 `artifacts/mac-reminders/Applications/`。正式 DMG、源码提交、构建清单和安装回执位于工作树之外。回收无改动的打包工作树前后，APFS 可用空间从 41,589,816 KiB 升至 41,738,940 KiB，`git worktree list` 只剩开发分支。另已清理首轮 Finder 布局失败后遗留的一份未挂载临时映像。标准构建目录和已校验的 Cargo 缓存供后续设备验收使用。

2026-12-07 将旧版夹具和候选包分配至独立的编译目录后，在 M4 测得旧、新安装程序与数据库版本各自吻合。完成本机复验后，清理了上次中断留下的专用夹具源码及编译目录，APFS 实际可用空间增加 1,629,417,472 字节。回执为 `artifacts/isolated-schema-migration/interrupted-fixture-cleanup.json`。
