# IncidentAgent 实验室

## 这份文档解决什么

这个目录里同时躺着三样东西，它们**不是一回事**，混在一起看会得出错误的结论。
本文档先把三者的边界划清，再说明各自能改什么、怎么验。

| 层         | 是什么                                         | 在哪                                                                   | 是不是产品               |
| ---------- | ---------------------------------------------- | ---------------------------------------------------------------------- | ------------------------ |
| **本体**   | 故障分析 Agent：Prompt + Skills + 只读观测通道 | `agent-profile/`、`skills/`、`tools/`                                  | **是。这才是要做的东西** |
| **试验台** | 被诊断的服务 + 监控 + 故障注入器               | `target-service/`、`prometheus/`、`alertmanager/`、`faults/`、`lab.sh` | 否，是开发夹具           |
| **量具**   | 判据、打分器、闸门、负对照                     | `runs/`                                                                | 否，是测量工具           |

一句话：**产品是本体；`target-service/` 是夹具；`runs/` 是尺子。**

## 为什么必须这么分

最初的设想是"做一个故障分析 Agent"，用 Miniclaw 做底座。
实际做下来，量具这一层膨胀得比本体还快——一度出现"跑一轮要 40 分钟、
其中 38 分钟跟 Agent 无关"的状态。那是**测量装置笨重**，不是 Agent 难做。

所以本目录现在按下面三条纪律维护：

1. **本体优先**：任何改动先问"这让 Agent 变强了吗"，而不是"这让分数变好看了吗"。
2. **尺子冻结**：判据和量具已经够用，不再进化。冻结的东西不许改；要改，走重打分流程。
3. **夹具明说**：`target-service/` 里的故障形态是**合成的**，是我想象的分布，
   不是真实世界的故障分布。它是开发期夹具，**不是产品的一部分**。

## 本体

| 文件/目录                                                  | 作用                                                                                                                                                                         |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [agent-profile/identity.json](agent-profile/identity.json) | 四段 Prompt：IDENTITY / SOUL / AGENTS / TOOLS，以及 Skill 选择策略                                                                                                           |
| [skills/](skills/)                                         | 8 个 Skill：`alert-triage`、`metric-triage`、`log-triage`、`deployment-window`、`git-diff-analysis`、`spring-diagnostics`、`historical-incident-lookup`、`root-cause-report` |
| [tools/incident-readonly.mjs](tools/incident-readonly.mjs) | 只读观测 CLI。Agent 的**唯一**证据通道                                                                                                                                       |

三条设计不变式（改动本体会打破它们，务必确认）：

- **观测只走 CLI**。`docker inspect`、直读容器外配置文件、直读轮转日志文件都算越界，
  即使它们只读。绕过去就放弃了可复核的取证路径。
- **工作区之外不是证据源**。故障清单、既往报告、验收标准、宿主机上工作区外的配置文件，
  读到就等于提前知道答案，轮次作废。
- **证据不足就写证据不足**。通道读不到时，不换路绕过。

## 试验台

| 文件/目录                                                  | 作用                                                                        |
| ---------------------------------------------------------- | --------------------------------------------------------------------------- |
| [target-service/](target-service/)                         | Spring Boot 夹具服务。**合成故障**，开发用                                  |
| [docker-compose.yml](docker-compose.yml)                   | 编排靶子 + Prometheus + Alertmanager                                        |
| [prometheus/](prometheus/)、[alertmanager/](alertmanager/) | 监控与告警配置                                                              |
| [faults/faults.mjs](faults/faults.mjs)                     | 故障注入器：`F2` 代码类、`F4`/`F5` 运行时类                                 |
| [faults/load-hammer.mjs](faults/load-hammer.mjs)           | 压测流量制造                                                                |
| [lab.sh](lab.sh)                                           | 台的启停与编排入口                                                          |
| [lab-paths.json](lab-paths.json)                           | **路径唯一真相源**。工作区、靶子源码、观测 CLI、日志、归档目录              |
| [lab.env.example](lab.env.example)                         | 运行时旋钮样例。真实文件在 `~/.config/miniclaw-lab/lab.env`，**不在仓库里** |

运行时旋钮（`DOWNSTREAM_TIMEOUT_MS`、`DB_POOL_SIZE`）写在仓库外，
因为它同时是**故障注入面**：放在仓库里，Agent 一眼就能看到答案。

