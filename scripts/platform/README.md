# 安装包验收

使用 Python 3.11 或更高版本，从仓库根目录运行。构建使用锁文件和项目工具链。Windows 生成 NSIS，macOS 生成 ad hoc 签名的 DMG，普通 Linux 生成 DEB。GitHub Actions 的 `Desktop package acceptance` 工作流为三个系统分别保留安装包、构建摘要和安装回执。

```sh
npm ci
cargo build --locked -p listcove-host --example form_driver
python3 scripts/platform/build.py --out artifacts/packages
python3 scripts/platform/install_smoke.py --packages artifacts/packages --driver target/debug/examples/form_driver --receipt artifacts/install.json
```

最后一条可在有桌面会话的 Mac 上执行，安装目标是测试临时目录内的 Applications。DEB 和 NSIS 会在测试机注册应用，请在专用测试环境增加 `--allow-system-install`。Windows 会清理临时安装位置的卸载登记，普通 Linux 测试机会保留已安装的候选包。Windows 的驱动路径带 `.exe` 后缀。普通 Linux 的 CI 在使用 D-Bus 的 Xvfb 显示上运行并安装 dunst、xdotool。Linux 和 Windows 的 CI 传入 `--native-notification`，分别核查通知历史及适配器成功返回后的投递记录。

- **安装和升级**。构建脚本使用同一源码、同一存储格式生成 0.0.9 安装夹具和当前候选包，验证包替换及既有数据保留。macOS 验签和检查安装后版本，Windows 读取已安装产品版本，Linux 查询 dpkg。回执包含安装包与可执行文件的 SHA-256。
- **产品进程**。调用已安装的桌面可执行文件，按 PID 查原生可见窗口。运行同一可执行文件的 `--mcp`，通过桌面宿主先写入再查回任务，升级后再次核对 ID 和标题。窗口可见性检查只覆盖窗口出现，控件与焦点另见前端验收。
- **备份与恢复**。桌面停止时，测试专用 `form_driver` 通过生产 host/核心命令添加步骤、附加真实文件、执行备份、从候选安装包再安装一次并向全新数据目录恢复。macOS 使用另一空目录，Windows 和 DEB 先卸载再安装。核对字段、历史、步骤及附件所属任务，独立对原文件和恢复读取的字节计算摘要。恢复后启动已安装候选，在新窗口的宿主上以新授予的 MCP 凭据读出旧任务和步骤。原凭据应拒绝，writer 与 TLS 设备证书均应更新。脚本使用可丢弃的隔离数据目录，发布安装包内只包含产品程序。
- **原生通知**。普通 Linux 由 dunst 在测试显示环境接收，核对带本次唯一标题的历史项。Windows 回执分别注明系统 toast 历史观测与投递接口成功记录。macOS 的通知权限由系统管理，在实际安装上授权后检查运行、最小化和关闭提醒的结果。
- **WSLg**。在已有 WSLg 的发行版安装 Linux 包并准备 xdotool。从正常 WSLg 终端运行下列命令。它通过继承的 DISPLAY 使用 WSLg 的 XWayland，记录版本、可执行文件摘要和可见窗口 ID。

```sh
python3 scripts/platform/wslg_smoke.py --binary /usr/bin/listcove --receipt wslg.json
```

## 平台命令核对

`Inventory existing WSLg and test available display` 是独立的 Windows runner 检查。它枚举已有发行版并记录内核、`/mnt/wslg/versions.txt`、继承的 `DISPLAY` 与 WSLg 的实际 X11 套接字。找到可安装 DEB 的 WSLg 发行版时，下载同轮 Ubuntu 的候选包，验证摘要及提交，安装后执行 `wslg_smoke.py` 并记录 PID 和可见窗口。只有 `wslg.json` 中的 `result=passed` 计入 WSLg 启动通过。缺少环境时回执记录 `unavailable` 和具体原因。[微软 WSLg 显示诊断](https://github.com/microsoft/wslg/wiki/Diagnosing-%22cannot-open-display%22-type-issues-with-WSLg)

Windows 通知回执同时记录安装快捷方式上的 AppUserModelID、WinRT 权限、通知服务状态、桌面会话、实际投递错误和历史观察。即使通知检查失败，仍会执行候选包全新安装和备份恢复，并分别记录结果。

未打包的 Win32 应用在首次发送前读取 `ToastNotifier.Setting` 可能得到 `0x80070490`。NSIS 以应用身份登记显示名称。用户启用提醒或第一次实际投递时，若遇到这一特定结果，ListCove 发送并清理一个不弹窗、无声音且 15 秒后过期的登记项，再查询系统设置。只有系统返回允许后才发送业务提醒。状态查询单独运行时只读取权限。[Windows Community Toolkit 的 Setting 实现](https://github.com/CommunityToolkit/WindowsCommunityToolkit/blob/main/Microsoft.Toolkit.Uwp.Notifications/Toasts/Compat/ToastNotifierCompat.cs) · [Win32 首次登记处理](https://github.com/CommunityToolkit/WindowsCommunityToolkit/blob/main/Microsoft.Toolkit.Uwp.Notifications/Toasts/Compat/ToastNotificationManagerCompat.cs)

- **Windows**。验收让 MCP 客户端以显式标准输入、输出管道启动安装目录的 `listcove.exe --mcp`。GUI 子系统支持父进程传入的标准句柄。脚本按 UTF-8 收发协议，升级标记含中文，可检出依赖 Windows 本地代码页造成的解码错误。NSIS 的 `/D=` 放在参数末尾，升级沿用同一安装目录。Tauri CLI 2.13.0 的内置 NSIS 模板把 bundle identifier 写入开始菜单快捷方式，当前通知适配器和历史探针都使用 `org.listcove.desktop`。实际安装回执仍需同时给出产品版本、可见窗口与 MCP 结果。[Windows 标准句柄](https://learn.microsoft.com/en-us/windows/console/getstdhandle) · [NSIS 安装参数](https://nsis.sourceforge.io/Docs/Chapter3.html)
- **Ubuntu 24.04**。在测试显示上用 `xvfb-run -a dbus-run-session -- python …` 启动验收。先创建显示，再创建私有会话总线，以便应用和总线激活的 dunst 继承同一组 `DISPLAY`、`XAUTHORITY`。安装脚本从 DEB 读取包名，由 dpkg 核对已安装版本和 `/usr/bin/listcove`。Ubuntu 24.04 的 dunst 1.9.2 支持脚本使用的 `close-all` 与 `history`。[Tauri Linux 依赖](https://v2.tauri.app/start/prerequisites/#linux) · [dbus-run-session](https://manpages.ubuntu.com/manpages/noble/man1/dbus-run-session.1.html) · [dunstctl 1.9.2](https://github.com/dunst-project/dunst/blob/v1.9.2/dunstctl)
- **本机可复验部分**。2026-12-06 在 macOS 26.1 使用 Python 3.14.2 编译检查三个脚本。在 `LC_ALL=C`、`PYTHONUTF8=0` 的 US-ASCII 环境中，安装脚本通过实际 Rust `form_driver` 保存并读回了中文标题。摘要函数对字节 `abc` 得到标准 SHA-256 `ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad`。CI 选用的 Python 3.12 支持 `hashlib.file_digest`。Windows 与 Ubuntu 的端到端结果以各自的 `install.json` 为准。[Python 文件摘要](https://docs.python.org/3.12/library/hashlib.html#file-hashing)
