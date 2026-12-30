# 清单归属、拖动与附件的复验

后续归档时核对了包含未跟踪文件在内的全部文件内容。起点对应 [`b07d30d`](https://github.com/Firstmeridian/listcove/commit/b07d30dc91bf9a40bc190831fbab3f0ec0ed001a)，本页候选对应 [`75fd33b`](https://github.com/Firstmeridian/listcove/commit/75fd33bbd8e4a6a519c61f5269a2b2e7d7a63bd9)。[其后发现的问题及独立复审结果](target-audit.md)另列。

2026-12-30，macOS 本机隔离验收。[逐项回执及源码清单](receipts/list-targets-macos.json) · [缺陷台账](../bugs.md#bug-0134) · [前一轮](operation-continuity.md)

| 对象 | 识别依据 |
| --- | --- |
| 历史提交 | `f3a8ec5db3e6b765a95f29817e39c6db690e6f94`，仅用于定位检出位置 |
| 修复起点 | 已有未提交修改及未跟踪文件。188 个非文档文件清单 SHA-256 为 `9ec8c59a3d4b12492b1d5294aaaf1723e47b174f5e390600f4d8581fec4603cb`。含文档 248 项的摘要也与交接一致 |
| 本轮候选 | 194 个非文档文件，较起点改动或新增 46 个。摘要 `85ca6ca57ccfabd9724c8967f59d16904b09bbff9d6302b8146dd3a3d01270b5`。`local-` 前缀表示工作树清单，Git 提交另记 |
| 运行身份 | 起点与候选分别装配、安装锁定依赖、编译驱动并构建生产前端。JS 摘要分别以 `e25e22a7` 和 `362c0d3b` 开头，Rust debug 驱动分别以 `5169d0ea` 和 `fee372ce` 开头。未使用仓库根已有的 `dist` |

## 逐项对照

起点重跑外置 34 项，退出码 1，原名、ID 和结果逐项吻合。用仓内同一套业务断言再跑起点和候选，分别通过 **23/34 和 34/34**。起点的 11 项失败均有实际请求、写入、显示、事件或字节差异。未用启动失败、超时、控件消失或一直禁用证明拦截。原先通过的 23 项全部保留。下表按交接顺序编号，`mapping` 以外置名和 ID 对应仓内 ID，`collection.passed_once` 可反查仓内文件及完整标题。

| 编号 | 入口与顺序 | 起点 | 候选实测 |
| --- | --- | --- | --- |
| 01 | 同题任务完成已派发，交换分组名 | 误完成原行 | 宿主拒绝，两项历史不变。重选“工作 / 项目”只完成另一行 |
| 02 | 按住完成键时交换 | 通过 | 取消且零发令，再次操作成功 |
| 03 | 完成已派发，清单名唯一 | 通过 | 只完成原任务一次 |
| 04 | 完成已派发，清单原名改变 | 通过 | 拒绝旧请求，按新名重新完成 |
| 05 | 另存已派发，交换分组名 | 覆盖目标文件 | 拒绝，原字节不变。重新选择可读到原附件 |
| 06 | 另存已派发，名称唯一 | 通过 | 只写指定文件一次 |
| 07 | 另存已派发，改清单原名 | 通过 | 不覆盖，重选后成功 |
| 08 | 另存选择器未返回，交换分组名 | 覆盖目标文件 | 选择作废，零发令，原字节保留 |
| 09 | 另存选择器未返回，名称唯一 | 通过 | 一次保存，重启读回内容正确 |
| 10 | 另存选择器未返回，改原名 | 通过 | 取消，重新确认才交付文件 |
| 11 | 添加选择器未返回，交换分组名 | 错加附件 | 零发令，两任务历史均未变，重新选取仅新增一份 |
| 12 | 添加选择器未返回，名称唯一 | 通过 | 原任务新增一次，重启另存核对字节 |
| 13 | 添加选择器未返回，改原名 | 通过 | 取消，重新选择后添加成功 |
| 14 | 同名同内容替换，暂扣重读 | 再发旧 ID | 旧 ID 共一次，未再开选择器，原文件未变 |
| 15 | 同名同内容替换，重读已到 | 通过 | 无自动补写，重新选择只发一次新 ID |
| 16 | 同名不同内容替换，暂扣重读 | 再发旧 ID | 旧 ID 共一次，未再开选择器，原文件未变 |
| 17 | 同名不同内容替换，重读已到 | 通过 | 仅用户重选后保存新 ID，重启读回新字节 |
| 18 | 重排已派发，唯一清单移组 | 通过 | 保存“二三一”一次，新分组也保留 |
| 19 | 重排前两个同名清单交换分组 | 通过 | 取消且零发令，原排列不变，重试可排 |
| 20 | 重排已派发，两个同名清单交换分组 | 改了旧排列 | 拒绝，重启为原排列，重试仅影响当前清单 |
| 21 | 重排已派发，改清单原名 | 通过 | 拒绝过时排列，原排序保留 |
| 22 | 真实清单名为“未归属清单” | 两行同文 | 中文下显示“无分组 / 未归属清单”，分别完成后读回两个 ID |
| 23 | 中文普通名称 | 通过 | 保持原名，两入口独立可用 |
| 24 | 真实清单名为 Unassigned | 两行同文 | 英文下显示 Ungrouped / Unassigned，分别完成后读回两个 ID |
| 25 | 英文普通名称 | 通过 | Projects 保持原名，虚拟入口仍可用 |
| 26 | 目录读取失败，关提示，分组名已交换 | 误完成原行 | 旧依据在宿主被拒，刷新后只完成新目标 |
| 27 | 目录读取失败，关提示，名称唯一 | 通过 | 无关变化不拦，原任务只完成一次 |
| 28 | 目录读取失败，关提示，原名已变 | 通过 | 旧请求拒绝，核对新原名后成功 |
| 29 | 交换分组名后，目录及查询都已更新 | 通过 | 同一文字改指另一 ID，只更新该任务 |
| 30 | 按下后只改备注，查询未返回时越过阈值 | 无起拖事件 | 原手柄收到起拖，结果回来后一次写“二三一”，保留备注 |
| 31 | 只改备注，查询完成后才起拖 | 通过 | 一次写“二三一”，重启保留备注 |
| 32 | 查询前已起拖，期间只改备注 | 通过 | 一次写“二三一”，重启保留备注 |
| 33 | 查询中清单改名 | 通过 | 不提交旧拖动，独立重试可排 |
| 34 | 无刷新 | 通过 | 原来源起拖，一次写“二三一” |

归属相关 21 项从 15 到 21，语言 4 项从 2 到 4，起拖 5 项从 4 到 5，附件失效 4 项从 2 到 4。07、18、21、31 复用既有用例。交接包另记载 `f3a8ec5` 和起点均通过 16 项，7 项在起点转为通过，11 项均未通过。这里只引用历史对照，未重新运行该提交，不能据此推断首次引入的版本。

## 换入口与事件顺序

另外 49 项在同一起点通过 9 项，候选通过 49 项。下表按仓内文件互斥计数，实际标题和 ID 见回执 `variants`。起点将这 49 项和交接映射一起执行，83 项中 32 项通过、51 项未满足业务断言，退出码 1。失败数不能换算成缺陷数。

| 测试入口 | 起点 → 候选 | 如何区分正确操作与误拦 |
| --- | --- | --- |
| [任务、详情与选择](../../tests/ui/list-boundaries.spec.mjs) | 0/17 → 17/17 | 固定原清单，离线新增同名清单，分别标星、恢复、选择、删除、保存、加步骤、排序。再交换又换回，保留已观察过的变化。用鼠标和键盘重选，检查操作次数、历史与重启。额外区分早到详情、草稿撞名、路径相同但分组 ID 已变 |
| [历史恢复](../../tests/ui/task-history.spec.mjs)与[限定授权](../../tests/ui/grant-effective.spec.mjs) | 0/3 → 3/3 | 恢复原清单与恢复标题分别验证。核对新归属后签发，再读 MCP 实际可见任务 ID |
| [分类](../../tests/ui/catalog-sync.spec.mjs)与[原生选择事件](../../tests/ui/choices-input.spec.mjs) | 3/14 → 14/14 | 按住入口与请求送达前分别新增同名清单。明确选择分组后，交换组名、增加同名候选、改回或仅改无关组。将目录回执移到键盘输入与变更事件之间，连续失效后重选，新建、移组、确认冲突都只改所选 ID |
| [重排与拖动](../../tests/ui/drag-source.spec.mjs) | 4/6 → 6/6 | 下移已派发、分组换回、提前松开、在途重排及改标题。保留手柄期间直接尝试激活旧按钮，核对零发令，随后仍能完成合法拖动 |
| [文件与独立写入](../../tests/ui/file-intent.spec.mjs) | 2/9 → 9/9 | 重读失败、旧回复迟到、从移除转到另存及操作另一附件。对照唯一清单在选路径和发令后移组，详情早到后再移组，同时对照改名又改回。逐次检查附件 ID、调用数、原字节与最终文件 |

**独立复核系统入口。** 在中文、英文分别建两个真实清单，先用系统名，再用“无分组 / 系统名”这一完整显示路径作第二个清单的原名。两个清单和另一个已删除清单各放一项同题任务，重启。核对侧栏、行和导出选项的标识，从“数据与备份”逆序选择两项并分别保存 JSON。两种语言下均只导出所选任务和原清单名称，`scope.list_id` 正确，不含 `qualifiers`。再重启，第三项仍未归属。两次额外检查未计入正式套件。[Rust 名称反例](../../crates/core/src/list_labels.rs)另覆盖 NFC、折叠空白、同组重名、路径与短 ID 后缀相撞。

## 修复依据与修复中捕获的问题

- **可见目标和写入目标。** 之前只看原名或单个对象版本，无法判断另一条目录记录变化带来的歧义。[目录](../../crates/core/src/list_labels.rs)生成按语言区分的限定信息，[界面](../../src/category-labels.ts)在选取和激活时携带原 ID、原名与必要的限定信息。[宿主](../../crates/host/src/lib.rs)在同一写入锁下核对当前来源与目标。已变化的手势不能借用恢复后的名称。未知的在途变化由宿主拒绝，未变的唯一清单不要求整个目录修订相同。已成功请求的原回执仍可核实，[宿主测试](../../crates/host/tests/list_evidence.rs)另核对错误写入者、错误分组、旧归属依据不能移用于新写入及拒绝前后文档头。
- **混合时序。** 第一版曾把新详情中的清单版本与旧目录修订配对。再换一次分组，合法的附件写入才被误拦。现将版本和观察头绑定在同次读取中。只在版本不同且分组不参与消歧时，取一次旧分组寄存器，配合其他字段当前操作 ID 验证是否仅移组。在该版本核对路径中，原名修改后改回仍拒绝。另修复了详情与旧目录短暂显示两个同名选项、旧删除确认重新生效和草稿使唯一清单被错误限定的问题。
- **控件边界。** 初轮相邻套件 241/271，主要是新前提导致的精确请求差异，另有已删除目标的专门错误被通用错误遮住。保留原断言并核对新增字段，恢复可操作的错误提示。后续 320/322 暴露了无关刷新重建单选控件、原生输入丢失的问题。固定控件身份，拒绝过时选择后还原实际选中状态。分类选组最初只在 React 收到变更时取值，忽略了原生输入已发生的间隙。二次中断又暴露表单值没变但原生选项已经变化，现同时核对两者。
- **修复引入的回归。** 中间版本 `a25757c8` 全套 707/708。[分类导航](../../tests/ui/navigation.spec.mjs)在旧草稿保存时因按钮过早禁用而超时。恢复可见提示，在本地拒绝旧操作，新增零发令及重新编辑后仅写一次、重启读回名称和分组的断言。另有早期一次快速新增准备超时，同组重跑 4/4，不据准备失败判定缺陷消失。中间批次与最终回执分开。
- **拖动和文件。** 之前将刷新区整体设为不可交互，按下后恰在查询中移动就收不到起拖。现仅保留原手柄的起拖能力，放下时另查来源、顺序和结果可用性。附件操作原先在拒绝返回时就恢复可用。现把失效 ID 留在当前详情，只有有效重读能解除限制。外置探针的 `auto` 只是采样时是否看到读取，不能用它断定应用从未发起重读。
- **测试通知时机。** `74ef440d` 全套 721/722。旧窗口的完成请求被拒、文档头和两项任务均保持不变，但主窗口刚重载，模拟通知到达时工作区监听尚未注册。[夹具](../../tests/ui/transport.mjs)仅在显式模拟通知时等待该页首次注册。没有重试通知、吞掉错误或调整应用里的事件时序。对照中在注册前要求发送两次，改前第一次匹配零个监听，改后两次各匹配一个。重复注册和全部移除后，仍分别以两个、零个监听报错。再让搜索、完成、读取详情、保存四个入口各独立执行三次，12/12。它们未计入单次全套。与此中间版本相比，最终候选仅变动测试传输夹具，重新构建的驱动和生产资源逐字节相同。

## 本机验收与边界

全程使用合成数据。macOS 26.1 (25B78) arm64，Command Line Tools SDK 26.2，Node.js 24.23.0、npm 11.21.3、Rust/Cargo 1.100.1、Python 3.14.2、Playwright 1.65.2。使用本机缓存的 Chromium 148.0.7778.96 和系统 WKWebView 21622.2.11.11.9。npm 锁文件不变。Cargo 将已锁定的 `icu_normalizer` 2.4.0 列为核心直接依赖，用于 NFC。

| 检查 | 实测 |
| --- | --- |
| 依赖、格式、类型、构建 | 离线 `npm ci`、`cargo fmt`、`format:check`、原生脚本 Prettier、`npm run build`、全工作区 Clippy（含 custom-protocol，警告即失败）通过 |
| Python 与详情 | 12/12，0.693 秒。详情 17/17，0.151 秒，638 个前缀、45 对相邻操作。两处局部变异分别被“移动后移回”和“只改备注”捕获，复原后对照均通过 |
| Rust 含扩展 | 104/104，84.051 秒。应用连接 `SELECT sqlite_version()` 为 3.54.1。150,998,045 字节备份恢复 9 个内容对象和 10 条关联。两个本地设备实例以 mDNS 互见。25、100、250 项同步快照次数各为 1/0/0 |
| 正式生产界面定向 | 映射 34/34、变体 49/49，耗时 32.832、46.613 秒。前轮 20/20、17/17、20/20、16/16、6/6，耗时 24.404、21.505、21.918、22.515、9.222 秒。与前轮已列标题及 ID 完整匹配 |
| 生产界面全套 | 46 个文件，722/722，677.334 秒，零跳过、零重试、无预期失败或偶发通过。收集与执行逐一核对。643 个既有标题及 ID 全保留，净增 79 个。六个必跑标记各一项。定向结果均来自全套范围，不累加 |
| 原生窗口 | 39/39，保留之前 36 项。空格按住遇到限定信息变化时零写入，清单名唯一时允许一次完成。刷新时只有原手柄保留起拖能力，顺序 BCA，备注保留，只发一次重排。实际加载资源与驱动摘要匹配 |

### 目录计算与开销

[目录计数测试](../../crates/core/src/list_labels.rs)覆盖同一宿主 16 次改备注并逐次读详情、目录和核对归属，再建标签、注入清单事务回滚，合计只建一次。提交同名清单、换库、合并含改名的快照、删除同名清单各在下一次需要时重建一次，重收相同快照不再重建。缓存范围为单个工作区的已提交目录，不跨写入者。树形索引按清单与分组 ID 建立，另保留必要的分语言名称与消歧信息。行查询不按任务重新遍历目录。常规索引构造的比较次数随目录项数约为 O(n log n)，另计字符串处理及刻意撞名所需的后缀尝试。当前范围外的合并可能使缓存保守失效。

[工作量脚本](../../scripts/verification/list_directory.py)给同一合成数据库轮换两个版本的 debug 驱动，顺序为旧、新、新、旧。每种规模两个分组，一半清单成对重名，每清单五项任务。固定 UTC 与 2026-12-01。每进程四轮，每轮一次目录、一次完整查询、逐任务一次详情与一次选择校验。核对任务、版本、限定信息与不变的文档头。单调钟包含 stdio、序列化和调用方断言，首轮另列在回执 `workload.samples`，下表为每版本其余六轮的中位数和范围。CPU 为两个驱动进程各自四轮含启动退出的均值，内存为两次中较大峰值。

| 任务 / 清单 | 起点每轮 ms | 候选每轮 ms | CPU ms 旧 / 新 | 峰值 MiB 旧 / 新 |
| --- | ---: | ---: | ---: | ---: |
| 60 / 12 | 13.46（13.11～14.05） | 14.94（14.61～15.11） | 57.4 / 62.6 | 15.67 / 16.03 |
| 200 / 40 | 45.09（44.55～50.65） | 49.53（49.14～49.76） | 180.9 / 196.4 | 18.03 / 18.39 |
| 500 / 100 | 112.64（110.51～114.11） | 124.34（123.75～125.58） | 438.8 / 485.5 | 22.31 / 22.95 |

**代价与未测边界。** 500 项任务的 1,002 次调用中，热轮中位数增加 11.70 ms（10.4%），峰值增加 0.64 MiB。增加了目录内存、限定信息投影、传输和校验成本。这个批量任务包含逐项读取详情与选择校验，不能据此推算单次列表交互延迟。未测超长修订链、刻意大量撞名、更大规模或发布版长时负载。

Chromium 使用真实浏览器键鼠事件，文件选择器与通知、时钟及网络先后由夹具控制，文件读写及 Rust 宿主真实执行。WKWebView 使用 AppKit 的原生按下、松开及按键，起拖与放下中段在 WebKit 内派发。未覆盖系统级完整拖放、真实系统文件对话框、剪贴板和权限弹窗。仅观察到的变化及执行时仍可核实的依据可触发拒绝。未观察的中途往返不能一概识别。起拖前 Escape 无新增定义。未重测物理双机、Windows、Linux、WSLg、安装升级、签名与公证。未修改日常工作区、安装版、远端、PR 或 CI。

**合并建议。** 本轮四项通过本机验收，可进入代码审查。首次记录时 Git HEAD 尚不包含这份工作树。后续归档见页首，CI 与各平台安装验证见[当前审查候选](https://github.com/Firstmeridian/listcove/pull/1)。旧包和旧 CI 均不能代表本轮候选。

## 干净检出复跑

要复原本页的精确测试集合，请检出 `75fd33b`。按[环境说明](../workflow.md#开发命令与环境)准备依赖、Chromium、IPv4 组播接口及 macOS 桌面会话。使用兼容的缓存浏览器时设置 `LISTCOVE_CHROMIUM` 指向可执行文件。以下从源码根、同一终端运行。先执行 `unset LISTCOVE_WORKSPACE LISTCOVE_TOKEN`，再按[上轮命令](reliability-boundaries.md#干净检出复跑)执行 `npm ci` 至 `export LISTCOVE_FORM_DRIVER=...`，包括静态检查、Python、详情、变异和 Rust 扩展。指定 `CARGO_TARGET_DIR` 时从其 `debug/examples` 复制刚构建的驱动。`CHECK_DIR` 必须是新建的目录。

```sh
unset LISTCOVE_WORKSPACE LISTCOVE_TOKEN
main34='同题行归属 ·|系统入口与真实清单 ·|同题文件归属 ·|另存请求送达前 · 清单改名|失效附件 · 重读(前|后)|重排在途只调整唯一名称|同名清单换组 · (发令前|发令后)|排列已派发后清单改名|跨越拖动阈值 · (查询期间改备注|查询前起拖|查询期间改名|无刷新)|拖动来源 · 并发重排 · 仅备注'
more='新增同名清单 ·|限定名交换后又换回|选清单按住|详情先于目录|在途出现同名清单|同名清单换组 · (下移发令后|交换又改回)|跨越拖动阈值 · (松开后才返回|查询期间重排|查询期间改标题)|失效附件 · (读取失败|另一附件)|唯一清单只移组|移除被拒也冻结|清单明确选组|按住分类入口时新增同名清单'
twenty='切库核对 · 单窗口恢复后搜索|切库核对 · 搜索和恢复交错 · 目录|拖动来源 ·|复制回执 ·|选路径时已跨月但时钟回执迟到 · pinned|选路径时已跨月且时钟先到 · (calendar|pinned)'
seventeen='日历中(同日|跨午夜)只改备注|恢复工作区 ·|首次修改(步骤|重复间隔)时收到清单改名|确认后撤下单次邀请|(确认移除|移除步骤) · 按住空格期间清单改名|保存回执丢失后重试仍保留后来输入的未确认名称'
cross='文件目标核对|选择备份路径时恢复|回收站恢复后|只变更分组|只调整唯一|选区复制等待回执|固定筛选收到|按下的任务移出|鼠标按下前已收到|选路径期间系统换区|旧回复最后到'
pick='附件选路径时|另存请求送达前|详情确认送达前改名'
local_cases='邀请等待回执|同快照换写入者 · 本机'
edges='按住拖柄时旧行|详情先到时不把|未保存的同名清单|限定路径文字未变'
late='失效附件 · 旧读取迟到'
lead='详情早于目录 · 连续移组'
shasum -a 256 "$LISTCOVE_FORM_DRIVER" dist/index.html dist/assets/* > "$CHECK_DIR/assets.sha256"
PLAYWRIGHT_JSON_OUTPUT_FILE="$CHECK_DIR/list.json" npm run test:ui -- --list --reporter=json
listcove_verify_group() {
  PLAYWRIGHT_JSON_OUTPUT_FILE="$CHECK_DIR/$1.json" npm run test:ui -- --forbid-only --fail-on-flaky-tests --reporter=list,json -g "$2" &&
    shasum -a 256 -c "$CHECK_DIR/assets.sha256"
}
listcove_verify_group main34 "$main34" &&
listcove_verify_group variants "$more|$edges|$late|$lead" &&
listcove_verify_group twenty "$twenty" &&
listcove_verify_group seventeen "$seventeen" &&
listcove_verify_group cross "$cross" &&
listcove_verify_group pick "$pick" &&
listcove_verify_group local "$local_cases" &&
python3 scripts/verification/pr_check.py ui npm run test:ui -- --forbid-only --fail-on-flaky-tests --reporter=list,json &&
python3 tests/native/macos/enter.py --receipt "$CHECK_DIR/wk.json" &&
shasum -a 256 -c "$CHECK_DIR/assets.sha256" &&
python3 scripts/verification/list_directory.py "$LISTCOVE_FORM_DRIVER" > "$CHECK_DIR/workload.json"
```

用本轮回执核对源码、完整收集与执行集合、每项尝试次数、定向范围及本次原生驱动。换机器后新编译的产物只要求在同一次验收中相符。固定清单用于本轮，下一候选有意增删场景时需核对具体差异。

```sh
python3 - <<'PY'
import hashlib, json, os, subprocess
from pathlib import Path

root = Path(os.environ["CHECK_DIR"])
def load(name):
    return json.loads((root / (name + ".json")).read_text())

def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

record = json.loads(Path("docs/verification/receipts/list-targets-macos.json").read_text())
paths = sorted(Path(s) for s in subprocess.check_output(
    ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], text=True
).split("\0") if s)
files = {p.as_posix(): sha(p) for p in paths if p.parts[0] != "docs" and p.suffix != ".md"}
assert files == record["candidate"]["files"]
manifest = "".join(f"{h}  {p}\n" for p, h in files.items())
assert hashlib.sha256(manifest.encode()).hexdigest() == record["candidate"]["sha256"]

def cases(name):
    data, found = load(name), {}
    assert not data["errors"]
    def visit(suites, prefix=()):
        for s in suites:
            here = (*prefix, s["title"])
            visit(s.get("suites", []), here)
            for entry in s["specs"]:
                title = " › ".join((*here, entry["title"]))
                assert title not in found
                found[title] = entry["id"]
                test, = entry["tests"]
                assert test["expectedStatus"] == "passed"
                if name != "list":
                    attempt, = test["results"]
                    assert test["status"] == "expected"
                    assert attempt["status"] == "passed" and attempt["retry"] == 0
    visit(data["suites"])
    assert len(set(found.values())) == len(found)
    return found

all_cases = cases("playwright")
assert all_cases == cases("list") == record["collection"]["passed_once"]
for key, group in record["groups"].items():
    part = cases(key)
    assert part.items() <= all_cases.items() and set(part.values()) == set(group["ids"])
for key in ("ui", "detail", "rust", "python"):
    suite = load(key)
    assert suite["exit_code"] == suite["failed"] == suite["skipped"] == suite["retries"] == 0
    assert suite["collected"] == suite["passed"] == record["suites"][key]["passed"]
required = load("ui")["required"]
assert len(required) == 6 and not load("ui")["required_errors"]
assert all(len(values) == 1 for values in required.values())
wk = load("wk")
assert set(wk["cases"]) == set(record["native"]["cases"])
assert wk["driver_sha256"] == sha(Path(os.environ["LISTCOVE_FORM_DRIVER"]))
assert wk["driver_sha256"] == load("workload")["driver_sha256"]["new"]
assets = {Path(p).name: h for h, p in (s.split("  ", 1) for s in
    (root / "assets.sha256").read_text().splitlines()) if p.startswith("dist/assets/")}
assert assets and wk["assets"] == assets
print(len(files), len(all_cases), len(required), len(wk["cases"]), "OK")
PY
```

如需复验修复前的拒绝与放行，可用 `b07d30d` 获得 `9ec8c59a3d4b…` 对应的源码，复跑本页测试请用 `75fd33b`。核对清单后单独构建其生产前端和 Rust 驱动。用本轮测试，将 Playwright 静态服务指向旧 `dist`，`LISTCOVE_FORM_DRIVER` 指向旧驱动。运行 `main34` 与 `variants` 的并集，按回执中每项的 `baseline_repo` 比较。修复前这一组预期非零退出。只对新驱动复跑工作量脚本无需旧包，做同库对照可另传 `--baseline 旧驱动路径`。