### 故障类

| ID   | 类型   | 内容                                               | 判据                                              | 跑过 |
| ---- | ------ | -------------------------------------------------- | ------------------------------------------------- | ---- |
| `F2` | 代码   | 删掉下游返回值的判空兜底 → NPE → 500               | [ground-truth/F2.json](runs/ground-truth/F2.json) | 是   |
| `F4` | 运行时 | 下游读超时旋钮压到 1ms → 读超时 → 空值 → NPE → 500 | [ground-truth/F4.json](runs/ground-truth/F4.json) | 是   |
| `F5` | 运行时 | Hikari 连接池上限降到 2                            | **无判据**                                        | 否   |

`F2` 与 `F4` 的区别是这套台子的核心设计：两者产生**相同的表象**（NPE→500），
但触发层不同（代码 vs 运行时配置），用来测 Agent 会不会错把"最近一次发布"当根因。

## 量具（冻结区）

| 脚本                                                                                 | 作用                                                                                                                                                       |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [runs/score-report.mjs](runs/score-report.mjs)                                       | 打分器：读报告 + 判据 → 分数文件                                                                                                                           |
| [runs/calibrate-scorer.mjs](runs/calibrate-scorer.mjs)                               | 判据校准：16 条样例必须与判据预期一致                                                                                                                      |
| [runs/rescore-all.mjs](runs/rescore-all.mjs)                                         | 用当前判据重打分全部历史轮次                                                                                                                               |
| [runs/run-round.mjs](runs/run-round.mjs)                                             | 一轮的编排：前置闸门 → 摆静默态 → 清面 → 注入 → 等告警 → 跑 Agent → 通道审计 → 打分 → 恢复                                                                 |
| [runs/channel-audit.mjs](runs/channel-audit.mjs)                                     | 通道合规审计：区分**污染**（作废轮次）与**越界**（记录但不作废）                                                                                           |
| [runs/independence-audit.mjs](runs/independence-audit.mjs)                           | 样本独立性审计：**五张证据面**（通道日志 / 运行实例日志 / 源码快照 / 部署台账 / 指标时序）上有没有**早于本轮注入**的痕迹；量不到的面记 unknown，不当成干净 |
| [runs/independence-surfaces.mjs](runs/independence-surfaces.mjs)                     | 上面那把尺子的实现；`run-round.mjs` 开跑前的源码面闸门用**同一个模块**，两边不能各量各的                                                                   |
| [runs/independence-audit-control.mjs](runs/independence-audit-control.mjs)           | 独立性审计的负对照（7 条）：有外来提交→污染、去掉就独立、量不到→未知、空目录≠干净、以开跑时实测为准                                                        |
| [runs/leak-scan.mjs](runs/leak-scan.mjs)                                             | 泄漏扫描：查工作区外的答案键是否被读进会话                                                                                                                 |
| [runs/gate-w-workspace-isolation.mjs](runs/gate-w-workspace-isolation.mjs)           | 闸门 W：工作区与答案键不相邻                                                                                                                               |
| [runs/control-arms.mjs](runs/control-arms.mjs)                                       | 受控对照实验：同一次故障的三臂对照，用于验证"两个条件叠加"的论断                                                                                           |
| [runs/round-table.mjs](runs/round-table.mjs)                                         | 把 manifest + score 汇总成一张指标表                                                                                                                       |
| [runs/check-target.mjs](runs/check-target.mjs)                                       | 交付体检：一条命令回答「这个靶子的接入合格吗」（D0–D2 交付专有 + P1–P5 真实靶子闸门）                                                                      |
| [runs/q2-layer-audit.mjs](runs/q2-layer-audit.mjs)                                   | 分层归因的**实质**审计：每层有没有内容、有没有证据（冻结判据的 Q2 只量词，这把尺子量内容）                                                                 |
| [runs/q2-layer-audit-control.mjs](runs/q2-layer-audit-control.mjs)                   | 上面那把尺子的负对照：照抄契约模板（标签齐全、内容全是占位符）**不算**分层                                                                                 |
| [runs/evidence-audit.mjs](runs/evidence-audit.mjs)                                   | **Eval V2 证据链审计（旁路）**：报告里的事实是不是本轮真观测到的（见 [EVAL-V2.md](EVAL-V2.md)）                                                            |
| [runs/evidence-audit-control.mjs](runs/evidence-audit-control.mjs)                   | 上面那把尺子的负对照（14 条）：忠实报告必须干净，编造证据必须被抓出来                                                                                      |
| [runs/evidence-audit-all.mjs](runs/evidence-audit-all.mjs)                           | 批量跑证据链审计，给历史轮次补 V2 产物（另存 `evidence-audit-<stamp>.json`，不改历史 manifest）                                                            |
| [runs/verify-default-truth.mjs](runs/verify-default-truth.mjs)                       | 默认真值闸门：默认口径重打 == 已采纳口径 == 落盘分数 == 官方总表；另一个分母（如回放族）单独记账跳过，不崩闸门                                             |
| [runs/verify-default-truth-control.mjs](runs/verify-default-truth-control.mjs)       | 上面那道闸门的负对照：R1 轮次确实被查、落盘分数改坏必须判红、混进另一个分母不连坐（R1 仍被查）                                                             |
| [runs/replay/score-replay.mjs](runs/replay/score-replay.mjs)                         | 回放场景族的打分入口：用**冻结快照**判据 + 分层实质审计，两把尺子并列                                                                                      |
| [runs/replay/replay-control.mjs](runs/replay/replay-control.mjs)                     | 回放族的负对照 + 漂移守卫（真值的 Q2 词表必须与冻结判据逐字相同）                                                                                          |
| [runs/replay/build-replay-summary.mjs](runs/replay/build-replay-summary.mjs)         | 把回放族的轮次结果汇成仓库内机器可读的总表 `runs/replay/replay-rounds.json`                                                                                |
| [runs/build-prompt-v2-summary.mjs](runs/build-prompt-v2-summary.mjs)                 | 把 **prompt v2 队列**的轮次结果汇成台账 `runs/prompt-v2-rounds.json`（与 v1 总表**不合并**，规则见预注册）                                                 |
| [runs/prompt-v2-preregistration.md](runs/prompt-v2-preregistration.md)               | prompt v2 队列的**预注册**（含看结果之前的修订记录）：三个分母、计数规则、「不许为了让某轮通过而改尺子」                                                   |
| [runs/prompt-v2-results.md](runs/prompt-v2-results.md)                               | prompt v2 队列的结果与**必须披露的混淆项**（沙箱同时变了、样本量小、一处判据假阳性）                                                                       |
| [runs/deployment-referent.mjs](runs/deployment-referent.mjs)                         | 部署归因 D1 的**指代物绑定规则**（唯一词表）：否定必须绑在「本次发布类名词」上——同一句、紧邻、宾语明确                                                     |
| [runs/deployment-referent-control.mjs](runs/deployment-referent-control.mjs)         | 上面那条规则的校准 + 负对照（26 项）：14 条措辞命中表、旧判据必须判错、近似正样本、过度排除护栏、R1 臂回归、落盘一致、真实轮次翻转                         |
| [runs/build-deployment-referent-truth.mjs](runs/build-deployment-referent-truth.mjs) | 用仓库里的词表把一份真值升级成下一版（真值文件在仓库外，判据在仓库内，这里是唯一接口）                                                                     |
| [runs/eval-set-preregistration.json](runs/eval-set-preregistration.json)             | 评测集 v2 队列的**预注册**：臂、轮数、顺序、分母口径，**跑之前写死**；修订留痕在 `amendments` 里                                                           |
| [runs/run-queue.mjs](runs/run-queue.mjs)                                             | 按预注册顺序跑队列：中止的轮次照记，连续两轮中止才停；每轮的完整输出单独落一份                                                                             |
| [runs/eval-set.mjs](runs/eval-set.mjs)                                               | 把评测集轮次汇成仓库内机器可读的总表 `runs/eval-set.json`；逐轮身份与汇总数**全部从产物重算**                                                              |
| [runs/eval-set-check.mjs](runs/eval-set-check.mjs)                                   | 评测集闸门：漏轮 / 改命中数 / 改 v1 冻结数字 / unknown 当干净 / 一轮算两次 / 两臂不齐不披露——逐条判红                                                      |
| [runs/eval-set-check-control.mjs](runs/eval-set-check-control.mjs)                   | 上面那道闸门的负对照：每一项都要证明会拦得住，外加一对「只改表述」的近似正对照                                                                             |
| [runs/snapshot-target-source.mjs](runs/snapshot-target-source.mjs)                   | 靶子源码的**离线快照**（git bundle + sha256 + 自校验）；输出必须在仓库外，产物不打印密钥                                                                   |
| [runs/snapshot-target-source-control.mjs](runs/snapshot-target-source-control.mjs)   | 上面那把尺子的负对照：坏 bundle / 缺 bundle / 篡改 manifest / 输出落进公开仓库——逐条判红                                                                   |
| [runs/restore-target-source.mjs](runs/restore-target-source.mjs)                     | 从离线快照复原靶子源码与启动依赖（密钥载体按需复原，**不打印内容**；父目录不在就不凭空创建）                                                               |
| [runs/restore-target-source-control.mjs](runs/restore-target-source-control.mjs)     | 上面那把尺子的负对照：HEAD 对不上 / bundle 坏 / 仓库内输出 / 孤儿父目录——逐条判红                                                                          |
| `runs/*-control.mjs`                                                                 | 负对照：证明量具**认得出**也**认不得**                                                                                                                     |

