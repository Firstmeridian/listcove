# 剩余实机验收

安装包取本次交付目录 `artifacts/release/0.1.0/`，核对同目录的 `SHA256SUMS`。配对邀请只在两台测试设备之间传递。回传测试结果时省略邀请、MCP 凭据和日常数据。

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
2. 断开两机间的网络。在 Mac 修改并保存标题，在 Windows 修改并保存备注。各自退出应用，在原来的终端中只重新执行启动命令（Mac 的 `"$listcove_app"`，Windows 的 `Start-Process -FilePath $listcoveExe`），先确认各自的离线修改仍在。恢复网络，观察自动同步，再各点一次“立即同步”。
3. 回传两机的系统和应用版本、各自看到的最终标题与备注、任务数、自动及手动同步结果、是否使用手动端点。预期两端各有一项任务，保留同一标题与备注，设备状态为“双方已确认”。移除测试配对后，两端已有数据应继续可读。

## macOS 系统通知

可请 Codex 在本机启动验收并读取回执。也可在仓库根目录执行下列命令。脚本会打开已安装的 ListCove，单独创建并回收通知测试工作区。

```sh
python3 scripts/platform/macos_reminders.py \
  --app artifacts/mac-reminders/Applications/ListCove.app \
  --driver target/debug/examples/form_driver \
  --receipt artifacts/mac-reminders/authorized.json --wait-for-permission 180
```

首次授权时，在 ListCove 侧栏点“设置”，勾选“启用此设备提醒”，再在 macOS 提示中点“允许”。此前若已拒绝，可在“系统设置 → 通知 → ListCove”打开“允许通知”。已有许可时，脚本直接继续。

随后脚本自动核对前台、后台、退出后重新打开及关闭本机提醒四个场景。预期 `artifacts/mac-reminders/authorized.json` 记录 `passed-submission-checks`。请同时记下实际看到哪些横幅（“打开状态”“后台状态”及汇总的“错过 A / 错过 B”），未看到也照实记录。若由 Codex 在本机启动，只需告诉它横幅观察；自行运行则连同上述 JSON 一起回传。
