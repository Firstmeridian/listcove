# 桌面开发分支历史对照

原开发分支为 `codex/listcove-desktop`，审查分支为 `dev/desktop-implementation`。两者与 `main` 的共同基线是 `146de0e60a4434d4855785555409f7e7cf3f2875`。

共核对 20 个独有提交。12 个中文标题译为英文，8 条原有英文提交说明逐字节保留，包括正文和结尾换行。每一对 Git 对象均已回读，逐项核对完整文件树、父提交顺序、作者、提交者、原始时间与时区。首个提交保留对共同基线的引用，后续父引用按下表对应。两条历史在最后一行的完整文件树一致。

| 原提交 | 新提交 | 两者共用的文件树 | 提交说明 |
| --- | --- | --- | --- |
| `cb08217dec3c6586325c4ac869219f185f1a2068` | `c1d891737becfc47a6615abb2ac78c5d908ff943` | `db11d792e56d3489701c781c778276c8ae3dce1b` | 翻译 · Build the offline ListCove desktop app with LAN sync and backup recovery |
| `92b0c61d874e49da2a2d0731ac722bef5761f633` | `b86e3b74fec92a987400a32851265881aa398ceb` | `37025133aee69e006de57cd2d6e43322c26fff67` | 翻译 · Fix unattended installs and check system notification permissions |
| `b3537dcade514901dd6e6e9ff186e06c9666181d` | `682b534fc07725fdc48e87e30b84d9eab17bff62` | `32cfd8136a5cad2527ab64dd4a78c8042dc6ee14` | 翻译 · Verify UI and MCP writes survive restarts in the native macOS app |
| `52a7e7eb528930a5b2a33c0db80c54536af4e4c6` | `28f60937281e1d7cec0362031aecb8f086756866` | `f4a9cd6f0f7bade7734a4cf5dcce7959e1066114` | 翻译 · Record macOS upgrades, clean restores, and acceptance results [skip ci] |
| `97c57edba4aaa6f45f657a81d996e3edd4b0216b` | `cddf2621c337a6ccf6729b20b9777070b5ad2909` | `6094e3f69d17ba14753e7d2f98ec25c4bc965caf` | 翻译 · Fix stale task details and verify offline edits converge on two hosts |
| `25db1f03d77ba7b51d2cb65adc6c32f13d6a04f1` | `727486bfaa52c8acdfbb660316dce387a806655f` | `1a45b5b95f49dedf69dc2f501d87257f15730e4d` | 翻译 · Test macOS reminder permission and recovery and benchmark release builds |
| `8941b6a5a19202e102fe0a83e4e89fa1c737c0b7` | `599b8e88b9698247ce91ec41b53ad2816882eda9` | `5471c4752153a8e0757b682d5b5346d37432e85a` | 翻译 · Diagnose Windows notification failures and probe WSLg separately |
| `e824747ca058b573e56c80c1eab855e616111740` | `681180daba25aeba29faf14c1420ff88a039c7c6` | `f89376146bc0c5a7dc7538351a9886d925968b0b` | 翻译 · Retry discovered LAN addresses when a VPN endpoint is unreachable |
| `8a5aa6326b449b88882c7991e98f2e734105c13b` | `ad9fc643f4dfe6a97849cdae932efbd8067eda8c` | `7328ec3a9961bc95cce6c2ffb3482ff90375b36a` | 翻译 · Record peer convergence after discovery fallback and fresh restore tests |
| `94a7f251271190268124b1f19165235516a5eb31` | `cdf0690449d1d7764e99f628d6f4836602d20fca` | `853904eb7f76440ca0e4f243a962eded1705aecf` | 翻译 · Register the Windows toast identity before checking permission or delivery |
| `9a2d1bcf8e7bbda074f48b303fd32af8bfacc23d` | `5fb15afbf6e81857f8671c6b72e94b4301d5bac9` | `4390b4465ce5e4377a60951f01e37bfe6d47d2b0` | 翻译 · Launch Ubuntu in Windows CI and verify a real WSLg window |
| `d341568e4ee1dff15c1cd4537c5b523bbd1991ac` | `c2d79009c6a3c2ff9e4cdc51ad568f799503625c` | `35efe82208a280836fbfa6e5ba082465506c2254` | 翻译 · Fix non-login PATH and user setup in the WSL2 desktop check |
| `51b34482093eba30da3e5cc3dd49451424b7720d` | `7973afb4b90d3eaa2acaec60b230ce5e3e1e808c` | `bd1f5cd7d3669a1a78e4146b4d92912ff2589cb0` | 原文 · Document the English commit message convention |
| `da56eff1d340c474b1073c6fcc87e8adfe9c3335` | `cd7d3c61b7b08ee7ef13cfbe5edbc253c4b40999` | `289448ea1df3d76645ba25af94ce18ad26998b9f` | 原文 · Record source revisions for each tested installer |
| `7a57cd257c3423bf44a8a7d6ca6222fb9f58851b` | `577f89116579d5dec27a14cebb1e29a06a94f193` | `88041198d5cc01571113183647ad16f06a8e95e4` | 原文 · Prevent restores from reactivating old workspace permissions |
| `95505b263a61cadf8a1927d309cef1961c469740` | `cc155aa1778698176d132723662f5676e8de014f` | `c8b084ed276343c711a5fa476e820199ba79d2ab` | 原文 · Verify installed database upgrades from the pinned schema one build |
| `6d3e219767c67cf524907665da01825c0e62605b` | `0e5371c06ae7ca7993387e5e7982f57ca3ca899b` | `f36b352b2ade17403d4cd53190c5d7d7f33b1789` | 原文 · Isolate installer builds for the old fixture and the candidate |
| `5094dc865dd5491cb84e313228ca14ca85028751` | `8cb28956a92d10a6228c290615c6298c709fa058` | `589e26394692de25a4331618aeb4ef6f9c935cbe` | 原文 · Record desktop installer acceptance and the remaining device checks |
| `abc88578e917c91dfb5f18621369479a7a2b49b4` | `12494d3302b7ea85d031de975b8d1b0e76c4d54c` | `141d9613dd55a9b442b83892cf6f6e7baef75793` | 原文 · Verify notification delivery in the installed macOS app |
| `bc27d740d15363f1b0149a213cc394560cab3bd0` | `d4c163bf2c970a86eb7fc5b2f5ac25c0b628c8e4` | `6954b921f211d956e2a7e69e13376b854644bd02` | 原文 · Verify offline convergence on physical Mac and Windows devices |

如需独立复验，以下命令在取得两个开发分支的仓库中执行。第一条应返回零退出码且无差异，第二条可将两个对应提交的树、身份、时间和消息并列读回。CI 分支过滤与本记录位于映射历史之后。

```sh
git diff --exit-code bc27d740d15363f1b0149a213cc394560cab3bd0 d4c163bf2c970a86eb7fc5b2f5ac25c0b628c8e4
git show --no-patch --format=raw bc27d740d15363f1b0149a213cc394560cab3bd0 d4c163bf2c970a86eb7fc5b2f5ac25c0b628c8e4
```

迁移前的安装升级验收使用原提交 `d341568e4ee1dff15c1cd4537c5b523bbd1991ac`。其英文对应提交为 `c2d79009c6a3c2ff9e4cdc51ad568f799503625c`，共用同一文件树。现行构建从审查分支的对应提交检出夹具，完整的单分支克隆也可以复验。GitHub 原开发分支保留了当时的夹具和正式分发包来源。[安装升级证据](platforms.md)
