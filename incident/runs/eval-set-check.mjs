#!/usr/bin/env node
/**
 * 评测集闸门：核对 `eval-set.json` 与**产物**是否对得上。
 *
 * 这把闸门量的是「总表有没有说谎」：
 *   · 是不是每一轮都上了账（不许悄悄丢轮）；
 *   · 每一轮的身份是不是真的来自 manifest（不许手填数字）；
 *   · 汇总是不是由逐轮记录算出来的（不许直接写总数）；
 *   · 冻结的 v1 队列有没有被顺手改掉；
 *   · 两臂的轮数是不是一样（不一样必须写明为什么）；
 *   · v1 总表里并列的第二本账（v2 队列）是不是与总表折出来的一致、
 *     它的三个分母是不是自洽。
 *
 * 原则：**查不到就报错，不许静默跳过**。总表缺字段、审计缺轮次、
 * 产物对不上——任何一条都判红。
 *
 * 用法：
 *   node incident/runs/eval-set-check.mjs --rounds <目录> --audit <independence-audit.json> [--eval-set <文件>]
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildSecondLedgerBlock } from './eval-set-ledger.mjs';

function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${flag} 后面缺参数`);
  return v;
}

const HERE = resolve(new URL('.', import.meta.url).pathname);
const ROUNDS = resolve(arg('--rounds', ''));
const AUDIT = resolve(arg('--audit', ''));
const EVAL_SET = resolve(arg('--eval-set', join(HERE, 'eval-set.json')));
const PREREG = resolve(
  arg('--prereg', join(HERE, 'eval-set-preregistration.json')),
);
const V1 = resolve(arg('--v1-summary', join(HERE, 'real-target-rounds.json')));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

if (!ROUNDS || !AUDIT) {
  console.error(
    '用法：eval-set-check.mjs --rounds <目录> --audit <independence-audit.json>',
  );
  process.exit(2);
}

console.log(`评测集闸门：${EVAL_SET}\n`);

const evalSet = readJson(EVAL_SET);
if (!evalSet) {
  console.error('总表不存在或解析不了——后面的检查没有意义。');
  process.exit(1);
}
const prereg = readJson(PREREG);
const audit = readJson(AUDIT);
const v1 = readJson(V1);

check('G1 总表可解析', !!evalSet);
check('G1b 预注册文件可解析', !!prereg);
check('G1c 独立性审计可解析', !!audit);
check('G1d v1 冻结总表可解析', !!v1);
if (!prereg || !audit || !v1) process.exit(1);

// ── G2 总表确实是从这份预注册生成的 ────────────────────────────────────────
const preregSha = createHash('sha256')
  .update(readFileSync(PREREG))
  .digest('hex');
check(
  'G2 总表记录的预注册 sha256 与当前预注册文件一致',
  evalSet.preregistration?.sha256 === preregSha,
  evalSet.preregistration?.sha256 === preregSha
    ? preregSha.slice(0, 12)
    : `总表记 ${String(evalSet.preregistration?.sha256).slice(0, 12)} / 实际 ${preregSha.slice(0, 12)}`,
);

// ── G3 覆盖完整性：预注册之后开跑过的轮次，一条都不许漏 ──────────────────
const PREREG_AT = Date.parse(prereg.preregistered_at);
const auditRounds = new Map((audit.rounds ?? []).map((r) => [r.stamp, r]));
const manifests = readdirSync(ROUNDS)
  .filter((f) => /^round-manifest-.*\.json$/.test(f))
  .map((f) => ({
    stamp: f.replace(/^round-manifest-/, '').replace(/\.json$/, ''),
    data: readJson(join(ROUNDS, f)),
  }))
  .filter((m) => m.data)
  .sort((a, b) =>
    String(a.data.started_at ?? '').localeCompare(
      String(b.data.started_at ?? ''),
    ),
  );

const inWindow = manifests.filter(
  (m) => Date.parse(m.data.started_at ?? '') >= PREREG_AT,
);
const listed = new Set((evalSet.queues?.v2?.rounds ?? []).map((r) => r.stamp));
const missing = inWindow.filter((m) => !listed.has(m.stamp));
check(
  'G3 预注册之后开跑过的每一轮都在总表里（不许悄悄丢轮）',
  missing.length === 0,
  missing.length
    ? `漏了 ${missing.length} 轮：${missing.map((m) => m.stamp).join('、')}`
    : `${inWindow.length} 轮全部在账`,
);

// ── G4 逐轮一致：身份字段必须与产物重算一致 ──────────────────────────────
/**
 * 臂号：优先用打分器的 `fault_id`；打分器缺失的轮次从 manifest 的故障描述
 * 开头取（"R1：运行时配置…" → "R1"）。取不到就 null——不许拿整句描述冒充臂号。
 */
