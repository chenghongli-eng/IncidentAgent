#!/usr/bin/env node
/**
 * 「评测集闸门」这把尺子的负对照。
 *
 * 这把闸门量的是「总表有没有说谎」——说谎的方式都不会报错，只会**静悄悄地**少一轮、
 * 改一个命中数、把两臂的差异抹平。所以必须证明每条检查都真的会拦：
 *
 *   ① 正样本：真总表原样 → 闸门全绿；
 *   ② 负对照：漏一轮 / 改命中数 / 改 v1 冻结数字 / 拿 unknown 当干净 /
 *      一轮算两次 / 两臂不齐且不披露 —— 每一项都必须判红，且**报出对应的那条检查**；
 *   ③ 近似的正对照：只改**表述**（把轮次顺序倒过来、给总表换时间戳）→ 仍判绿，
 *      免得闸门变成「见字就红」。
 *
 * 用法：
 *   node incident/runs/eval-set-check-control.mjs --rounds <目录> --audit <independence-audit.json>
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = resolve(fileURLToPath(new URL('.', import.meta.url)));
const CHECK = join(here, 'eval-set-check.mjs');
const PREREG = join(here, 'eval-set-preregistration.json');
const V1 = join(here, 'real-target-rounds.json');

function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${flag} 后面缺参数`);
  return v;
}
const ROUNDS = resolve(arg('--rounds', ''));
const AUDIT = resolve(arg('--audit', ''));
const EVAL_SET = resolve(arg('--eval-set', join(here, 'eval-set.json')));
if (!ROUNDS || !AUDIT) {
  console.error(
    '用法：eval-set-check-control.mjs --rounds <目录> --audit <independence-audit.json>',
  );
  process.exit(2);
}

const SCRATCH = mkdtempSync(join(tmpdir(), 'evalset-control-'));
process.on('exit', () => rmSync(SCRATCH, { recursive: true, force: true }));

let pass = 0;
let fail = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? ` —— ${detail}` : ''}`);
  }
}

function runGate(evalSetPath, extra = [], v1Path = V1) {
  const res = spawnSync(
    process.execPath,
    [
      CHECK,
      '--rounds',
      ROUNDS,
      '--audit',
      AUDIT,
      '--eval-set',
      evalSetPath,
      '--prereg',
      PREREG,
      '--v1-summary',
      v1Path,
      ...extra,
    ],
    { encoding: 'utf8', cwd: here },
  );
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

const base = JSON.parse(readFileSync(EVAL_SET, 'utf8'));
const baseV1 = JSON.parse(readFileSync(V1, 'utf8'));

/** 写一份改过的总表到临时目录。 */
function variant(name, mutate) {
  const copy = JSON.parse(JSON.stringify(base));
  mutate(copy);
  const p = join(SCRATCH, `${name}.json`);
  writeFileSync(p, JSON.stringify(copy, null, 2));
  return p;
}

/** 写一份改过的 v1 冻结总表到临时目录。 */
function v1Variant(name, mutate) {
  const copy = JSON.parse(JSON.stringify(baseV1));
  mutate(copy);
  const p = join(SCRATCH, `${name}.json`);
  writeFileSync(p, JSON.stringify(copy, null, 2));
  return p;
}

// ── ① 正样本 ────────────────────────────────────────────────────────────────
console.log('① 正样本：真总表原样 → 全绿');
{
  const r = runGate(EVAL_SET);
  check('真总表判绿', r.code === 0, r.out.split('\n').slice(-3).join(' / '));
}

// ── ② 负对照 ────────────────────────────────────────────────────────────────
console.log('② 负对照');

