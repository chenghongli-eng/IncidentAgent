#!/usr/bin/env node
/**
 * verify-default-truth.mjs 的负对照。
 *
 * 这道闸门 2026-11-18 起是坏的：轮次目录里落进了回放族（P1-20260810）的分数文件，
 * 而闸门只认 R1/R2，`ADOPTED[fault]` 变成 undefined → 直接抛错。
 * 修了「跳过另一个分母」之后，必须证明两件事：
 *
 *   ① 跳过是**记账的跳过**，不是「悄悄不查」——R1/R2 轮次仍然逐轮重打、
 *      逐轮对账；混进来的 P1 轮次被单独计数并报出来。
 *   ② 跳过**没有削弱检出能力**——同样的轮次文件，落盘分数一旦与默认真值
 *      不一致，闸门仍然必须判红退出 1。
 *
 * 用法：node incident/runs/verify-default-truth-control.mjs
 * 退出码：0 全部通过；1 有失败。
 */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HERE = new URL('.', import.meta.url).pathname;
const GATE = join(HERE, 'verify-default-truth.mjs');
const LAB_PATHS = JSON.parse(
  readFileSync(new URL('../lab-paths.json', import.meta.url), 'utf8'),
);
const ROUNDS_DIR = LAB_PATHS.realRoundsDir;

/** 跑闸门，拿退出码与 JSON 报告。 */
function runGate(roundsDir) {
  try {
    const out = execFileSync('node', [GATE, '--json'], {
      env: { ...process.env, MINICLAW_ROUNDS_DIR: roundsDir },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, report: JSON.parse(out) };
  } catch (e) {
    if (e.status === undefined) throw e;
    let report = null;
    try {
      report = JSON.parse(e.stdout);
    } catch {
      /* 崩了就崩了，report 留 null */
    }
    return { code: e.status, report, stderr: e.stderr };
  }
}

/**
 * 把一份真实轮次的分数文件与报告搬进临时目录。
 * 报告路径改成相对名——闸门按 `join(ROUNDS_DIR, stored.report)` 找。
 */
function stageRound(dir, scoreFile, { tamperTier = false } = {}) {
  const score = JSON.parse(readFileSync(join(ROUNDS_DIR, scoreFile), 'utf8'));
  const reportName = score.report.replace(/^.*\//, '');
  const reportSrc = score.report.startsWith('/')
    ? score.report
    : join(ROUNDS_DIR, score.report);
  copyFileSync(reportSrc, join(dir, reportName));
  score.report = reportName;
  if (tamperTier) score.accuracy_tier = 'miss';
  writeFileSync(join(dir, scoreFile), JSON.stringify(score, null, 2));
  return score;
}

/** 在轮次目录里找一份指定故障编号的分数文件。 */
function findScore(faultId) {
  const files = readdirSync(ROUNDS_DIR).filter(
    (f) => f.startsWith('score-') && f.endsWith('.json') && !/\.v\d/.test(f),
  );
  for (const f of files) {
    const s = JSON.parse(readFileSync(join(ROUNDS_DIR, f), 'utf8'));
    if (s.fault_id === faultId) return f;
  }
  throw new Error(`轮次目录里找不到故障 ${faultId} 的分数文件`);
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
}

/* ── 准备素材：一份 R1 轮次、一份回放族 P1 轮次 ───────────────────────── */

const r1File = findScore('R1');
const p1File = findScore('P1-20260810');

/* ── ① 正对照：只有 R1 轮次 → 闸门把它查了，且判绿 ─────────────────── */

{
  const dir = mkdtempSync(join(tmpdir(), 'vdt-ctl-r1-'));
  try {
    stageRound(dir, r1File);
    const { code, report } = runGate(dir);
    check(
      '① R1 轮次被计入对账（不是被跳过）',
      report?.rounds_total === 1 &&
        report?.default_vs_adopted?.same === 1 &&
        report?.skipped_other_family?.length === 0,
      `rounds_total=${report?.rounds_total} same=${report?.default_vs_adopted?.same} skipped=${report?.skipped_other_family?.length}`,
    );
    check('① 闸门判绿（退出码 0）', code === 0, `code=${code}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ── ② 负对照：同一份文件，落盘分数被改坏 → 闸门必须判红 ────────────── */

{
  const dir = mkdtempSync(join(tmpdir(), 'vdt-ctl-tamper-'));
  try {
    stageRound(dir, r1File, { tamperTier: true });
    const { code, report } = runGate(dir);
    check(
      '② 落盘分数与默认真值不一致 → 判红退出 1',
      code === 1 && report?.default_vs_stored?.diff === 1,
      `code=${code} diff=${report?.default_vs_stored?.diff}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ── ③ 回放族混进来：不崩、不污染、单独记账 ─────────────────────────── */

{
  const dir = mkdtempSync(join(tmpdir(), 'vdt-ctl-mixed-'));
  try {
    stageRound(dir, r1File);
    stageRound(dir, p1File);
    const { code, report } = runGate(dir);
    check(
      '③ 回放族轮次被单独记账，不崩闸门',
      code === 0 &&
        report?.skipped_other_family?.length === 1 &&
        report?.skipped_other_family?.[0]?.fault_id === 'P1-20260810',
      `code=${code} skipped=${JSON.stringify(report?.skipped_other_family)}`,
    );
    check(
      '③ 混进另一个分母后，R1 轮次仍然被查（没被连坐）',
      report?.default_vs_adopted?.same === 1 && report?.rounds_total === 2,
      `same=${report?.default_vs_adopted?.same} rounds_total=${report?.rounds_total}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}  ${r.detail ?? ''}`);
  if (!r.ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
