# macOS 原生表单与 MCP 往返

2026-12-06 在 macOS 26.1 arm64 的真实桌面会话通过。验收基于 `cb08217` 的产品源码与本页所列原生验收例程。程序启动产品的 Tauri desktop builder，在 WKWebView 中载入构建后的 React 资源。验收例程只向窗口注入固定的 DOM 操作，并为隔离工作区创建一个只允许在收集箱创建任务的 MCP 客户端。生产二进制的 `--mcp` 通过 stdio 与这个正在运行的桌面宿主通信。[Rust 例程](../../src-tauri/examples/native_forms.rs) · [DOM 操作](../../src-tauri/examples/native_forms.js)

| 观察点 | 最终实测 |
| --- | --- |
| WindowServer | PID 27709，1150 × 780；启动后 3.940 秒首次观察到此进程的可见窗口 |
| WKWebView | 标题 ListCove，视口 1150 × 748，地址 `tauri://localhost/` |
| 真实表单 → MCP | 在快速新增框输入 `ListCove from native window` 并点击保存。stdio 的 `get_task` 读取到相同标题和 ID `014a3739-6ae2-4474-a291-b5c69677e1f2` |
| MCP → 真实表单 | `create_tasks` 创建 `9fc5841e-6945-487c-8caf-6f453e5313aa`。列表自动刷新后，点击任务打开详情。标题为 `ListCove MCP to window`，备注为 `MCP read native task 014a3739-6ae2-4474-a291-b5c69677e1f2` |
| 冷读 | 关闭窗口宿主后，独立进程重新打开同一工作区，读出以上两个 ID 和对应标题 |

观察器在启动前复制本次的三个可执行文件。WindowServer 的 PID 与实际启动的验收进程匹配，两个入口的任务 ID 均经交叉核对。普通开发启动命令的直接验证另有记录。[原生运行器](../../src-tauri/examples/native_forms.py) · [开发入口](dev-window.md)

| 本次文件 | SHA-256 |
| --- | --- |
| Cargo.lock | `a4bfff993a33ee76080244c0dfaf2cf12dc5f02b002437005ae619696042a98f` |
| 原生表单例程 | `bda667986ab21792e77b8552ad5e29dd219679cf84458b93daffb75c7cbbc7bf` |
| ListCove 产品程序 | `728f9f9fc5d655b8ddd7d15d315242f842a7958a260c2682699a8eac80cc1f44` |
| 重开工作区的 form_driver | `215fa661efa8ba599c8d21bc10f54a557da8ec14a9ea23de57dcc77a1a3c4394` |

## 详情修复后的复验

在同一台 M4 再次执行窗口、stdio 和冷启动读回。WindowServer 观察到 PID 31676、1150 × 780，首次观察耗时 3.525 秒。MCP 读到原生表单创建的任务 `3aced533-00ce-4a9e-af0c-7c069d78d69f`；原生详情显示通过 MCP 创建的任务 `1b9a12fd-f3ec-4d6b-b972-b8a1a2038d55`。进程完全退出后，独立读取得到两个原 ID 与标题。回执为 `.verify/final-native-forms.json`，详情立即重开的验证见[双窗口实测](desktop-pair.md)。

存储版本 2 的构建 `7a57cd2` 再次通过同一程序。WindowServer pid 40942 window 1150 x 780，表单和 stdio 创建的任务经另一入口和关闭后重开各自读回，机器回执为 `.verify/storage2-native-forms.json`。

## 复验

在仓库根目录使用已安装的本机工具链。命令中的 `custom-protocol` 将前端资源编入二进制。运行器为这次验证分配全新的临时工作区，最后保留参数指定的回执文件。[工具链和首次依赖安装](../workflow.md)

```sh
npm run build
cargo build --locked -p listcove-host --example form_driver
cargo build --locked -p listcove --features custom-protocol --bin listcove --example native_forms
cargo clippy --locked -p listcove --features custom-protocol --example native_forms --no-deps -- -D warnings
python3 src-tauri/examples/native_forms.py --receipt .verify/native-window-last.json
```

最终运行的退出码为 0，回执字段 `result` 为 `passed`。例程的 Clippy 检查通过。本机使用已预取的锁定依赖执行以上 Rust 命令，可用 `CARGO_NET_OFFLINE=true` 复验。