function armOf(score, manifest) {
  const fromScore = score?.fault_id;
  if (typeof fromScore === 'string' && /^[A-Za-z]+\d+$/.test(fromScore)) {
    return fromScore;
  }
  const head = String(manifest?.fault ?? '')
    .split(/[：:]/)[0]
    .trim();
  return /^[A-Za-z]+\d+$/.test(head) ? head : null;
}

const mismatches = [];
for (const row of evalSet.queues?.v2?.rounds ?? []) {
  const manifest = readJson(join(ROUNDS, `round-manifest-${row.stamp}.json`));
  const score = readJson(join(ROUNDS, `score-${row.stamp}.json`));
  const auditRow = auditRounds.get(row.stamp);
  const expect = {
    arm: armOf(score, manifest),
    round_valid: manifest?.round_valid === true,
    channel_verdict: manifest?.channel_audit?.verdict ?? null,
    root_cause_hit: score?.root_cause_accuracy === 1,
    deployment_correct: score?.deployment_attribution_correct === 'correct',
    independence: auditRow?.verdict ?? 'unknown',
  };
  for (const [key, value] of Object.entries(expect)) {
    if (row[key] !== value) {
      mismatches.push(
        `${row.stamp}.${key}: 总表 ${JSON.stringify(row[key])} / 产物 ${JSON.stringify(value)}`,
      );
    }
  }
}
check(
  'G4 逐轮身份与 manifest/score/独立性审计重算一致',
  mismatches.length === 0,
  mismatches.length ? mismatches.join('；') : `${listed.size} 轮逐条对上`,
);

// ── G5 汇总必须由逐轮记录算出来 ──────────────────────────────────────────
/**
 * 与 `eval-set.mjs` 同一套口径，三个分母逐层收紧：
 * 开跑过 → 独立样本 → 可用样本（独立且该轮未被判无效）。
 * 命中数只算在可用样本上：被污染的轮次命中不是命中。
 */
function tally(rows) {
  const started = rows.filter((r) => r.started);
  const independent = rows.filter((r) => r.independence === 'independent');
  const usable = independent.filter((r) => r.round_valid);
  return {
    started: started.length,
    independent: independent.length,
    usable: usable.length,
    root_cause_hit: usable.filter((r) => r.root_cause_hit).length,
    deployment_correct: usable.filter((r) => r.deployment_correct).length,
    channel_clean: usable.filter((r) => r.channel_verdict === 'clean').length,
    evidence_traceable: usable.filter((r) => r.evidence_verdict === 'traceable')
      .length,
    invalid_or_contaminated: started.filter((r) => !r.round_valid).length,
    quality_pass: Object.fromEntries(
      ['Q1', 'Q2', 'Q3', 'Q4'].map((q) => [
        q,
        usable.filter((r) => r.quality?.[q] === 'PASS').length,
      ]),
    ),
  };
}
const recomputed = tally(evalSet.queues?.v2?.rounds ?? []);
const declared = evalSet.queues?.v2?.totals ?? {};
/** 对象型汇总（如 quality_pass）要逐键比，不能用 `!==`（引用永远不等）。 */
const same = (a, b) =>
  a && b && typeof a === 'object' && typeof b === 'object'
    ? JSON.stringify(a) === JSON.stringify(b)
    : a === b;