{
  // ②-a 漏掉一轮（悄悄丢轮）
  const p = variant('drop-round', (c) => {
    c.queues.v2.rounds.pop();
    c.queues.v2.totals.started -= 1;
  });
  const r = runGate(p);
  check(
    '漏一轮 → 判红且报 G3/G5',
    r.code !== 0 && r.out.includes('G3') && r.out.includes('G5'),
    r.out.includes('G3') ? '' : r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-b 改一个命中数（命中数与产物对不上）
  const p = variant('fake-hit', (c) => {
    const row = c.queues.v2.rounds.find((x) => x.started);
    if (row) row.root_cause_hit = !row.root_cause_hit;
  });
  const r = runGate(p);
  check(
    '篡改命中数 → 判红且报 G4',
    r.code !== 0 && r.out.includes('G4'),
    r.out.includes('G4') ? '' : r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-c 汇总数被手填（逐轮对得上，但总数被改）
  const p = variant('fake-total', (c) => {
    c.queues.v2.totals.root_cause_hit += 1;
  });
  const r = runGate(p);
  check(
    '手填总数 → 判红且报 G5',
    r.code !== 0 && r.out.includes('G5'),
    r.out.includes('G5') ? '' : r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-d 冻结的 v1 数字被改
  const p = variant('tamper-v1', (c) => {
    c.queues.v1.totals.independent_samples = 12;
  });
  const r = runGate(p);
  check(
    '改 v1 冻结数字 → 判红且报 G6',
    r.code !== 0 && r.out.includes('G6'),
    r.out.includes('G6') ? '' : r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-e 预注册换了（总表还是旧的预注册算出来的）
  const p = variant('stale-prereg', (c) => {
    c.preregistration.sha256 = '0'.repeat(64);
  });
  const r = runGate(p);
  check(
    '预注册 sha256 对不上 → 判红且报 G2',
    r.code !== 0 && r.out.includes('G2'),
    r.out.includes('G2') ? '' : r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-f 把 unknown 的一轮说成 independent
  const p = variant('unknown-as-clean', (c) => {
    const row = c.queues.v2.rounds.find((x) => x.independence === 'unknown');
    if (!row) return;
    row.independence = 'independent';
  });
  const r = runGate(p);
  check(
    'unknown 当成独立样本 → 判红（报 G4 或 G5）',
    r.code !== 0 && (r.out.includes('G4') || r.out.includes('G5')),
    r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-g 一轮算两次
  const p = variant('double-count', (c) => {
    const row = c.queues.v2.rounds[0];
    if (row) c.queues.v2.rounds.push({ ...row });
  });
  const r = runGate(p);
  check(
    '一轮算两次 → 判红且报 G9',
    r.code !== 0 && r.out.includes('G9'),
    r.out.includes('G9') ? '' : r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-h 两臂不齐且没有披露
  const p = variant('arm-imbalance', (c) => {
    const rows = c.queues.v2.rounds;
    const arm = c.queues.v2.totals.by_arm
      ? Object.keys(c.queues.v2.totals.by_arm)
      : [];
    if (rows.length && arm.length === 2) {
      const other = rows.find((x) => x.arm === arm[1]);
      if (other) other.arm = arm[0];
    }
    c.queues.v2.arm_imbalance_disclosure = '';
  });
  const r = runGate(p);
  check(
    '两臂不齐且不披露 → 判红且报 G7',
    r.code !== 0 && r.out.includes('G7'),
    r.out.includes('G7') ? '' : r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-i 轮次身份与产物对不上（把通道判据换成一个与产物不同的值）
  // 注意：必须换成**与产物不同**的值——挑中本来就是 clean 的那轮再写 clean
  // 等于没改，这条对照就白测了（负对照自己也可能量错东西）。
  const p = variant('fake-channel', (c) => {
    const row = c.queues.v2.rounds.find(
      (x) => x.channel_verdict && x.channel_verdict !== 'clean',
    );
    if (row) row.channel_verdict = 'clean';
    else {
      const any = c.queues.v2.rounds.find((x) => x.channel_verdict);
      if (any) any.channel_verdict = 'contaminated';
    }
  });
  const r = runGate(p);
  check(
    '轮次身份与产物对不上 → 判红且报 G4',
    r.code !== 0 && r.out.includes('G4'),
    r.out.includes('G4') ? '' : r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-j 无效轮次被无声作废（抹掉它的原因）
  // 这条只有 G11 会拦：G4/G5 重算的是身份与汇总，都不看 invalid_reason。
  const p = variant('silent-invalid', (c) => {
    const row = c.queues.v2.rounds.find(
      (x) => x.started && x.round_valid === false,
    );
    if (row) row.invalid_reason = '';
  });
  const r = runGate(p);
  check(
    '无效轮次被抹掉原因 → 判红且报 G11',
    r.code !== 0 && r.out.includes('G11'),
    r.out.includes('G11') ? '' : r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-k 对象型汇总（quality_pass）被改
  // 这条量的是新加的逐键比较：正对照已证明「值正确时判绿」，
  // 这里证明「值错一个键时判红」——两半都要有，只有一半等于没量。
  const p = variant('fake-quality-pass', (c) => {
    if (c.queues.v2.totals.quality_pass?.Q2 !== undefined) {
      c.queues.v2.totals.quality_pass.Q2 += 1;
    }
  });
  const r = runGate(p);
  check(
    '质量判据通过数被改 → 判红且报 G5',
    r.code !== 0 && r.out.includes('G5'),
    r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-l 第二本账被手抄错（v1 表里的数字与总表对不上）
  // 这条量的是 G15：v1 表里的第二本账块必须与评测集总表折出来的一致，
  // 手抄的数一律拦下。
  const p = v1Variant('v1-second-ledger-tampered', (c) => {
    if (c.second_ledger) c.second_ledger.usable_samples = 13;
  });
  const r = runGate(EVAL_SET, [], p);
  check(
    '第二本账被手抄错 → 判红且报 G15',
    r.code !== 0 && r.out.includes('G15'),
    r.out.split('\n').slice(-4).join(' / '),
  );
}

{
  // ②-m 第二本账的分母不自洽（命中的分母不等于可用样本）
  // 这条量的是 G16：分母层层收紧是硬约束，写成「除以开跑数」也不行。
  const p = v1Variant('v1-second-ledger-denominator', (c) => {
    if (c.second_ledger) {
      c.second_ledger.root_cause_hit = `${c.second_ledger.root_cause_hit.split('/')[0]}/${c.second_ledger.started}`;
      c.second_ledger.deployment_attribution = `${c.second_ledger.deployment_attribution.split('/')[0]}/${c.second_ledger.started}`;
    }
  });
  const r = runGate(EVAL_SET, [], p);
  check(
    '第二本账分母不自洽 → 判红且报 G16',
    r.code !== 0 && r.out.includes('G16'),
    r.out.split('\n').slice(-4).join(' / '),
  );
}

// ── ③ 近似正对照：只改表述，不改事实 ─────────────────────────────────────
console.log('③ 近似正对照（只改表述 → 仍判绿）');
{
  const p = variant('reorder', (c) => {
    c.queues.v2.rounds.reverse();
    c.generated_at = '2020-01-01T00:00:00.000Z';
  });
  const r = runGate(p);
  check(
    '只改顺序与时间戳 → 仍判绿',
    r.code === 0,
    r.out.split('\n').slice(-3).join(' / '),
  );
}

{
  // ③-b v1 冻结表只改时间戳（第二本账块一个字不动）→ 仍判绿
  // 这条是 G15/G16 的近似正例：证明它们量的是「第二本账块的内容」，
  // 不是「这张表有没有被碰过」。
  const p = v1Variant('v1-timestamp-only', (c) => {
    c.generated_at = '2020-01-01T00:00:00.000Z';
  });
  const r = runGate(EVAL_SET, [], p);
  check(
    'v1 表只改时间戳 → 仍判绿',
    r.code === 0,
    r.out.split('\n').slice(-3).join(' / '),
  );
}

// ── 汇总 ────────────────────────────────────────────────────────────────────
console.log('');
console.log(`负对照：${pass} 通过 / ${fail} 失败`);
if (fail > 0) {
  console.log(`失败项：\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