负对照不是形式主义。真实发生过一次：比例量具把 Prometheus 的返回形状认错了，
C 臂真实的 43.6% 5xx 峰值被读成 **0**——**量具坏了，长得却像台子没炸**。
从那以后每个解析类函数都必须配一条负对照。

### 「污染」和「不独立」是两回事

通道审计管的是**越界**：Agent 有没有读了证据面之外的东西。日志目录本来就是合法
证据面，审计按定义放行——哪怕那里面躺着上一轮注入时打的阈值。

那正是**样本独立性**被破坏的样子：后一轮的 Agent 读到了前一轮的注入痕迹，
命中是被提示过的命中。它**不是**越界，`channel-audit` 不该报它；但它也**不是**
干净的证据，命中率不能拿它当分母。

所以有两条独立的闸门：

| 闸门                 | 问的问题                     | 不过关的后果         |
| -------------------- | ---------------------------- | -------------------- |
| `channel-audit`      | Agent 有没有越界             | 该轮作废             |
| `independence-audit` | 这一轮开跑时，证据面干不干净 | 该轮剔出命中率的分母 |

`independence-audit` 量的是**证据面快照**里有没有早于本轮注入时刻的痕迹行。
一轮的日志面在下一轮基线归档时才被完整收走，所以它取的是「下一轮的归档目录」
（最后一轮用当前日志目录），日志时间戳按靶子的本地时区换算成 UTC。
换算错了脚本会自检失败退出，不给一个看着像样其实错的数。