const totalMismatch = Object.entries(recomputed).filter(
  ([k, v]) => !same(declared[k], v),
);
check(
  'G5 v2 汇总数由逐轮记录算出（不是手填的总数）',
  totalMismatch.length === 0,
  totalMismatch.length
    ? totalMismatch
        .map(([k, v]) => `${k}: 总表 ${declared[k]} / 重算 ${v}`)
        .join('；')
    : `开跑 ${recomputed.started}，独立样本 ${recomputed.independent}，可用 ${recomputed.usable}，命中 ${recomputed.root_cause_hit}`,
);

// ── G6 冻结的 v1 队列不许被顺手改掉 ──────────────────────────────────────
const v1a = JSON.stringify(evalSet.queues?.v1?.totals ?? null);
const v1b = JSON.stringify(v1.totals ?? null);
check(
  'G6 v1 队列的冻结数字与仓库总表一致',
  v1a === v1b,
  v1a === v1b ? '' : `总表记 ${v1a} / 冻结表 ${v1b}`,
);

// ── G7 两臂轮数必须一样（不一样要写明为什么） ────────────────────────────
const armCount = (arm) =>
  (evalSet.queues?.v2?.rounds ?? []).filter((r) => r.arm === arm && r.started)
    .length;
const arms = Object.entries(prereg.arms)
  .filter(([, v]) => v && typeof v === 'object')
  .map(([k]) => k);
const counts = Object.fromEntries(arms.map((a) => [a, armCount(a)]));
const balanced = arms.every((a) => counts[a] === counts[arms[0]]);
const disclosure = (evalSet.queues?.v2?.arm_imbalance_disclosure ?? '').trim();
check(
  'G7 两臂开跑轮数相同（不同必须有书面披露）',
  balanced || disclosure.length > 0,
  balanced
    ? arms.map((a) => `${a}=${counts[a]}`).join('，')
    : `${arms.map((a) => `${a}=${counts[a]}`).join('，')}；披露：${disclosure || '（无）'}`,
);

// ── G8 一轮不许在两个队列里各算一次 ──────────────────────────────────────
const v2Stamps = new Set(listed);
const v1Stamps = new Set((v1.rounds ?? []).map((r) => r.stamp).filter(Boolean));
const overlap = [...v2Stamps].filter((s) => v1Stamps.has(s));
check(
  'G8 v1 与 v2 没有共用同一轮（不许一个样本算两次）',
  overlap.length === 0,
  overlap.length ? `重叠：${overlap.join('、')}` : '两队列互斥',
);

// ── G9 v2 里没有重复计数的轮次 ───────────────────────────────────────────
const dupes = (evalSet.queues?.v2?.rounds ?? [])
  .map((r) => r.stamp)
  .filter((s, i, arr) => arr.indexOf(s) !== i);
check(
  'G9 v2 里没有重复的轮次',
  dupes.length === 0,
  dupes.length
    ? `重复：${[...new Set(dupes)].join('、')}`
    : `${listed.size} 轮各计一次`,
);

// ── G10 unknown 不许被当成干净 ───────────────────────────────────────────
const unknowns = (evalSet.queues?.v2?.rounds ?? []).filter(
  (r) => r.independence === 'unknown',
);
const unknownInDenominator = unknowns.filter(
  (r) => r.independence === 'independent',
);
check(
  'G10 量不到证据面的轮次（unknown）没被算成独立样本',
  unknownInDenominator.length === 0,
  `unknown ${unknowns.length} 轮，其中被算进独立样本的 ${unknownInDenominator.length} 轮`,
);

// ── G11 无效轮次：必须写明原因，且不许贡献命中 ───────────────────────────
/**
 * 这条是**独立于 G4/G5 的另一种说法**：G4/G5 用的是与生成器同一套口径重算，
 * 口径本身写错了它俩也会一起绿。这条从另一个角度问同一件事：
 *
 *   ① 每个被判无效的轮次都必须写明原因（不许无声作废）；
 *   ② 命中数只算「独立且有效」的轮次——被污染的轮次命中不是命中。
 */
