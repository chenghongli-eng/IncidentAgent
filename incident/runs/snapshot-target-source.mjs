#!/usr/bin/env node
/**
 * 把**真实靶子的源码 checkout** 打成可离线还原的快照（git bundle + manifest + 自校验）。
 *
 * 为什么需要它：真实靶子的源码来自公司内网 GitLab。本机上能拿到的只有两个 checkout
 * （实验台里那个冻结快照 + 开发机上的工作副本），一旦公司访问/这台机器/那个挂载卷没了，
 * 评测集就**没有 substrate 可跑**了——评测集里每一轮的故障形态、发布类故障的注入点、
 * 答案键的「引入提交」都指向具体源码。
 *
 * 这个脚本做的事只有一件：**把源码变成一个可还原、带指纹、可自证的离线物件**。
 *   ① `git bundle create --all`  —— 全部 refs（含远程跟踪分支），不依赖远端
 *   ② 算 bundle 的 sha256 与字节数
 *   ③ **当场还原一次**：把 bundle clone 到临时目录，比对 HEAD、refs、commit 数
 *   ④ 落 manifest（指纹 + 还原命令 + 校验结论）
 *
 * 边界（都写死在代码里，不是参数）：
 *   - **输出目录必须在仓库外**：源码是公司资产，本仓库是公开仓库，
 *     快照、manifest 一律不进仓库；仓库里只留这个工具。
 *   - **仓库路径由参数给**：脚本里不写死任何公司项目名、内网地址或用户名，
 *     免得工具本身变成泄露源。
 *   - **还原校验不过就不算成功**：manifest 里 `verified` 字段如实写 false，退出码 1。
 *
 * 用法：
 *   node incident/runs/snapshot-target-source.mjs --repo <checkout> --label <名字> --out <目录>
 *   node incident/runs/snapshot-target-source.mjs --verify <manifest.json>   # 事后复验
 *   node incident/runs/snapshot-target-source.mjs ... --json
 *
 * 退出码：0 成功/复验通过；1 失败（详见输出）。
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const LAB_PATHS = JSON.parse(
  readFileSync(new URL('../lab-paths.json', import.meta.url), 'utf8'),
);
const REPO_ROOT = resolve(LAB_PATHS.repoRoot);

const TOOL = 'snapshot-target-source.mjs';
const SCHEMA_VERSION = 1;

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

function gitOk(cwd, argsList) {
  try {
    git(cwd, argsList);
    return true;
  } catch {
    return false;
  }
}

function sha256File(path) {
  const hash = createHash('sha256');
  hash.update(readFileSync(path));
  return hash.digest('hex');
}

function stamp() {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\..+/, 'Z')
    .replace('T', '-');
}

/** 输出目录落在仓库内 → 拒绝。源码快照不进公开仓库。 */
function assertOutsideRepo(dir) {
  const rel = relative(REPO_ROOT, resolve(dir));
  const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  if (inside) {
    die(
      `输出目录落在本仓库内（${resolve(dir)}）——源码快照是公司资产，本仓库是公开仓库，拒绝写入`,
      { output_dir: resolve(dir), repo_root: REPO_ROOT },
    );
  }
}