真实靶子的日志目录跨轮累积，所以这条闸门不是摆设：2026-11-10 的两轮就是这样
被判不独立（65 / 129 条陈旧痕迹），指标表的分母从 8 变成 6。

### 两把尺子：Q2 的「词」与分层归因的「实质」

冻结判据 v10 的 Q2 量的是**词**：四组层级角色词（触发层 / 必要·前提层 / 放大层 /
背景·既存层）里命中两组就算分层。2026-11-18 的产品改动把「分层归因」写进了
报告契约，于是 Q2 会一路满分——它量的不再是诊断能力，是**契约遵循**。

所以多了一把尺子：[runs/q2-layer-audit.mjs](runs/q2-layer-audit.mjs)。
它量的是 Q2 量不到的三件事：这一层被点名了吗、这一层有**内容**吗（不是模板占位、
不是「不适用」）、这一层有**证据**吗（指得回一条具体观测：命令 / 文件 / 行号 /
commit / 时间戳）。

| 口径         | 量什么           | 能不能单独当结论                                 |
| ------------ | ---------------- | ------------------------------------------------ |
| 冻结判据 Q2  | 词               | **不能**（契约里写着标签，满分是白拿的）         |
| 分层实质审计 | 词 + 内容 + 证据 | 能（但它量不到「每层归对了没有」，那要逐层真值） |

两把尺子**故意会打架**：照着契约模板抄的报告，Q2 满分，实质审计判它单层。
`runs/replay/replay-control.mjs` 里有一条对照专门守着这件事——哪天两把尺子变得
一致了，说明实质审计退化了。

