# 剩余实机验收

安装包取本次交付目录 `artifacts/release/0.1.0/`，核对同目录的 `SHA256SUMS`。使用新的测试工作区，避免把测试设备加入日常工作区。桌面数据、配对邀请和 MCP 凭据都留在设备本地。回执只需要版本、状态、结果或错误文字。

## 两台设备的局域网

需一台 Mac 和一台能在同一局域网运行 Windows、macOS 或 Linux 安装包的独立设备。第二台可与下方的 WSLg 验收共用。

1. 安装相应的包。在 Mac 创建一项测试任务。在“设置 → 设备与同步”生成邀请，在另一台粘贴，回到 Mac 确认设备，再在另一台继续。确认两边均有这项任务。
2. 断开两机间的网络。在 Mac 改标题，在另一台改备注，各自退出并重开应用。恢复网络，观察自动同步，随后各点一次“立即同步”。
3. 回传两机的系统和应用版本、两边的最终标题与备注、是否各只有一个任务，以及设备页的最终状态。预期两边都有两次编辑并显示“双方已确认”。若需手工端点，使用同一局域网内可达的 IP 与应用显示的端口，并说明使用了手工连接。移除测试配对后，两端已有数据应继续可读。

## WSLg 窗口

在有 WSLg 的 Windows 用户会话打开 Ubuntu。在源码根目录运行以下命令，将安装包路径换成实际位置。此包为 amd64。脚本核对 WSLg 自身的 XWayland socket、窗口 PID 与可见窗口 ID，结束时关闭测试应用。

```sh
sudo apt install ./artifacts/release/0.1.0/ListCove_0.1.0_amd64.deb xdotool
python3 scripts/platform/wslg_smoke.py --binary /usr/bin/listcove --receipt wslg.json
```

回传 `wslg.json`。预期为 `result=passed` 并含可见窗口 ID。日常从 WSLg 终端执行 `/usr/bin/listcove` 即可启动。普通 Ubuntu 的 CI 使用 X11/Xvfb，记录单独保留。

## macOS 系统通知

本机已备好通过验签的安装副本和隔离测试入口。该步骤需要设备持有人批准系统通知。准备好时，在仓库根目录运行下列命令；也可以让 Codex 启动，然后只在窗口里操作。

```sh
python3 scripts/platform/macos_reminders.py \
  --app artifacts/mac-reminders/Applications/ListCove.app \
  --driver target/debug/examples/form_driver \
  --receipt artifacts/mac-reminders/authorized.json --wait-for-permission 180
```

在打开的 ListCove 设置中启用本机提醒，在 macOS 提示中选择“允许”。测试随后自动核对运行、后台、退出后重新打开和关闭本机提醒。回传 `authorized.json` 和实际看到的横幅情况。系统接受请求与屏幕出现横幅分别记录。

