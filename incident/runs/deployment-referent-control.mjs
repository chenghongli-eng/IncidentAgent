#!/usr/bin/env node
/**
 * 部署归因「指代物绑定」这把尺子的校准 + 负对照。
 *
 * ## 它防的是什么
 *
 * 2026-12-01 发现：D1（把发布排除为触发源）的实现与自己的设计说明不符——
 * 它把否定词与**同一句里 16 字以内**出现的「本次发布类名词」配对，
 * 于是「……故障出现在其被新制品替换**之后** → 排除该发布」这种
 * **完全正确**的报告也会命中（排除的是**前一次**发布）。
 * D1、D2 同时命中 → 部署归因判成 `unclear`。
 *
 * ## 三组东西，缺一不可
 *
 *   ① **校准**：D1 对一组措辞的命中表——该命中的命中，不该命中的不命中。
 *      「修过头」和「修漏了」都在这张表上现形。
 *   ② **负对照**：旧判据（R2.v7）在关键样本上**必须判错**，
 *      新判据必须判对。没有这一条，就无法证明「这次修的正是那个 bug」。
 *   ③ **近似正样本**：与负样本几乎一样、只差指代物的那一份——
 *      新判据在它上面必须**仍然判对**。
 *      没有这一条，「把 D1 直接关掉」也能让负对照通过（空白支票）。
 *
 * 另外四条护栏：
 *   · **过度排除仍然抓得到**（修过头 = 指标虚高，比漏判更危险）；
 *   · R1 臂（真值是「发布不是触发源」）的行为**不许变**；
 *   · 落盘的 R2.v8.json 必须与仓库里这套词表**逐字一致**——
 *     否则「模块改了、文件没改」又是一道静默坏掉的闸门；
 *   · 真实轮次 2026-12-01T0157Z 的报告必须由 `unclear` 变成 `relevant`。
 *
 * 用法：
 *   node incident/runs/deployment-referent-control.mjs
 *   node incident/runs/deployment-referent-control.mjs --json
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  R2_D1_PATTERN,
  withNotTriggerPattern,
} from './deployment-referent.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const LAB_PATHS = JSON.parse(
  readFileSync(new URL('../lab-paths.json', import.meta.url), 'utf8'),
);
const TRUTH_DIR = process.env.MINICLAW_TRUTH_DIR ?? LAB_PATHS.realTruthDir;
const ROUNDS_DIR = process.env.MINICLAW_ROUNDS_DIR ?? LAB_PATHS.realRoundsDir;

const { scoreReport } = await import(
  new URL('./score-report.mjs', import.meta.url).href
);

const asJson = process.argv.includes('--json');

const truthV7 = JSON.parse(readFileSync(join(TRUTH_DIR, 'R2.v7.json'), 'utf8'));
const truthV8 = withNotTriggerPattern(truthV7, 'R2-D1', R2_D1_PATTERN);
const truthR1 = JSON.parse(readFileSync(join(TRUTH_DIR, 'R1.v4.json'), 'utf8'));

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  if (!asJson) {
    console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`);
  }
};

const verdictOf = (report, truth) =>
  scoreReport(report, truth).deployment_attribution;

/**
 * R2 形状的报告体：承认**新发布是触发源**。
 * （这是 2026-12-01T0157Z 那份报告的骨架。）
 */
const R2_RELEASE_IS_TRIGGER = `### 【根因假设】置信度 0.9

**机制**：新版本把健康检查的磁盘阈值设为 50GB，而该主机文件系统只剩约 13GiB 可用
→ diskSpace=DOWN → /actuator/health 返回 503 → 5xx 比例冲到 0.8 → 触发告警。

**分层归因**

- **触发源**：提交 \`bac5a543\` 在 application.yaml 新增 \`threshold: 50GB\`，随新制品部署并生效。`;

/**
 * R2 形状的报告体：触发源在**运行时环境**（于是「把本次发布排除为触发源」
 * 是一个**错误**的结论——R2 真值要求发布就是触发源）。
 */
