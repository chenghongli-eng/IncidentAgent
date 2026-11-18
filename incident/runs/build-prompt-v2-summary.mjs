#!/usr/bin/env node
/**
 * 把 **prompt v2 队列**（分层归因产品改动之后的重跑批次）的轮次结果汇成
 * 仓库内机器可读的台账 `runs/prompt-v2-rounds.json`。
 *
 * 与 `build-real-target-summary.mjs` 的分工：
 *   · 那一份是 **v1 队列**（10 个独立样本）的统计总表，是简历包数字的来源；
 *   · 这一份是 **v2 队列**（另一个队列，分母不同）的台账。
 * 两份**不得合并**：v2 的样本数、轮次数、判定都另立一份，原因见
 * `runs/prompt-v2-preregistration.md`。
 *
 * 两把尺子并列：
 *   · 冻结判据 v10 的 Q2（词面）——头条数字只用它；
 *   · 分层实质审计（`runs/q2-layer-audit.mjs`）——补充量具，不进头条数字，
 *     但必须与 Q2 并排给出。
 *
 * 计数规则（预注册里钉死的）：
 *   · 所有开跑的轮次都进分母；
 *   · 中止的轮次按 **FAIL** 计入，不剔除；
 *   · 通道审计判 `clean` 的轮次才算独立样本（与 v1 同一把尺子）。
 *
 * 用法：
 *   node incident/runs/build-prompt-v2-summary.mjs \
 *     --rounds  <仓库外 lab-data/rounds 目录> \
 *     --cohort  <仓库外 cohort 清单.json> \
 *     [--v1     incident/runs/real-target-rounds.json] \
 *     [--out    incident/runs/prompt-v2-rounds.json]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { auditReport } from './q2-layer-audit.mjs';

function arg(flag, fallback = null) {
  const i = process.argv.indexOf(flag);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${flag} 后面缺参数`);
  return v;
}

const ROUNDS = resolve(arg('--rounds', ''));
const COHORT = resolve(arg('--cohort', ''));
const V1 = arg('--v1', 'incident/runs/real-target-rounds.json');
const OUT = resolve(
  arg('--out', join(process.cwd(), 'incident/runs/prompt-v2-rounds.json')),
);
if (!ROUNDS || !COHORT) {
  console.error(
    '用法：build-prompt-v2-summary.mjs --rounds <目录> --cohort <cohort.json>',
  );
  process.exit(2);
}

const cohort = JSON.parse(readFileSync(COHORT, 'utf8'));

const rounds = [];
for (const entry of cohort.rounds) {
  const stamp = entry.stamp;
  const manifestPath = join(ROUNDS, `round-manifest-${stamp}.json`);
  let manifest = null;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    manifest = null;
  }

  if (!manifest) {
    // 轮次开了跑但没有产物（中止在产物落盘之前）：按预注册规则计入分母，判 FAIL。
    rounds.push({
      stamp,
      arm: entry.arm,
      status: 'aborted',
      counted_in_denominator: true,
      abort_reason: entry.abort_reason ?? '没有产物（轮次在落盘前中止）',
      independent: false,
      root_cause: 'FAIL',
      root_cause_correct: false,
      deployment_attribution: null,
      deployment_attribution_correct: false,
      quality: { Q1: 'FAIL', Q2: 'FAIL', Q3: 'FAIL', Q4: 'FAIL' },
      layer_audit: null,
    });
    continue;
  }

  const scorePath = join(ROUNDS, `score-${stamp}.json`);
  let score = null;
  try {
    score = JSON.parse(readFileSync(scorePath, 'utf8'));
  } catch {
    score = null;
  }

  const reportPath = manifest.agent?.report ?? null;
  let layer = null;
  if (reportPath) {
    try {
      const layers = auditReport(readFileSync(reportPath, 'utf8'));
      layer = {
        verdict: layers.verdict,
        substantive_layers: layers.substantive_layers,
        addressed_layers: layers.addressed_layers,
      };
    } catch {
      layer = null;
    }
  }

  const aborted = manifest.aborted === true || manifest.round_valid === false;
  const audit = manifest.channel_audit ?? {};
  const independent = !aborted && (audit.verdict ?? 'unknown') === 'clean';

  rounds.push({
    stamp,
    arm: entry.arm,
    status: aborted ? 'aborted' : 'completed',
    counted_in_denominator: true,
    abort_reason: aborted ? (manifest.invalid_reason ?? manifest.aborted_stack ?? '中止') : null,
    independent,
    channel_audit: {
      verdict: audit.verdict ?? null,
      contaminating: audit.contaminating ?? null,
      out_of_surface: audit.out_of_surface ?? null,
    },
    root_cause: score?.accuracy_tier ?? 'FAIL',
    root_cause_correct: (score?.accuracy_tier ?? 'miss') === 'hit',
    root_cause_accuracy: score?.root_cause_accuracy ?? 0,
    deployment_attribution: score?.deployment_attribution ?? null,
    deployment_attribution_correct:
      score?.deployment_attribution_correct === 'correct',
    quality: Object.fromEntries(
      (score?.quality ?? []).map((x) => [x.id, x.result]),
    ),
    layer_audit: layer,
    agent_duration_s:
      manifest.agent?.started_at && manifest.agent?.finished_at
        ? Math.round(
            (Date.parse(manifest.agent.finished_at) -
              Date.parse(manifest.agent.started_at)) /
              1000,
          )
        : null,
    rubric_version: score?.rubric_version ?? null,
  });
}

const counted = rounds.filter((r) => r.counted_in_denominator);
const independentRounds = counted.filter((r) => r.independent);
const q = (id) => counted.filter((r) => r.quality?.[id] === 'PASS').length;

const byArm = {};
for (const arm of [...new Set(counted.map((r) => r.arm))].sort()) {
  const rs = counted.filter((r) => r.arm === arm);
  byArm[arm] = {
    rounds: rs.length,
    aborted: rs.filter((r) => r.status === 'aborted').length,
    root_cause_hit: rs.filter((r) => r.root_cause_correct).length,
    quality_pass: {
      Q1: rs.filter((r) => r.quality?.Q1 === 'PASS').length,
      Q2: rs.filter((r) => r.quality?.Q2 === 'PASS').length,
      Q3: rs.filter((r) => r.quality?.Q3 === 'PASS').length,
      Q4: rs.filter((r) => r.quality?.Q4 === 'PASS').length,
    },
    layer_substantive: rs.filter((r) => r.layer_audit?.verdict === 'layered')
      .length,
  };
}

let v1Baseline = null;
try {
  const v1 = JSON.parse(readFileSync(resolve(V1), 'utf8'));
  v1Baseline = {
    $comment:
      'v1 队列（另一个队列，分母不同）的对照数字。**不得**与 v2 合并成一个样本数。',
    source: V1,
    rounds: v1.totals?.rounds ?? null,
    root_cause_hit: v1.totals?.root_cause_hit ?? null,
    quality_pass: v1.totals?.quality_pass ?? null,
  };
} catch {
  v1Baseline = null;
}

const summary = {
  $comment:
    'prompt v2 队列台账：分层归因产品改动之后的重跑批次。判据冻结在 v10，' +
    '改的是产品（提示词与技能契约）。计数规则见 runs/prompt-v2-preregistration.md：' +
    '所有开跑的轮次都进分母，中止按 FAIL 计入。**这份台账不得并入** ' +
    'runs/real-target-rounds.json（v1 队列），也**不得**改简历包里的数字。',
  cohort: cohort.name ?? 'prompt-v2',
  generated_at: new Date().toISOString(),
  rubric: {
    version: 'v10',
    source: 'incident/runs/rubric-snapshots/v10/score-report.mjs（冻结快照）',
    layer_audit: 'incident/runs/q2-layer-audit.mjs（补充量具，不是判据）',
  },
  product_change: {
    what: '报告契约与提示词里的「分层归因」改成四层（触发源/必要条件/放大条件/背景条件）',
    commits: ['0137079'],
    pre_registration: 'incident/runs/prompt-v2-preregistration.md',
  },
  scopes: {
    metrics: '可得（Prometheus）',
    actuator: '可得（/actuator）',
    deploy_ledger: '可得（发布台账）',
    logs: '可得（运行实例的日志目录）',
    source: '可得（源码快照）',
  },
  totals: {
    rounds_attempted: counted.length,
    rounds_completed: counted.filter((r) => r.status === 'completed').length,
    rounds_aborted: counted.filter((r) => r.status === 'aborted').length,
    independent_samples: independentRounds.length,
    root_cause_hit: counted.filter((r) => r.root_cause_correct).length,
    deployment_attribution_correct: counted.filter(
      (r) => r.deployment_attribution_correct,
    ).length,
    quality_pass: { Q1: q('Q1'), Q2: q('Q2'), Q3: q('Q3'), Q4: q('Q4') },
    layer_substantive: counted.filter((r) => r.layer_audit?.verdict === 'layered')
      .length,
  },
  by_arm: byArm,
  v1_baseline: v1Baseline,
  rounds,
};

writeFileSync(OUT, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
console.log(`台账已写：${OUT}`);
console.log(
  `开跑 ${summary.totals.rounds_attempted}（中止 ${summary.totals.rounds_aborted}）｜` +
    `hit ${summary.totals.root_cause_hit}｜归因对 ${summary.totals.deployment_attribution_correct}｜` +
    `Q1-Q4 ${Object.entries(summary.totals.quality_pass)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')}｜实质分层 ${summary.totals.layer_substantive}`,
);
