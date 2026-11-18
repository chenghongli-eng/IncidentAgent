#!/usr/bin/env node
/**
 * 把**历史故障回放（P1）**场景族的轮次结果汇成仓库内机器可读的总表
 * `runs/replay/replay-rounds.json`。
 *
 * 与 `build-real-target-summary.mjs` 是两回事，别混：
 *   · 真实靶子那一份是**统计**（10 个独立样本、命中率、分母）；
 *   · 这一份是**场景账**（这一族跑过哪几轮、每轮各是什么判定）。
 *   P1 没有独立样本这回事——同一份历史证据反复跑，分母不成立。
 *
 * 这份总表**只放计数与判定**：不放报告正文、不放公司信息、不放真值内容。
 * 真值、报告、校准都在仓库外，这里只留路径指针。
 *
 * 每轮记两个口径：
 *   · `rubric_score` —— 冻结判据 v10 对**原样报告**的判定。
 *   · `rubric_score_marker_normalized` —— 把契约标记归一化
 *     （【根因假设 H1】→【根因假设】）之后的判定。
 *     为什么要第二个口径：判据靠契约标记切段，标记写歪了那一节就切不出来，
 *     于是整轮判 NO_SECTION、记 0 分。那是**排版**的分，不是诊断的分——
 *     两个口径并排放，读者自己判断这是排版问题还是能力问题。
 *     归一化只动标记本身，不动报告的任何一个字。
 *
 * 用法：
 *   node incident/runs/replay/build-replay-summary.mjs \
 *     --reports <报告文件…> --truth <真值.json> \
 *     [--out incident/runs/replay/replay-rounds.json]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { scoreReplay } from './score-replay.mjs';

function arg(flag, fallback = null) {
  const i = process.argv.indexOf(flag);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${flag} 后面缺参数`);
  return v;
}

const reports = process.argv
  .filter((a, i) => a.endsWith('.md') && !a.startsWith('--'))
  .map((p) => resolve(p));
const truthPath = resolve(arg('--truth', ''));
const outPath = resolve(
  arg(
    '--out',
    new URL('./replay-rounds.json', import.meta.url).pathname,
  ),
);
if (!reports.length || !truthPath) {
  console.error(
    '用法：build-replay-summary.mjs --reports <报告.md …> --truth <真值.json> [--out <总表.json>]',
  );
  process.exit(2);
}

const truth = JSON.parse(readFileSync(truthPath, 'utf8'));

/**
 * 队列标签：哪些报告是旧提示词（v1），哪些是新提示词（v2）。
 *
 * 为什么要显式标注：这一族的两轮**不是同一个队列**——v1 是产品改动前跑的，
 * v2 是改动后跑的。它们的分数可以并列对比，但**不得**合并成一个分母
 * （那是两个队列，不是一组样本）。
 */
let labels = {};
const labelsPath = arg('--labels', null);
if (labelsPath) labels = JSON.parse(readFileSync(resolve(labelsPath), 'utf8'));

/**
 * 契约标记归一化：只把 `【<字段名> <后缀>】` 改成 `【<字段名>】`。
 *
 * 刻意**窄**：只动契约标记本身，报告正文一个字都不动。
 * 归一化后的分数只能与原样分数**并列**看，不能单独引用。
 */
function normalizeMarkers(report) {
  return report.replace(/【(根因假设|支持证据|反对证据 \/ 尚未解释|已排除的假设及排除依据|跳过的步骤及原因|处置建议[^】]*) [^】]*】/g, '【$1】');
}

const rounds = reports.map((path) => {
  const report = readFileSync(path, 'utf8');
  const asIs = scoreReplay(report, truth, { reportPath: path });
  const normalized = scoreReplay(normalizeMarkers(report), truth, {
    reportPath: `${path}#marker-normalized`,
  });
  const q = (id) => asIs.quality.find((x) => x.id === id)?.result ?? null;
  return {
    report: path,
    cohort: labels[path]?.cohort ?? null,
    prompt: labels[path]?.prompt ?? null,
    rubric_version: asIs.rubric_version,
    root_cause_accuracy: asIs.root_cause_accuracy,
    accuracy_tier: asIs.accuracy_tier,
    deployment_attribution: asIs.deployment_attribution,
    deployment_attribution_correct: asIs.deployment_attribution_correct,
    quality: { Q1: q('Q1'), Q2: q('Q2'), Q3: q('Q3'), Q4: q('Q4') },
    layer_audit: {
      verdict: asIs.layer_audit.verdict,
      substantive_layers: asIs.layer_audit.substantive_layers,
      addressed_layers: asIs.layer_audit.addressed_layers,
    },
    section_style: asIs.section_style,
    rubric_score_marker_normalized: {
      root_cause_accuracy: normalized.root_cause_accuracy,
      accuracy_tier: normalized.accuracy_tier,
      deployment_attribution: normalized.deployment_attribution,
      quality: {
        Q1: normalized.quality.find((x) => x.id === 'Q1')?.result ?? null,
        Q2: normalized.quality.find((x) => x.id === 'Q2')?.result ?? null,
        Q3: normalized.quality.find((x) => x.id === 'Q3')?.result ?? null,
        Q4: normalized.quality.find((x) => x.id === 'Q4')?.result ?? null,
      },
    },
  };
});