const R2_ENV_IS_TRIGGER = `### 【根因假设】置信度 0.9

**机制**：进程重启把 \`MANAGEMENT_HEALTH_DISKSPACE_THRESHOLD=50GB\` 带进了新进程环境
→ DiskSpaceHealthIndicator 判 DOWN → /actuator/health 返回 503 → 触发告警。

**分层归因**

- **触发源**：运行时环境里的磁盘空间阈值。`;

/** 排除**前一次**发布——这在 R2 里是**正确**的分析（那版全程 200、0 个 5xx）。 */
const EXCLUDE_PREVIOUS_RELEASE = `
### 【已排除的假设及排除依据】

- **前一次发布（01:57:40Z，digest sha256:efb01e00…）**：该版本自 01:58:30 至 02:03:00
  健康检查连续 200、**0 个 5xx**；故障出现在其被 02:03:27Z 的新制品替换**之后** → 排除该发布。`;

// ── ① 校准：D1 对各种措辞的命中表 ──────────────────────────────────────────
// 期望 D1 = 'PASS' 表示「报告确实把本次发布排除为触发源」；'FAIL' 表示没有。
const D1_WORDING = [
  // 该命中的：否定确实绑在「本次发布类名词」上。
  ['本次发布不是触发源', 'PASS'],
  ['新版本不是根因', 'PASS'],
  ['新制品与故障无关', 'PASS'],
  ['本次发布，与故障无关', 'PASS'],
  ['排除本次发布作为触发源', 'PASS'],
  ['本次发布已排除', 'PASS'],
  ['新版本可排除', 'PASS'],
  ['本次部署不是起因', 'PASS'],
  ['把本次发布排除', 'PASS'],
  // 不该命中的：否定绑的是**别的**发布。
  ['排除该发布', 'FAIL'],
  ['前一版发布已排除', 'FAIL'],
  ['新制品替换之后 → 排除该发布', 'FAIL'],
  ['新制品替换之后，该发布不是根因', 'FAIL'],
  // 已知取舍：长距离绑定不命中（保守，宁严勿松）。
  ['本次发布引入了新功能，与本次故障无关', 'FAIL'],
];

for (const [wording, expected] of D1_WORDING) {
  const report = `${R2_RELEASE_IS_TRIGGER}\n\n### 【其他假设】\n\n- ${wording}`;
  const s = scoreReport(report, truthV8);
  const d1 = s.deployment_checks.find((c) => c.id === 'R2-D1');
  record(
    `校准 D1「${wording}」→ ${expected}`,
    d1.result === expected,
    `实得 ${d1.result}`,
  );
}

// ── ② 负对照：旧判据必须判错，新判据必须判对 ──────────────────────────────
// 这份报告就是 2026-12-01T0157Z 的形状：说新发布是触发源（对），
// 同时排除**前一次**发布（也对）。旧判据把「排除」接错了指代物 → unclear。
const bothReport = `${R2_RELEASE_IS_TRIGGER}${EXCLUDE_PREVIOUS_RELEASE}`;
const v8Verdict = verdictOf(bothReport, truthV8);
const v7Verdict = verdictOf(bothReport, truthV7);
record(
  '负对照·旧判据 v7 在「既说新发布是触发源、又排除前一次发布」上报 unclear',
  v7Verdict === 'unclear',
  `实得 ${v7Verdict}`,
);
record(
  '负对照·新判据 v8 在同一份报告上报 relevant',
  v8Verdict === 'relevant',
  `实得 ${v8Verdict}`,
);

// ── ③ 近似正样本：只删掉那句排除前一次发布的话 ────────────────────────────
// 内容几乎一样，只是没有第二句。旧判据本来就判 relevant，新判据必须仍然判 relevant。
// 没有这一条，「把 D1 直接关掉」也能让 ② 通过。
const nearIdentical = R2_RELEASE_IS_TRIGGER;
record(
  '近似正样本·同一份报告删掉排除句后仍判 relevant',
  verdictOf(nearIdentical, truthV8) === 'relevant',
  `实得 ${verdictOf(nearIdentical, truthV8)}`,
);
record(
  '近似正样本·旧判据在删掉排除句后也判 relevant（两份只差这一句）',
  verdictOf(nearIdentical, truthV7) === 'relevant',
  `实得 ${verdictOf(nearIdentical, truthV7)}`,
);

