# ListCove

ListCove 是离线个人待办桌面应用。任务、清单、标签和活动历史保存在本机。可以通过局域网连接自己的设备，也可以给本机 MCP 客户端授予指定清单的读写权限。界面支持简体中文和英文。

## 开始使用

0.1.0 候选版提供 Apple 芯片 Mac 的 DMG、Windows x64 的 NSIS 安装程序、Ubuntu 24.04 amd64 的 DEB。Mac 打开 DMG 并把 ListCove 拖进“应用程序”，Windows 运行安装程序，Ubuntu 在安装包目录执行 `sudo apt install ./ListCove_0.1.0_amd64.deb`。DMG 内的 ListCove.app 使用 ad hoc 签名，未经 Apple 公证。候选包及摘要见[平台验收](docs/verification/platforms.md)。

打开 ListCove 后，在“全部任务”输入标题并按 Enter。展开表单可以选择清单、标签、计划日期和截止要求。下拉菜单中新建的分类会随任务一起保存。已有任务可在详情中编辑、查看活动、恢复字段、管理步骤及附件。删除的任务可在回收站恢复。

“数据与备份”提供两种迁移方式。

- **导出 JSON** 可携带整个工作区或指定范围的任务。导入前可检查内容，导入的任务和分类有新 ID。日期型数据保留原日历日。
- **原生备份** 保留工作区身份、任务关系、原生历史和引用的附件文件。选择一个新文件名保存备份。在新安装的空工作区中选择恢复，随后在“设备与同步”重新配对，在“AI 访问”重新授予权限。原工作区可在恢复核对完成前继续保留。

## 从源码运行

在仓库根使用 Rust 1.100.1、Node.js 24.23.0 和 npm 11.21.3。macOS 需要 Apple Command Line Tools，Windows 和 Linux 的工具及系统组件见[开发工作流](docs/workflow.md)。

```sh
npm ci
cargo test --locked -p listcove-core -p listcove-host -p listcove-lan
npm run tauri -- dev
```

桌面进程拥有工作区写锁。MCP 使用应用“AI 访问”页生成的客户端配置，运行同一个可执行文件的 `--mcp` 模式。配置含凭据，保存在受控客户端中。初始凭据可以读取工作区，在授权页可缩小清单范围或授予写入工具。MCP 需要桌面进程处于运行状态。

开发和测试可以用 `LISTCOVE_WORKSPACE` 指定独立本机目录。同一测试中的桌面与 MCP 子进程应使用同一个目录。正常使用时保持默认目录即可。工作区数据库和附件适合放在本机文件系统上。

## 验收与维护

- [工作包状态、实测证据与当前交接](docs/status.md)
- [实施基线、需求和数据契约](docs/specs/listcove-spec.md)
- [协议、查询与持久化格式](docs/formats.md)
- [构建及平台验收](docs/workflow.md)
- [变更与分发说明](CHANGELOG.md)
- [ListCove 许可证](LICENSE)
