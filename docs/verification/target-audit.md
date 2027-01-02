# 清单归属修复后的独立复审

2026-12-30，macOS 隔离工作区。[缺陷和复盘](../bugs.md#bug-0138) · [逐项回执](receipts/target-audit-macos.json) · [交接包的 34 项及另换顺序的 49 项](list-targets.md) · [PR #1 的实际合并预览、CI 和分发包](https://github.com/Firstmeridian/listcove/pull/1)

## 复审对象

| 检查点 | 核对方式 |
| --- | --- |
| `f3a8ec5` | 原 Git HEAD，只用于追溯旧行为 |
| `b07d30d` | [切库与二次合并等五组修复](operation-continuity.md)。当时包含未跟踪文件的 `9ec8c59a3d4b…` 源码，248 项含文档文件摘要 `7e0e654f9e627c7d1f96b963224cdfb476bafa9637a4004722dd6fc6a9e7c9ca` |
| `75fd33b` | 本次复审起点，即同名清单、系统名称、起拖和附件重读四项修复。194 个非文档文件与[原回执](receipts/list-targets-macos.json)逐一相同，含文档 256 项摘要 `d6e82ce96ab8d0e48b358608b4b2ae0d22ce9f125277db2d76e1afa16070e0cd` |
| `846b893` | 本次代码与测试。197 个非文档文件摘要 `08fcf8cd24e5d329ef5e2b51a36cceab3fef368325ad2dc057738f63ce4e0731`。回执只增记相对 `75fd33b` 的文件差异。后续仅补文档和回执 |

前两批原来未提交的内容先与两个独立清单按路径和字节比对，再按原顺序分别入库。保留了工作流中的原有文字。各提交的完整哈希见回执 `commits`。本机验收使用隔离检出、锁文件和合成数据，不连接个人工作区。

## 换入口后的结果

以下是**新加**的 36 项。先用同一套断言分别指向起点和修正后的生产前端及同版 Rust 驱动，起点 11 项通过、25 项未通过。修正后通过 36 项，保留了全部原先能完成的操作。每项的文件、完整标题、Playwright ID 及结果在 `ui.controls`。失败项是反例和关联断言，不能据此推算缺陷数或真实发生率。

| 缺陷 | 起点 → 修正后 | 可观察的结果 |
| --- | --- | --- |
| [0138 排列成员](../../tests/ui/drag-source.spec.mjs) | 2/4 → 4/4 | 在重排已发出后才恢复或离线移回一项。旧版接受漏项的排列，现拒绝且工作区修订未变。重新排列后重启核对次序。只改备注和另一清单新增可继续 |
| [0139 再次移动](../../tests/ui/selection-review.spec.mjs) | 4/6 → 6/6 | 新建清单后扣留目录，保留步骤草稿。移入现有清单不再误报过期。连续创建第二个清单也要检查来源改名。拒绝不落盘，重试不重复建清单，步骤仍可添加 |
| [0140 选项文字](../../tests/ui/selection-review.spec.mjs) | 0/5 → 5/5 | 改点清单、标签文字及日历新建弹窗。旧版仍显示原值或过早卸载控件。新版按下时交换分组须重新选择，无关修改不拦。重启检查真实清单和标签 |
| [0141 导出范围](../../tests/ui/selection-review.spec.mjs) | 3/6 → 6/6 | 在原生输入与 React 接收之间交换组名。旧版仍可预览旧 ID，未复现跳过确认直接写文件。现清空并停止预览。重选后核对保存的 JSON 只含所选任务。主动清空不提示错误原因 |
| [0142 同名操作](../../tests/ui/row-identity.spec.mjs) | 0/7 → 7/7 | 检查可见文字、可访问名称或说明与实际对象。换组、重排、键盘勾选、移除后重读，分别核对两份同名同大小文件的字节。旧版主要是难以分辨，未证明按 ID 发错命令 |
| [0143 清单历史](../../tests/ui/history-directory.spec.mjs) | 2/6 → 6/6 | 让任务详情先于目录返回。旧版能按旧路径预览却以新路径解决冲突。现同时检查按钮、字段预览、双方候选、选中 ID、事件增量和重启结果。目标已删除不可恢复，其他清单变化按实复核 |
| [0144 并列步骤冲突](../../tests/ui/steps.spec.mjs) | 0/2 → 2/2 | 完成两项与逆序移除离线合并，同名和异名各一次。原先移除按钮都只说明“已移除”，现可与历史中的两个步骤分别对应。重放同一快照并重启，只保留用户指定的一项 |

**回归与旧问题。** 在 `f3a8ec5` 和 `b07d30d` 上，连续保存中的“无关修改”和“再建清单”均可继续。到 `75fd33b`，第一项被新增的来源前提误拦，属于新回归。连续新建漏查来源改名则在两个旧版本已存在。漏项重排、弹窗文字点击和导出交错也可追溯至旧版。历史面板在较早版本的显示方式不同，有的用例在到达写入前就失败，不能据此断言相同的冲突写入从何时出现。

**额外反证。** [核心排列用例](../../crates/core/tests/view_version.rs)在起点 2/3，修正后 3/3。另用 Enter 下移，在请求到达前把未拖动的第三项移走，再从收集箱移入同题任务，**数量不变**。分别用另一窗口和离线合并，两次都返回 `wrong_list`，工作区元数据未变。刷新后用空格重试成功，重启读到新的三项顺序，原先移出的 ID 仍保留为隐藏引用。

**原生对照。** AppKit 真实鼠标按下命中 `LABEL`，未直接点输入框。`75fd33b` 两次均没有转发到控件，零次保存。新代码两次都收到可信点击、各一次 `save_task`、重读归属和标签正确。离屏窗口可能暂停动画，故先检查坐标命中，不以等待动画超时作为旧版失败的依据。

**中间版本。** `c33ef44` 会把主动清空分组误报为外部修改。补测并改用中性说明。该版全套首次 751/752，首项在测试准备阶段未等到快速新增输入框，尚未进入“关于”的业务断言。同一资源的 4 个关于用例和 12 个新上下文均复跑通过。新复制的驱动 6 次可见耗时 1353～1858 ms，复用同一二进制 6 次 115～131 ms。最初超时原因未确定，未延长 6500 ms 断言时间。`8638008` 全套 754/754 后，另用“回执 · 工作 / 项目”和含短标识的原样步骤名，发现两处三个对象只有两个不同的名称。`30e20bd` 补测并处理生成文本与用户原文的冲突。在这个版本上再做两个同时冲突的步骤，移除说明仍然相同。`846b893` 补齐后，在独立工作区换 ID 共重复 20 次，两个相反的解决顺序各 10 次。

## 本机验收及成本

macOS 26.1 arm64，CLT 与 SDK 26.2，Rust/Cargo 1.100.1，Node 24.23.0，npm 11.21.3，Python 3.14.2，Playwright 1.65.2，Chromium 148.0.7778.96，WKWebView 21622.2.11.11.9。应用连接返回 SQLite 3.54.1。生产 JS 和驱动 SHA-256 分别以 `49e51715` 和 `9d08bade` 开头，原生与浏览器两次构建一致。浏览器、文件测试、目录批量读取使用相同的隔离宿主驱动。完整摘要及锁文件摘要见回执。

| 检查 | 结果 |
| --- | --- |
| 锁定安装、格式、类型、生产构建、Clippy | 通过 |
| Rust 核心、宿主、LAN | 106/106，含大归档及忽略项，单线程 69.211 秒 |
| 平台及验证工具、详情状态序列 | Python 12/12，Node 17/17。两处局部变异均检出，复原后正反向对照通过 |
| 生产界面 | 758/758，706.275 秒，单进程，零重试、零跳过。旧 722 项完整标题和 ID 保持一致，6 个必跑标记各唯一。34 项交接及 49 项时序变体均在其中 |
| 原生 WKWebView | 41/41，保留原 39 项，另加清单及标签文字激活 |

**清单成员核对。** 新增 SQLite 部分索引，只统计当前清单未删除的任务。真实投影的查询计划使用 `live_tasks_by_list`。清单内 / 工作区任务数为 10/10、10/100、10/500、100/590 时，计数分别执行 51、51、51、411 条虚拟机指令。完整性还依赖写入时逐项验证唯一性、有效性及归属，不能只比数量。

**完整重排。** 两版 debug 驱动分别打开同一份已关闭工作区的独立副本，每组旧、新、新、旧各一次。每次改备注再交换前两项，共 8 轮。计时覆盖宿主请求往返和持久化，每轮另读视图，最后核对手动排序查询。表中为每版 16 次重排的中位数和范围，CPU 和进程峰值为每版两个独立驱动中较大的值，包含开库、读写和核对。样本用于判断代价量级，不能证明提速。

| 清单内 / 总量 | 旧版 ms | 新版 ms | 整段 CPU ms 旧 / 新 | 峰值 MiB 旧 / 新 | 新增数据库字节 |
| --- | --- | --- | --- | --- | --- |
| 10 / 100 | 19.47（14.38～26.08） | 19.12（16.08～30.84） | 345 / 314 | 18.73 / 18.88 | 4096 |
| 10 / 500 | 85.66（79.09～109.67） | 85.29（75.49～99.33） | 1437 / 1371 | 26.61 / 26.66 | 28672 |
| 100 / 500 | 107.10（92.07～116.54） | 101.84（95.80～119.32） | 1545 / 1516 | 26.30 / 26.89 | 24576 |

新驱动首次启动至元数据返回耗时 1508 ms，其余新驱动为 19～46 ms。首次启动环境不同，不能把差值归因于索引。完整持久化仍随工作区增大而变慢。[目录工作量](../../scripts/verification/list_directory.py)测试用 12、40、100 个用户清单和 60、200、500 项任务。每轮读取目录和搜索，再逐项核对详情与选择。每种规模的两个进程分别去掉首轮，余下 6 轮的中位数为 17.60、59.02、147.57 ms。本轮有其他本机验收并行，仅报告观察值。

**辅助说明。** 将 `8638008` 与 `846b893` 两个版本的 `src/category-labels.ts` 用仓内 esbuild 打包给 Node，输入 50、250、1000 项。分别测试完全不同、同题但路径不同，以及每个自动说明都撞上另一项原始标题。每项只取一次标题，只对重名组取一次说明。倒序后核对 ID 对应的提示不变。1000 项最密集碰撞时，旧版 500 种显示结果，新版 1000 种。新版本两次均值分别为 1.197 和 1.199 ms，旧版为 0.415 和 0.440 ms。新版本普通同题为 0.83～0.86 ms。另构造 2、50、250 和 1000 个末八位完全相同的 ID，搭配 NFC 等价文字及不同空白，正反顺序均能用完整 ID 区分。按当前集合分组，额外记录组合文字，发生冲突才构建保留名称集合。连续占用多个备用名称会增加消歧开销。这里未计入 React 渲染和排版。每组调用次数、CPU、同一 Node 进程累计峰值和原始样本见回执 `cost`。

**边界。** 原生点击、按键和 WebView 是实测，桌面传输和系统选择器由夹具代替。未测试真实系统权限弹窗和系统剪贴板，没有重做跨物理设备测试。离线合并用真实 Rust 数据和隔离副本。观察不到且执行时已恢复原状的中间变化无法一律识别。先前错误操作不会自动回滚，既有的外部文件也不会自动重建。CI 的安装与升级证据只适用于 PR 中注明的提交，不能据本机结果推定其他平台或公开分发条件。

## CI 后换入口复审

[`ca8413c` 的 PR 验证](https://github.com/Firstmeridian/listcove/actions/runs/52756912991)与[桌面安装验收](https://github.com/Firstmeridian/listcove/actions/runs/52756906207)均通过。合并预览 `d939338` 与该候选文件树一致，Linux 实跑与本机 758 项逐一同名、同 ID。Rust 常规 103 项通过，两个性能基准与组播发现另在本机显式运行。

再换入口的 11 项临时对照在 `75fd33b` 通过 7 项，在 `ca8413c` 通过 11 项。差异包括从未归属移入有同题任务的清单后，中英文两种界面能区分两行，向上拖动已完成任务时拒绝遗漏离线移入的第四项，以及两条并行步骤分别改名后四个选项的说明不再重复。其余覆盖离线增加同名清单、另存或移除后替换等长同名文件、只改备注和恢复其他清单。另以 13 项任务交替执行本地修改和离线合并，两个版本均拒绝过时依据 34 次，合法写入 260 次，重放 5 次。重启、全新目录恢复及再次重启各核对全部任务与历史。

窗口宽度和文本长度对照另外检出了[长步骤横向溢出](../bugs.md#bug-0145)。正式回归新增一项，其他临时探针不计入全套。用本次修正的检出运行下方环境与构建命令后，可用 `npm run test:ui -- row-identity.spec.mjs -g '同名步骤含长编号'` 单独复验。对照旧版时保留旧版应用和驱动，仅复制这份测试文件。

## 复跑

下面的源码与 758 项精确集合校验对应含回执的 [`ca8413c`](https://github.com/Firstmeridian/listcove/commit/ca8413c91fda2c3ba3751b44ab41dd9e979c8d1f)。复现该记录时使用该提交的独立检出。后续候选按各自提交执行构建和测试，结果见 [PR #1](https://github.com/Firstmeridian/listcove/pull/1)。

从本次含回执的检出根目录出发，按[环境说明](../workflow.md#开发命令与环境)准备锁定工具链、Chromium、可用的 IPv4 组播接口及 macOS 桌面会话。若使用缓存浏览器，设置 `LISTCOVE_CHROMIUM`。每轮使用新目录，置于独立终端。`CHECK_DIR` 是本轮验收输出，退出后按需保留。

```sh
set -eu
unset LISTCOVE_WORKSPACE LISTCOVE_TOKEN
export CHECK_DIR="$(mktemp -d -t listcove-audit)"
export PR_HEAD="$(git rev-parse HEAD)"
export LISTCOVE_TEST_PRODUCTION=1 PLAYWRIGHT_NO_COPY_PROMPT=1
export LISTCOVE_FORM_DRIVER="$CHECK_DIR/form_driver"
npm ci
npm run format:check
cargo fmt --all -- --check
npm run build
cargo clippy --locked --workspace --all-targets --features custom-protocol -- -D warnings
cargo build --locked -p listcove-host --example form_driver
cp "${CARGO_TARGET_DIR:-target}/debug/examples/form_driver" "$LISTCOVE_FORM_DRIVER"
shasum -a 256 "$LISTCOVE_FORM_DRIVER" dist/index.html dist/assets/* > "$CHECK_DIR/assets.sha256"
python3 scripts/verification/pr_check.py python python3 -m unittest scripts.platform.test_candidate scripts.platform.test_webview_runtime scripts.verification.test_pr_check -v
npm run test:mutations
python3 scripts/verification/pr_check.py detail npm run test:detail
python3 scripts/verification/pr_check.py rust cargo test --locked -p listcove-core -p listcove-host -p listcove-lan -- --include-ignored --test-threads=1 --nocapture
PLAYWRIGHT_JSON_OUTPUT_FILE="$CHECK_DIR/list.json" npm run test:ui -- --list --reporter=json
python3 scripts/verification/pr_check.py ui npm run test:ui -- --forbid-only --fail-on-flaky-tests --reporter=list,json
python3 tests/native/macos/enter.py --receipt "$CHECK_DIR/wk.json"
python3 scripts/verification/list_directory.py "$LISTCOVE_FORM_DRIVER" > "$CHECK_DIR/workload.json"
shasum -a 256 -c "$CHECK_DIR/assets.sha256"
```

在同一终端核对源码、测试集合和实际使用的构建。以下检查用于本次固定集合，不要求另一台机器编出的驱动与本机二进制相同。

```sh
python3 - <<'PY'
import hashlib, json, os, subprocess
from pathlib import Path

root = Path(os.environ["CHECK_DIR"])
def read(name):
    return json.loads((root / (name + ".json")).read_text())
def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

archive = Path("docs/verification/receipts")
old = json.loads((archive / "list-targets-macos.json").read_text())
new = json.loads((archive / "target-audit-macos.json").read_text())
files = old["candidate"]["files"] | new["source"]["changed"]
for removed in new["source"]["removed"]:
    del files[removed]
paths = sorted(Path(p) for p in subprocess.check_output(
    ["git","ls-files","--cached","--others","--exclude-standard","-z"], text=True
).split("\0") if p)
actual = {str(p):digest(p) for p in paths if p.parts[0] != "docs" and p.suffix != ".md"}
assert actual == files
manifest = "".join(f"{h}  {p}\n" for p,h in actual.items())
assert hashlib.sha256(manifest.encode()).hexdigest() == new["source"]["sha256"]

wanted = old["collection"]["passed_once"] | {k:v["id"] for k,v in new["ui"]["controls"].items()}
for name in ("list","playwright"):
    result, found = read(name), {}
    assert not result["errors"]
    def visit(suites, prefix=()):
        for suite in suites:
            key = (*prefix, suite["title"])
            visit(suite.get("suites", []), key)
            for spec in suite["specs"]:
                title = " › ".join((*key, spec["title"]))
                assert title not in found
                found[title] = spec["id"]
                test, = spec["tests"]
                assert test["expectedStatus"] == "passed"
                if name == "playwright":
                    attempt, = test["results"]
                    assert test["status"] == "expected" and attempt["status"] == "passed"
                    assert attempt["retry"] == 0
    visit(result["suites"])
    assert found == wanted and len(set(found.values())) == len(wanted)
for name, counts in new["suites"].items():
    result = read(name)
    assert result["passed"] == result["collected"] == counts["passed"]
    assert result["failed"] == result["retries"] == result["skipped"] == result["exit_code"] == 0
wk = read("wk")
assert set(wk["cases"]) == set(new["native"]["cases"])
assert wk["driver_sha256"] == digest(Path(os.environ["LISTCOVE_FORM_DRIVER"])) == read("workload")["driver_sha256"]["new"]
assert wk["assets"] == {p.name:digest(p) for p in Path("dist/assets").iterdir() if p.is_file()}
print(len(actual), len(found), len(wk["cases"]), "OK")
PY
```

**反向对照。** 在另一份临时目录装配 `75fd33b`，仅覆盖 `846b893` 的测试。应用、宿主、依赖和编译目录仍来自各自源码，不能借用修正后的驱动。下列是仓内直接复跑方式。本次旧版以独立的本机静态服务加载同版生产资源和驱动，另在修正后从全新依赖执行全套。旧版命令预期返回非零，检查失败项是否与回执一致。首次环境准备失败不能算作检出。

```sh
old="$(mktemp -d -t listcove-before)"
git archive 75fd33b | tar -xf - -C "$old"
git archive 846b893 tests/ui crates/core/tests/view_version.rs | tar -xf - -C "$old"
(
  set +e
  cd "$old" || exit 1
  unset LISTCOVE_FORM_DRIVER LISTCOVE_WORKSPACE LISTCOVE_TOKEN PR_HEAD CHECK_DIR
  export CARGO_TARGET_DIR="$old/target" LISTCOVE_TEST_PRODUCTION=1 PLAYWRIGHT_NO_COPY_PROMPT=1
  npm ci && cargo build --locked -p listcove-host --example form_driver || exit 1
  cargo test --locked -p listcove-core --test view_version
  npm run test:ui -- --forbid-only --fail-on-flaky-tests -g '重排等待宿主时|详情先于目录的历史恢复|离线清单冲突|导出分组归空|导出选择过程中|刚建的来源清单|弹窗点击选项文字|row-identity.spec.mjs|同时解决两个步骤冲突'
)
```
