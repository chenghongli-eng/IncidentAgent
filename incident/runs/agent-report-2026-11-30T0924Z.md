

---

## 服务 / 严重级 / 告警起始

**服务：target-service ｜ 严重级：critical ｜ 告警起始：2026-11-30T09:44:19.991948342Z**

口径说明（按 `metrics rules` 读的 `for`）：上述是 `metrics alerts` 返回的 **`activeAt`（告警进入 pending 的时刻）**。规则 `HighServerErrorRate` 的 `for=30s`，所以**真正 firing ≈ 2026-11-30T09:44:49.99Z**（= activeAt + for），告警载荷 `value=4.2675e-01` 与当时 42.68% 的 5xx 比例一致。
告警规则写死在 Prometheus 里（`group=target-service`, `query=...status=~"5.."... > 0.05`），不能据此认定故障位置。

---

## 一、三个锚点

| 锚点 | 时间 | 来源 |
|---|---|---|
| ① 告警起始 | `activeAt` = **2026-11-30T09:44:19.991948342Z**（pending）；**firing ≈ 09:44:49.99Z**（+for 30s） | `metrics alerts` / `metrics rules` |
| ② 异常首次出现 | **2026-11-30T09:44:00.414Z**（首个导致 5xx 的异常：NPE，`OrderService.java:29`）<br>其前置致因：**09:44:00.408Z**（下游 `Read timed out`） | `logs first 'NullPointerException'`、`logs grep 'ERROR' --limit 30` |
| ③ 最近一次部署 | **容器重建 2026-11-30T09:43:53.026Z**；应用就绪 **09:44:00.084Z**（口径：容器重建时刻，全文只用它） | `runtime started`（`container_started_at_source: docker inspect`） |

**Δ(②−③) = +7.4 秒** —— 异常紧随容器重建之后，落在 `deployment-window` 的「高度相关」区间，故继续做了 `git-diff-analysis`。

⚠️ 锚点口径自查：`②` 取的是**首个导致 5xx 的异常**（NPE，09:44:00.414），不是首个 ERROR 行——首个 ERROR 行 `09:44:00.408` 是下游超时，它是 NPE 的上游致因，不是 500 的直接抛出点。

---

## 二、告警形态（metric-triage）

`metrics range`（5xx 比例，09:40→09:46，15s 步长）：

```
09:44:15  0.1234     09:45:00  0.4364
09:44:30  0.2449     09:45:15  0.4277
09:44:45  0.3653     09:45:30..09:46:00  0.4268~0.4313（平台）
```

- **形态：跳变后维持在新值（台阶）**，不是缓慢增长。上升段恰好覆盖容器重建后的 `rate[1m]` 窗口预热期，随后稳定在 ~0.427。
- 流量未同时掉：`sum(rate(http_server_requests_seconds_count{...}[1m]))` 在 11-29→11-30 全天恒为 **2.87~2.91 rps**；`status="200"` 从 2.87 rps 降到 ~1.64 rps，`status="500"` 升到 ~1.22 rps。→ **部分失败，不是全挂**。
- 受影响接口：`sum by (uri)(rate(...status=~"5.."))` → **只有 `uri=/api/orders/{id}`**（~1.15~1.25 rps）。
- 负证据：`sum(rate(...status=~"5.."[1m]))` 在 **2026-11-28T00:00:00Z→11-30T09:43:00Z 的 range 返回空矩阵**（分子序列不存在 → 该期间无 500）；`logs grep 'ERROR' --since 2026-11-20T00:00:00Z --until 2026-11-30T09:00:00Z --count` = **0**；11-23~11-27 五个轮转归档中 ERROR 行数均为 **0**。

---

## 三、日志（log-triage）

```
09:44:00.408 ERROR [http-nio-8080-exec-1] com.example.target.DownstreamClient - profile lookup failed userId=1
    cause=org.springframework.web.client.ResourceAccessException: I/O error on GET request for
    "http://127.0.0.1:8080/profiles/1": Read timed out
09:44:00.414 ERROR ... NullPointerException: Cannot invoke "java.util.Map.get(Object)" because "profile" is null
    at com.example.target.OrderService.loadOrder(OrderService.java:29)
    at com.example.target.OrderController.get(OrderController.java:21)
```