function collectSourceFacts(repo) {
  if (!existsSync(join(repo, '.git'))) {
    die(`不是 git checkout：${repo}`, { repo });
  }
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  const commitCount = Number(git(repo, ['rev-list', '--count', 'HEAD']).trim());
  const commitCountAll = Number(
    git(repo, ['rev-list', '--count', '--all']).trim(),
  );
  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const refLines = git(repo, [
    'for-each-ref',
    '--format=%(refname) %(objectname)',
  ])
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const refs = refLines.map((l) => l.split(' ')[0]).sort();
  /** ref 名 → tip 的 commit sha。还原后按 sha 核对内容，不按 ref 名核对。 */
  const tips = Object.fromEntries(
    refLines.map((l) => {
      const [name, sha] = l.split(' ');
      return [name, sha];
    }),
  );
  const remotes = git(repo, ['remote', '-v'])
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  /** 全部 ref 可达提交的去重集合（排序后取 sha256）——比计数更严，比 ref 名更稳。 */
  const commitSet = [
    ...new Set(
      git(repo, ['rev-list', '--all'])
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ].sort();
  return {
    head,
    commit_count: commitCount,
    commit_count_all: commitCountAll,
    commit_set_size: commitSet.length,
    commit_set_sha256: createHash('sha256')
      .update(commitSet.join('\n'))
      .digest('hex'),
    branch,
    refs,
    tips,
    remotes,
  };
}

/**
 * 把 bundle clone 到临时目录并核对。
 *
 * 按**内容**核对，不按 ref 名核对：`git clone` 一个 bundle 时，源里的
 * `refs/remotes/origin/*` 会被摊平成 `refs/heads/*`（同名还可能合并），
 * 所以 ref 名对不上是正常的，对不上的是**内容**。核对四样：
 *   ① 源里每个 ref 的 tip sha 在还原仓里都存在；
 *   ② 还原仓 HEAD 与 manifest 记的 HEAD 同一个 sha；
 *   ③ 全部 ref 可达的**提交集合**与源一致（按集合 sha256 比，不比计数——
 *      计数会因 ref 摊平而天然不等，集合不会）；
 *   ④ 还原仓能读出 HEAD 的 tree。
 */
function verifyBundle(bundlePath, expected) {
  const tmp = mkdtempSync(join(tmpdir(), 'srcsnap-verify-'));
  const dest = join(tmp, 'restored.git');
  try {
    gitOk(tmp, ['clone', '--bare', '--quiet', bundlePath, dest]);
    const restoredHead = git(dest, ['rev-parse', 'HEAD']).trim();
    const restoredRefs = git(dest, ['for-each-ref', '--format=%(refname)'])
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .sort();
    const treeOk = gitOk(dest, ['cat-file', '-e', `${restoredHead}^{tree}`]);

    const tips = expected.tips ?? {};
    const missingTips = Object.entries(tips)
      .filter(([, sha]) => !gitOk(dest, ['cat-file', '-e', `${sha}^{commit}`]))
      .map(([name]) => name);

    // 还原仓里按源 tip 逐个展开可达提交，合成集合再比。
    const restoredSet = new Set();
    for (const [name, sha] of Object.entries(tips)) {
      if (missingTips.includes(name)) continue;
      for (const line of git(dest, ['rev-list', sha]).split('\n')) {
        const s = line.trim();
        if (s) restoredSet.add(s);
      }
    }
    const restoredSetSorted = [...restoredSet].sort();
    const restoredSetSha = createHash('sha256')
      .update(restoredSetSorted.join('\n'))
      .digest('hex');

    const headMatch = restoredHead === expected.head;
    const setMatch =
      restoredSetSorted.length === expected.commit_set_size &&
      restoredSetSha === expected.commit_set_sha256;
    const refsMatch = missingTips.length === 0;

    return {
      clone_ok: true,
      head_match: headMatch,
      commit_set_match: setMatch,
      refs_match: refsMatch,
      tree_ok: treeOk,
      missing_tips: missingTips,
      restored: {
        head: restoredHead,
        commit_set_size: restoredSetSorted.length,
        commit_set_sha256: restoredSetSha,
        refs: restoredRefs.length,
      },
      verified: headMatch && setMatch && refsMatch && treeOk,
    };
  } catch (err) {
    return {
      clone_ok: false,
      head_match: false,
      commit_set_match: false,
      refs_match: false,
      tree_ok: false,
      missing_tips: [],
      verified: false,
      error: String(err?.message ?? err),
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function makeSnapshot() {
  const repo = resolve(String(args.repo ?? ''));
  const label = String(args.label ?? '').trim();
  const outDir = resolve(String(args.out ?? ''));

  if (!args.repo) die('缺 --repo <checkout 路径>');
  if (!label) die('缺 --label <快照名>');
  if (!args.out) die('缺 --out <输出目录>');
  if (!/^[A-Za-z0-9._-]+$/.test(label)) {
    die(`--label 只能是字母数字与 . _ -：${label}`);
  }
  assertOutsideRepo(outDir);
  if (!existsSync(repo)) die(`checkout 不存在：${repo}`, { repo });

  mkdirSync(outDir, { recursive: true });

  const facts = collectSourceFacts(repo);
  const id = `${label}-${stamp()}`;
  const bundlePath = join(outDir, `${id}.bundle`);
  const manifestPath = join(outDir, `manifest-${id}.json`);

  git(repo, ['bundle', 'create', bundlePath, '--all']);

  const bundleStat = existsSync(bundlePath)
    ? readFileSync(bundlePath)
    : Buffer.alloc(0);
  const bundle = {
    file: `${id}.bundle`,
    bytes: bundleStat.length,
    sha256: createHash('sha256').update(bundleStat).digest('hex'),
  };

  const verify = verifyBundle(bundlePath, facts);

  const manifest = {
    schema_version: SCHEMA_VERSION,
    tool: TOOL,
    created_at: new Date().toISOString(),
    label,
    source: {
      path: repo,
      head: facts.head,
      head_short: facts.head.slice(0, 12),
      branch: facts.branch,
      commit_count: facts.commit_count,
      commit_count_all: facts.commit_count_all,
      commit_set_size: facts.commit_set_size,
      commit_set_sha256: facts.commit_set_sha256,
      ref_count: facts.refs.length,
      refs: facts.refs,
      tips: facts.tips,
      remotes: facts.remotes,
    },
    bundle,
    verify,
    restore: {
      clone: `git clone --bare ${bundle.file} restored.git`,
      checkout: `git -C restored.git checkout ${facts.head}`,
      note: 'bundle 含全部 refs；不依赖原 checkout 与远端',
    },
  };

  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const payload = {
    ok: verify.verified,
    manifest: manifestPath,
    bundle: bundlePath,
    label,
    head: facts.head,
    commit_count: facts.commit_count,
    ref_count: facts.refs.length,
    bundle_bytes: bundle.bytes,
    bundle_sha256: bundle.sha256,
    verify,
  };
  if (asJson) console.log(JSON.stringify(payload, null, 2));
  else {
    console.log(`[${TOOL}] 快照 ${label} → ${bundlePath}`);
    console.log(
      `[${TOOL}] HEAD ${facts.head.slice(0, 12)}｜提交 ${facts.commit_count}｜refs ${facts.refs.length}｜bundle ${(bundle.bytes / 1048576).toFixed(1)}MB`,
    );
    console.log(
      `[${TOOL}] 还原校验：${verify.verified ? '通过' : '未通过'}（manifest: ${manifestPath}）`,
    );
  }
  if (!verify.verified) process.exit(1);
}

function verifyExisting() {
  const manifestPath = resolve(String(args.verify ?? ''));
  if (!existsSync(manifestPath)) die(`manifest 不存在：${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const dir = dirname(manifestPath);
  const bundlePath = join(dir, manifest.bundle.file);
  if (!existsSync(bundlePath)) die(`bundle 不存在：${bundlePath}`);

  const bytes = readFileSync(bundlePath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const hashMatch = sha256 === manifest.bundle.sha256;
  const sizeMatch = bytes.length === manifest.bundle.bytes;
  const verify = verifyBundle(bundlePath, {
    head: manifest.source.head,
    commit_count: manifest.source.commit_count,
    commit_count_all: manifest.source.commit_count_all,
    commit_set_size: manifest.source.commit_set_size,
    commit_set_sha256: manifest.source.commit_set_sha256,
    refs: manifest.source.refs,
    tips: manifest.source.tips,
  });

  const ok = hashMatch && sizeMatch && verify.verified;
  const payload = {
    ok,
    manifest: manifestPath,
    hash_match: hashMatch,
    size_match: sizeMatch,
    verify,
  };
  if (asJson) console.log(JSON.stringify(payload, null, 2));
  else
    console.log(
      `[${TOOL}] 复验 ${manifest.label}：${ok ? '通过' : '未通过'}（sha256 ${hashMatch ? '一致' : '不一致'}｜还原 ${verify.verified ? '通过' : '未通过'}）`,
    );
  if (!ok) process.exit(1);
}

if (args.verify) verifyExisting();
else makeSnapshot();
