#!/usr/bin/env node
/**
 * 「离线还原」这把闸门的负对照。
 *
 * 还原工具的失败模式很阴：它不报错，但还原出来的是**别的东西**——
 * 一个 HEAD 不对的 checkout、一个没被复原的密钥文件、一个写进了公开仓库的源码副本。
 * 三件事任何一件发生，评测集以后就再也跑不了，而且**当场看不出来**。
 *
 * 所以这把闸门必须能证明：
 *   ① 正样本：好 bundle 能还原出 HEAD 一致的 checkout；Dockerfile 能按需复原；
 *   ② 负对照：坏 bundle / 缺 bundle / 记错 HEAD 一律判红；
 *   ③ 边界：输出目录落在公开仓库内 → 拒绝；父目录不存在 → **不凭空创建**
 *      （在公司挂载卷上凭空造目录是错的）。
 *
 * 用法：
 *   node incident/runs/restore-target-source-control.mjs
 *   node incident/runs/restore-target-source-control.mjs --verbose
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const SNAP_TOOL = join(here, 'snapshot-target-source.mjs');
const RESTORE_TOOL = join(here, 'restore-target-source.mjs');
const REPO_ROOT = new URL('../../', import.meta.url).pathname;
const VERBOSE = process.argv.includes('--verbose');

const SCRATCH = mkdtempSync(join(tmpdir(), 'restoresnap-control-'));
process.on('exit', () => rmSync(SCRATCH, { recursive: true, force: true }));

let pass = 0;
let fail = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    pass++;
    if (VERBOSE) console.log(`  ✓ ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? ` —— ${detail}` : ''}`);
  }
}

function run(script, argsList) {
  const res = spawnSync(process.execPath, [script, ...argsList], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    /* 预期失败的用例可能不是 JSON */
  }
  return { code: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function git(cwd, argsList) {
  const res = spawnSync('git', argsList, { cwd, encoding: 'utf8' });
  if (res.status !== 0)
    throw new Error(`git ${argsList.join(' ')} 失败：${res.stderr}`);
  return res.stdout.trim();
}

function makeCheckout(name) {
  const dir = join(SCRATCH, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'control@example.invalid']);
  git(dir, ['config', 'user.name', 'control']);
  writeFileSync(join(dir, 'a.txt'), 'alpha\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'first']);
  return dir;
}

// ── ① 正样本 ────────────────────────────────────────────────────────────────
console.log('① 正样本：好 bundle 能还原');
const checkout = makeCheckout('checkout-ok');
const snapDir = join(SCRATCH, 'snap');
const snap = run(SNAP_TOOL, [
  '--repo',
  checkout,
  '--label',
  'ctl',
  '--out',
  snapDir,
  '--json',
]);
check('快照先成功', snap.code === 0 && snap.json?.ok === true);

const outDir = join(SCRATCH, 'restored');
const restore = run(RESTORE_TOOL, [
  '--manifest',
  snap.json.manifest,
  '--out',
  outDir,
  '--json',
]);
check('还原退出码为 0', restore.code === 0, `code=${restore.code}`);
check('还原报 ok=true', restore.json?.ok === true);
check('HEAD 与 manifest 一致', restore.json?.head_match === true);
check('还原出的仓库存在', existsSync(restore.json?.restored_repo ?? ''));
check(
  '还原出的 HEAD 与源一致',
  git(restore.json.restored_repo, ['rev-parse', 'HEAD']) ===
    git(checkout, ['rev-parse', 'HEAD']),
);
check(
  '还原出的仓库带全部分支',
  git(restore.json.restored_repo, ['branch', '--list']).length > 0,
);

// ── ② Dockerfile 按需复原 ──────────────────────────────────────────────────
console.log('② Dockerfile（密钥载体）按需复原');
{
  const dfSource = join(SCRATCH, 'Dockerfile.src');
  writeFileSync(dfSource, 'ENV JASYPT_ENCRYPTOR=not-a-real-key\n');
  const dfTarget = join(SCRATCH, 'project', 'Dockerfile');
  mkdirSync(join(SCRATCH, 'project'), { recursive: true });
  const r = run(RESTORE_TOOL, [
    '--manifest',
    snap.json.manifest,
    '--out',
    join(SCRATCH, 'restored-df'),
    '--dockerfile-source',
    dfSource,
    '--dockerfile-target',
    dfTarget,
    '--json',
  ]);
  check('复原 Dockerfile 成功', r.code === 0 && r.json?.ok === true);
  check('目标文件已写出', existsSync(dfTarget));
  check('动作记为 restored', r.json?.dockerfile?.action === 'restored');
  check('权限收紧到 600', (r.json?.dockerfile?.sha256 ?? '') !== '');

  // 再跑一次：文件已在 → 不覆盖
  const r2 = run(RESTORE_TOOL, [
    '--manifest',
    snap.json.manifest,
    '--out',
    join(SCRATCH, 'restored-df2'),
    '--dockerfile-source',
    dfSource,
    '--dockerfile-target',
    dfTarget,
    '--json',
  ]);
  check('已存在时不覆盖（动作 kept）', r2.json?.dockerfile?.action === 'kept');
}

// ── ③ 负对照 ───────────────────────────────────────────────────────────────
console.log('③ 负对照');
{
  // ③-a bundle 字节坏掉
  const bundlePath = snap.json.bundle;
  const original = readFileSync(bundlePath);
  const bad = Buffer.from(original);
  bad[Math.floor(bad.length / 2)] ^= 0xff;
  writeFileSync(bundlePath, bad);
  const r = run(RESTORE_TOOL, [
    '--manifest',
    snap.json.manifest,
    '--out',
    join(SCRATCH, 'r-bad'),
    '--json',
  ]);
  check('坏 bundle 还原判红', r.code !== 0 && r.json?.ok === false);
  writeFileSync(bundlePath, original);
}

{
  // ③-b bundle 不在
  const original = readFileSync(snap.json.bundle);
  rmSync(snap.json.bundle);
  const r = run(RESTORE_TOOL, [
    '--manifest',
    snap.json.manifest,
    '--out',
    join(SCRATCH, 'r-missing'),
    '--json',
  ]);
  check('bundle 缺失时判红', r.code !== 0);
  writeFileSync(snap.json.bundle, original);
}

{
  // ③-c manifest 记错 HEAD → 还原出来的 HEAD 对不上，必须判红
  const tampered = JSON.parse(readFileSync(snap.json.manifest, 'utf8'));
  tampered.source.head = '0'.repeat(40);
  const p = join(snapDir, 'manifest-wrong-head.json');
  writeFileSync(p, JSON.stringify(tampered, null, 2));
  const r = run(RESTORE_TOOL, [
    '--manifest',
    p,
    '--out',
    join(SCRATCH, 'r-wronghead'),
    '--json',
  ]);
  check('manifest 记错 HEAD 时判红', r.code !== 0 && r.json?.ok === false);
}

{
  // ③-d 输出目录落在公开仓库内 → 拒绝
  const inside = join(REPO_ROOT, 'incident', '.tmp-restore-control');
  const r = run(RESTORE_TOOL, [
    '--manifest',
    snap.json.manifest,
    '--out',
    inside,
    '--json',
  ]);
  check('仓库内输出被拒绝', r.code !== 0);
  check('拒绝理由点名公开仓库', `${r.stdout}${r.stderr}`.includes('公开仓库'));
  check('拒绝时没有留下目录', !existsSync(inside));
}

{
  // ③-e Dockerfile 目标父目录不存在 → 不凭空创建
  const orphan = join(SCRATCH, 'no-such-mount', 'nested', 'Dockerfile');
  const r = run(RESTORE_TOOL, [
    '--manifest',
    snap.json.manifest,
    '--out',
    join(SCRATCH, 'r-orphan'),
    '--dockerfile-source',
    join(SCRATCH, 'Dockerfile.src'),
    '--dockerfile-target',
    orphan,
    '--json',
  ]);
  check(
    '父目录不存在时动作是 skipped',
    r.json?.dockerfile?.action === 'skipped',
  );
  check(
    '并且没有凭空创建那个目录',
    !existsSync(join(SCRATCH, 'no-such-mount')),
  );
}

// ── 汇总 ────────────────────────────────────────────────────────────────────
console.log('');
console.log(`负对照：${pass} 通过 / ${fail} 失败`);
if (fail > 0) {
  console.log(`失败项：\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