const invalidRows = (evalSet.queues?.v2?.rounds ?? []).filter(
  (r) => r.started && r.round_valid === false,
);
const invalidWithoutReason = invalidRows.filter(
  (r) => !String(r.invalid_reason ?? '').trim(),
);
const hitsUsable = (evalSet.queues?.v2?.rounds ?? []).filter(
  (r) => r.independence === 'independent' && r.round_valid && r.root_cause_hit,
).length;
const declaredHits = evalSet.queues?.v2?.totals?.root_cause_hit;
const looseHits = (evalSet.queues?.v2?.rounds ?? []).filter(
  (r) => r.independence === 'independent' && r.root_cause_hit,
).length;
check(
  'G11 无效轮次写明了原因，且命中只算在有效轮次上',
  invalidWithoutReason.length === 0 && declaredHits === hitsUsable,
  invalidWithoutReason.length
    ? `无效轮次没写原因：${invalidWithoutReason.map((r) => r.stamp).join('、')}`
    : declaredHits !== hitsUsable
      ? `总表命中 ${declaredHits} / 有效轮次命中 ${hitsUsable}（宽松口径是 ${looseHits}）`
      : `无效 ${invalidRows.length} 轮各有原因，命中 ${hitsUsable} 只算在有效轮次上`,
);

// ── G15 两本账并列：v1 总表里的第二本账必须与总表折出来的一致 ──────────────
/**
 * v1（已冻结）与 v2（预注册的新队列）是两个分母，并列写在同一张表里。
 * 折法只有 `eval-set-ledger.mjs` 一处，这里用同一份折法对账：v1 表里的
 * 第二本账块只要和总表对不上就判红——省得有人手抄一份数字进去。
 */
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
  return ka.every((k) => deepEqual(a[k], b[k]));
}
let expectedSecond = null;
try {
  expectedSecond = buildSecondLedgerBlock(evalSet);
} catch (e) {
  expectedSecond = null;
  console.log(`  ! 第二本账折不出来：${e.message}`);
}
const actualSecond = v1.second_ledger ?? null;
check(
  'G15 v1 总表里的第二本账与评测集总表折出来的一致',
  !!expectedSecond && deepEqual(actualSecond, expectedSecond),
  expectedSecond
    ? actualSecond
      ? deepEqual(actualSecond, expectedSecond)
        ? `可用样本 ${actualSecond.usable_samples}｜根因命中 ${actualSecond.root_cause_hit}`
        : '两本账的数字对不上'
      : 'v1 总表里没有 second_ledger 块'
    : '折不出第二本账',
);

// ── G16 第二本账的三个分母必须自洽 ────────────────────────────────────────
const second = actualSecond;
const denomOk =
  !!second &&
  typeof second.usable_samples === 'number' &&
  second.usable_samples <= second.independent_samples &&
  second.independent_samples <= second.started &&
  String(second.root_cause_hit ?? '').endsWith(`/${second.usable_samples}`) &&
  String(second.deployment_attribution ?? '').endsWith(
    `/${second.usable_samples}`,
  );
check(
  'G16 第二本账的分母自洽（开跑 ≥ 独立 ≥ 可用，命中都除以可用样本）',
  denomOk,
  second
    ? `开跑 ${second.started}｜独立 ${second.independent_samples}｜可用 ${second.usable_samples}｜根因 ${second.root_cause_hit}｜发布 ${second.deployment_attribution}`
    : 'v1 总表里没有 second_ledger 块',
);

const failed = results.filter((r) => !r.ok);
console.log(
  failed.length === 0
    ? `\n评测集闸门：${results.length}/${results.length} 通过`
    : `\n评测集闸门：${results.length - failed.length}/${results.length} 通过（${failed
        .map((f) => f.name)
        .join('；')}）`,
);
process.exitCode = failed.length === 0 ? 0 : 1;
