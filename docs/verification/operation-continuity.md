# 切换工作区、用户操作与二次合并的复验

后续已将当时的文件逐一核对并保留为 [`b07d30d`](https://github.com/Firstmeridian/listcove/commit/b07d30dc91bf9a40bc190831fbab3f0ec0ed001a)。以下仍记录原验收当时的状态。[后续独立复审](target-audit.md)

2026-12-28，macOS 隔离验收。基线 [`f3a8ec5`](https://github.com/Firstmeridian/listcove/commit/f3a8ec5db3e6b765a95f29817e39c6db690e6f94) · [本机逐项回执](receipts/operation-continuity-macos.json) · [BUG-0126～0133](../bugs.md#bug-0126) · [效果观察](reliability-observation.md) · [上轮的 17 项](reliability-boundaries.md)

候选由基线归档加 51 个实现和测试文件独立装配。按路径排列的 188 个非文档文件清单 SHA-256 为 `9ec8c59a3d4b12492b1d5294aaaf1723e47b174f5e390600f4d8581fec4603cb`。按字节核对工作树和隔离目录。这里的 `local-` 标识代表本机源码清单，Git HEAD 仍为基线。未对该候选执行远程 CI 或安装包验收。

## 五组前后对照

原复审脚本在基线上分组通过 4/8、4/6、4/6。仓内改用实际操作结果判断，**同一组正式用例在旧版通过 11/20，在候选通过 20/20**。下表按业务入口编号。每例均等到规定的事件发生，检查发令、实际写入或交付，再做下一次合法操作。完整名称、用例 ID、旧版与候选结果见回执 `groups.twenty`。

| 编号 | 入口与事件顺序 | 基线 | 候选实际结果 |
| --- | --- | --- | --- |
| S1 | 单窗恢复，目录已就绪 | 通过 | 工作和个人两行可辨，只完成个人一次 |
| S2 | 单窗恢复，目录失败后继续搜索 | 误标归属 | 拒绝混用，重读后只完成个人 |
| S3 | 搜索与恢复交错，目录先到 | 通过 | 新目录下两项均可查，重启只完成个人 |
| S4 | 同上，目录迟到 | 误标归属 | 旧查询被拒，零误写，目录到达可操作 |
| S5 | 同上，目录失败后关闭提示 | 误标归属 | 关闭不解除保护，重读后可操作 |
| G1 | 按下后清单改名，尚未移动 | 仍能重排 | 取消，确认新名称后重新按下可排 |
| G2 | 开始拖动后清单改名 | 通过 | 未发令，重试按新清单名保存 |
| G3 | 第一组对照，只改备注 | 通过 | 一次重排，备注保留 |
| G4 | 按下后别处重排，尚未移动 | 拖走新首项 | 保留对端顺序，重新按下才接受新来源 |
| G5 | 开始拖动后别处重排 | 已发令，宿主拦截 | 界面取消，零派发，重试一次 |
| G6 | 第二组对照，只改备注 | 通过 | 一次重排，备注保留 |
| I1 | 复制成功，会话不变 | 通过 | 交付一次，成功一次 |
| I2 | 复制成功，期间移除无关设备 | 无反馈 | 交付一次，成功一次 |
| I3 | 复制成功，期间换码 | 通过 | 不展示旧结果，保留新会话 |
| I4 | 权限拒绝，会话不变 | 通过 | 尝试一次，拒绝一次 |
| I5 | 权限拒绝，期间移除无关设备 | 无反馈 | 尝试一次，拒绝一次，不作补交 |
| I6 | 权限拒绝，期间换码 | 通过 | 不展示旧失败，不作补交 |
| S6 | 手选 11 月 30 日，跨月后时钟晚到 | 通过 | 实际文件仅含原日任务 ID |
| S7 | 手选同一天，跨月后时钟先到 | 误拦 | 实际文件仍仅含原日任务 ID |
| S8 | 自动跟随今天，时钟先到 | 通过 | 旧预览不能写，重做后仅含次日任务 ID |

- **[切库与归属](../../tests/ui/workspace-rows.spec.mjs)**　旧查询取得了新库的行，界面将旧目录中查不到的清单当成已删除。验证时两任务同名、ID 不同，旧版点击第一条错误标注的行会完成工作清单中的任务。现在查询和命令都核对工作区与本机写入者。读取失败时禁止提交混合结果，按正确目录重读并重启核对两个 ID、清单和完成历史。真实未归属仍可标星。另换成配对加入、日历与分类、旧回复最后到、同库先改分类、发令后改名以及只修改分组。
- **[拖动与替代按钮](../../tests/ui/drag-source.spec.mjs)**　旧版在 `dragstart` 才取来源。Chromium 实际按住“一”，新顺序为“二、一、三”，首次移动却从“二”起拖。旧版最终成为“一、三、二”。候选在按下时绑定来源，已看到的变化即使改回也会取消。先保留“二、一、三”，重新明确按下“二”后才允许“一、三、二”。G5 的原脚本只检查最终排列，故基线原脚本比正式回归多通过一项。在途改变由宿主复核排列、清单和两端任务，拒绝后重启检查无覆盖。另测按下前已更新、来源移走、取消、标题改回及上下移按钮。
- **[邀请交付](../../tests/ui/invitations.spec.mjs)**　把无关设备的状态读取移到核验通过之后、剪贴板返回之前。旧代码用最近一次读取序号判断回执，误丢了同会话的结果。现在交付前核验，交付后依同一有效会话显示实际结果。另从选区复制，覆盖过期、消费、切换写入者和新一次复制或加入。仅用替代剪贴板，回执保留次数与布尔判断。
- **[导出、统计与筛选](../../tests/ui/calendar-scope.spec.mjs)**　旧代码让固定范围也依赖当前日期。将先后顺序对调，保留预约文件中的原有字节或检查未创建，再解析实际 JSON。另测自动今天的慢回执、固定截止日、无日期、列表区间与打开路径期间切换系统时区。时区、工作区、写入者及导出修订仍参与核验。

### 删除与恢复的后续决定

[仓内 Rust 反例](../../crates/core/tests/concurrent_resolutions.rs)固定两个首次顺序并断言 Automerge 实际给出的候选，两端看到冲突后独立恢复，B 再删除。原复审测试和正式反例均在基线以 Cargo 101 退出。显示策略优先删除，底层读值可能已经为空。直接再写空值可能只消除旧冲突，未形成可与 B 后续删除并存的独立决定。现在在同一变更中明确替换已见冲突，再记录决定。

| 首次实际候选 | 基线二次合并 | 候选二次合并、再传与重开 | 再次明确选择并接收旧分支 |
| --- | --- | --- | --- |
| `[false,true]` | 两值均在 | 两端已删除，保留真假两值，历史并集 11 条 | 明确删除，12 条，冲突不复现 |
| `[true,false]` | 未检出删除冲突，丢失恢复候选 | 同样保留两值，历史并集 11 条 | 明确恢复，12 条，冲突不复现 |

另查写入失败回滚、两端历史内容与唯一性、旧版号不能解决新冲突。[回收站入口](../../tests/ui/conflict-activation.spec.mjs)改从键盘恢复，合并并重启后用鼠标恢复，接着改备注。已经在旧版丢失的决定无法从扁平事件列表可靠重建。

## 改变入口与时序后的复审

首轮五组之外，先换操作入口，再把相同变更移至发令前、请求在途和回执返回前。将一对原本不同的工作区替换为同一备份的两个恢复目录，专门分离写入者变化。下列各组与前述 20 项互不重复。

| 独立对照 | 基线通过 | 候选通过 | 核对依据 |
| --- | ---: | ---: | --- |
| `cross` 跨入口及相反顺序 | 8/20 | 20/20 | 分类、排序、统计、时区、配对、回收站、导入与备份。查实际文件及新目录恢复结果 |
| `pick` 选择器和在途确认 | 4/16 | 16/16 | [附件](../../tests/ui/file-intent.spec.mjs)及[详情历史](../../tests/ui/task-history.spec.mjs)。核对目标已有字节、附件归属、重开读回和未选字段 |
| `local` 相同快照换写入者 | 1/6 | 6/6 | 邀请回执、客户端签发、提醒、自动同步与创建邀请。核对重新发起、重启状态及可实际申请加入 |

基线再将四组一起执行，通过 24/62，逐项与分组结果一致。62 项中包含上轮已有的手选日期慢时钟用例，其余 61 项为新增。另有 19 项新增用例在全套中验证，合计净增 80 项。另从空目录按文档只移植测试，重新构建基线。62 项的逐例结果相同，Rust 也精确命中恢复候选缺失，见回执 `documentation_trial`。历史通过数不能用于估算日常发生率。

- **BUG-0131**　选取路径期间虽然尚未写文件，用户所确认的来源可能已经改变。改从另存、添加、备份及 JSON 导入访问同一数据。观察到变化先取消，实际请求在途则在写入前再次核对。另存时只改备注仍能成功。
- **BUG-0132**　任务版本不涵盖当前清单名、待恢复清单名或标签名。删除和历史恢复在派发后改变名称，拒绝后核对没有多出历史，再用新名称确认一次。另测无关清单及引用集合不完整。
- **BUG-0133**　相同 UUID、相同修订的备份在新目录具有另一位本机写入者。独立分派的本机命令也要核对写入者。另用[宿主契约](../../crates/host/tests/contract.rs)在提醒授权回调中切换并重试已有签发回执，确认未重复签发。保留窗口换宿主由夹具主动构造，未将其当作日常重启行为。

### 旧版定位与修复中发现的问题

- `bfeeb24` 能比较的 14 项通过 6 项，已能检出混合归属、拖动偏差和 Rust 二次合并问题。该版邀请路径不同，未计入六项剪贴板对照。`7741cba` 和相邻的 `60c248b` 均通过 11/20，逐项比对却有两处反转。后者修好自动日期先到时的错误写入，同时引入手选日期先到时的误拦。两版均可检出邀请回执问题。其他问题只注明最早实测版本，不据此推断首个引入提交。
- 初期按整库修订拦截导致只改任务也被拒，173/175。查询失败时卸载排序控件会丢焦点，54/59。只移组也阻止星标和排序，2/4。改为区分目录、手动排列及操作实际依赖的名称，保留控件，相关组 108/108。邀请过期对照一度 40/41，模拟浏览器时钟快于签发宿主，重签前对齐两者并继续检查旧码不会恢复，相关组 11/11。
- 首次隔离全套 619/621。两项离线移组与改名的请求断言没有包含新加的归属前提。补全精确期望，保留原有字段。另换文件入口复核，首批 2/6，扩到 4/16，修复后 16/16。
- 第二份候选全套 637/637，改用同一备份只换本机写入者后，邀请组 1/2、本机命令 0/4。回到 `f3a8ec5` 复现同样的五项，补足独立入口后 6/6，相关组 145/145。各轮使用各自的产物和回执，未把不同源码的成功项拼成全套通过。

## 最终候选的本机验收

macOS 26.1 (25B78) arm64，SDK 26.2，Node.js 24.23.0，npm 11.21.3，Rust/Cargo 1.100.1，Python 3.14.2，Playwright 1.65.2，Chromium 148.0.7778.96，WKWebView 21622.2.11.11.9。复用已缓存依赖，两个锁文件与基线一致。全程使用临时目录及独立宿主，前端为生产构建，测试驱动为 Rust debug。每组前后复核资源和驱动，WKWebView 对照其实际加载的副本。

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| 格式、类型、构建及 Clippy | 通过 | `cargo fmt`、`format:check`、`npm run build`、原生脚本格式、全工作区 Clippy 且警告即失败 |
| Python | 12/12 | 1.902 秒，平台与验收脚本 |
| Rust 含扩展项 | 99/99 | 197.784 秒，应用连接 SQLite 3.54.1，150,998,042 字节备份恢复 9 个内容对象、10 条关联，IPv4 组播发现，25/100/250 项同步均为 1/0/0 次快照 |
| 详情与变异 | 17/17 | 638 个前缀、45 对相邻操作。两处局部变异分别被“移动后移回”和“只更新备注”检出，复原后两项均过 |
| 生产界面定向 | 20/20、20/20、16/16、6/6，上轮 17/17 | 分别 31.992、29.773、33.317、18.342、27.774 秒。均计入全套 |
| 生产界面全套 | 643/643，654.833 秒 | 收集与运行的完整标题和 ID 一一相同，保留基线 563 项。六个必跑标记各一项。无跳过、重试、预期失败或偶发通过 |
| 原生窗口 | 36/36 | 含新加的拖动取消与合法重试、仅改备注、复制成功与拒绝。重排对照的两次按下分别拒绝、接受，仅写一次。复制对照均只尝试一次 |

**工作量核对。** 使用同一备份分别恢复旧宿主、新宿主和模拟目录修订落后的新宿主。每 50 项增加一组、一清单和一标签，任务全部在收集箱，手动逆序后仅改一项备注。固定 `Asia/Hong_Kong` 和 `2026-11-30`，按手动排列调用 `search_tasks`。各路径预热一次，再轮换顺序测 12 次。单调钟覆盖写入 stdio 至解码回执，逐次核对结果、顺序、全部目录版本及手动视图版本。各组原始范围、进程 CPU 与峰值内存在 `search_workload` 中。

| 任务数 / 目录项 | 基线中位数 | 新版同修订 | 新版修订不同 | 后者多传字节 |
| --- | ---: | ---: | ---: | ---: |
| 50 / 4 | 4.688 ms | 4.891 ms | 4.749 ms | 540 |
| 200 / 13 | 17.653 ms | 17.302 ms | 18.495 ms | 1,512 |
| 500 / 31 | 45.524 ms | 44.430 ms | 45.876 ms | 3,456 |

同修订回复大小与基线一致。修订不同才附加目录依据，复用清单和标签查询，分组按目录读取一次，手动视图按需要查一次。增量随相关目录行数和版本字节数增长，不按任务重建整份目录。500 项下三进程各自的 CPU 为 619.757、606.753、633.174 ms，峰值内存为 22.98、23.47、22.95 MiB，包含打开、元数据、13 次查询、通信和退出。时间区间有重叠，这组结果不支持声称提速。未测超大目录、生产发布构建时延和多设备持续负载。

**覆盖边界。** 配对与重连在本机隔离宿主完成，未重测物理双机。Chromium 使用可信鼠标事件完成拖放。WKWebView 的按下和松开经 AppKit，起拖与放下在 WebKit 内派发，未覆盖系统级完整拖放。没有读取真实剪贴板、申请通知权限或测试真实权限弹窗。跨日和换区使用受控时钟。尚未验证当前改动的 Windows、普通 Linux、WSLg、安装升级、签名或公证，旧版验收不能代替本次。未修改日常工作区和安装版。

## 干净检出复跑

需要包含本轮文件的检出、[锁定工具与浏览器](../workflow.md#开发命令与环境)、macOS 桌面会话及可用的 IPv4 组播接口。在仓库根目录，从[上轮复跑步骤](reliability-boundaries.md#干净检出复跑)执行 `npm ci` 至 `export LISTCOVE_FORM_DRIVER=...`，包括 Rust 扩展、变异与详情检查。若指定 `CARGO_TARGET_DIR`，从其 `debug/examples` 复制驱动。以下在同一终端执行，核验过程与日常安装分开。`CHECK_DIR` 是新建的回执目录，原生检查会短暂打开测试窗口。

```sh
unset LISTCOVE_WORKSPACE LISTCOVE_TOKEN
twenty='切库核对 · 单窗口恢复后搜索|切库核对 · 搜索和恢复交错 · 目录|拖动来源 ·|复制回执 ·|选路径时已跨月但时钟回执迟到 · pinned|选路径时已跨月且时钟先到 · (calendar|pinned)'
seventeen='日历中(同日|跨午夜)只改备注|恢复工作区 ·|首次修改(步骤|重复间隔)时收到清单改名|确认后撤下单次邀请|(确认移除|移除步骤) · 按住空格期间清单改名|保存回执丢失后重试仍保留后来输入的未确认名称'
cross='文件目标核对|选择备份路径时恢复|回收站恢复后|只变更分组|只调整唯一|选区复制等待回执|固定筛选收到|按下的任务移出|鼠标按下前已收到|选路径期间系统换区|旧回复最后到'
pick='附件选路径时|另存请求送达前|详情确认送达前改名'
local_cases='邀请等待回执|同快照换写入者 · 本机'
shasum -a 256 "$LISTCOVE_FORM_DRIVER" dist/index.html dist/assets/* > "$CHECK_DIR/assets.sha256"
PLAYWRIGHT_JSON_OUTPUT_FILE="$CHECK_DIR/list.json" npm run test:ui -- --list --reporter=json
listcove_verify_group() {
  PLAYWRIGHT_JSON_OUTPUT_FILE="$CHECK_DIR/$1.json" npm run test:ui -- --forbid-only --fail-on-flaky-tests --reporter=list,json -g "$2" &&
    shasum -a 256 -c "$CHECK_DIR/assets.sha256"
}
listcove_verify_group twenty "$twenty" &&
listcove_verify_group seventeen "$seventeen" &&
listcove_verify_group cross "$cross" &&
listcove_verify_group pick "$pick" &&
listcove_verify_group local "$local_cases" &&
python3 scripts/verification/pr_check.py ui npm run test:ui -- --forbid-only --fail-on-flaky-tests --reporter=list,json &&
python3 tests/native/macos/enter.py --receipt "$CHECK_DIR/wk.json" &&
shasum -a 256 -c "$CHECK_DIR/assets.sha256"
```

只在复验本轮候选时核对固定清单。后续增删场景时对照具体差异。生产资源与驱动须在同一次运行中相符，其他机器编出的二进制无需与本机逐字节相同。

```sh
python3 - <<'PY'
from pathlib import Path
import hashlib, json, os, subprocess
root = Path(os.environ["CHECK_DIR"])
receipt = json.loads(Path("docs/verification/receipts/operation-continuity-macos.json").read_text())
def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()
names = subprocess.check_output(["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], text=True)
paths = sorted(Path(p) for p in names.split("\0") if p and not p.startswith("docs/") and not p.endswith(".md"))
manifest = "".join(f"{sha(p)}  {p.as_posix()}\n" for p in paths).encode()
assert hashlib.sha256(manifest).hexdigest() == receipt["candidate"]["sha256"]
def read(name):
    return json.loads((root / (name + ".json")).read_text())
def pairs(suites, dry, path=()):
    for s in suites:
        scope = (*path, s["title"])
        yield from pairs(s.get("suites", []), dry, scope)
        for item in s["specs"]:
            test, = item["tests"]
            assert test["expectedStatus"] == "passed"
            if not dry:
                run, = test["results"]
                assert test["status"] == "expected" and run["status"] == "passed"
                assert run["retry"] == 0 and not run["errors"] and not run["attachments"]
            yield " › ".join((*scope, item["title"])), item["id"]
def checked(name):
    report = read(name)
    rows = list(pairs(report["suites"], name == "list"))
    assert not report["errors"] and len(rows) == len(dict(rows)) == len({v for k, v in rows})
    return dict(rows)
def digest(values):
    return hashlib.sha256(("\n".join(sorted(values)) + "\n").encode()).hexdigest()
full = checked("playwright")
assert full == checked("list")
assert digest(full) == receipt["collection"]["all_titles_sha256"]
assert digest(k + "\t" + v for k, v in full.items()) == receipt["collection"]["titles_and_ids_sha256"]
for name, group in receipt["groups"].items():
    cases = checked(name)
    assert cases.items() <= full.items() and cases == {x["title"]: x["id"] for x in group["cases"]}
for name in ("rust", "python", "detail", "ui"):
    run = read(name)
    assert run["collected"] == run["passed"] == receipt["suites"][name]["passed"]
    assert run["exit_code"] == run["failed"] == run["skipped"] == run["retries"] == 0
assert not run["required_errors"] and run["required"] == receipt["suites"]["ui"]["required"]
wk = read("wk")
assert set(wk["cases"]) == set(receipt["native"]["cases"]) and all(not x["errors"] for x in wk["cases"].values())
assert wk["driver_sha256"] == sha(Path(os.environ["LISTCOVE_FORM_DRIVER"]))
assert wk["assets"] == {p.name: sha(p) for p in Path("dist/assets").iterdir() if p.is_file()}
print(len(full), "UI passed once,", len(wk["cases"]), "WKWebView passed")
PY
```

**复现旧版。** 保留上述筛选变量。需有 `f3a8ec5` 的 Git 对象。只移植测试，基线使用自己的源码、依赖、资源和驱动。在独立临时目录运行，预期 UI 退出 1，Rust 退出 101。核对逐例状态和原始断言，构建失败或超时不能代替原问题。文档试跑中，沙箱曾拒绝预览服务器监听回环端口，零项执行也返回 1，已排除该次结果。在允许监听回环的环境执行。另行复现 `7741cba` 与 `60c248b` 时分别换归档版本、只跑 `"$twenty"`，各用独立目录，对照 `groups.twenty.cases` 中的历史结果。

```sh
(
  set -eu
  export LISTCOVE_BASELINE_RECEIPT="$PWD/docs/verification/receipts/operation-continuity-macos.json"
  old="$(mktemp -d -t listcove-baseline)"
  printf '旧版临时目录保留在 %s\n' "$old"
  git archive f3a8ec5 | tar -xf - -C "$old"
  cp -R tests/ui/. "$old/tests/ui/"
  cp crates/core/tests/concurrent_resolutions.rs "$old/crates/core/tests/"
  cd "$old"
  export CARGO_TARGET_DIR="$old/cargo"
  npm ci
  cargo build --locked -p listcove-host --example form_driver
  export LISTCOVE_FORM_DRIVER="$CARGO_TARGET_DIR/debug/examples/form_driver"
  code=0
  PLAYWRIGHT_JSON_OUTPUT_FILE="$CHECK_DIR/old.json" npm run test:ui -- --forbid-only --fail-on-flaky-tests --reporter=list,json -g "$twenty|$cross|$pick|$local_cases" || code=$?
  test "$code" = 1
  python3 - <<'PY'
import json, os
from pathlib import Path
report = json.loads((Path(os.environ["CHECK_DIR"]) / "old.json").read_text())
receipt = json.loads(Path(os.environ["LISTCOVE_BASELINE_RECEIPT"]).read_text())
expected = {r["id"]: r["f3a8ec5"] for g in receipt["groups"].values()
            for r in g["cases"] if "f3a8ec5" in r}
def outcomes(suites):
    for s in suites:
        yield from outcomes(s.get("suites", []))
        for spec in s["specs"]:
            test, = spec["tests"]
            run, = test["results"]
            assert test["expectedStatus"] == "passed" and run["retry"] == 0
            yield spec["id"], run["status"]
rows = list(outcomes(report["suites"]))
assert not report["errors"] and len(rows) == len(expected) == 62 and dict(rows) == expected
print("Matched all 62 baseline outcomes")
PY
  code=0
  cargo test --locked -p listcove-core --test concurrent_resolutions independent_restores_survive_redeletion_in_both_native_orders -- --nocapture > "$CHECK_DIR/old-rust.log" 2>&1 || code=$?
  test "$code" = 101
  grep -F 'first=[false,true] second=[false,true]' "$CHECK_DIR/old-rust.log"
  grep -F 'first candidates: [true,false]' "$CHECK_DIR/old-rust.log"
  grep -F 'left: []' "$CHECK_DIR/old-rust.log"
)
```