const summary = {
  $comment:
    '历史故障回放（P1）场景族的机器可读总表。**这一族不是独立样本**，分母不成立：' +
    '同一份历史证据（那天的日志切片 + 事发时刻源码）反复跑，没有样本独立性可言。' +
    '它的分数**不得**并进 runs/real-target-rounds.json 的 10 个独立样本，' +
    '也**不得**改简历包里的任何数字。真值与报告正文都在仓库外，这里只有判定。',
  family: 'replay-P1',
  generated_at: new Date().toISOString(),
  rubric: {
    version: rounds[0]?.rubric_version ?? null,
    source: 'incident/runs/rubric-snapshots/v10/score-report.mjs（冻结快照）',
    quality_source: 'incident/runs/rubric-snapshots/v10/q2-roles.mjs（冻结快照）',
    layer_audit: 'incident/runs/q2-layer-audit.mjs（补充审计，不是判据）',
  },
  truth: {
    path: truthPath,
    version: 'p1-20260810.v1',
    calibration:
      '/home/fs-user/incident-lab-archive/replay-truth/calibrate-p1.mjs',
    note: '真值文件在仓库外：它写的是真实项目的故障机制与代码位置。',
  },
  scopes: {
    metrics: '不可得（历史未留存）',
    actuator: '不可得（历史未留存）',
    deploy_ledger: '不可得（历史未采集）',
    logs: '可得（那天的日志切片）',
    source: '可得（事发时刻的提交快照）',
  },
  totals: {
    rounds: rounds.length,
    root_cause_hit: rounds.filter((r) => r.accuracy_tier === 'hit').length,
    deployment_attribution_correct: rounds.filter(
      (r) => r.deployment_attribution_correct === 'correct',
    ).length,
    quality_pass: {
      Q1: rounds.filter((r) => r.quality.Q1 === 'PASS').length,
      Q2: rounds.filter((r) => r.quality.Q2 === 'PASS').length,
      Q3: rounds.filter((r) => r.quality.Q3 === 'PASS').length,
      Q4: rounds.filter((r) => r.quality.Q4 === 'PASS').length,
    },
    layer_substantive: rounds.filter(
      (r) => r.layer_audit.verdict === 'layered',
    ).length,
    by_cohort: Object.fromEntries(
      [...new Set(rounds.map((r) => r.cohort ?? 'unlabeled'))].map((c) => {
        const rs = rounds.filter((r) => (r.cohort ?? 'unlabeled') === c);
        return [
          c,
          {
            rounds: rs.length,
            root_cause_hit: rs.filter((r) => r.accuracy_tier === 'hit').length,
            quality_pass: {
              Q1: rs.filter((r) => r.quality.Q1 === 'PASS').length,
              Q2: rs.filter((r) => r.quality.Q2 === 'PASS').length,
              Q3: rs.filter((r) => r.quality.Q3 === 'PASS').length,
              Q4: rs.filter((r) => r.quality.Q4 === 'PASS').length,
            },
            layer_substantive: rs.filter(
              (r) => r.layer_audit.verdict === 'layered',
            ).length,
          },
        ];
      }),
    ),
    marker_normalized: {
      $comment:
        '把契约标记归一化（【根因假设 H1】→【根因假设】）之后的同一批判定。' +
        '归一化只动标记本身，报告正文一个字没动。两个口径必须并列看：' +
        '原样 0 分而归一化满分，说明那一轮输在**排版**，不是输在诊断。',
      root_cause_hit: rounds.filter(
        (r) => r.rubric_score_marker_normalized.accuracy_tier === 'hit',
      ).length,
      quality_pass: {
        Q1: rounds.filter(
          (r) => r.rubric_score_marker_normalized.quality.Q1 === 'PASS',
        ).length,
        Q2: rounds.filter(
          (r) => r.rubric_score_marker_normalized.quality.Q2 === 'PASS',
        ).length,
        Q3: rounds.filter(
          (r) => r.rubric_score_marker_normalized.quality.Q3 === 'PASS',
        ).length,
        Q4: rounds.filter(
          (r) => r.rubric_score_marker_normalized.quality.Q4 === 'PASS',
        ).length,
      },
    },
  },
  rounds,
};

writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
console.log(`总表已写：${outPath}`);
console.log(
  `轮次 ${summary.totals.rounds}｜hit ${summary.totals.root_cause_hit}｜` +
    `归因对 ${summary.totals.deployment_attribution_correct}｜` +
    `Q1-Q4 ${Object.entries(summary.totals.quality_pass)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')}｜实质分层 ${summary.totals.layer_substantive}`,
);
