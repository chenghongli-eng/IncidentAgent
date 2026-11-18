#!/usr/bin/env node
/**
 * 历史故障回放场景族的打分入口。
 *
 * 为什么单独一个入口（不直接用 runs/score-report.mjs）：
 *   1. **判据必须是冻结快照**。这一族是 2026-11-18 才开的新场景族，
 *      它的分数必须用**当时那把尺子**量。这里 import 的是
 *      rubric-snapshots/v10/score-report.mjs，不是 runs/score-report.mjs——
 *      后者会跟着判据演进走，改一次就把这一族的历史分数改写了。
 *   2. **两把尺子一起出**：冻结判据的 Q2（量词）与分层实质审计（量内容）。
 *      报告契约里写着四个层标签，Q2 会一路满分——所以这两把尺子必须并列披露，
 *      单看 Q2 会把「照着模板抄」当成「分了层」。
 *   3. **真值在仓库外**。本脚本只收路径，不收答案。
 *
 * 用法：
 *   node incident/runs/replay/score-replay.mjs <report.md> <truth.json> [--out <score.json>]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNS = resolve(HERE, '..');

const { scoreReport } = await import(
  new URL('../rubric-snapshots/v10/score-report.mjs', import.meta.url).href
);
const { auditReport } = await import(
  new URL('../q2-layer-audit.mjs', import.meta.url).href
);

/**
 * 打一份回放报告。
 *
 * 输出结构与真实靶子的分数文件**对齐**（字段名一样），
 * 这样 `round-table.mjs` 那类汇总脚本不用为这一族再写一遍。
 */
export function scoreReplay(report, truth, meta = {}) {
  const scored = scoreReport(report, truth, meta);
  const layers = auditReport(report);
  return {
    ...scored,
    rubric_source: 'rubric-snapshots/v10/score-report.mjs',
    layer_audit: {
      verdict: layers.verdict,
      substantive_layers: layers.substantive_layers,
      addressed_layers: layers.addressed_layers,
      layers: layers.layers.map((l) => ({
        role: l.role,
        name: l.name,
        mentioned: l.mentioned,
        addressed: l.addressed,
        substantive: l.substantive,
      })),
    },
  };
}

const isMain =
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const args = process.argv.slice(2);
  const reportPath = args[0];
  const truthPath = args[1];
  if (!reportPath || !truthPath) {
    console.error(
      'usage: score-replay.mjs <report.md> <truth.json> [--out <score.json>]',
    );
    process.exit(2);
  }
  const outIdx = args.indexOf('--out');
  const outPath = outIdx === -1 ? null : args[outIdx + 1];

  const report = readFileSync(reportPath, 'utf8');
  const truth = JSON.parse(readFileSync(truthPath, 'utf8'));
  const out = scoreReplay(report, truth, { reportPath, truthPath });

  if (outPath) {
    writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
    console.log(`分数已存：${outPath}`);
  }
  console.log(
    `\n=== 回放评分：${out.fault_id}（${out.fault_class}） ===\n` +
      `Root Cause Accuracy：${out.root_cause_accuracy.toFixed(1)}（tier=${out.accuracy_tier}）\n` +
      `发布归因：${out.deployment_attribution}（真值要求 ${out.deployment_expected}）\n` +
      `分层实质审计：${out.layer_audit.verdict}（实质层 ${out.layer_audit.substantive_layers} / 交代层 ${out.layer_audit.addressed_layers}）`,
  );
  for (const r of out.quality) {
    console.log(`  [${r.result}] ${r.id} ${r.name}`);
  }
  if (out.needs_review?.length) {
    console.log('\n需人工复核：');
    for (const n of out.needs_review) console.log(`  ${n.id}: ${n.reason}`);
  }
  console.log('');
}