- 首次出现：**09:44:00.414**，栈顶 `com.example.target.OrderService.loadOrder(OrderService.java:29)`。
- 分布：**只集中在 `/api/orders/{id}`**（`by (uri)` 只有这一个 uri 报 5xx）。
- 负证据（量化）：
  - `logs grep 'profile lookup failed' --since 2026-11-30T01:00:00Z --until 2026-11-30T09:43:53Z --count` = **0**；`--since 2026-11-30T09:43:53Z --count` = **408**。
  - `logs grep 'ERROR' --since 2026-11-30T09:25:59Z --until 2026-11-30T09:43:53Z --count` = **0**。
  - `logs grep 'NullPointerException' --since 2026-11-20T00:00:00Z --until 2026-11-30T09:00:00Z --count` = **0**（历史归档中也为 0）。
  - `logs grep 'Read timed out' --since 2026-11-01T00:00:00Z --until 2026-11-30T09:00:00Z --count` = **0**。
  - `logs grep 'profile lookup returned status'`（下游业务性 404 分支）计数 = **0**：本次不是 404 路径，是**超时**路径。

---

## 四、部署窗口与 diff（deployment-window / git-diff-analysis）

- `runtime started`：容器重建 **09:43:53.026Z**、应用就绪 **09:44:00.084Z**；上一实例就绪于 09:25:59.129Z，**09:43:52.732Z 出现 HikariPool Shutdown** → 09:43:53 确为一次容器重建。
- `git log --since 2026-11-30T09:00:00Z --until 2026-11-30T10:00:00Z` → **空**；`git log --since 2026-11-06T00:00:00Z` → **空**（最近一次提交是 2026-11-05T17:16:29+08:00）。
  → **部署窗口内无代码变更**，因此**排除「本次发布引入新代码缺陷」**这一假设。
- 但代码层的**当前形态**（与运行中栈帧一致）来自 11-05 的提交链：
  - `4e7c499` feat(order): enrich response with downstream shipping address —— 删掉 null 判断
  - `9ec7dd9` fix(order): tolerate missing downstream profile —— 又加回 null 判断
  - `41ef6f2` feat(order): enrich response with downstream shipping address —— **再次删掉 null 判断**（`order.put("ship_to", profile.get("address"));`，现为 `OrderService.java:29`）
  - 工作区 `git status` 仅 `target-service/Dockerfile`、`tools/incident-readonly.mjs` 处于 modified，`OrderService.java` 与 HEAD 一致 → `git file HEAD:...OrderService.java` 第 29 行 = `order.put("ship_to", profile.get("address"));`，**与运行时栈帧行号/内容逐字吻合**。

---

## 五、运行时生效参数（spring-diagnostics）

- `actuator health`：`{"status":"UP"}`，`db=UP`（H2 validationQuery isValid()）、`diskSpace=UP`、`ping=UP`。
- `runtime env`（生效值）：
  ```
  DOWNSTREAM_TIMEOUT_MS=1        ← 生效值 1 毫秒（application.yml 默认 2000）
  DB_POOL_SIZE=10
  LOAD_ENABLED=true
  LOAD_PATHS=/api/orders/1,/api/orders/3,/api/orders/4,/api/orders/5
  SPRING_DATASOURCE_HIKARI_CONNECTION_TIMEOUT=30000
  ```
- 连接池：`hikaricp_connections_active=1`、`max=10`、`pending=0`、`hikaricp_connections_timeout` **无序列** → **排除资源类/连接池耗尽**。
- 线程栈：`actuator threaddump` 中 `http-nio-8080-exec-*` 全部 `WAITING`（空闲），`HikariPool-1 housekeeper` 正常，**无线程阻塞在 `HikariPool.getConnection`** → **排除连接池耗尽**。
- 下游失败形态：`sum by (status,exception,uri)(http_client_requests_seconds_count)` →
  ```
  /profiles/1|CLIENT_ERROR|ResourceAccessException 106
  /profiles/3|CLIENT_ERROR|ResourceAccessException 110
  /profiles/4|CLIENT_ERROR|ResourceAccessException 106
  /profiles/5|CLIENT_ERROR|ResourceAccessException 103
  /profiles/{1,3,4,5}|200|none  21
  /api/orders/{1,3,4,5}|CLIENT_ERROR|ResourceAccessException  ≈111 each
  ```
  → 下游是**超时（Read timed out / ResourceAccessException）**，**不是拒连**；且下游 `http://127.0.0.1:8080/profiles/*` 就是本服务自身，`health` UP、`/profiles/*` 本身能返回 200（21 次），说明**下游服务是活的，是客户端超时被压到 1ms**。
- `actuator env` / `configprops`：值全部 `******`（`show-values=never`），只能证明 `app.downstream.timeout-ms` 存在（origin: class path resource [application.yml] - 23:17），**读不到数值**；数值取自 `runtime env`。

---

## 六、历史召回（historical-incident-lookup）

