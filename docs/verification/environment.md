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