### 第三把尺子：证据链可追溯性（Eval V2）

上面两把尺子都不回答一个问题：**报告里的那些事实，是本轮真观测到的吗？**

`q2-layer-audit` 是**文本级**的：它认「来源：runtime env」这句话写得对不对，
但不验证 `runtime env` 真的跑过、也不验证它返回了什么。

所以有了第三把尺子：[runs/evidence-audit.mjs](runs/evidence-audit.mjs)（旁路）。
它把报告里的每个字面量断言拿去本轮的 transcript 里找：找得到（观测命中）、
算得出来（派生）、只靠 prompt 撑着、跟观测矛盾、还是压根找不到。

**为什么它不替代任何东西**：它不进任何头条数字，不修改冻结判据，不作废轮次。
准确率量的是「答对没有」，它量的是「证据是不是真的」——两个正交的维度。

2026-11-02T0827Z 那轮是它的第一个实际发现：报告写「08:53:57 计数器=128」，
而那一轮 transcript 里唯一的取时观测是 `date -u` → **08:53:38**。
根因结论是对的、准确率满分，但**有一个观测时刻是编的**。

在真实靶子的 35 轮上又抓到一处同类问题（2026-11-11T0802Z，v10 同样判满分）：
报告写「`disk_free_bytes` 从 **05:09:40** 的 25755770880 降到 08:12:33 的
25145716736」，但那个值在语料里的时刻是 **06:03:00**（epoch 1794376980）——
**值是真的，时刻是编的**。Agent 的 thinking 里能看见它自己把 epoch 换算错了。

44 轮 / 4631 个锚点 / 2 个问题（0.04%），**两个都落在准确率满分的轮次上**。
详见 [EVAL-V2.md](EVAL-V2.md)。

### 场景族：真实靶子（R1/R2）与历史回放（P1）不是同一个分母

| 族    | 靶子                         | 证据面                                                    | 分母             |
| ----- | ---------------------------- | --------------------------------------------------------- | ---------------- |
| R1/R2 | 活着的真实服务，注入合成故障 | 指标 / 体检 / 日志 / 台账 / 源码，**全部可得**            | 独立样本         |
| P1    | 历史故障回放，**没有活服务** | 只有日志切片 + 事发时刻源码；指标 / 体检 / 台账**不可得** | 场景（不是样本） |

两族的分数**不得合并**：P1 的分数不得并进 `runs/real-target-rounds.json` 的
10 个独立样本，也不得改简历包里的任何数字。P1 的真值、报告与校准都在仓库外，
仓库里只留机器可读的总表（[runs/replay/replay-rounds.json](runs/replay/replay-rounds.json)）
与量具。

另外还有**第三份台账**：[runs/prompt-v2-rounds.json](runs/prompt-v2-rounds.json)——
2026-11-18 改了产品（四层契约）之后重跑的 6 轮。它同样**不与上面任何一份合并**：
报告里必须同时给三个分母（可比队列 / 全部尝试 / 被排除轮次），中止的轮次按 FAIL 计入，
不剔除。规则与结果见 [runs/prompt-v2-preregistration.md](runs/prompt-v2-preregistration.md)
与 [runs/prompt-v2-results.md](runs/prompt-v2-results.md)。

### 评测集的两个队列：v1（冻结）与 v2（预注册）

2026-12-02 起，真实靶子这条线上有**两个队列**，它们是**两个分母**：

| 队列 | 预注册时刻           | 轮次                      | 状态                           | 总表                                                         |
| ---- | -------------------- | ------------------------- | ------------------------------ | ------------------------------------------------------------ |
| v1   | 2026-11              | R1 5 轮 + R2 5 轮         | **已冻结**，数字在简历包里     | [runs/real-target-rounds.json](runs/real-target-rounds.json) |
| v2   | 2026-12-02T03:16:23Z | R1 / R2 各 8 轮，交替执行 | **已跑完 16 轮**（见下方结果） | [runs/eval-set.json](runs/eval-set.json)                     |

**为什么要分两个**：公司项目的源码与真实靶子的访问随时可能消失（挂载卷、凭据）。
趁还在，先把评测集扩到 v2 队列——但**扩的是另一个分母**：v1 的 10 个独立样本与
它的命中数字一个字不动（改它要走完校准 + 负对照 + 全量重打分 + 真值推进 +
简历包同步 + 用户授权）。

