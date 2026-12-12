# 实机验收结果与复验步骤

2026-12-08，Mac 与 Windows 用户已核对局域网自动收敛及手动同步后的标题与备注。macOS 通知四项场景亦已完成。以下步骤供重现实测。安装包取 `artifacts/release/0.1.0/`，摘要见同目录的 `SHA256SUMS`。配对邀请只在两台设备之间传递。[双机记录](physical-lan.md) · [Mac 通知记录](mac-reminders.md)

## 两台设备的局域网

将 Windows x64 安装包 `ListCove_0.1.0_x64-setup.exe` 拷到同一局域网的第二台设备并安装。本机 Mac 使用从 `ListCove_0.1.0_aarch64.dmg` 安装的专用副本。从仓库根目录的终端执行一次下列命令。

```sh
export LISTCOVE_WORKSPACE="$(mktemp -d -t listcove-pair)"
listcove_app="$PWD/artifacts/mac-reminders/Applications/ListCove.app/Contents/MacOS/listcove"
"$listcove_app"
```

Windows 安装后，若安装器打开了 ListCove，先退出该窗口。在 PowerShell 执行以下命令。它从开始菜单的快捷方式取得实际安装路径，测试使用单独的工作区。若未创建快捷方式，按提示输入安装目录中 `listcove.exe` 的完整路径。

```powershell
$env:LISTCOVE_WORKSPACE = Join-Path $env:TEMP ("listcove-pair-" + [guid]::NewGuid().ToString())
$link = Get-ChildItem -LiteralPath ([Environment]::GetFolderPath('Programs')) -Recurse -Filter ListCove.lnk | Select-Object -First 1
$listcoveExe = if ($link) {
    (New-Object -ComObject WScript.Shell).CreateShortcut($link.FullName).TargetPath
} else {
    (Read-Host 'listcove.exe 的完整安装路径').Trim('"')
}
Start-Process -FilePath $listcoveExe
```

1. 在 Mac 创建一项测试任务。两端打开侧栏“设备与同步”，确认“自动同步”已勾选。Mac 点“创建限时邀请”并复制邀请，Windows 粘贴后点“请求加入”，Mac 点“确认此设备”，Windows 点“完成配对”。确认两边都有这项任务。若不能自动发现，Windows 可在“手动端点”填入 Mac 当前可达的局域网 IP 与“本机端点”显示的端口。
2. 断开两机间的网络。在 Windows 修改并保存标题，在 Mac 修改并保存备注。各自退出应用，在原来的终端中只重新执行启动命令（Mac 的 `"$listcove_app"`，Windows 的 `Start-Process -FilePath $listcoveExe`），先确认各自的离线修改仍在。恢复网络，观察自动同步，再各点一次“立即同步”。
3. 回传两机的系统和应用版本、各自看到的最终标题与备注、任务数、自动及手动同步结果、是否使用手动端点。预期两端各有一项任务，保留同一标题与备注，设备状态为“双方已确认”。移除测试配对后，两端已有数据应继续可读。

## 已完成的 macOS 系统通知验收

2026-12-08，交付版在 M4、macOS 26.1 上取得系统许可，四个运行期场景已通过。回执记录系统受理的通知，现场可见横幅按“打开状态”“后台状态”“错过 A / 错过 B”分别登记。[macOS 回执与复验命令](mac-reminders.md)
