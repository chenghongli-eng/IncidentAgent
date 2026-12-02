#!/usr/bin/env node
/**
 * 从**离线快照**把靶子源码与启动依赖复原回来。
 *
 * 为什么需要它：真实靶子的启动脚本要从公司项目的 Dockerfile 里读加密密钥
 * （`JASYPT_ENCRYPTOR`），那份文件在公司访问的挂载卷上。卷没了 → 密钥读不到 →
 * **靶子起不来** → 评测集整个跑不了。而源码本身已经在快照里（git bundle）。
 *
 * 所以这个工具做两件事：
 *   ① 从 bundle 还原一份可用的 checkout（bare 克隆，带全部 refs）；
 *   ② 把 Dockerfile（密钥载体）**按需**复原到它原来的位置——
 *      只在原位置不存在、而父目录还在时才写。父目录也不在了就如实报失败，
 *      不去创建 `/persistent/...` 这种路径（那是在公司挂载点上凭空造目录）。
 *
 * 边界：
 *   - 输出目录必须在仓库外（源码是公司资产，本仓库是公开的）；
 *   - **不打印 Dockerfile 的内容**（里面是密钥），只报路径与 sha256；
 *   - 还原出来的 checkout 必须与 manifest 记的 HEAD 一致，否则判失败。
 *
 * 用法：
 *   node incident/runs/restore-target-source.mjs --manifest <manifest.json> --out <目录> [--dockerfile-target <路径>]
 *   node incident/runs/restore-target-source.mjs --manifest <manifest.json> --out <目录> --json
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const LAB_PATHS = JSON.parse(
  readFileSync(new URL('../lab-paths.json', import.meta.url), 'utf8'),
);
const REPO_ROOT = resolve(LAB_PATHS.repoRoot);

const TOOL = 'restore-target-source.mjs';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const asJson = args.json === true || args.json === 'true';

function die(message, extra = {}) {
  const payload = { ok: false, error: message, ...extra };
  if (asJson) console.log(JSON.stringify(payload, null, 2));
  else console.error(`[${TOOL}] ${message}`);
  process.exit(1);
}

function git(cwd, argsList) {
  return execFileSync('git', argsList, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function assertOutsideRepo(dir) {
  const rel = relative(REPO_ROOT, resolve(dir));
  const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  if (inside) {
    die(
      `输出目录落在本仓库内（${resolve(dir)}）——源码是公司资产，本仓库是公开仓库，拒绝写入`,
    );
  }
}

const manifestPath = resolve(String(args.manifest ?? ''));
if (!args.manifest) die('缺 --manifest <快照 manifest.json>');
if (!args.out) die('缺 --out <还原目标目录>');
if (!existsSync(manifestPath)) die(`manifest 不存在：${manifestPath}`);

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const bundlePath = resolve(dirname(manifestPath), manifest.bundle.file);
if (!existsSync(bundlePath)) die(`bundle 不存在：${bundlePath}`);

const outDir = resolve(String(args.out));
assertOutsideRepo(outDir);
mkdirSync(outDir, { recursive: true });

const target = join(outDir, 'restored.git');
if (existsSync(target)) rmSync(target, { recursive: true, force: true });

try {
  git(outDir, ['clone', '--bare', '--quiet', bundlePath, target]);
} catch (err) {
  die(`从 bundle 还原失败（bundle 坏了或不是 git bundle）：${err.message}`, {
    bundle: bundlePath,
  });
}
const restoredHead = git(target, ['rev-parse', 'HEAD']).trim();
const headMatch = restoredHead === manifest.source.head;

const result = {
  ok: headMatch,
  restored_repo: target,
  head: restoredHead,
  head_expected: manifest.source.head,
  head_match: headMatch,
};

if (!headMatch) {
  die('还原出来的 HEAD 与 manifest 不一致', result);
}

// ── Dockerfile（密钥载体）：按需复原，不打印内容 ──────────────────────────
if (args['dockerfile-target']) {
  const dest = resolve(String(args['dockerfile-target']));
  const src = resolve(
    String(
      args['dockerfile-source'] ??
        `${LAB_PATHS.archiveDir}/target-source-snapshots/pristine/Dockerfile`,
    ),
  );
  if (existsSync(dest)) {
    result.dockerfile = { target: dest, action: 'kept', sha256: sha256(dest) };
  } else {
    const parent = dirname(dest);
    if (!existsSync(parent)) {
      result.dockerfile = {
        target: dest,
        action: 'skipped',
        reason: '父目录不存在（多半是公司挂载卷没了）——不去凭空创建',
        sha256: existsSync(src) ? sha256(src) : null,
      };
    } else if (!existsSync(src)) {
      result.dockerfile = {
        target: dest,
        action: 'failed',
        reason: '归档里没有 Dockerfile 副本',
      };
      result.ok = false;
    } else {
      mkdirSync(parent, { recursive: true });
      writeFileSync(dest, readFileSync(src));
      chmodSync(dest, 0o600);
      result.dockerfile = {
        target: dest,
        action: 'restored',
        sha256: sha256(dest),
      };
    }
  }
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

if (asJson) console.log(JSON.stringify(result, null, 2));
else {
  console.log(`[${TOOL}] 还原完成：${target}`);
  console.log(
    `[${TOOL}] HEAD ${restoredHead.slice(0, 12)}（与 manifest 一致：${headMatch}）`,
  );
  if (result.dockerfile) {
    console.log(
      `[${TOOL}] Dockerfile：${result.dockerfile.action}（${result.dockerfile.target}）`,
    );
  }
}
if (!result.ok) process.exit(1);
