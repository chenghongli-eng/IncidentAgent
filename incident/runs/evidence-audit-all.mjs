#!/usr/bin/env node
/**
 * 批量跑证据链审计（Eval V2），给所有历史轮次补上 V2 产物。
 *
 * 为什么单独一个脚本，而不是回头改历史 manifest：
 *   manifest 是那一轮当时留下的记录，回头改它等于改写历史。
 *   V2 是旁路的，历史轮次的 V2 结果应该**另存**，与那一轮的原始记录分开。
 *
 * 产物：`evidence-audit-<stamp>.json`，与 `score-<stamp>.json` 并排。
 *
 * 用法：
 *   node incident/runs/evidence-audit-all.mjs
 *   node incident/runs/evidence-audit-all.mjs --fixture-only   # 只扫仓库内夹具
 *   node incident/runs/evidence-audit-all.mjs --json
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditEvidence } from './evidence-audit.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const RUNS = here;
const ROOT = resolve(here, '../..');

/** manifest 里的路径带 `<repo>` / `<home>` 占位符（脱敏产物）。 */
function expand(p) {
  if (!p) return null;
  return p.replace(/^<repo>/, `${ROOT}/`).replace(/^<home>/, `${homedir()}/`);
}

/**
 * 路径一律存**相对** `incident/runs/` 的形式。
 *
 * 与 `score-*.json` 的约定一致，也不往仓库里写本机绝对路径。
 * 仓库外的归档路径写成 `~/...`，不写完整绝对路径。
 */
function rel(p) {
  if (!p) return null;
  const r = resolve(p);
  if (r.startsWith(`${RUNS}/`)) return r.slice(RUNS.length + 1);
  if (r.startsWith(`${homedir()}/`))
    return `~/${r.slice(homedir().length + 1)}`;
  return r;
}

/**
 * 收集所有轮次：manifest 里同时有报告和 transcript 的那些。
 *
 * 默认扫两处：
 *   1. 仓库内 `incident/runs/`——合成夹具的轮次。
 *   2. 仓库外 `~/incident-lab-archive/lab-data/rounds/`——真实靶子的轮次。
 *      那边才是**有交付价值的样本**（10 个独立样本，根因 10/10）。
 */
function collectRounds(dirs) {
  const out = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir).filter(
      (f) => f.startsWith('round-manifest-') && f.endsWith('.json'),
    );
    for (const f of files) {
      let m;
      try {
        m = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      } catch {
        continue;
      }
      const report = expand(m.agent?.report);
      const transcript = expand(m.agent?.transcript);
      if (!report || !transcript) continue;
      if (!existsSync(report) || !existsSync(transcript)) continue;
      out.push({
        stamp: m.stamp,
        fault: m.fault ?? null,
        report,
        transcript,
        round_valid: m.round_valid ?? null,
        invalid_reason: m.invalid_reason ?? null,
        score: m.score ?? null,
        source: dir === RUNS ? 'fixture' : 'real',
      });
    }
  }
  out.sort((a, b) => String(a.stamp).localeCompare(String(b.stamp)));
  return out;
}

const ARCHIVE = join(homedir(), 'incident-lab-archive/lab-data/rounds');
const rounds = collectRounds(
  process.argv.includes('--fixture-only') ? [RUNS] : [RUNS, ARCHIVE],
);
const results = [];

for (const r of rounds) {
  const audit = auditEvidence(
    readFileSync(r.report, 'utf8'),
    readFileSync(r.transcript, 'utf8'),
    { reportPath: rel(r.report), transcriptPath: rel(r.transcript) },
  );
  const out = {
    ...audit,
    stamp: r.stamp,
    fault: r.fault,
    source: r.source,
    round_valid: r.round_valid,
    invalid_reason: r.invalid_reason,
    // v10 分数原样带着，不重算、不覆盖——V2 与它是并列的两把尺子
    v10_root_cause_accuracy: r.score?.root_cause_accuracy ?? null,
    v10_accuracy_tier: r.score?.accuracy_tier ?? null,
  };
  const dest = join(RUNS, `evidence-audit-${r.stamp}.json`);
  writeFileSync(dest, `${JSON.stringify(out, null, 2)}\n`);
  results.push(out);
}

const asJson = process.argv.includes('--json');
if (asJson) {
  console.log(JSON.stringify(results, null, 2));
} else {
  console.log('\n=== 证据链审计汇总（Eval V2）===\n');
  console.log(
    '轮次                     源     故障  v10    V2 判决              支持率   无依据  冲突',
  );
  for (const r of results) {
    const s = r.summary;
    // 真实靶子的 fault 字段是整句描述，表格里只留编号。
    const fault = String(r.fault ?? '-');
    const short = fault.length > 6 ? `${fault.slice(0, 5)}…` : fault;
    console.log(
      `${String(r.stamp).padEnd(24)} ${String(r.source ?? '-').padEnd(6)} ` +
        `${short.padEnd(6)} ` +
        `${String(r.v10_root_cause_accuracy ?? '-').padEnd(5)} ` +
        `${r.verdict.padEnd(21)} ` +
        `${((s.support_rate ?? 0) * 100).toFixed(1).padStart(5)}%  ` +
        `${String(s.unsupported).padStart(5)}  ${String(s.conflict).padStart(4)}`,
    );
  }
  const tot = results.reduce((a, r) => a + r.summary.anchors, 0);
  const bad = results.reduce(
    (a, r) => a + r.summary.unsupported + r.summary.conflict,
    0,
  );
  console.log(
    `\n合计 ${results.length} 轮 / ${tot} 个锚点，问题 ${bad} 个（${((100 * bad) / Math.max(tot, 1)).toFixed(2)}%）`,
  );
  console.log('产物：incident/runs/evidence-audit-<stamp>.json\n');
}
