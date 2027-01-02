# macOS 开发入口窗口

2026-12-06 22:03 HKT，本机 macOS 26.1 arm64 通过开发入口窗口及 MCP 握手检查。

| 入口 | 实测 |
| --- | --- |
| 开发启动 | Node.js 24.23.0、npm 11.21.3。由 `npm run tauri -- dev` 启动，CLI 执行项目的 `npm run dev` 和 `cargo run --no-default-features`。使用临时 Vite 缓存和端口 55261，Vite 7.3.8 在 104 ms 后就绪，首页返回 HTTP 200，包含 `/@vite/client` 与项目入口 `/src/main.tsx`。 |
| 原生窗口 | 在该启动器的子进程树中找到独立调试目录的 `target/debug/listcove`。用仓库的 Swift 探针查询 WindowServer 当前屏幕上属于该 PID 的第 0 层窗口，返回 `WindowServer pid 22474 window 1142 x 776`。 |
| 同工作区 MCP | 使用同一可执行文件、临时工作区和该工作区的只读客户端运行 `--mcp`。初始化返回协议 `2025-06-18`、服务端 `ListCove 0.1.0`。完成初始化通知后，已认证的 `list_lists` 返回 `{"lists":[{"id":"inbox","name":"Inbox"}],"total":1}`。 |
| 收尾 | 向本次启动器的独立进程组发送中断，按 PID 和启动时间检查。启动器 PID 22224 已退出，其子进程无残留。临时工作区、Vite 缓存和 Cargo 调试产物经核对已移除。 |

本次实测使用 `CARGO_HOME="$PWD/.verify/resolver-cache"` 和 `CARGO_NET_OFFLINE=true`。临时 Vite 配置继承仓库的 `vite.config.ts` 并将 `cacheDir` 指向该次测试目录。启动命令中的额外参数用于关闭文件监听并指定独立开发端口。

```sh
npm run tauri -- dev --no-watch --config '{"build":{"beforeDevCommand":"npm run dev -- --port 55261 --config /private/tmp/listcove-dev-run-sjtpvy1c/vite.config.mjs","devUrl":"http://127.0.0.1:55261"}}'
```

## 复验命令

在仓库根执行。以下命令创建独立工作区和 Cargo 调试目录，使用项目默认开发端口 1420。若同时运行其他开发实例，可参考实测配置指定空闲端口。

```sh
export RUN_DIR="$(mktemp -d)"
export LISTCOVE_WORKSPACE="$RUN_DIR/workspace"
export CARGO_TARGET_DIR="$RUN_DIR/target"
export CARGO_HOME="$PWD/.verify/resolver-cache"
export CARGO_NET_OFFLINE=true
cargo build --locked -p listcove-host --example form_driver
export LISTCOVE_TOKEN="$(printf '%s\n' '{"op":"ai_create","input":{"name":"dev-window"}}' | "$CARGO_TARGET_DIR/debug/examples/form_driver" "$LISTCOVE_WORKSPACE" | python3 -c 'import json,sys; print(json.load(sys.stdin)["ok"]["token"])')"
swiftc scripts/platform/window.swift -o "$RUN_DIR/window"
npm run tauri -- dev --no-watch > "$RUN_DIR/dev.log" 2>&1 &
DEV_ENTRY_PID=$!
```

等待日志出现 `Running` 并观察窗口后，在同一 shell 中核对进程、窗口和已认证的只读查询。本机的离线模式依赖已准备的 Cargo 缓存。新机器可使用正常联网的 Cargo 配置。

```sh
DEV_PID="$(lsof -t "$LISTCOVE_WORKSPACE/core.lock")"
"$RUN_DIR/window" "$DEV_PID"
"$CARGO_TARGET_DIR/debug/listcove" --mcp <<'JSONRPC'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"dev-window","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_lists","arguments":{}}}
JSONRPC
```

结束这次调试窗口后等待启动器退出，并核对开发端口已释放。

```sh
kill -TERM "$DEV_PID"
wait "$DEV_ENTRY_PID"
lsof -nP -iTCP:1420 -sTCP:LISTEN
unset LISTCOVE_TOKEN
```
