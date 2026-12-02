#!/usr/bin/env node
/**
 * 按**预注册**的顺序跑一个评测队列。
 *
 * 为什么要有它：预注册文件（`eval-set-preregistration.json`）写死了「跑哪几轮、
 * 什么顺序、怎么算分母」。如果每次手敲命令，就等于把「跑哪些轮」这件事从
 * 预注册里拿出来，变成临场决定——那不叫预注册，叫事后挑样本。
 *
 * 这个执行器只做三件事：
 *   ① 从预注册里读出队列顺序，逐轮调用 `run-round.mjs`；
 *   ② 把每一轮的**实际结果**（manifest 路径 + 退出码）记进队列日志；
 *   ③ 一轮中止**不吞掉**：中止的那一轮照记（aborted），队列继续往下跑；
 *      连续两轮中止才停——那说明实验室坏了，继续跑只是浪费时间。
 *
 * 它**不**做任何打分、不做任何判断分母的事：那些由 `eval-set.mjs` 从 manifest
 * 重算。这样「谁说了算」只有一处。
 *
 * 用法：
 *   node incident/runs/run-queue.mjs --target <靶子描述文件> --launch-spec-dir <目录> [--dry-run]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d = null) => {
  const i = args.indexOf(n);
  return i === -1 ? d : args[i + 1];
};

const PREREG = resolve(
  opt('--prereg', join(here, 'eval-set-preregistration.json')),
);
const TARGET = opt('--target');
const SPEC_DIR = opt('--launch-spec-dir');
const DRY = flag('--dry-run');
/** 从预注册顺序的第几项开始跑（0 起）。批次切分用，不改预注册的样本量。 */
const FROM = Number(opt('--from-index', '0') || '0');
const TO = Number(opt('--to-index', String(Number.MAX_SAFE_INTEGER)) || '0');

if (!existsSync(PREREG)) {
  console.error(`预注册文件不存在：${PREREG}`);
  process.exit(1);
}
if (!DRY && (!TARGET || !SPEC_DIR)) {
  console.error(
    '缺 --target <靶子描述文件> 或 --launch-spec-dir <启动规格目录>',
  );
  process.exit(1);
}

const prereg = JSON.parse(readFileSync(PREREG, 'utf8'));
const order = prereg.plan?.order ?? [];
const settle = prereg.plan?.settle_ms ?? 300000;

if (!order.length) {
  console.error('预注册里没有队列顺序');
  process.exit(1);
}

console.log(`队列：${prereg.preregistered_at} 预注册，共 ${order.length} 轮`);
if (FROM !== 0 || TO !== Number.MAX_SAFE_INTEGER) {
  console.log(
    `本次只跑第 ${FROM + 1}–${Math.min(TO + 1, order.length)} 项（批次切分，不改样本量）`,
  );
}
console.log(`顺序：${order.join(' → ')}`);
console.log(
  `判据：${prereg.rubric?.snapshot}（冻结）　真值：${JSON.stringify(prereg.truth)}`,
);
if (DRY) {
  console.log('\n[dry-run] 不执行。');
  process.exit(0);
}

const LAB_PATHS = JSON.parse(
  readFileSync(new URL('../lab-paths.json', import.meta.url), 'utf8'),
);
const ROUNDS_DIR = prereg.rounds_dir ?? LAB_PATHS.realRoundsDir ?? null;
const results = [];
let consecutiveAborts = 0;

for (const [index, arm] of order.entries()) {
  if (index < FROM || index > TO) continue;
  const spec = join(resolve(SPEC_DIR), prereg.arms[arm].launch_spec);
  if (!existsSync(spec)) {
    console.error(`启动规格不存在：${spec}`);
    break;
  }
  const roundArgs = [
    join(here, 'run-round.mjs'),
    '--target',
    resolve(TARGET),
    '--launch-spec',
    spec,
    '--settle-ms',
    String(settle),
  ];
  console.log(
    `\n══ 第 ${index + 1}/${order.length} 轮（臂 ${arm}）开始于 ${new Date().toISOString()} ══`,
  );
  const res = spawnSync(process.execPath, roundArgs, {
    encoding: 'utf8',
    cwd: resolve(here, '../..'),
    maxBuffer: 64 * 1024 * 1024,
  });
  // 每一轮的完整输出单独落一份：中止时要从这里看是哪一步断的，
  // 事后翻终端历史是不作数的（那正是当初把脚本化的理由）。
  const roundLog = join(
    ROUNDS_DIR ?? '/tmp',
    `queue-round-${arm}-${index + 1}-${new Date().toISOString().replace(/[:.]/g, '')}.log`,
  );
  writeFileSync(roundLog, `${res.stdout}\n${res.stderr}`);
  const stamp = (res.stdout.match(
    /round-manifest-(\d{4}-\d{2}-\d{2}T[\dZ]+)\.json/,
  ) ?? [])[1];
  const aborted = res.status !== 0;
  const entry = {
    index: index + 1,
    arm,
    started_at: new Date().toISOString(),
    exit_code: res.status,
    stamp: stamp ?? null,
    aborted,
    log: roundLog,
  };
  results.push(entry);
  console.log(
    `── 第 ${index + 1} 轮结束：exit=${res.status}${stamp ? `，轮次戳 ${stamp}` : ''}${aborted ? '（中止）' : ''}`,
  );
  if (aborted) {
    consecutiveAborts += 1;
    if (consecutiveAborts >= 2) {
      console.error('连续两轮中止——实验室大概坏了，停队列。');
      break;
    }
  } else {
    consecutiveAborts = 0;
  }
}

const summary = {
  preregistered_at: prereg.preregistered_at,
  finished_at: new Date().toISOString(),
  order,
  slice: {
    from_index: FROM,
    to_index: Math.min(TO, order.length - 1),
    total_planned: order.length,
  },
  rounds: results,
};
const outPath = join(
  ROUNDS_DIR ?? '/tmp',
  `queue-run-${prereg.preregistered_at.replace(/[:]/g, '')}-${String(FROM + 1).padStart(2, '0')}-${String(Math.min(TO + 1, order.length)).padStart(2, '0')}.json`,
);
writeFileSync(outPath, JSON.stringify(summary, null, 2));
console.log(`\n队列日志：${outPath}`);
console.log(
  `跑过 ${results.length} 轮，其中中止 ${results.filter((r) => r.aborted).length} 轮。`,
);