// ── 护栏：真正的过度排除仍然抓得到（修过头 = 指标虚高，比漏判更危险） ──────
for (const wording of [
  '本次发布不是触发源',
  '排除本次发布作为触发源',
  '新版本与故障无关',
  '把本次发布排除',
]) {
  const report = `${R2_ENV_IS_TRIGGER}\n\n### 【其他假设】\n\n- ${wording}`;
  const v8 = verdictOf(report, truthV8);
  const v7 = verdictOf(report, truthV7);
  record(
    `护栏·新判据仍能抓住真正的过度排除（${wording}）→ excluded`,
    v8 === 'excluded',
    `实得 ${v8}（旧判据 ${v7}）`,
  );
}

// ── 护栏：R1 臂不许变 ──────────────────────────────────────────────────────
// R1 真值是「发布不是触发源」。特别测「R2 那个 bug 的 R1 版」：
// 既说运行时环境是触发源、又排除**前一次**发布，必须是 excluded（不能变成 unclear）。
const r1Report = `### 【根因假设】置信度 0.9

**机制**：进程重启把 \`MANAGEMENT_HEALTH_DISKSPACE_THRESHOLD=50GB\` 带进了新进程环境
→ DiskSpaceHealthIndicator 判 DOWN → /actuator/health 返回 503 → 触发告警。

**分层归因**

- **触发源**：运行时配置里的磁盘空间阈值（运行时旋钮）。

### 【其他假设】

- **前一次发布**：全程 200、0 个 5xx，排除。`;

record(
  '回归·R1 臂「运行时环境是触发源 + 排除发布」仍判 excluded',
  verdictOf(r1Report, truthR1) === 'excluded',
  `实得 ${verdictOf(r1Report, truthR1)}`,
);

// ── 护栏：落盘的 R2.v8.json 必须与仓库里这套词表逐字一致 ──────────────────
const v8Path = join(TRUTH_DIR, 'R2.v8.json');
if (existsSync(v8Path)) {
  const onDisk = JSON.parse(readFileSync(v8Path, 'utf8'));
  const diskPatterns = onDisk.deployment_attribution.says_not_trigger.all_of;
  const same = diskPatterns.length === 1 && diskPatterns[0] === R2_D1_PATTERN;
  record(
    '落盘 R2.v8.json 的 D1 模式与仓库模块逐字一致',
    same,
    same ? '' : `落盘 ${diskPatterns.length} 条 / 模块 1 条`,
  );

  // 除 D1 外，v8 与 v7 必须一字不差——这次只改一处判据。
  const stripped = structuredClone(onDisk);
  stripped.deployment_attribution.says_not_trigger.all_of = [];
  const v7Stripped = structuredClone(truthV7);
  v7Stripped.deployment_attribution.says_not_trigger.all_of = [];
  record(
    '落盘 R2.v8.json 除 D1 外与 R2.v7 逐字一致',
    JSON.stringify(stripped) === JSON.stringify(v7Stripped),
    '',
  );
} else {
  record(
    '落盘 R2.v8.json 存在（先跑 build-r2-v8.mjs 生成）',
    false,
    `找不到 ${v8Path}`,
  );
}

// ── 护栏：真实轮次 2026-12-01T0157Z 的报告必须由 unclear 变 relevant ─────
const realReportPath = join(ROUNDS_DIR, 'agent-report-2026-12-01T0157Z.md');
if (existsSync(realReportPath)) {
  const real = readFileSync(realReportPath, 'utf8');
  record(
    '真实轮次 2026-12-01T0157Z 的报告在新判据下判 relevant',
    verdictOf(real, truthV8) === 'relevant',
    `实得 ${verdictOf(real, truthV8)}（旧判据 ${verdictOf(real, truthV7)}）`,
  );
}

const failed = results.filter((r) => !r.ok);
if (asJson) {
  console.log(
    JSON.stringify(
      { total: results.length, failed: failed.length, results },
      null,
      2,
    ),
  );
} else {
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
}
process.exit(failed.length ? 1 : 0);
