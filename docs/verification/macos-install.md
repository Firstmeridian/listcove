# macOS 安装、升级与全新恢复

2026-12-07，Apple M4、macOS 26.1 arm64 在真实桌面会话中安装了第八轮 CI 的同一组工件。旧程序写入后的 SQLite 本地格式为 1。0.1.0 首次启动后升级为 2，用原凭据可以读回原任务。全新安装从备份恢复后，步骤仍关联原任务，附件可读且摘要一致。[CI 构建与安装验证](https://github.com/Firstmeridian/listcove/actions/runs/47813753996)

| DMG | CI 来源 | SHA-256 |
| --- | --- | --- |
| 分发候选 `ListCove_0.1.0_aarch64.dmg` | `6d3e219767c67cf524907665da01825c0e62605b`，`artifacts/ci/47813753996/macos/` | `74e42394f71bdea5dd34bf28eb30a87ce95bfa14d45f66c71e0eff37ae087eab` |
| 迁移夹具 `ListCove_0.0.9_aarch64.dmg` | `d341568e4ee1dff15c1cd4537c5b523bbd1991ac`，`artifacts/ci/47813753996/macos/fixture/` | `c44c997c98d7f30e0d6a3107f3a41dc727f62e3c976d81cec2f723470e7782d5` |

两份构建均来自干净检出。macOS CI 的系统标识为 `macOS-15.8.2-arm64-arm-64bit`。夹具和候选各自的 `build.json` 记录独立的源码、编译中间文件和最终产物目录。M4 验收先校验两份 DMG 及旧驱动的摘要，再使用同轮夹具创建旧库和 MCP 凭据。CI 的原始安装回执在 `artifacts/ci/47813753996/macos/install.json`，本机复验在 `artifacts/ci/47813753996/macos/installed-on-macos26.json`。

| M4 上的实际操作 | 观察结果 |
| --- | --- |
| 挂载 0.0.9 夹具，复制到临时 Applications，启动后通过安装程序的 stdio MCP 创建并读取中文任务 | WindowServer 记录 PID 55422、1150 × 780。任务 ID 为 `8065068d-5bbc-451c-82c0-5014480ce07d`。只读连接执行 `PRAGMA user_version` 得到 1 |
| 用 0.1.0 DMG 替换同一安装目录，保留原工作区，启动新程序并用旧凭据读取 | 候选启动前格式仍为 1。PID 55447、1150 × 780 启动后读回同一任务 ID 和标题，数据库格式为 2 |
| 桌面退出后，通过生产宿主命令添加步骤、附加真实文件并保存备份。删除输入附件，向另一空 Applications 安装同一候选，将备份恢复到全新工作区 | PID 55483、1150 × 780。数据库格式为 2。已安装程序通过新凭据读回同一任务和步骤，旧凭据被拒，写入端和设备证书均已更新 |
| 读取恢复的原任务、步骤与附件 | 步骤 `9fbcc660-d938-45f6-9b35-9bae1f28f930` 与附件 `132aafc8-98ab-415d-8222-904a03f18724` 均归属上述任务，三条历史与备份前一致。通过生产附件入口读取的字节与输入文件 SHA-256 均为 `4b8d5d6678a4b0a68c534cc7c5985aa6ca39b540694d18cf13f52e45b2366316` |
| 对比二进制及随包许可 | CI 上安装的候选、M4 升级和全新安装、通知专用副本的可执行文件 SHA-256 均为 `be1b9c32b4e99d6ae0103a51ad402d68de9740ad27c5f85ba1a2444df258b379`。三次本机安装的 MIT 正文都与仓库一致。候选第三方声明含 324 个组件条目，其文件 SHA-256 为 `9f488aa58e7a9a4e35a1cf2dc57ff3f454850bafbdc0f2233d026026dd41691a` |

安装回执中的添加步骤、附件读写、备份与恢复由测试驱动调用生产命令，当时桌面写入宿主已关闭。MCP 创建、升级后读回、恢复后读回及旧凭据拒绝，均经过已安装程序的 stdio 和运行中的桌面宿主。

## 签名、公证与通知

分发 DMG 本体**未签名**。对该文件执行 `codesign --display --verbose=2`，退出码 1，返回 `code object is not signed at all`。DMG 内的 ListCove.app 为 **ad hoc 签名**，严格深度验签退出码 0，CDHash 为 `a56e505f8070be14455f0ec0ce33e5bb37f19866`，无 Team ID。该 CI 打包流程未向 Apple 提交公证。完整命令、退出码和输出保存在 `artifacts/ci/47813753996/macos/distribution-signatures.json`。经浏览器下载的应用是否可直接打开取决于本机 Gatekeeper 设置。

2026-12-07 安装预检时，同一 CI 程序使用系统 API 读得通知权限 `not-determined`。12 月 8 日现场获准后，权限变为 `authorized`，四项运行期检查通过。[macOS 提醒实测与复验命令](mac-reminders.md)

## 复验同一分发文件

从本轮下载的工件准备 `fixture` 和 `candidate` 输入目录。当前工作区已经建立映射，可直接执行最后一条命令。安装目录和数据工作区会在运行结束后自动回收。

```sh
cargo build --locked -p listcove-host --example form_driver
mkdir -p .verify/final-install-input
ln -s "$PWD/artifacts/ci/47813753996/macos/fixture" .verify/final-install-input/fixture
ln -s "$PWD/artifacts/ci/47813753996/macos" .verify/final-install-input/candidate
python3 scripts/platform/install_smoke.py --packages .verify/final-install-input --driver target/debug/examples/form_driver --receipt artifacts/ci/47813753996/macos/installed-on-macos26.json
```

日常安装可打开分发 DMG，将 ListCove.app 拖入 Applications，然后执行 `open /Applications/ListCove.app`。损坏数据库和未知存储格式的处理见[核心验收](core.md)。
