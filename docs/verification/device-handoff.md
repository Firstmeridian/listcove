# 实机验收结果与复验步骤

2026-12-08 的局域网和提醒验收使用首轮 `6d3e219`，当时的安装包归档在 `artifacts/release/0.1.0/`。[双机记录](physical-lan.md) · [Mac 通知记录](mac-reminders.md)

## 核对本轮候选

从本轮交付说明确认**安装包对应的完整提交**。同为 0.1.0 的构建可能不同，PR 最新提交也可能只更新了文档。使用可信来源的安装包及配套回执。以下命令从仓库根目录执行，Mac 使用 Python 3.11 或更新版本。替换前三个变量，路径含空格时保留引号。

```sh
listcove_revision='安装包的 40 位提交号'
listcove_release='本轮交付目录'
listcove_app='本轮从 DMG 安装的 ListCove.app 完整路径'
python3 scripts/platform/candidate.py --platform macos \
  --release "$listcove_release" --revision "$listcove_revision"
```

交付目录内应有安装包和 `evidence/`，也可用该平台 Actions 归档解压后包含 `packages/` 和 `install.json` 的目录。脚本会核对候选版本、提交、安装包 SHA-256 和两次安装回执。检查成功后安装输出中 `package` 指定的 DMG。退出已有应用，后续启动前再核对实际程序的 `installed_sha256`。任一检查失败都应停止，重新确认目录、提交和安装副本。

## 两台设备的局域网

在 Mac 继续使用上述终端。Windows 与 Mac 须选用同一次构建的候选。若分平台下载，请将首行改为 Windows 归档的解压目录。将校验通过的一行 JSON 和对应的 Windows 安装包交给同一局域网内的测试设备。

```sh
listcove_windows_release="$listcove_release"
python3 scripts/platform/candidate.py --platform windows \
  --release "$listcove_windows_release" --revision "$listcove_revision"
```

在 Mac 使用独立工作区，每次启动都检查已安装的应用。

```sh
listcove_pair_dir="$(mktemp -d -t listcove-pair)"
listcove_start_pair() {
  test -d "$listcove_pair_dir" &&
  python3 scripts/platform/candidate.py --platform macos \
    --release "$listcove_release" --revision "$listcove_revision" --app "$listcove_app" &&
  LISTCOVE_WORKSPACE="$listcove_pair_dir" "$listcove_app/Contents/MacOS/listcove"
}
listcove_start_pair
```

Windows 在 PowerShell 中先核对安装包，确认显示的提交与 Mac 一致后再安装。

```powershell
$listcoveCandidate = (Read-Host '粘贴 Windows 候选的一行 JSON') | ConvertFrom-Json
$listcoveSetup = (Read-Host 'Windows 安装包完整路径').Trim('"')
if ((Get-FileHash -LiteralPath $listcoveSetup -Algorithm SHA256 -ErrorAction Stop).Hash -ne $listcoveCandidate.sha256) {
    throw '安装包摘要不符'
}
$listcoveCandidate.source_revision
```

若安装器打开应用，先退出。仍在同一个 PowerShell 中执行以下命令，输入实际安装的 `listcove.exe` 完整路径，可从开始菜单快捷方式的属性查看。脚本核对版本与可执行文件摘要，再启动独立工作区。

```powershell
$listcoveExe = (Read-Host '已安装的 listcove.exe 完整路径').Trim('"')
$listcovePairDir = Join-Path $env:TEMP ("listcove-pair-" + [guid]::NewGuid().ToString())
function Start-ListCovePair {
    $version = (Get-Item -LiteralPath $listcoveExe -ErrorAction Stop).VersionInfo.ProductVersion
    $hash = (Get-FileHash -LiteralPath $listcoveExe -Algorithm SHA256 -ErrorAction Stop).Hash
    if ($version -notin @($listcoveCandidate.version, "$($listcoveCandidate.version).0") -or
        $hash -ne $listcoveCandidate.installed_sha256) {
        throw '程序版本或摘要不符'
    }
    $previous = $env:LISTCOVE_WORKSPACE
    try {
        $env:LISTCOVE_WORKSPACE = $listcovePairDir
        Start-Process -FilePath $listcoveExe -ErrorAction Stop
    } finally {
        $env:LISTCOVE_WORKSPACE = $previous
    }
}
Start-ListCovePair
```

1. 在 Mac 创建一项测试任务。两端打开侧栏“设备与同步”，确认“自动同步”已勾选。Mac 点“创建限时邀请”并复制邀请。邀请只在这两台设备之间传递。Windows 粘贴后点“请求加入”，Mac 点“确认此设备”，Windows 点“完成配对”。确认两边都有这项任务。若不能自动发现，Windows 可在“手动端点”填入 Mac 当前可达的局域网 IP 与“本机端点”显示的端口。
2. 断开两机间的网络。在 Windows 修改并保存标题，在 Mac 修改并保存备注。各自退出应用，在原来的终端中只重新执行启动命令（Mac 的 `listcove_start_pair`，Windows 的 `Start-ListCovePair`），先确认各自的离线修改仍在。恢复网络，观察自动同步，再各点一次“立即同步”。
3. 回传两机的候选提交、系统和应用版本、可执行文件摘要、各自看到的最终标题与备注、任务数、自动及手动同步结果、是否使用手动端点。预期两端各有一项任务，保留同一标题与备注，设备状态为“双方已确认”。移除测试配对后，两端已有数据应继续可读。

## 已完成的 macOS 系统通知验收

2026-12-08，交付版在 M4、macOS 26.1 上取得系统许可，四个运行期场景已通过。回执记录系统受理的通知，现场可见横幅按“打开状态”“后台状态”“错过 A / 错过 B”分别登记。[macOS 回执与复验命令](mac-reminders.md)