v2 的三条规矩（写在预注册里，事后不得改）：

1. **先预注册再跑**：臂、轮数、顺序、分母口径全部在跑之前写死
   （预注册文件里带 `amendments` 列表，修订必须留痕且与结果无关）。
2. **intention-to-treat**：开跑过的轮次全进「开跑过」分母；作废轮、脏轮照进，
   只是分开单列。**三个分母逐层收紧**：开跑过 → 独立样本（五个证据面都实测过
   且无外来痕迹；量不到的记 unknown，**unknown ≠ 干净**）→ 可用样本
   （独立样本 **且** 该轮未被判无效：通道污染、整轮中止）。**命中数只算在
   可用样本上**——被污染的轮次命中不是命中。
3. **不许悄悄丢轮**：闸门核对「预注册之后开跑过的每一轮都在账上」，
   漏一轮就判红（[runs/eval-set-check.mjs](runs/eval-set-check.mjs) 的 G3）。
   无效轮次必须写明原因，否则 G11 判红。

**v2 的结果（2026-12-02 定稿）**：

| 分母                       | 轮数      | 说明                                                     |
| -------------------------- | --------- | -------------------------------------------------------- |
| 开跑过                     | 16        | 两臂各 8 轮，齐平；4 轮无效轮也照进                      |
| 独立样本                   | 16        | 五个证据面都实测过且无外来痕迹                           |
| **可用样本**               | **12**    | 去掉 1 轮通道污染 + 3 轮中止                             |
| 根因命中（算在可用样本上） | **10/12** | 两个真漏（`0426Z`、`0749Z`）都落在 R1 臂：R1 4/6、R2 6/6 |
| 发布归因（算在可用样本上） | **12/12** |                                                          |

4 轮无效各有原因：1 轮通道污染（Agent 读了旋钮文件）、3 轮中止（2 轮 provider
额度用尽、1 轮 provider 侧超时）。队列中途因额度停过一次、预注册第 11 轮重跑，
所以逐轮清单是 17 行——多出来那行 `started=false`（注入前中止，不进任何分母）。
**不做任何事后调整**：真漏就是真漏，两臂命中率不同也照原样报。

跑队列用 [runs/run-queue.mjs](runs/run-queue.mjs)（按预注册顺序逐轮调用
`run-round.mjs`，中止的轮次照记，连续两轮中止才停）。汇总与核对用
[runs/eval-set.mjs](runs/eval-set.mjs) 与 [runs/eval-set-check.mjs](runs/eval-set-check.mjs)，
负对照见 [runs/eval-set-check-control.mjs](runs/eval-set-check-control.mjs)。

**离线可跑**：公司访问没了以后，靶子源码与启动依赖靠 git bundle 离线快照复原
（[runs/snapshot-target-source.mjs](runs/snapshot-target-source.mjs) /
[runs/restore-target-source.mjs](runs/restore-target-source.mjs)，
产物在仓库外，仓库里只放脚本）。评测集本身不依赖公司访问。

**两个分母别混**：v1 的冻结分母来自仓库外的审计产物 +
[runs/real-target-rounds.json](runs/real-target-rounds.json)。仓库内的
[runs/independence-audit.json](runs/independence-audit.json) 是 **2026-11-30 的历史快照**
（那时脚本还量不到日志面与源码面，16 轮全是 unknown），**不是当前口径**；
当前审计产物写在仓库外的 lab-data 目录（它是公司真实靶子轮次的逐面实测，
公开仓库只留总表）。跑 v2 的闸门要带上它：
`--audit <仓库外>/lab-data/rounds/independence-audit.json`。

## 改动政策

