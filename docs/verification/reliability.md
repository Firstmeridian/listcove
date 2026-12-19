# 任务详情与日历可靠性复验

[后续交互与同步复审](interaction-safety.md) · [六个反例和四项对照的逐例结果](receipts/reliability-local.json) · [独立 PR 验证](#pr-checks) · [结项复审与边界](#review) · [缺陷台账](../bugs.md#bug-0065)

## 1　生产基线与判据

2026-12-19 在 macOS 26.1 arm64、CLT 26.2、Node 24.23.0、npm 11.21.3、Rust/Cargo 1.100.1 执行。Playwright 1.65.2、Chromium 148.0.7778.96（本机缓存 1223）、zh-CN、Asia/Hong_Kong、1040 × 760、单 worker、无重试。测试替换 WebView 通道和系统文件选择器，业务请求由真实 Rust 宿主执行，每例新建工作区，重启复用原目录。固定时钟只用于业务时间。

开工分支 `dev/desktop-implementation` 与审查基线 `a42c59a7959388bce54468aeb5dfc6d6e743362e` 相同。唯一已有改动为本机忽略规则。产品源码和依赖均未改动。原始五例先单独复核，分别在确认入口缺失两次、添加禁用、原任务失焦两次处失败。首次缩短等待时遇到的冷启动超时已排除。下表为纳入仓库后通过实际回读判定的结果，复跑仅需仓库中的文件。

| 场景与关联 | 操作与通过条件 | 基线首次偏离 |
| --- | --- | --- |
| D1 · [BUG-0065](../bugs.md#bug-0065)，LC-02、17 | 本地选 C，外部移到 B，确认 B 填步骤，移回 A。核对 A 前禁止步骤、附件、规则，保留 C，核对后步骤和真实附件各一份 | 无核对，三项可写 |
| D2 · 同上，改名政策 | C 遮住原归属，A 改名为 D，任务版本未变。显示 D 并要求核对，同名时区分 ID | 无核对，三项可写 |
| D3 · [BUG-0066](../bugs.md#bug-0066)，LC-01、02 | 先删 A 再打开，填步骤，仅存备注。保留草稿，继续添加，重启仍未归属 | 错误要求核对，三项禁用 |
| D4 · BUG-0065，待核对政策 | 只把 D1 改为看到 B 后未确认，移回 A 仍须核对 | 同 D1 |
| C1 · [BUG-0067](../bugs.md#bug-0067)，LC-11、17 | 香港 11 月 30 日 23:59，键盘打开非默认清单任务，只存备注，11 月计划查询完成后聚焦原任务 ID | `day-2026-11-30` |
| C2 · 同上 | C1 保存前推进至 12 月 1 日 00:01，页眉更新，仍选 11 月 30 日，最终聚焦原任务 | `BODY` |

[步骤与归属](../../tests/ui/steps.spec.mjs)逐次核对外部提交后的元数据、详情、版本和历史。禁用时检查真实命令数，过期附件用不存在的文件验证拒绝顺序。允许后重启检查实际内容，附件另导出比对。四条近邻中，打开后删除再核对、未观察到 B、始终可见且无草稿时改名再仅改分组均通过。已有步骤草稿时改名也误放行，未到后续备注断言。[同日](../../tests/ui/forms.spec.mjs)和[跨午夜](../../tests/ui/time-zones.spec.mjs)复用[受控月查询](../../tests/ui/calendar-return.mjs)。两例最初均回到任务，随后刷新，任务仍在，重启后 ID、清单、原日期、新备注与回执一致。实际收集 10，3 通过、7 失败、0 跳过，13.395 秒。独立预览复跑同结果，10.5 秒。

在[锁定工具链](../workflow.md#development-entry)与[浏览器](ui.md#重现)就绪后，从仓库根目录执行。先核对六个标题和四项归属对照再运行。

```sh
npm ci
cargo build --locked -p listcove-host --example form_driver
cases='确认 B 后移回|看见 B 后未确认|草稿 C 遮住|打开时已未归属|日历中同日只改|日历中跨午夜只改|归属对照'
npm run test:ui -- --list steps forms time-zones -g "$cases"
LISTCOVE_TEST_PRODUCTION=1 npm run test:ui -- steps forms time-zones -g "$cases"
```

基线 SHA-256 用于核对本轮实际资源。不同工具路径或平台的调试二进制可能有不同摘要。

| 资源 | SHA-256 |
| --- | --- |
| Cargo.lock | `5bf90b1609869b238a1413fde0f215b78fce9d3932f29c0219aa37c12582f9a6` |
| package-lock.json | `0441e51ea35abb0e377a632387b5e03850d498a05499ef5dc80b29247a79c20f` |
| 生产 JS | `c1f0f9c4f9b0870954f578ce0dde90767c31e3a28a3b152cc8c15255a0448233` |
| CSS | `372e32c38d3331340619736c59e054b40d49469b0c4dfde4260ef5d07b7d3fb1` |
| form_driver | `58d07042b18cb73a060debdaf6a52e690320f329343cdcaa5efd600a154fac48` |

要看首次偏离，在包含分支历史的检出里以 `git archive 63f94f06d65b5d6696a82e49059e424b909b71c4` 解包到单独的空目录，在那里运行上述命令。该提交仅新增测试与文档。`git diff a42c59a 63f94f0 -- src crates src-tauri Cargo.lock package-lock.json` 为空。当前目录执行相同命令核对修复后结果。不要让 `LISTCOVE_FORM_DRIVER` 指到另一版驱动。

审查前的历史对照显示，D3 在 `88f7728` 允许，`47a2bf7` 首次使用缺失的未归属标志作判断后误拦。C1 至少在 `02fd601` 就落到日期格。更早版本没有相同的确认操作，无法证明 D1 曾经通过。本次直接重跑的旧产品为 `a42c59a`，没有把四版历史观察算成本轮执行。

<a name="detail"></a>

## 2　任务详情与并发保护

[读写边界](../../src/task-command.ts)检查 ID、版本、归属、时区和编辑字段。[局部转换](../../src/detail-session.ts)区分有效、已知未归属和等待元数据，分别保留用户接受的目标、待核对标记与本次主动提交的目标。延迟的成功回执只能推进自身前提仍然成立的字段。旧会话不会关闭新详情。默认读取和 MCP 的返回范围不变。[数据契约](../implementation/02-data-sync-mcp.md) · [核心](../../crates/core/tests/workspace.rs) · [宿主与 MCP](../../crates/host/tests/contract.rs)

- Rust `a95be0d`，锁文件及 CSS 同基线。此阶段生产 JS 为 `aced73ee5b38d28d50d52afb7b60603ec5eff501bf01d4cae58a823640f45043`，驱动为 `691f44c2a14a20ddf5de42ada71be66257309ef8756bf4cc9870ca1a2e35c5ef`。格式、类型和全工作区 Clippy 通过。常规 Rust 72 通过，默认忽略 3 项，另行显式执行均通过，含同机 mDNS、传输和性能样本。
- `npm run test:detail` 初始 4 项通过，类型反例由 `npm run check` 收集。首轮扩大复验 119 项通过（144.514 秒，排除 C1、C2）。补齐反向时序后 `LISTCOVE_TEST_PRODUCTION=1 npm run test:ui -- steps detail editor-drafts revisions task-history forms --grep-invert '日历中同日只改备注'` 实收 92，全部通过，114.906 秒。两次均无重试与跳过，测试有重叠。
- D1、D4 先见 B 再回 A，核对后真实文件与步骤重启各一份，草稿 C 未提交。D2 识别改名与同名。D3 保存备注后可继续向未归属任务添加步骤。四项近邻也通过。另查按住确认期间移回、放弃提示下继续输入、目录与详情反序、删标签与真实解绑、主动重选、附件后立即增改步骤、选文件期间删除或移动、迟到回执、历史与生成的独立保护。
- [七入口](../../tests/ui/detail-writes.spec.mjs)各对有效清单和未归属执行。核对前零请求，核对后 14 次实际请求均带双前提，每次分别改旧其中一个，共 28 次 `stale_version`，工作区版本未推进。核心另核对文档头、历史、附件落盘和不存在路径的拒绝顺序。成功后读回步骤冲突、规则与真实附件。[交错补读](../../tests/ui/detail-recheck.spec.mjs) 9 项另跑 9.9 秒，失败重试与旧目录均不能提前解禁。
- [调用计数](../../tests/ui/detail-session.spec.mjs)从打开历史面板后计增量，顺序为 `workspace_meta / get_task / history`。30 次逐键输入为 0/0/0，连续添加三步为 3/3/3。每组 12 次通知，无关任务改变为 1/1/0，版本未变为 1/0/0，同任务改备注为 1/1/1。只有编辑版本变化才更新已展开历史。补读失败由用户重试，另有回执与读取版本无法排序时的重新读取。

### 详情读取成本

准备上节两版驱动后，在候选根目录运行 `python3 scripts/verification/detail_projection.py "$OLD_DRIVER" target/debug/examples/form_driver`，其中 `OLD_DRIVER` 指向基线检出构建的驱动。脚本对同一临时库按旧、新、新、旧交替，每进程每项预热 1 次，每版每项测 6 次，计时含 stdio 和 JSON，逐次比较完整内容、标签顺序和版本。SQLite 3.54.1 旧查询先扫标签目录再遍历关联，现按每个关联 ID 查索引并保留原顺序。

本机调试版的一次独立复跑，目录大小和关联数都为 8、128、512、1024 时，中位毫秒分别从 0.097、2.184、29.373、112.447 变为 0.104、0.408、1.463、3.045。目录 1024 项、关联为 0 和 1 时从 1.806、2.130 变为 0.170、0.109。另一次定位实验中，1024 全关联的 SQL 虚拟机步数从 4,216,886 降到 20,546。单机小样本有波动，不据此推断所有设备或全工作区操作的耗时。

<a name="calendar"></a>

## 3　日历最终焦点

[日历](../../src/calendar.tsx)按打开会话记住日期或无日期、维度、任务 ID。通用弹窗不再同时替日历已有任务决定焦点。若有效查询已有相同 ID 和保存版本，立即使用该结果。否则等关闭后的有效工作区读取及相应范围的查询。相同修订不强制重查。加载时旧行不可操作，失败时键盘可原位重试。用户另选落点、切页或打开弹窗后不再接管焦点。

```sh
LISTCOVE_TEST_PRODUCTION=1 npm run test:ui -- calendar-focus forms time-zones revisions read-recovery -g '日历|calendar|无日期|无截止日期|改期到下月'
```

- 阶段 3 的 `2a3f0be` 有 [15 个返回场景](../../tests/ui/calendar-focus.spec.mjs)，加 forms 和 time-zones 中的 C1、C2 共 17 个。单测这组可用 `calendar-focus forms time-zones -g 'calendar-focus|日历中同日只改|日历中跨午夜只改'`。以 `92bb881` 资源和本组测试对照，6 通过、11 失败，59.8 秒。通知先到且已完成月查询的路径原本即可通过。任务仍在但读取尚未结束时，旧实现会丢失焦点，元数据失败还可能开放旧行。
- 首个修补在原来的 28 项通过后，新增的两种 Esc 顺序均复现等待中和最终焦点为 `BODY`。一是提交后暂扣回执，二是请求送达前关闭、核实旧修订并回到原行，再放行保存。现在前者等待工作区事实，后者在下一次刷新时只接续仍有焦点的行。
- 本机生产 JS SHA-256 `8e2c44aea16a39a4348d1f91b3358ac5fbff3839c2e849d97b6f8d9bcbc118d6`，驱动同阶段 2。上述命令 31/31，34.690 秒，无重试或跳过。C1、C2 都在所选的 11 月 30 日按 ID 回到原任务，新备注与重启读回相同。另验同名、无日期、取消、改期到下月、任务移回、旧查询后到、两种读取失败和主动移焦。通知先行且月查询已结束或仍在途，重复相同修订通知都只查一次月数据。五个审查原例独立复跑 5/5，4.5 秒。
- 当时的 17 个日历场景和 8 个详情场景以同一份生产资源各连续两轮，50/50，39.2 秒，无重试。复跑可在首节选择器前增加 `calendar-focus|`，把 `calendar-focus` 加入文件列表并追加 `--repeat-each=2`。结项复审增加两例后，日历返回组为 19 项，上方含周边场景的命令为 33 项。

<a name="sequences"></a>

## 4　回执时序、操作序列和辨别力

阶段 4 产品 `e8b73e1`，测试截至 `9357b9a`，生产 JS SHA-256 `c8989cbfc6d281e4649139188bb5fc32e4f077cc558722facac0d5c95d55afe0`，CSS 与锁文件同基线，驱动同阶段 2。复用首节环境。下列专项命令用于定位单项，全量检查无需再重复运行浏览器子集。

```sh
cargo build --locked -p listcove-host --example form_driver
cargo test --locked -p listcove-host --test contract desktop_and_direct_replays_keep_their_own_receipts_and_later_edits
npm run test:detail
npm run test:mutations
LISTCOVE_TEST_PRODUCTION=1 npm run test:ui -- detail steps editor-drafts revisions task-history
```

### 实际顺序与业务效果

[测试通道](../../tests/ui/transport.mjs)按页面、操作和输入匹配。执行前暂扣请求、提交后暂扣或丢弃回复、观察交付各有独立信号。测试在 finally 释放等待，关闭和重启注销控制。超时、匹配失败和宿主拒绝都有[独立检查](../../tests/detail/transport.test.mjs)。直接调用宿主不消耗页面控制。

| 入口与顺序 | 实测与对照 |
| --- | --- |
| [通知与原写入](../../tests/ui/detail-order.spec.mjs) | 保存新归属 → 12 次通知 → 详情刷新 → 回执，共 2 次元数据、1 次详情。回执先到，暂停自动刷新定时器并实测零读取，再通知和恢复计时，共 1 次元数据、1 次详情。两者均保留步骤并按新清单和任务版本提交。6 条在首次候选连续三轮 18/18，18.896 秒。 |
| 同上，执行前移动或改名，V2 旧读取迟到 | 已发出的两项前提不变。宿主拒绝旧请求，修订、任务和历史不动。核对后操作成功并重启。旧读在新读之后或关闭重开后送达，新版本和输入不倒退。 |
| [两窗口重试](../../tests/ui/detail-retry.spec.mjs)，LC-07、BUG-0070、0071 | `a42c59a` 实测 A→B→A 后再次保存，界面发新键和 V3，重启为 B，历史 3→4→4。新版原键、原文和 V1 完全相同，退回的仅是 V2 回执，当前和重启仍为 V3 的 A，历史 3→3→3。后台刷新无新增写入。另测已有更新后才送达 V2，旧版显示 B，新版显示新备注，继续改标题和加步骤成功。 |
| 同上，BUG-0072、0073、0074 | `2a3f0be` 的新清单在途和回执前另改备注两例均误拦，改名及观察到往返两例正确阻止。独立复审在中间 JS `e4146537` 发现确认旧保存后再改标题会夹带旧备注，3/3 重启仍为 B。最终请求只写后改字段。相同输入被双方改动时保留草稿并停止普通保存。再验同名本地草稿、U+0085 输入和只改备注保留 U+FEFF。 |
| [Rust 客户端与重启](../../crates/host/tests/contract.rs) | 同一工作区的 `ui`、`ui/save` 分别复用相同键，检查 `command_receipt` 中的客户端、操作、键和结果。各自异文拒绝，同文回放，重启前后原生文档头不变，每个任务只有创建、改 B、改回 A 三条事件。 |

要复现两条旧版错误，在有分支历史的候选检出根目录运行以下命令（macOS 的 zsh 或 Bash）。将测试复制到临时解包的旧仓库，同时构建旧界面和旧驱动。预期两例失败，首例会继续到重启后比对。可在核实输出路径后回收临时目录。另在候选根目录直接运行最后一行检查修复。

```sh
(
  set -eo pipefail
  old="$(mktemp -d)"
  echo "$old"
  git archive a42c59a | tar -x -C "$old"
  cp tests/ui/{fixture,transport,detail-retry.spec}.mjs "$old/tests/ui/"
  cd "$old"
  unset LISTCOVE_FORM_DRIVER CARGO_TARGET_DIR
  npm ci
  cargo build --locked -p listcove-host --example form_driver
  LISTCOVE_TEST_PRODUCTION=1 npm run test:ui -- detail-retry -g '另一窗口把|迟到的保存回执'
)
```

本机已按上段重建旧界面和旧驱动，使用相同锁文件和已缓存的 npm 包（`npm ci --offline`），JS 与首节一致，另一路径下的调试驱动 SHA-256 为 `4acdf10522aa2e95f494741b603b16b205fad1b8360ebd28ac5d93f0e761296b`。两例均在预期业务断言失败，首例明确记录版本、键改变和重启后 4 条事件。

### 序列和变异

[序列试点](../../tests/detail/sequences.test.mjs)从有效、已知未归属和资料待定三种状态出发，以业务事实生成可行意图。按长度递增枚举最多三步，逐前缀尝试独立写入和检查双前提。七类操作共 49 种相邻两步，删除后不能再删除或改名，确认或重开后不能立即确认，实际覆盖其余 45 对。另有指定的长序列、未观察的中间变化、改分组、保存成功、拒绝、丢回复与重放。确定性生成，无随机种子。638 个前缀本机用时 5.520 毫秒。Node 24.23.0 合计 14/14，78.530 毫秒，含类型边界的运行时反例、八类输入与夹具测试。静态反例由构建中的 TypeScript 检查。

[局部变异脚本](../../tests/detail/mutations.mjs)在临时目录复制实际模块与同一组测试，每次只引入一个错误。要求指定断言在指定最短路径失败、另一条保持通过、恢复后两条通过。缺失测试、脚本异常和无法加载模块不能算检出。下表耗时包括子进程启动。

| 修改 | 实际执行及首次偏离 | 结果 |
| --- | --- | --- |
| 回到最初清单就解除核对 | `active → move → move`，已见 B 又见 A，未确认却获得可写版本 | `return-to-origin` 检出，94.3 毫秒 |
| 一收到刷新就阻止 | `active → notes`，只改备注应给新版本却无可写前提 | `unrelated-refresh` 检出，91.7 毫秒 |
| 还原 | 相同两个测试、相同顺序 | 2/2，87.4 毫秒 |

### 桌面与完整检查

- [macOS 原生回执](receipts/reliability-macos.json)包含生产资源、驱动与原生二进制摘要、WindowServer PID、真实 WKWebView、两项任务 ID 和重启读回。按[原生窗口命令](native.md#复验)复跑。窗口创建 → MCP 读到该 ID → MCP 创建另一任务 → 窗口无需手动刷新即可打开 → 只改备注 → 关闭后用驱动重开，两条记录一致，闰秒截止与提醒原值保留。另执行 `python3 tests/native/macos/enter.py`，WebKit 21622.2.11.11.9，5/5，只有标题框触发一次保存。
- 前一版 54 个专项场景各两轮，108/108，106.746 秒。独立复审随后发现 BUG-0073、0074 和未保存草稿同名的遗漏，补测再修复。最终 `LISTCOVE_TEST_PRODUCTION=1 npm run test:ui` 实收 185/185，206.276 秒，零失败、跳过及重试。Rust 格式、全工作区 Clippy、前端格式和类型通过。阶段 2 的输入偶发失败见 [BUG-0068](../bugs.md#bug-0068)。以上运行的场景有重叠，不累计为覆盖数。
- 浏览器能控制两页共享宿主的时序，无法替代双机、系统文件选择或平台安装。原生验收独立检验实际通知路径。以上结果不外推为全部设备或长期质量趋势。

<a name="pr-checks"></a>

## 5　独立 PR 验证

[工作流](../../.github/workflows/pr.yml)只响应 `pull_request`，以只读权限在 Ubuntu 24.04 干净检出 GitHub 生成的合并提交，核对实际检出和 PR 分支各自的 SHA。安装系统依赖、中文字体、锁定的工具链和依赖，使用本轮构建的驱动。桌面安装升级仍由[推送工作流](../../.github/workflows/desktop.yml)负责。没有改变分支保护。

Linux 使用 Python 3.12，Playwright 1.65.2 下载的 Chrome Headless Shell 为 159.0.8154.6（1255），Mac 对照使用 Python 3.14.2、Chromium 148（1223）和独立的 WKWebView。两端浏览器均使用香港时区。锁文件和通过作业的生产 JS、CSS 与相应的 Mac 版本一致，调试驱动各自核验。下表中的作业均来自 [Draft PR #1](https://github.com/Firstmeridian/listcove/pull/1)。

| PR 提交 → 实际检出 | 本轮观察 | 作业 |
| --- | --- | --- |
| `94b83b4` → `c1e42d3` | 在测试专用副本令回到 A 自动解除核对。仅 `trial-D4-return-to-origin` 于 `active → move → move` 断言失败。详情实收 15、通过 14、失败 1，进程退出 1，UI 185/185 | [预期失败](https://github.com/Firstmeridian/listcove/actions/runs/50465505963/job/155714652706) |
| `1f6201a` → `460ae6a` | 移除一次性故障注入。详情 14/14、UI 185/185。新增三项报告自检，覆盖缺失结果、全跳过及命令失败 | [恢复通过](https://github.com/Firstmeridian/listcove/actions/runs/50466365663/job/155717317016) |
| `e975d8b` → `0d9f97f` | 本机 UI 205/205，Linux UI 204/205。旧行测试在第 635 行等不到可点击行。该次未执行后续 Clippy、变异、详情及资源摘要步骤 | [时序失败](https://github.com/Firstmeridian/listcove/actions/runs/50467694161/job/155721445543) |
| `43de4d5` → `2bfd9f6` | 只改夹具和旧行对照。Python 11/11、Rust 75 项中 72 通过 3 忽略、UI 206/206、详情 16/16。两项变异检出且恢复通过，格式、类型和 Clippy 通过 | [复验通过](https://github.com/Firstmeridian/listcove/actions/runs/50468643025/job/155724380640) |

[各次提交、工具、归档、实际收集与耗时](receipts/reliability-pr.json)由作业日志和下载的报告交叉核对。各次均零重试，常规 Rust 跳过性能、传输基准和真实组播三项，其余已运行套件零跳过。[报告工具](../../scripts/verification/pr_check.py)保留原始日志、结构化结果及 Playwright 报告，Actions 归档保存 14 天。UI 时间含类型检查和生产构建，本机浏览器的 Playwright 时间单独记录。本轮 Linux 通过作业的 UI 步骤为 261.016 秒，详情为 0.317 秒。

**时序失败复查**　在旧版暂停切页回调，连续三次见到主区域已禁止操作，当前导航仍为「全部任务」，旧行却通过了可见性断言。此时删除清单，放行后新查询正确返回空，详情请求为零。这一路径可解释 CI 的超时，CI 本身没有记录那一帧的 DOM。现在 [jump](../../tests/ui/fixture.mjs) 等切页提交，[旧行用例](../../tests/ui/revisions.spec.mjs)另等目标清单实际查到指定 ID 后才删除。点击仍可见的旧行，详情读取带原范围且被拒，改从未归属清单进入后才可保存，重启回读正确。反向用例在清单查询送达前删除，验证等待中无法操作、完成后无行。连同同名、勾选、恢复等八例各三轮 24/24，26.3 秒。未增加固定等待或重试次数。

干净 Git 检出后，在[开发环境](../workflow.md#development-entry)中按以下顺序执行。已有兼容的 `LISTCOVE_CHROMIUM` 时可省略安装浏览器。生产界面命令已经执行类型检查和构建。日常复核辨别力用 `test:mutations` 即可。要复现最早的作业失败，分别在空目录解包 `git archive 94b83b4` 与 `git archive 1f6201a`，各执行 `npm ci`。仅在前者执行该版本 `.github/workflows/pr.yml` 中 `Exercise the D4 negative control in a test-only copy` 的脚本，再分别运行 `npm run test:detail`。Mac 已从两份归档复跑，前者 14 通过、仅指定断言失败，后者 14 通过。无需重推故障版本。

```sh
npm ci
cargo fetch --locked
npx playwright install chromium
npm run format:check
cargo fmt --all -- --check
python3 -m unittest scripts.platform.test_candidate scripts.platform.test_webview_runtime scripts.verification.test_pr_check
cargo test --locked -p listcove-core -p listcove-host -p listcove-lan
cargo build --locked -p listcove-host --example form_driver
LISTCOVE_FORM_DRIVER="$PWD/target/debug/examples/form_driver" LISTCOVE_TEST_PRODUCTION=1 npm run test:ui -- --forbid-only --fail-on-flaky-tests
cargo clippy --locked --workspace --all-targets --features custom-protocol -- -D warnings
npm run test:mutations
npm run test:detail
```

<a name="review"></a>

## 结项复审与适用边界

独立复审核对了产品代码、失败断言、事件顺序、报告有效性及相邻入口。下列对照均进入正式测试。历史对照沿用第 4 节的临时解包方法，改用 `9357b9a`。将候选的 `tests/ui/{calendar-focus.spec,detail-refusal.spec,detail-retry.spec,editor-drafts.spec}.mjs` 放入解包目录下的 `tests/ui/`。按第 1 节准备依赖及驱动后，在新旧两个目录分别执行。

```sh
LISTCOVE_TEST_PRODUCTION=1 npm run test:ui -- calendar-focus detail-refusal detail-retry editor-drafts \
  -g '修饰键|明确拒绝|录入时区|原标签被删除|编辑期间删除|重放等待中'
```

本机重建了阶段 4 的旧资源，核对两版 Rust 源码及锁文件相同后共用同一独立驱动。旧版 18 项中 4 项通过、14 项失败（43.381 秒），候选在全套中同名 18 项全部通过。这 14 项包含同一缺陷的多种变体，首次偏离包括提示缺失与拒绝原因不明。具体错误与读回结果分列于[本机对照](receipts/reliability-local.json)和缺陷台账。

| 首次发现的缺口 | 反向检查与处理 |
| --- | --- |
| [日历](../../tests/ui/calendar-focus.spec.mjs)单按 Shift 最终停在日期格。阶段 3 的取消逻辑过宽 | `1110dc6` 区分修饰键、真实移焦及点击已有焦点。19 个日历返回场景全部通过 |
| [独立操作](../../tests/ui/detail-refusal.spec.mjs)四种明确拒绝仍要求核对，超长步骤只提示字段无效。丢回复对照通过 | `2c771e5` 在说明拒绝原因后允许纠正。另测 2049 字节步骤拒绝、2048 成功和真实附件丢回复。[BUG-0076](../bugs.md#bug-0076) |
| [时区](../../tests/ui/detail-retry.spec.mjs)在分字段保留草稿后仍共用一个时区。六例中四项失败，两项通过 | `e6e8f0b` 分别保留截止和提醒的时区、当地输入及原值。香港 18:00 在换区重试后写入 10:00Z，清空再按 UTC 重填才写入 18:00Z。三组修补联合复测 19 例两轮 38/38，31.6 秒。[BUG-0075](../bugs.md#bug-0075) |
| [新增与详情](../../tests/ui/editor-drafts.spec.mjs)选择标签后标签被删除，`a42c59a` 已有两项失败。含重试的四项在 `e6e8f0b` 为三失败、一通过 | `e975d8b` 区分删除、真正解绑与未知 ID，重试保留原文。第一版在重放期间删除仍误拦，现用新观测对应的目录。相邻 13 例两轮 26/26，33 秒。8、128、1024 个标签分别核对目录只遍历一次，三次选择复用该目录。[BUG-0077](../bugs.md#bug-0077) |

**最终本机对照**　产品 `e975d8b`，仅测试随后更新至 `43de4d5`。第一次本机全量执行期间另一个 Cargo 命令重新链接了同名驱动。为固定运行资源，在隔离目录从 Git 解包源码、按锁文件装依赖并构建独立驱动。该目录先跑 205/205（228.537 秒），随后更新两个测试文件，逐一核对全部 191 个受版控文件与 `43de4d5` 的文件内容一致。最终 UI 206/206（224.960 秒），包含第 1 节十项，零失败、跳过或重试。驱动运行前后 SHA-256 一致。[两版资源与断言、调用耗时样本、常规 Rust 与 Python 结果](receipts/reliability-local.json)

- 本机 Node 详情 16/16，73.636 毫秒，638 个前缀与 45 对相邻操作。误放行、误拒绝及恢复分别用时 89.2、88.3、87.3 毫秒。Rust 常规 72 通过、3 忽略，三项在阶段 2 另行通过，之后 Rust 源码和锁文件无变化。Python 11/11。格式、Clippy 和类型检查通过。
- [最终原生回执](receipts/reliability-final-macos.json)中的窗口 PID 为 33241，前端 JS 与独立构建相同。窗口与 MCP 双向读写、通知自动刷新、两条任务重启按 ID 读回、闰秒时刻保持及原生按键 5/5 通过。安装、升级与 WSLg 另查 [PR #1](https://github.com/Firstmeridian/listcove/pull/1) 所列同一提交的桌面作业和安装包。双机和通知横幅仍按[现场版本](physical-lan.md)及[提醒记录](mac-reminders.md)判断，本轮没有重做跨机、人工横幅或原生文件选择器实测。
- 重点跟踪三条有持久化影响的重试路径。基线 [BUG-0070](../bugs.md#bug-0070) 会额外覆盖备注，阶段 4 修补期间 [BUG-0073](../bugs.md#bug-0073) 会夹带旧值，结项复审 [BUG-0075](../bugs.md#bug-0075) 会错写时刻。三条已验证修复，不自动推断旧数据原意。D1、D4 影响同一任务的归属核对，未观察到跨任务写入。未显示的中间变化不追溯，结果未确认时保留原表单，目标或同一字段在另一端也有改动时，先复制需要的输入再重新打开核对。[当前已知局限](../bugs.md#当前已知局限)
- 这五个阶段的结论限于上述版本和触发顺序。同一规则复发、已证实的新回归、历史遗漏和来源未定项按首次发现阶段在台账跟踪。单轮结果不足以判断长期趋势。