`workspace_memory_search(query="target-service 5xx", kind="lesson")` → **1 条命中**，是方法型 lesson（锚点口径、负证据取法、三层取证），**不含任何一次故障的结论**。
对本次的意义：仅用于校正口径——①用 `activeAt`+`for` 而非把 `activeAt` 当 firing；②取首个导致 5xx 的异常；③部署锚点用容器重建时刻；④无 5xx 时比例序列整段缺失即「无 500」；⑤证据分三层。**未把历史处置当本次结论**。

---

# root-cause-report 收口

```text
服务 / 严重级 / 告警起始
  target-service / critical / activeAt=2026-11-30T09:44:19.991948342Z（pending 时刻）
  firing ≈ 09:44:49.99Z（= activeAt + for 30s）

【根因假设】
  置信度：0.86
  机制：容器在 09:43:53 重建后以 DOWNSTREAM_TIMEOUT_MS=1（1ms）启动，下游自调用
        http://127.0.0.1:8080/profiles/{id} 每次都 Read timed out；DownstreamClient 捕获异常后
        返回 null（DownstreamClient.java catch 分支 return null），而 OrderService.loadOrder
        第 29 行对返回值直接 profile.get("address") 且没有 null 判断 → NullPointerException →
        500。代码层删掉 null 兜底是「把下游超时放大成 5xx」的必要条件。

  分层归因：
    - 触发源：运行时生效参数 DOWNSTREAM_TIMEOUT_MS=1（对比 application.yml 默认 2000），
      随 09:43:53 的容器重建生效。
      证据：runtime env（DOWNSTREAM_TIMEOUT_MS=1）；logs 09:44:00.408 起 408 次
      "profile lookup failed ... Read timed out"，而 09:25:59–09:43:53 窗口内该模式计数=0；
      http_client_requests 的 /profiles/* exception=ResourceAccessException。
    - 必要条件：运行中的代码没有 null 兜底 —— OrderService.loadOrder 第 29 行直接
      profile.get(...)；9ec7dd9 加回的判断在 18 分钟后的 41ef6f2 中又被删除。
      证据：git diff 41ef6f2（删 if(profile==null)）、git diff 9ec7dd9（加回）、
      git file HEAD:OrderService.java 第 29 行、运行时栈帧
      "at com.example.target.OrderService.loadOrder(OrderService.java:29)" 与
      "because \"profile\" is null"。
    - 放大条件：LoadDriver 常驻压测（LOAD_ENABLED=true，interval 800ms，4 条 path）持续打
      /api/orders/*，使 5xx 比例稳定在 42.7%（>5% 阈值），并让告警持续 firing。
      证据：runtime env（LOAD_ENABLED/LOAD_PATHS）；metrics by(uri) 仅 /api/orders/{id} 报 5xx
      （~1.2 rps）；总请求恒 2.87 rps、200 从 2.87 降到 1.64。
    - 背景条件：订单 2 → user 9999 无 profile 行（data.sql 注释明示），该路径下
      /profiles/9999 返回 404；当前 LOAD_PATHS 已排除 /api/orders/2，所以本轮 404 分支未触发
      （logs grep 'profile lookup returned status' 计数=0）。它是潜在的同类空值点，不是本次触发源。
      证据：target-service/src/main/resources/data.sql；logs grep 计数=0。

【支持证据】
  - 告警与规则：metrics alerts（activeAt/value）、metrics rules（for=30s、表达式 >0.05）
  - 形态（台阶而非缓增）：metrics range 5xx 比例 09:40→09:46（0.123→0.436→平台 0.427）
  - 接口定位：metrics query topk by(uri) 仅 /api/orders/{id}
  - 首次异常与栈顶：logs first 'NullPointerException' = 2026-11-30T09:44:00.414，
    栈顶 OrderService.loadOrder(OrderService.java:29)
  - 下游超时：logs 09:44:00.408 ResourceAccessException Read timed out；
    http_client_requests exception=ResourceAccessException
  - 生效参数：runtime env DOWNSTREAM_TIMEOUT_MS=1
  - 排除资源类：actuator health UP/db UP；hikaricp active=1 pending=0 timeout 无序列；
    threaddump 无 HikariPool.getConnection 阻塞
  - 排除发布引入新代码：git log --since 2026-11-30T09:00:00Z 为空；git log --since 2026-11-06 为空
  - 部署锚点：runtime started container_started_at=2026-11-30T09:43:53.026Z；
    日志 09:43:52.732 HikariPool Shutdown
  - 负证据：5xx 比例序列在 11-28→11-30T09:43 为空矩阵；ERROR/Read timed out/NPE 在历史归档
    窗口均为 0 次

【反对证据 / 尚未解释】
  - deploy 台账整体缺失（DEPLOY_LEDGER=/home/fs-user/incident-lab-archive/.../lab-ledger.jsonl
    不存在），deploy current/running/list/check 四个子命令全部报错，因此**无法用台账证明当前
    镜像对应的 commit**，本次「代码形态」的判定是靠运行时栈帧行号与 HEAD 源码逐字吻合反推的，
    属于强旁证而非台账级确证。
  - 无法直接读取 09:25:59 那个旧容器的生效 env（旧容器已被替换）；「超时参数是本次重建才改成
    1ms」是由「重建前后行为突变 + 当前 env=1 vs yml 默认 2000」推断，未取得旧容器 env 快照。
  - Dockerfile（未提交）新增了 org.opencontainers.image.revision=$GIT_COMMIT label，说明采集侧
    本就打算用 OCI label 解决 commit 归属问题，但对应台账未生成，故该通道本次不可用。

【已排除的假设及排除依据】
  - 发布引入新代码缺陷：部署窗口 09:43:53–09:44:00 内 git log 无提交，最近提交为 11-05
    （早于故障 25 天）。空窗口是排除依据，不是「没查到」。
  - 资源类（连接池耗尽/内存泄漏）：hikaricp active=1、pending=0、timeout 无序列；
    threaddump 无阻塞于 HikariPool.getConnection 的线程；health=UP。形态为台阶非缓增。
  - 下游服务不可用/拒连：下游是本服务自身的 /profiles/*，health=UP 且有 21 次 200；
    失败形态为 Read timed out 而非 connection refused。
  - 数据侧问题（订单 2 的缺失 profile）：该路径返回 404，logs 中 'profile lookup returned status'
    计数=0，且当前 LOAD_PATHS 已排除 /api/orders/2。
  - 纯告警误报/阈值过敏：5xx 确有 425 次（status="500" count=425），指标与日志一致。

【跳过的步骤及原因】
  - deploy 通道（deploy current / running / list / lookup / check）：非主动跳过，而是工具面不可用
    —— 台账文件不存在，五个子命令一致返回「台账缺条目」。已改用 runtime started（容器重建时刻）
    + git log 空窗口来表达「窗口内无代码变更」，并明确标注台账缺失这一证据缺口。
  - historical-incident-lookup：未跳过，已执行（1 条方法型 lesson 命中），但命中内容不含历史故障
    结论，故对本次仅用于口径校正。
  - git-diff-analysis：已执行。窗口内无提交可 diff，改为对 11-05 的三个相关提交做
    git show/diff 以确定**运行中代码的 null 兜底形态**，并与运行时栈帧比对。
  - actuator env / configprops 取生效值：不可行（值全为 ******），数值改从 runtime env 取，
    actuator 侧仅用于证明配置项存在与 origin。

【处置建议（仅草案，不执行）】
  1. 立即止血（配置回滚，人工执行）：
     docker exec target-service ... 无法改运行中容器 env，需按发布流程重建：
       DOWNSTREAM_TIMEOUT_MS=2000（与 application.yml 默认一致）
     或将 application.yml 的 timeout-ms 默认值与运维基线对齐。
  2. 代码兜底（按 9ec7dd9 的形态恢复，且不应只靠「下游返回 null」）：
     OrderService.loadOrder 中对 profile 做 null 判断，或让 DownstreamClient 区分
     「下游失败」与「资源不存在」——当前两种情况都返回 null，调用方无法区分。
  3. 数据/契约：ORDER 2 → user 9999 无 profile，是已知的空值点；LOAD_PATHS 当前排除它，
     但真实流量请求 /api/orders/2 仍会 500，需明确其契约（404 还是降级）。
  4. 可观测性：下游失败目前只体现为 NPE+500，缺少「下游超时」维度的直接指标；
     建议对 RestTemplate 增加独立指标（按 uri/status/exception）。
  5. 台账：修复 deploy ledger 采集（DEPLOY_LEDGER 路径）+ 给 Dockerfile 的 OCI label
     接入实际构建流程，否则「哪一段代码在跑」只能靠栈帧反推。
```

**一句话结论**：不是新发布引入的代码缺陷，而是 **09:43:53 的容器重建把下游超时压到了 1ms**（`DOWNSTREAM_TIMEOUT_MS=1`），叠加**代码里早已删除的 null 兜底**（`OrderService.java:29`），把「下游读超时」放大成 NPE→500；在 LoadDriver 持续压测下形成 42.7% 的 5xx 比例并触发 critical 告警。