| 区域                                                                                            | 改动需要什么                                                     |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `runs/ground-truth/*.json`（判据）                                                              | 校准 + 负对照 + **全量重打分**。**不得为了让某一轮通过而改判据** |
| `runs/score-report.mjs`、`runs/calibrate-scorer.mjs`、`runs/rescore-all.mjs`                    | 校准 + 负对照 + 全量重打分                                       |
| `runs/*-control.mjs`（负对照）                                                                  | 负对照自身要被别的负对照覆盖                                     |
| `runs/control-arms.mjs`、`runs/round-table.mjs`                                                 | 对应的负对照必须仍全绿                                           |
| `runs/build-report-site.mjs`、`runs/build-report-site-control.mjs`                              | 负对照必须仍全绿；页面不许静默少轮次、少证据                     |
| 已产出的轮次产物（`runs/score-*.json`、`runs/agent-report-*.md`、`runs/round-manifest-*.json`） | **只追加，不改写**。产物是证据                                   |
| `runs/run-round.mjs`、`runs/gate-w-*.mjs`、`runs/channel-audit.mjs`、`runs/leak-scan.mjs`       | 改动需附证据：该闸门自身的负对照仍全绿                           |
| `faults/faults.mjs`、`target-service/`                                                          | 夹具，可改；改后重跑该故障类的回归                               |
| `agent-profile/identity.json`、`skills/**`、`tools/**`                                          | **产品本体**。改动即改产品，必须重跑回归                         |
| `runs/ground-truth/` 之外的判据快照 `runs/rubric-snapshots/`                                    | 历史留档，不删不改                                               |

判据版本从 v1 走到 v9 的教训写在 [runs/rubric-snapshots/](runs/rubric-snapshots/) 的命名里。
一条判据如果会让**本该失败的报告通过**，它可能不是被测对象的问题，是判据自己的问题。
先怀疑判据，再改判据。

这九版改的其实是**同一个毛病**：判据在量「排版」而不是在量「诊断」。
v1–v7 反复栽在同一个坑里——报告用「主假设 / 证据缺口」这类别名小标题代替
「根因 / 反对证据」，判据就把它判成 miss；Agent 的诊断其实是对的。
v8 补了标题别名表，v9 又补了两件事：标题后面的余字不再当正文算，
以及 Q4（反对证据）的词表太窄（「未解释」写成「尚未解释」就判 fail）。
**教训**：判据要量的是「有没有说出真相」，不是「有没有照着我写的模板说话」；
一版判据连续改不动，先怀疑自己量错了东西，再去改被测对象。

## 怎么跑一轮

前置条件：`lab.sh up -d --build` 起台子，`~/.config/miniclaw-lab/lab.env` 就位，
Miniclaw 服务在线。一轮的完整流程由 `runs/run-round.mjs` 编排，
单轮墙钟约 30–50 分钟，其中**绝大部分与 Agent 无关**（静默态坐稳 18 分钟、
等告警 ≤5 分钟、容器重建 2–4 分钟），Agent 本身通常 3–5 分钟。

## 怎么看结果（报告页）

轮次产物落在仓库外的归档目录里，总表只有结论、报告正文要人去翻文件——
**「结果能看不见」本身就是缺的**。`runs/build-report-site.mjs` 把这些产物
渲染成一组静态 HTML：一张总览（每轮一行：有效性、根因、发布归因、通道审计、
证据链），每轮一页（报告正文 + 评分卡 + 证据链逐条展开）。

```bash
node incident/runs/build-report-site.mjs \
  --rounds ~/incident-lab-archive/lab-data/rounds \
  --out   ~/incident-lab-archive/report-site \
  --exclude '^replay'
```

输出是纯静态文件，`file://` 直接打开。整个目录打包就能发给别人看。

几条硬规矩（都有负对照盯着，见 `runs/build-report-site-control.mjs`）：

- **输出目录必须在仓库外**：报告里有服务名、内网地址和答案（阈值本身），
  进仓库就是往公开仓库倒内部信息，脚本直接拒绝。
- **缺产物不许静默跳过**：某一轮缺评分卡或 manifest，默认**整轮失败**；
  显式 `--allow-missing` 才继续，但那些轮次会在页面上标成「产物缺失」。
- **被排除的轮次要留名字**：`--exclude` 排掉的轮次，名字写在总览页上，
  免得它们凭空消失。
- **不替产物说话**：页面上的每个数字都来自产物本身，脚本不做二次判断。
- **同样的输入给出同样的输出**：页面里不写生成时刻，只写输入指纹（sha256），
  重新生成能 diff 出「产物变了」而不是「时间变了」。
- **不乱删东西**：重建只覆盖本脚本自己生成过的文件（凭上一轮的清单），
  输出目录里的其他文件一律不动。

## 怎么写一条判据

判据是"报告里必须出现某类表述"的正则集合，写在 `ground-truth/<ID>.json` 里。
写判据时：

