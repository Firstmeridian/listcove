# 两个 macOS 桌面宿主通过设备页配对

2026-12-06 在一台 macOS 26.1 arm64 上通过。每个实例使用独立的工作区、设备证书、TCP 监听端口和写入者。专用 Rust example 启动产品的桌面宿主，验收程序在 WKWebView 中操作产品控件。配对与恢复连接均通过设备页输入端点。[验收入口](../../src-tauri/examples/desktop_pair.py) · [页面操作](../../src-tauri/examples/desktop_pair.js)

| 场景 | 实测结果 |
| --- | --- |
| 窗口与配对 | WindowServer 观察到首轮两个窗口 PID 31144、31150。两端均打开 `tauri://localhost/`。A 从表单创建任务，两端关闭自动同步。A 创建限时邀请，页面显示二维码和邀请文本。B 将文本填入加入框，A 核对 B 的设备指纹并确认，B 完成配对。22:19:10 两端设备页均显示“双方已确认”，B 的详情能打开 A 创建的任务。 |
| A 离线编辑 | 两端均退出后，只启动 A。修改标题为 `Title edited offline on A`，保存后马上重开详情，显示新标题和空备注。A 退出。 |
| B 离线编辑 | 仅启动 B，从详情读到原始标题 `Pairing field test` 及空备注。写入 `Notes edited offline on B`，保存后马上重开详情，显示原始标题及新备注。B 退出。 |
| 重连 | 重开两个宿主，两个设备页均显示“等待对端”。从 A 的“连接并同步”连接 B。22:19:18 双方设备页再次均显示“双方已确认”。两个任务列表各有一项，两边详情均显示 A 的新标题和 B 的新备注。 |
| 持久化 | 关闭两个宿主后，用共享核心分别打开。两边任务 ID 均为 `a04db060-3d83-48f9-beee-d17aaaa2c172`，任务版本均为 `fdd3d3f4af4502aea6327d5f59be6a099e536c468961fadc3905f5f11e33f9f5`。两边 Automerge 的两个 heads 逐项相同，字段冲突为空，工作区 ID 一致、写入者 ID 各异。 |

本机首轮直接使用邀请里的自动选址，连接超时。macOS 路由查询显示该地址位于 `ppp0`。复验使用设备页显示的实际端口和同机 `127.0.0.1` 手工端点。两台物理设备之间的局域网寻址、系统网络权限与真实重连仍需在对应设备上核验。

## 复验

在仓库根执行。脚本逐个核对 WindowServer PID 和页面结果，按顺序关闭宿主以隔离两端编辑。临时工作区、测试邀请和工作副本随用例结束回收。机器有已准备的 Cargo 缓存时可沿用项目工作流的离线环境变量。

```sh
npm ci
npm run build
cargo build --locked -p listcove --features custom-protocol --example desktop_pair
cargo build --locked -p listcove-host --example form_driver
mkdir -p .verify
python3 src-tauri/examples/desktop_pair.py --receipt .verify/desktop-pair.json
```

本次专用宿主可执行文件 SHA-256 为 `c207a14ae7ff48f077ef3ec6ddb0aa138c841f4241203c8608aa79fd3430011f`。本轮发现并复验了任务保存后立即重开的问题。[BUG-0003](../bugs.md#bug-0003)
