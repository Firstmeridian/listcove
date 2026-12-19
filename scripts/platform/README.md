# 安装包验收

使用 Python 3.11 或更高版本，从仓库根目录运行。构建使用锁文件和项目工具链。Windows 生成 NSIS，macOS 将 ad hoc 签名的 ListCove.app 装入 DMG，普通 Linux 生成 DEB。GitHub Actions 的 `Desktop package acceptance` 工作流为三个系统分别保留安装包、构建摘要和安装回执。

```sh
npm ci
cargo build --locked -p listcove-host --example form_driver
python3 scripts/platform/build.py --out artifacts/packages
python3 scripts/platform/install_smoke.py --packages artifacts/packages --driver target/debug/examples/form_driver --receipt artifacts/install.json
```

最后一条可在有桌面会话的 Mac 上执行，安装目标是测试临时目录内的 Applications。DEB 和 NSIS 会在测试机注册应用，请在专用测试环境增加 `--allow-system-install`。Windows 会清理临时安装位置的卸载登记，普通 Linux 测试机会保留已安装的候选包。Windows 的驱动路径带 `.exe` 后缀。普通 Linux 的 CI 在使用 D-Bus 的 Xvfb 显示上运行并安装 dunst、xdotool。Linux 和 Windows 的 CI 传入 `--native-notification`，分别核查通知历史及适配器成功返回后的投递记录。

- **安装和升级**。构建脚本从本机 Git 对象临时检出固定提交 `c2d79009c6a3c2ff9e4cdc51ad568f799503625c`，用该版本的锁文件单独执行 `npm ci`，生成 0.0.9 安装夹具和旧版测试驱动。候选来自当前检出。夹具在临时目录内完成编译和打包，结束后回收。候选使用 `target/listcove-package-candidate`。指定 `CARGO_TARGET_DIR` 时，候选子目录位于该路径下。两者各自生成界面和许可清单。构建回执记录 Cargo 确认的源码根、产物及中间文件目录，以及打包时可执行文件的 SHA-256。两端共用锁定的依赖下载缓存。浅克隆须先取回固定提交。只构建候选可传 `--candidate-only`。
- **数据库迁移**。旧版驱动在隔离目录创建工作区、授予 MCP 凭据。0.0.9 安装程序通过 stdio 创建任务后只读执行 `PRAGMA user_version`，要求为 1。替换安装包后再次核对版本仍为 1。安装的候选程序首次打开原库、用旧凭据读回原任务后必须为 2。全新安装恢复后再核对为 2。每阶段回执包含来源提交、实际数据库版本和文件 SHA-256。CI 工件中的 `packages/fixture` 保留旧安装包、驱动和 `build.json`，`packages/candidate` 保存分发候选。macOS 验签和检查安装后版本，Windows 读取已安装产品版本，Linux 查询 dpkg。
- **产品进程**。调用已安装的桌面可执行文件，按 PID 查原生可见窗口。运行同一可执行文件的 `--mcp`，通过桌面宿主先写入再查回任务，升级后再次核对 ID 和标题。窗口可见性检查只覆盖窗口出现，控件与焦点另见前端验收。
- **安装后的许可**。三平台的每次安装均从实际安装目录读取 MIT 全文和第三方声明，核对 MIT 与仓库原文一致，检查 Rust、npm 组件及授权正文，并记录两份文件的 SHA-256。macOS 从 App 资源读取，Windows 从已安装 `listcove.exe` 同目录的 `licenses` 子目录读取，Linux 由 `dpkg -L` 查出该包拥有的文件路径。
- **备份与恢复**。桌面停止时，测试专用 `form_driver` 通过生产 host/核心命令添加步骤、附加真实文件、执行备份、从候选安装包再安装一次并向全新数据目录恢复。macOS 使用另一空目录，Windows 和 DEB 先卸载再安装。核对字段、历史、步骤及附件所属任务，独立对原文件和恢复读取的字节计算摘要。恢复后启动已安装候选，在新窗口的宿主上以新授予的 MCP 凭据读出旧任务和步骤。原凭据应拒绝，writer 与 TLS 设备证书均应更新。脚本使用可丢弃的隔离数据目录，发布安装包内只包含产品程序。
- **原生通知**。普通 Linux 由 dunst 在测试显示环境接收，核对带本次唯一标题的历史项。Windows 回执分别注明系统 toast 历史观测与投递接口成功记录。macOS 安装版在系统授权后实测窗口打开、应用后台、退出后重开及关闭本机提醒四种场景。[macOS 系统受理结果](../../docs/verification/mac-reminders.md)
- **WSLg**。在已有 WSLg 的发行版安装 Linux 包并准备 xdotool。从正常 WSLg 终端运行下列命令。它通过继承的 DISPLAY 使用 WSLg 的 XWayland，记录版本、可执行文件摘要和可见窗口 ID。