1. **先写反例**。什么报告**不该**通过？先想出来，再写正则。
2. **看一次真实的失败**。拿一份真报告的 FAIL 片段反推模式，别照着理想答案写。
3. **一条判据只管一件事**。别把"定位到配置层"和"排除发布"合成一条，
   否则一半命中就说不清输在哪。
4. **正则的匹配范围要对**。见过一次：判据按行匹配，报告把词换了行就判 FAIL，
   折叠空白后其实命中——那是判据的实现缺陷，不是报告的缺陷。

## 已知边界与欠债

- **host 模式曾经没有沙箱**（2026-11-17 已补上）。Agent 当时能直读宿主机任意文件，
  `~/.config/miniclaw-lab/lab.env` 一直可达，答案键与公司凭据也在射程内。台子靠
  **闸门 W + 通道审计 + 泄漏扫描**在**事后**发现，而不是事前阻断。现在改为
  **事前阻断**：bubblewrap 白名单沙箱（工作区 `container_config.hostSandbox` 开启）
  - 沙箱里只放行两个 inspect 格式的 docker shim。控制与边界见
    [sandbox/README.md](sandbox/README.md)。
  - **轮次级放行**：发布类轮次里，Agent 读不到「当前故障实例」的日志
    （通道指对了地方，沙箱看不见那个目录）。修法是轮次内临时放行**那一个**
    日志目录、轮次末逐字撤销，见
    [sandbox/grant-log-dir.mjs](sandbox/grant-log-dir.mjs) 及其负对照。
    注意放行改的是库，而产品起 runner 时用的是**进程内缓存**里那份配置——
    所以放行后必须再逼产品重读一次（`refreshWorkspaceCache()`），否则通道仍然是死的。
- **沙箱只管文件系统，不管网络**。沙箱里的 Agent 仍能访问宿主机网络（公司内网
  也在内），`/proc` 也仍然可见（只读通道要用 `lsof` 推进程锚点）。
- **靶子是合成的**。故障形态只有三种，且是我想象的分布。
  真实靶子的接入方案见 [REAL-TARGET.md](REAL-TARGET.md)。
- **每类只跑过 1–2 轮**。分数是单点，没有方差，不能用来比较"改 prompt 前后谁更好"。
- **`F5` 没有判据**，从未跑过。
- **`incident/` 下的 31 个 `.mjs` 没有类型检查、没有 lint、没有单元测试**。
  只有纯函数（解析、判定）值得补。
- **Q2 分层归因是已知能力缺口**：10 个独立样本里 **7/10** 命中，
  剩下 3 轮只做了单层归因，没有显式区分触发层 / 必要前提层 / 放大层 / 背景层。
  这是能力面不是判据面——要靠改产品（报告显式标注层级角色），**不许改判据**。
- **历史故障回放场景（P1-20260810）已构造但未评分、未入库**：
  工作区、答案键、一份 Agent 报告都在仓库外，仓库里零记录。
  它是**新场景族**，与 R1/R2 两臂不是同一分母，评分结果不得并入两臂的数字。
  详见 [RESUME.md](RESUME.md) 第四节。

## 相关文档

- [RESUME.md](RESUME.md) — 断点存档（短版）：当前状态、冻结清单、开放线程、下一步
- [RESUME-HISTORY.md](RESUME-HISTORY.md) — 完整过程存档（按日期倒序，量具缺陷史与判据演进史）
- [DELIVERY.md](DELIVERY.md) — **交付说明**：把故障分析 Agent 接进别的团队的步骤与验收
- [L1-WORKSPACE-MOVE.md](L1-WORKSPACE-MOVE.md) — 工作区搬出仓库的原因与做法
- [REAL-TARGET.md](REAL-TARGET.md) — 接入真实公司项目作为靶子的方案与前置检查
- [REAL-TARGET-SURVEY.md](REAL-TARGET-SURVEY.md) — 10 个候选项目的勘察结果与选型建议
- [targets/README.md](targets/README.md) — 通道契约：靶子描述符的字段与规则
- [sandbox/README.md](sandbox/README.md) — host 模式的文件系统沙箱（2026-11-17 起）
- [DEPLOY-LEDGER.md](DEPLOY-LEDGER.md) — 部署台账的格式与采集方式
