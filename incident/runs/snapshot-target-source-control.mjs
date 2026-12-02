#!/usr/bin/env node
/**
 * 「源码离线快照」这把闸门的负对照。
 *
 * ── 它防的是什么 ────────────────────────────────────────────────────────────
 *
 * 快照工具一旦**谎报成功**，后果是：以为源码已经离线保住了，实际上归档是空的、
 * 坏的，或者根本不是它以为的那个版本。等到公司访问真的没了才发现，就来不及了。
 *
 * 所以这把闸门必须能证明：
 *   ① 正样本：正常 checkout 能打出能还原的快照，且 manifest 的字段与实物对得上；
 *   ② 负对照：**坏的**快照一律被复验判红——
 *      · bundle 字节被改过（哈希不符）
 *      · bundle 文件不在了
 *      · manifest 里记的 HEAD 与 bundle 里的不是同一个（归档记错了版本）
 *      · bundle 根本不是 git 仓库能还原的东西
 *   ③ 边界：输出目录落在公开仓库内 → **必须拒绝**（源码是公司资产）。
 *
 * 「只差一个条件」的近似正样本：同一份快照，**只把 manifest 里的 HEAD 改掉**——
 * 那是「记错了版本」；以及**只在源仓库里多提交一次**——那不破坏已打的快照
 * （快照必须是自足的，不能因为源又动了就失效）。
 *
 * 用法：
 *   node incident/runs/snapshot-target-source-control.mjs
 *   node incident/runs/snapshot-target-source-control.mjs --verbose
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
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const TOOL = join(here, 'snapshot-target-source.mjs');
const REPO_ROOT = new URL('../../', import.meta.url).pathname;
const VERBOSE = process.argv.includes('--verbose');

const SCRATCH = mkdtempSync(join(tmpdir(), 'srcsnap-control-'));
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

function run(argsList) {
  const res = spawnSync(process.execPath, [TOOL, ...argsList], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    /* 有的用例是「预期失败」，stdout 不是 JSON */
  }
  return { code: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function git(cwd, argsList) {
  const res = spawnSync('git', argsList, {
    cwd,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`git ${argsList.join(' ')} 失败：${res.stderr}`);
  }
  return res.stdout.trim();
}

/** 造一个小的合成 checkout：有提交、有分支、有一个远端跟踪 ref。 */
function makeCheckout(name) {
  const dir = join(SCRATCH, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'control@example.invalid']);
  git(dir, ['config', 'user.name', 'control']);
  writeFileSync(join(dir, 'a.txt'), 'alpha\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'first']);
  git(dir, ['checkout', '-q', '-b', 'feature']);
  writeFileSync(join(dir, 'b.txt'), 'beta\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'second']);
  git(dir, ['checkout', '-q', 'main']);
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  return dir;
}

// ── ① 正样本 ────────────────────────────────────────────────────────────────
console.log('① 正样本：正常 checkout 打出可还原快照');
const checkout = makeCheckout('checkout-ok');
const outOk = join(SCRATCH, 'out-ok');
const snap = run([
  '--repo',
  checkout,
  '--label',
  'ctl',
  '--out',
  outOk,
  '--json',
]);
check('快照命令退出码为 0', snap.code === 0, `code=${snap.code}`);
check(
  '输出 JSON 报 ok=true',
  snap.json?.ok === true,
  JSON.stringify(snap.json),
);
check(
  'manifest 已落盘',
  Boolean(snap.json?.manifest) && existsSync(snap.json.manifest),
);
check(
  'bundle 已落盘',
  Boolean(snap.json?.bundle) && existsSync(snap.json.bundle),
);

const manifestPath = snap.json?.manifest;
const bundlePath = snap.json?.bundle;
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const head = git(checkout, ['rev-parse', 'HEAD']);

check('manifest 记的 HEAD 与源一致', manifest.source.head === head);
check(
  'manifest 记的 commit 数与源一致',
  manifest.source.commit_count ===
    Number(git(checkout, ['rev-list', '--count', 'HEAD'])),
);
check(
  'manifest 记的 refs 与源一致',
  manifest.source.ref_count ===
    git(checkout, ['for-each-ref']).split('\n').length,
);
check(
  'manifest 记的 bundle sha256 非空',
  /^[0-9a-f]{64}$/.test(manifest.bundle.sha256),
);
check('manifest 里 verified=true', manifest.verify?.verified === true);
check(
  'manifest 里还原校验三项都对上',
  manifest.verify?.head_match === true &&
    manifest.verify?.refs_match === true &&
    manifest.verify?.commit_set_match === true,
);
check(
  'bundle 含远程跟踪 ref（refs 覆盖 origin/main）',
  manifest.source.refs.includes('refs/remotes/origin/main'),
);
check(
  '还原命令写在 manifest 里',
  typeof manifest.restore?.clone === 'string' &&
    manifest.restore.clone.includes('clone'),
);

const reverify = run(['--verify', manifestPath, '--json']);
check('复验通过', reverify.code === 0 && reverify.json?.ok === true);

// ── ② 近似正样本：源仓库之后又提交了 ──────────────────────────────────────
console.log('② 近似正样本：源仓库之后再提交一次（快照必须仍然自足）');
writeFileSync(join(checkout, 'c.txt'), 'gamma\n');
git(checkout, ['add', '.']);
git(checkout, ['commit', '-q', '-m', 'third']);
const headAfter = git(checkout, ['rev-parse', 'HEAD']);
const reverify2 = run(['--verify', manifestPath, '--json']);
check(
  '源前进后快照复验仍通过',
  reverify2.code === 0 && reverify2.json?.ok === true,
);
check('快照记的仍是快照时刻的 HEAD', manifest.source.head !== headAfter);

// ── ③ 负对照：坏快照一律判红 ──────────────────────────────────────────────
console.log('③ 负对照：坏的快照必须被复验判红');
{
  // ③-a bundle 字节被改
  const bytes = readFileSync(bundlePath);
  const tampered = Buffer.from(bytes);
  tampered[Math.floor(tampered.length / 2)] ^= 0xff;
  writeFileSync(bundlePath, tampered);
  const r = run(['--verify', manifestPath, '--json']);
  check('被改过字节的 bundle 复验判红', r.code !== 0 && r.json?.ok === false);
  check('并明确报出哈希不一致', r.json?.hash_match === false);
  writeFileSync(bundlePath, bytes);
}

{
  // ③-b bundle 文件不在了
  const stash = `${bundlePath}.stash`;
  const original = readFileSync(bundlePath);
  rmSync(bundlePath);
  const r = run(['--verify', manifestPath, '--json']);
  check('bundle 缺失时复验判红', r.code !== 0);
  writeFileSync(bundlePath, original);
  if (existsSync(stash)) rmSync(stash);
}

{
  // ③-c manifest 记的 HEAD 与 bundle 不符（记错了版本）
  const tampered = JSON.parse(readFileSync(manifestPath, 'utf8'));
  tampered.source.head = '0'.repeat(40);
  const p = join(dirname(manifestPath), 'manifest-wrong-head.json');
  writeFileSync(p, JSON.stringify(tampered, null, 2));
  const r = run(['--verify', p, '--json']);
  check('manifest 记错 HEAD 时复验判红', r.code !== 0 && r.json?.ok === false);
  check('并报出 HEAD 对不上', r.json?.verify?.head_match === false);
}

{
  // ③-d bundle 根本不是 git 物件
  const dir = join(SCRATCH, 'out-garbage');
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, 'fake.bundle');
  writeFileSync(fake, 'this is not a git bundle\n');
  const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
  m.bundle.file = 'fake.bundle';
  const p = join(dir, 'manifest-garbage.json');
  writeFileSync(p, JSON.stringify(m, null, 2));
  const r = run(['--verify', p, '--json']);
  check('不是 git bundle 的文件复验判红', r.code !== 0 && r.json?.ok === false);
}

// ── ④ 边界：输出目录落在公开仓库内 → 必须拒绝 ─────────────────────────────
console.log('④ 边界：输出目录落在公开仓库内 → 必须拒绝');
{
  const inside = join(REPO_ROOT, 'incident', '.tmp-srcsnap-control');
  const r = run([
    '--repo',
    checkout,
    '--label',
    'ctl',
    '--out',
    inside,
    '--json',
  ]);
  check('仓库内输出被拒绝', r.code !== 0);
  check('拒绝理由点名公开仓库', `${r.stdout}${r.stderr}`.includes('公开仓库'));
  check('拒绝时没有留下目录', !existsSync(inside));
}

// ── ⑤ 其他拒绝路径 ─────────────────────────────────────────────────────────
console.log('⑤ 其他拒绝路径');
{
  const notRepo = join(SCRATCH, 'not-a-repo');
  mkdirSync(notRepo, { recursive: true });
  const r = run([
    '--repo',
    notRepo,
    '--label',
    'ctl',
    '--out',
    join(SCRATCH, 'o1'),
    '--json',
  ]);
  check('非 git 目录被拒绝', r.code !== 0);
}
{
  const r = run([
    '--repo',
    checkout,
    '--label',
    'bad/label',
    '--out',
    join(SCRATCH, 'o2'),
    '--json',
  ]);
  check('非法 label 被拒绝', r.code !== 0);
}
{
  const r = run(['--label', 'ctl', '--out', join(SCRATCH, 'o3'), '--json']);
  check('缺 --repo 被拒绝', r.code !== 0);
}
{
  const r = run([
    '--repo',
    join(SCRATCH, 'nope'),
    '--label',
    'ctl',
    '--out',
    join(SCRATCH, 'o4'),
    '--json',
  ]);
  check('checkout 不存在被拒绝', r.code !== 0);
}

// ── 汇总 ────────────────────────────────────────────────────────────────────
console.log('');
console.log(`负对照：${pass} 通过 / ${fail} 失败`);
if (fail > 0) {
  console.log(`失败项：\n - ${failures.join('\n - ')}`);
  process.exit(1);
}
