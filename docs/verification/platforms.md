# ListCove 0.1.0 平台验收

PR #1 修订的构建和回执由各次推送的四项 CI 作业保留。安装包按同次构建的提交 SHA 取用。下表记录首轮发放的安装包；修订版另存于本机 `artifacts/release/0.1.0-<短提交>-<运行号>/`。[修订验收](https://github.com/Firstmeridian/listcove/pull/1/checks) · [数据修复](../bugs.md#bug-0009)

交付候选来自干净提交 `6d3e219767c67cf524907665da01825c0e62605b`。同一轮 CI 为三个平台生成安装包。下载时核对 GitHub 归档 SHA-256，再核对安装包、构建清单及安装回执中的摘要。本机交付目录为 `artifacts/release/0.1.0/`，原始机器回执在 `artifacts/ci/47813753996/`。[Actions 构建与原始产物](https://github.com/Firstmeridian/listcove/actions/runs/47813753996)

| 目标与安装包 | 安装版的实际结果 |
| --- | --- |
| Windows x64 · `ListCove_0.1.0_x64-setup.exe` | Windows Server 2022 构建 20348 的交互桌面。NSIS 安装、升级、卸载再安装及全新恢复均通过。系统记录 `Win32 windows ['0x40214']`。首次提醒前许可为 `not-registered`，投递后为 `authorized`，WinRT 报告 Enabled，系统 toast 历史有该次唯一标题，投递一次。[Windows 作业](https://github.com/Firstmeridian/listcove/actions/runs/47813753996/job/146610530539) |
| macOS arm64 · `ListCove_0.1.0_aarch64.dmg` | 在 macOS-15.8.2-arm64-arm-64bit 的 WindowServer 中通过只读挂载、复制安装、升级与全新安装恢复。同一 DMG 另在 Apple M4、macOS 26.1 本机完成整套安装与恢复，观察到 `WindowServer pid 55447 window 1150 x 780`。DMG 映像本体未签名，内部应用使用 ad hoc 签名、无 Team ID，未经 Apple 公证。本机系统已允许通知。窗口可见及后台分别受理一次，退出期间两项均为零，重开后同轮补发，关闭本机提醒后保持零次。[M4 安装](macos-install.md) · [通知现场回执](mac-reminders.md) · [macOS 作业](https://github.com/Firstmeridian/listcove/actions/runs/47813753996/job/146610530838) |
| 普通 Linux amd64 · `ListCove_0.1.0_amd64.deb` | Ubuntu 24.04、glibc 2.39，使用 X11/Xvfb 和 D-Bus。dpkg 核实两个版本，安装、升级、卸载再安装及恢复全部通过。候选生成 `X11 windows ['2097155']`，dunst 通知历史出现本轮唯一任务标题，投递一次。[Ubuntu 作业](https://github.com/Firstmeridian/listcove/actions/runs/47813753996/job/146610530467) |

2026-12-08，安装版在 Apple M4 Mac 与独立 Windows 设备之间完成局域网配对和离线重启。重连后两边自动显示 Windows 编辑的标题和 Mac 编辑的备注，手动同步前后各保留同一项任务。此次 Windows 界面值来自设备使用者回读，Mac 另核对了落盘投影、heads 及对端确认摘要。[双机实测与脱敏回执](physical-lan.md)

<a name="webview-runtime"></a>
## WebView 运行时与排查

ListCove 使用各平台的 [WebView 运行时](https://v2.tauri.app/reference/webview-versions/)。即使安装包版本相同，操作系统、发行版和更新状态也可能使实际渲染引擎不同。两台设备有表现差异时，先对照运行时版本，再用相同任务和操作复测布局、JavaScript API、日期时间、输入法、焦点、滚动或动画。窗口空白也要检查运行时是否损坏或过旧。

| 平台 | 运行时 | 缺失或过旧可能造成的影响 | 安装与排查 |
| --- | --- | --- | --- |
| macOS | WKWebView（WebKit） | 系统通常自带，旧版 WebKit 可能出现显示或交互异常 | 通过系统更新维护，无需单独安装。[打包配置](../../src-tauri/tauri.conf.json)中的最低系统版本 11.0 不代表已在每个系统版本验收。 |
| Windows | Microsoft Edge WebView2 | 无法补装时可能安装失败，运行时损坏可能导致应用无法启动 | 当前 NSIS 包沿用 [Tauri 默认引导方式](https://v2.tauri.app/distribute/windows-installer/#downloaded-bootstrapper)，缺失时尝试联网补装。离线设备应提前准备匹配架构的 [Evergreen 独立安装程序](https://developer.microsoft.com/en-us/microsoft-edge/webview2/)，先安装运行时。 |
| 普通 Linux（DEB） | WebKitGTK 4.1 | [软件包依赖](https://v2.tauri.app/distribute/debian/)无法满足，或启动时找不到动态库 | 在安装包目录执行 `sudo apt install ./ListCove_0.1.0_amd64.deb` 以解析依赖。离线安装需提前备齐匹配发行版和架构的依赖包，包括 `libwebkit2gtk-4.1-0`。 |
| WSLg | Linux 发行版内的 WebKitGTK 4.1 | Linux 应用可能无法安装或打开窗口 | 在 WSL 的 Linux 发行版内按上行安装，并核对 [WSLg 图形环境](https://learn.microsoft.com/en-us/windows/wsl/tutorials/gui-apps)。Windows 的 WebView2 无法替代该库。 |

上表用于排查兼容性风险。本轮没有卸载或破坏运行时来模拟故障。对时间差异还需核对具体日期、时区和时区规则版本，仅凭 WebView 版本无法确定换算原因。见 [BUG-0029](../bugs.md#bug-0029) 和 [BUG-0044](../bugs.md#bug-0044)。

后续验收在操作系统、CPU 架构和安装包版本之外，按阶段记录 [WebView 版本和证据来源](../../scripts/platform/README.md#webview-版本回执)。Windows 取应用的 WebView2 子进程文件版本，Linux 和 WSLg 取进程映射库对应的发行包版本，macOS 记录系统 WebKit 框架构建号。无法确认时记为 `unknown`，旧回执没有记录的项目保留为未测。

## 升级和全新恢复

0.0.9 夹具由固定的旧源 `d341568` 生成。先由该安装版通过 stdio 创建中文标题的任务。三个操作系统均在旧版写入后及新版启动前读得 SQLite `user_version=1`，0.1.0 安装版首次打开原工作区后读得 2。原凭据仍能读回同一任务 ID 和标题。三个安装包均核对了实际安装目录内的 MIT 正文与第三方声明。

另从候选包作全新安装。测试驱动在桌面关闭时调用生产宿主命令，备份任务、步骤、活动历史与真实附件，移除输入文件后恢复至空工作区。三端均得到新的设备／writer 身份，原凭据被拒，重新授权后由安装版 MCP 读回原任务和步骤。恢复后可读三条历史，步骤与附件的归属及原 ID 都保留。271 字节附件恢复前后的 SHA-256 均为 `4b8d5d6678a4b0a68c534cc7c5985aa6ca39b540694d18cf13f52e45b2366316`。设置页从选择备份到恢复、再由详情将附件另存并比对的操作单列于[界面回执](ui.md)。

## WSLg

同轮 Ubuntu 的 DEB 安装到 Windows Server 2025 上独立导入的 Ubuntu WSL2。官方映像下载并核对摘要后，以普通用户在 `:0` 使用 WSLg 导出的 XWayland 套接字启动 `/usr/bin/listcove`。内核 `6.18.58.1-microsoft-standard-WSL2`，`WSLg: 1.0.79`，ListCove PID 1527，可见窗口 1150 × 780。Windows 会话也记录到同名 1226 × 877 窗口。DEB 摘要与下表一致，包内 `/usr/bin/listcove` 实算 SHA-256 为 `7426cb377d8fb49b0eb61d4ecff322adf9c5c0b159649fa07572dde428a827a2`，与 WSLg 和普通 Ubuntu 的两次安装读数一致。临时发行版已注销。机器回执为 `artifacts/ci/47813753996/wslg/wslg.json`。[WSLg 作业](https://github.com/Firstmeridian/listcove/actions/runs/47813753996/job/146610530269)

复验窗口可执行 `python3 scripts/platform/wslg_smoke.py --binary /usr/bin/listcove --receipt wslg.json`。日常启动时，在 WSLg 终端执行 `/usr/bin/listcove`，在 Mac 上将应用拖入“应用程序”后执行 `open /Applications/ListCove.app`。

## 安装包摘要

| 文件 | SHA-256 |
| --- | --- |
| ListCove_0.1.0_aarch64.dmg | `74e42394f71bdea5dd34bf28eb30a87ce95bfa14d45f66c71e0eff37ae087eab` |
| ListCove_0.1.0_amd64.deb | `42a82b082eeb65cc49bbf78624eec48dcfb3a531c213347753b316abfa760500` |
| ListCove_0.1.0_x64-setup.exe | `cd2674a1afad15ef71c17fe197fe6ebba89ad98ffc1777093f7822103d715ea3` |

在安装包目录执行 `shasum -a 256 -c SHA256SUMS`（macOS）或 `sha256sum -c SHA256SUMS`（Linux）。Windows 可用 `Get-FileHash -Algorithm SHA256 .\ListCove_0.1.0_x64-setup.exe` 对照上表。
