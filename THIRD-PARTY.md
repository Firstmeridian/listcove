# 第三方组件

ListCove 自身的许可见根目录 `LICENSE`。发行构建从 Cargo 与 npm 锁文件选定的包中收集许可证标识、项目地址、版权及许可文件。相同文本按内容摘要去重，各包仍各有版本与引用。安装包资源的 `licenses/Third-party.txt` 包含当前目标平台清单和收集到的原文。

主要运行依赖包括 React、Tauri、Automerge、rusqlite、SQLite、jiff-tzdb、tz-rs、rustls、rcgen、mdns-sd、Lucide 和 qrcode.react。SQLite 的库来自 libsqlite3-sys 的 bundled 源码。macOS 使用系统 WebKit 和 UserNotifications，Windows 使用 WebView2，Linux 使用 WebKitGTK 与桌面通知服务。

时区选择器的简体中文地名来自 [Unicode CLDR 48 的 zh.xml](https://github.com/unicode-org/cldr/blob/release-48/common/main/zh.xml)，随包声明包含 [Unicode License v3](licenses/Unicode-3.0.txt)。下载该版本的源文件后，可在仓库根执行 `python3 scripts/zone_cities.py /path/to/zh.xml`，核对源文件摘要并重新生成 [地名表](src/zone-cities.json)。时区规则仍由 Rust 核心提供。

重新生成本机目标的随包声明，在仓库根安装锁定的依赖后运行 `node scripts/notices.mjs`。输出包含参与构建的包，完整的 Cargo 与 npm 解析结果分别保存在 `Cargo.lock` 和 `package-lock.json`。
