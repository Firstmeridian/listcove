# macOS 安装、升级与新安装恢复

在 Apple M4、macOS 26.1 arm64 的桌面会话中，从干净的 `e824747ca058b573e56c80c1eab855e616111740` 构建两份 DMG。候选版为 `ListCove_0.1.0_aarch64.dmg`，SHA-256 为 `ffb095e041ccf56163d6415860b429ac13780e6e0faa971076b93ef8aaef5315`。本地保存于 `artifacts/local/e824747/packages/candidate/`，两份构建回执位于各自的 `build.json`，完整安装回执位于 `artifacts/local/e824747/install.json`。

| 实际安装步骤 | 观察结果 |
| --- | --- |
| 只读挂载 0.0.9 夹具，复制到隔离 Applications，启动已安装程序，用它的 stdio 创建中文标题任务并读回 | 实际版本 0.0.9，WindowServer PID 34617、1150 × 780 |
| 从 0.1.0 DMG 替换原应用，再运行同一个用户工作区 | 实际版本 0.1.0，WindowServer PID 34644、1152 × 782，原任务 ID 和标题一致 |
| 添加步骤和真实二进制附件后保存原生备份；在另一空 Applications 重新安装 0.1.0，并向全新工作区恢复 | WindowServer PID 34680、1144 × 776；已安装程序通过新凭据读出原任务和步骤，旧凭据被拒，writer 和设备证书均为新身份 |
| 由生产文件入口重读附件并独立计算 SHA-256 | 任务、附件、步骤保持原有 ID 和归属，三条历史可读。原文件与恢复字节的 SHA-256 均为 `4b8d5d6678a4b0a68c534cc7c5985aa6ca39b540694d18cf13f52e45b2366316` |
| 验签、许可与通知状态 | 三次安装均通过 `codesign --verify --deep --strict`，签名为 ad hoc、无 TeamIdentifier，未提交 Apple 公证。随包 MIT 正文一致，第三方声明含 324 个组件条目。已安装程序使用系统 API 读得通知许可为 `not-determined`；可见横幅验收需在 macOS 点击允许 |

两份包采用相同源码和存储格式，升级演练验证包替换及保留用户数据。未来存储版本和损坏数据库的拒绝打开路径另见[核心回执](core.md)。

从仓库根安装依赖后复验。Mac 上的安装目标是自动回收的临时 Applications 和工作区，不依赖用户已有数据。

```sh
cargo build --locked -p listcove-host --example form_driver
python3 scripts/platform/build.py --out artifacts/packages
python3 scripts/platform/install_smoke.py --packages artifacts/packages --driver target/debug/examples/form_driver --receipt artifacts/install.json
```

日常安装时打开候选 DMG，将 ListCove.app 拖入 Applications。启动命令为 `open /Applications/ListCove.app`。本次直接从挂载的本地安装包验收。通过外部下载获得的未公证应用受该机器 Gatekeeper 设置管理。