```sh
python3 scripts/platform/wslg_smoke.py --binary /usr/bin/listcove --receipt wslg.json
```

## WebView 版本回执

安装脚本在夹具、升级、全新安装恢复三个阶段分别写入 `install.json` 的 `stages[].webview`。WSLg 工作流在 `wslg.json` 的 `guest.webview` 记录 Linux 端运行时。在发行版中单独执行 `wslg_smoke.py` 时，该字段位于顶层 `webview`。复现时一并比对平台、CPU 架构、应用版本和运行时。WSLg 总回执的 `version` 是候选包版本，`guest.machine` 是 Linux 端架构。

[版本探针](webview_runtime.py)在应用窗口出现后记录引擎 `engine`、版本 `version`、取值来源 `source` 和证据类型 `evidence`。三个平台的版本号含义不同。

| 平台 | 证据类型 | 如何解读 |
| --- | --- | --- |
| macOS | `installed` | [WKWebView 所在系统 WebKit 框架](https://v2.tauri.app/reference/webview-versions/)的 `CFBundleVersion`，只证明已安装的框架构建号。 |
| Windows | `child-process` | 按本次 ListCove PID 匹配直属 `msedgewebview2.exe` 子进程，读取其文件的产品版本。[共用的浏览器进程](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/process-model)可能无法直接匹配。 |
| Ubuntu 和 WSLg | `mapped-package` | 对照进程映射文件与 [dpkg 记录](https://manpages.debian.org/bookworm/dpkg/dpkg-query.1.en.html)，路径、设备号、inode 均匹配后记录 `libwebkit2gtk-4.1-0` 的发行版包版本，含发行版修订号。4.1 仅标识接口系列。 |

缺少工具、无法读取或结果不明确时，`version` 和 `evidence` 均为 `unknown`。探针只补充诊断信息，窗口出现、安装升级和恢复的原有断言保持不变。旧回执没有该字段时按未测处理。可在仓库根运行 `python3 -m unittest scripts.platform.test_webview_runtime`，复核取值来源、歧义和失败路径。Linux 文件标识用例需要支持 Unix 设备号。

## 平台命令核对

实机复验前按[候选核对步骤](../../docs/verification/device-handoff.md#核对本轮候选)检查交付目录或 Actions 解压目录。安装后的摘要取自升级与全新安装回执的 `installed_sha256`。打包及签名可能改变可执行文件，Cargo 构建目录的摘要不适用于这一步。`python3 -m unittest scripts.platform.test_candidate` 覆盖同版本旧副本、提交或阶段不符、安装包及程序摘要不符和两种目录结构。

2026-12-08，Mac 与 Windows 安装版在两台物理设备间完成局域网配对、离线编辑与重启、自动重连和手动同步。双方在手动同步前已核对到同一任务的 Windows 标题和 Mac 备注。[跨机验收](../../docs/verification/physical-lan.md)

WSLg 使用单独的 Windows Server 2025 CI 作业。脚本在该临时 runner 中从微软发行清单取得 Ubuntu 24.04 官方映像，核对 SHA-256 后导入 WSL2。它用普通用户检查内核、WSLg 版本、DISPLAY 和 XWayland 套接字是否确实来自 WSLg，再安装当轮普通 Ubuntu 构建的同一 DEB，记录可见窗口的 PID、标题和尺寸。执行后注销本轮创建的临时发行版。各环境的实测记录见[平台验收](../../docs/verification/platforms.md)。[微软 WSLg 显示诊断](https://github.com/microsoft/wslg/wiki/Diagnosing-%22cannot-open-display%22-type-issues-with-WSLg)

Windows 通知回执同时记录安装快捷方式上的 AppUserModelID、WinRT 权限、通知服务状态、桌面会话、实际投递错误和历史观察。即使通知检查失败，仍会执行候选包全新安装和备份恢复，并分别记录结果。

未打包的 Win32 应用在首次发送前读取 `ToastNotifier.Setting` 可能得到 `0x80070490`。NSIS 以应用身份登记显示名称。用户启用提醒或第一次实际投递时，若遇到这一特定结果，ListCove 发送并清理一个不弹窗、无声音且 15 秒后过期的登记项，再查询系统设置。只有系统返回允许后才发送业务提醒。状态查询单独运行时只读取权限。[Windows Community Toolkit 的 Setting 实现](https://github.com/CommunityToolkit/WindowsCommunityToolkit/blob/main/Microsoft.Toolkit.Uwp.Notifications/Toasts/Compat/ToastNotifierCompat.cs) · [Win32 首次登记处理](https://github.com/CommunityToolkit/WindowsCommunityToolkit/blob/main/Microsoft.Toolkit.Uwp.Notifications/Toasts/Compat/ToastNotificationManagerCompat.cs)

- **Windows**。验收让 MCP 客户端以显式标准输入、输出管道启动安装目录的 `listcove.exe --mcp`。GUI 子系统支持父进程传入的标准句柄。脚本按 UTF-8 收发协议，升级标记含中文，可检出依赖 Windows 本地代码页造成的解码错误。NSIS 的 `/D=` 放在参数末尾，升级沿用同一安装目录。Tauri CLI 2.13.0 的内置 NSIS 模板把 bundle identifier 写入开始菜单快捷方式，当前通知适配器和历史探针都使用 `org.listcove.desktop`。实际安装回执仍需同时给出产品版本、可见窗口与 MCP 结果。[Windows 标准句柄](https://learn.microsoft.com/en-us/windows/console/getstdhandle) · [NSIS 安装参数](https://nsis.sourceforge.io/Docs/Chapter3.html)
- **Ubuntu 24.04**。在测试显示上用 `xvfb-run -a dbus-run-session -- python …` 启动验收。先创建显示，再创建私有会话总线，以便应用和总线激活的 dunst 继承同一组 `DISPLAY`、`XAUTHORITY`。安装脚本从 DEB 读取包名，由 dpkg 核对已安装版本和 `/usr/bin/listcove`。Ubuntu 24.04 的 dunst 1.9.2 支持脚本使用的 `close-all` 与 `history`。[Tauri Linux 依赖](https://v2.tauri.app/start/prerequisites/#linux) · [dbus-run-session](https://manpages.ubuntu.com/manpages/noble/man1/dbus-run-session.1.html) · [dunstctl 1.9.2](https://github.com/dunst-project/dunst/blob/v1.9.2/dunstctl)
- **本机可复验部分**。2026-12-06 在 macOS 26.1 使用 Python 3.14.2 编译检查三个脚本。在 `LC_ALL=C`、`PYTHONUTF8=0` 的 US-ASCII 环境中，安装脚本通过实际 Rust `form_driver` 保存并读回了中文标题。摘要函数对字节 `abc` 得到标准 SHA-256 `ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad`。CI 选用的 Python 3.12 支持 `hashlib.file_digest`。Windows 与 Ubuntu 的端到端结果以各自的 `install.json` 为准。[Python 文件摘要](https://docs.python.org/3.12/library/hashlib.html#file-hashing)
