#!/usr/bin/env node
/**
 * 临时把**一个日志目录**放行给沙箱里的 Agent，轮次结束再撤销。
 *
 * ── 它解决什么 ──────────────────────────────────────────────────────────────
 *
 * 2026-12-01：发布类轮次（R2）里，Agent 自己的报告写着：
 *
 *   > **当前进程自身日志不可读**：环境变量 `LOG_DIR` 指向 `run-rel-…/logs`，
 *   > 该目录在归档中不存在（`logs` 返回 `no log directory at …`）。
 *
 * 原因是**接线漏了一处**：日志通道（`LOG_DIR` + 只读 CLI 的 `logs` 子命令）
 * 指向的是「这一轮故障实例正在写的那个目录」，而沙箱的 `readablePaths` 里
 * 只有上一轮的目录。于是通道指对了地方、却读不到东西——
 * **这条正式证据通道是死的**，而且死得毫无异样（Agent 只能如实写「读不到」）。
 *
 * ── 为什么只放行「日志目录」这一层 ───────────────────────────────────────────
 *
 * 部署单元目录里躺着 `app.jar`（制品本体）、`launch.log`（启动横幅，含公司名）、
 * `logs/`（日志）。答案键（`launch-spec*.json`）在**更上一层**（`targets/p2/`）。
 * 所以规矩是：
 *
 *   · 只放行名字叫 `logs` 的目录；
 *   · 目录里**只允许有 `.log` 文件**——多一个文件（含 jar、含启动横幅）就拒绝；
 *   · 路径必须在允许的根下（真实靶子的 `targets/`）。
 *
 * 换句话说：**放行的不是「这一轮的目标」，而是「通道已经指着的那一格」**。
 * 通道指向哪里是台子定的，放行范围跟着通道走，不跟着答案走。
 *
 * ── 为什么不写进沙箱策略（policy.json）─────────────────────────────────────
 *
 * 策略是**常驻**的，轮次级的目录是**临时**的。每轮改一次常驻策略，
 * 意味着一旦某轮中途崩了、撤销没跑到，那条路径就留在策略里——
 * 下一轮的 Agent 还能读到上一轮的日志，于是样本不独立。
 * 所以这里走的是「轮次内生效、轮次末撤销」，并且撤销是**逐字还原**，
 * 不是「把这一条从列表里删掉」。
 *
 * 用法（库）：
 *   const { grantLogDir, revokeLogDir } = await import('./grant-log-dir.mjs');
 *   const g = grantLogDir({ jid, logDir });
 *   try { ... } finally { revokeLogDir({ jid, previousRaw: g.previousRaw, currentRaw: g.currentRaw }); }
 *
 * 用法（命令行）：
 *   node incident/sandbox/grant-log-dir.mjs --jid web:… --log-dir /…/logs
 *   node incident/sandbox/grant-log-dir.mjs --jid web:… --show
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = new URL('../../', import.meta.url).pathname;
const LAB_PATHS = JSON.parse(
  readFileSync(join(REPO_ROOT, 'incident/lab-paths.json'), 'utf8'),
);

const require = createRequire(import.meta.url);

/**
 * 允许放行的根：真实靶子的部署单元目录都在它下面。
 *
 * 默认真值只从 `lab-paths.json` 推，不在代码里写死路径。
 */
export const DEFAULT_ALLOWED_ROOTS = [
  join(LAB_PATHS.archiveDir, 'lab-data', 'targets'),
];

/** 仓库根：仓库里的一切（含判据、故障清单）都不该被放行。 */
const REPO_ROOT_RESOLVED = resolve(REPO_ROOT);

/**
 * 校验一个目录能不能被放行。**任何一条不过就拒绝**（fail closed）。
 *
 * @param {string} logDir 待放行的目录
 * @param {{allowedRoots?: string[], expectedParent?: string}} [options]
 * @returns {{ok: boolean, why?: string, path?: string}}
 */
export function validateLogDir(logDir, options = {}) {
  const allowedRoots = options.allowedRoots ?? DEFAULT_ALLOWED_ROOTS;
  const { expectedParent } = options;

  if (!logDir || typeof logDir !== 'string') {
    return { ok: false, why: '没给日志目录' };
  }
  if (!isAbsolute(logDir)) {
    return { ok: false, why: `日志目录必须是绝对路径：${logDir}` };
  }
  const target = resolve(logDir);

  if (
    target === REPO_ROOT_RESOLVED ||
    target.startsWith(`${REPO_ROOT_RESOLVED}/`)
  ) {
    return { ok: false, why: `仓库里的路径不放行：${target}` };
  }
  if (
    !allowedRoots.some(
      (root) => target === root || target.startsWith(`${root}/`),
    )
  ) {
    return {
      ok: false,
      why: `不在允许的根下（${allowedRoots.join(', ')}）：${target}`,
    };
  }
  if (!existsSync(target)) {
    return { ok: false, why: `目录不存在：${target}` };
  }
  const st = statSync(target);
  if (!st.isDirectory()) {
    return { ok: false, why: `不是目录：${target}` };
  }
  if (basename(target) !== 'logs') {
    return {
      ok: false,
      why: `只放行名字叫 logs 的目录（部署单元目录里还有 jar 与启动横幅）：${target}`,
    };
  }
  // 本轮归属核对：放行的必须是**这一轮**建出来的那个部署单元目录。
  //
  // 归档里堆着历轮的 run-rel-* 目录，每一个下面都有 logs/。接错一个，
  // Agent 这一轮就读到了上一轮的日志——样本不独立，而台账照样出数字。
  // 调用方（轮次编排器）知道本轮的目录名，把它传进来做交叉核对：
  // 路径接错了，这里就会挡住。
  if (expectedParent != null) {
    const parent = basename(dirname(target));
    if (parent !== expectedParent) {
      return {
        ok: false,
        why:
          `不是本轮的部署单元目录（本轮是 ${expectedParent}，这个是 ${parent}）：` +
          `${target}`,
      };
    }
  }

  // 目录里只允许有 .log 文件。
  //
  // 这一条是整个放行的**核心闸门**：目录里多一个文件，就说明它不止是日志面
  // （答案键、制品、清单……都长这样）。宁可少放行，不多放行。
  let entries;
  try {
    entries = readdirSync(target, { withFileTypes: true });
  } catch (err) {
    return { ok: false, why: `目录读不出来：${target}（${err.message}）` };
  }
  const bad = entries.filter((e) => !(e.isFile() && e.name.endsWith('.log')));
  if (bad.length) {
    return {
      ok: false,
      why:
        `目录里有不是 .log 的东西，放行它等于放行别的面：` +
        `${bad.map((e) => e.name).join(', ')}（${target}）`,
    };
  }

  return { ok: true, path: target };
}

/** 打开工作区配置所在的库。 */
function openDb(dbPath) {
  const Database = require('better-sqlite3');
  return new Database(dbPath ?? join(REPO_ROOT, 'data/db/messages.db'));
}

/** 读工作区当前的 container_config（原始字符串）。 */
export function readWorkspaceConfig(jid, dbPath) {
  const db = openDb(dbPath);
  try {
    const row = db
      .prepare('SELECT container_config FROM registered_groups WHERE jid = ?')
      .get(jid);
    return row ? (row.container_config ?? null) : undefined;
  } finally {
    db.close();
  }
}

/**
 * 放行：把日志目录加进工作区沙箱的 `readablePaths`。
 *
 * @param {{jid: string, logDir: string, allowedRoots?: string[],
 *          expectedParent?: string, dbPath?: string}} options
 * @returns {{ok: boolean, why?: string, path?: string, previousRaw?: string|null,
 *            currentRaw?: string|null, added?: boolean}}
 */
export function grantLogDir({
  jid,
  logDir,
  allowedRoots,
  expectedParent,
  dbPath,
}) {
  const check = validateLogDir(logDir, { allowedRoots, expectedParent });
  if (!check.ok) return { ok: false, why: check.why };

  const db = openDb(dbPath);
  try {
    const row = db
      .prepare('SELECT container_config FROM registered_groups WHERE jid = ?')
      .get(jid);
    if (!row) return { ok: false, why: `DB 里没有工作区 ${jid}` };

    let config = {};
    if (row.container_config) {
      try {
        config = JSON.parse(row.container_config);
      } catch {
        return {
          ok: false,
          why: 'container_config 不是合法 JSON，先修好再放行',
        };
      }
    }
    const sandbox = config.hostSandbox;
    if (!sandbox || sandbox.provider !== 'bwrap') {
      return {
        ok: false,
        why: '这个工作区没有开沙箱（hostSandbox 缺失）——放行没有意义',
      };
    }
    const previousRaw = row.container_config ?? null;
    const readable = Array.isArray(sandbox.readablePaths)
      ? [...sandbox.readablePaths]
      : [];
    // 已经可见的两种情形：
    //   a) 路径本身就在名单里；
    //   b) 名单里有它的**上级目录**——bwrap 绑目录会带上整棵子树，
    //      这时再绑一遍子目录是多余的（甚至可能撞车）。
    // 这两种都不动配置，保持「撤销 = 逐字还原」的前提。
    const covering = readable.find(
      (p) => check.path === p || check.path.startsWith(`${p}/`),
    );
    if (covering) {
      return {
        ok: true,
        path: check.path,
        added: false,
        covered_by: covering,
        previousRaw,
        currentRaw: previousRaw,
      };
    }
    readable.push(check.path);
    sandbox.readablePaths = readable;
    const currentRaw = JSON.stringify(config);
    db.prepare(
      'UPDATE registered_groups SET container_config = ? WHERE jid = ?',
    ).run(currentRaw, jid);
    return { ok: true, path: check.path, added: true, previousRaw, currentRaw };
  } finally {
    db.close();
  }
}

/**
 * 撤销：把工作区配置**逐字**还原成放行前的样子。
 *
 * 不做「从列表里删掉这一条」——那样的话，轮次期间别的改动会被一起抹掉。
 * 如果当前配置已经不是我们写进去的那一份（别人动过），**不覆盖**，如实报冲突。
 *
 * @param {{jid: string, previousRaw: string|null, currentRaw?: string|null,
 *          dbPath?: string}} options
 * @returns {{ok: boolean, why?: string, restored?: boolean}}
 */
export function revokeLogDir({ jid, previousRaw, currentRaw, dbPath } = {}) {
  const target = jid;
  const db = openDb(dbPath);
  try {
    const row = db
      .prepare('SELECT container_config FROM registered_groups WHERE jid = ?')
      .get(target);
    if (!row) return { ok: false, why: `DB 里没有工作区 ${target}` };

    if (currentRaw != null && row.container_config !== currentRaw) {
      return {
        ok: false,
        why:
          '放行之后工作区配置被别人改过，不覆盖（避免抹掉别人的改动）：\n' +
          `  我们写进去的：${currentRaw}\n  现在的是：  ${row.container_config}`,
      };
    }
    if (row.container_config === previousRaw) {
      return { ok: true, restored: false, why: '配置本来就是放行前的样子' };
    }
    db.prepare(
      'UPDATE registered_groups SET container_config = ? WHERE jid = ?',
    ).run(previousRaw, target);
    return { ok: true, restored: true };
  } finally {
    db.close();
  }
}

/**
 * 让运行中的 Miniclaw 服务重新读到刚写进 DB 的工作区配置。
 *
 * 为什么必须有这一步：产品把工作区放在**进程内缓存** `registeredGroups` 里
 * （src/index.ts），沙箱计划是从缓存里那份 `container_config` 生成的
 * （src/container-runner.ts 的 hostSandbox 分支）。编排器直接改 DB，
 * 运行中的服务看不见——放行写进了 DB，Agent 仍在旧白名单里，
 * 日志通道还是死的（2026-12-01 那轮就是这么白跑的）。
 *
 * 手段：`PATCH /api/groups/:jid` 会重新从 DB 读一行、并把进程内缓存同步成
 * 那一行（src/routes/groups.ts）。这里提交的是**当前值**（语义不变），
 * 目的只是逼服务重读一次——所以传哪个字段都行，只要值等于现值。
 *
 * @param {{jid: string, baseUrl?: string, cookie?: string, dbPath?: string,
 *          fetchImpl?: typeof fetch}} options
 */
export async function refreshWorkspaceCache({
  jid,
  baseUrl = 'http://127.0.0.1:3000',
  cookie,
  dbPath,
  fetchImpl = fetch,
}) {
  const db = openDb(dbPath);
  let activation = null;
  let name = null;
  try {
    const row = db
      .prepare(
        'SELECT name, activation_mode FROM registered_groups WHERE jid = ?',
      )
      .get(jid);
    activation = row?.activation_mode ?? null;
    name = row?.name ?? null;
  } finally {
    db.close();
  }
  if (!name) {
    return { ok: false, why: `DB 里没有工作区 ${jid}` };
  }

  // 优先用 activation_mode：它不碰工作区名字，也不触发聊天改名。
  // DB 里是 NULL 时退回 name（name 一定有值）。
  const field = activation ? 'activation_mode' : 'name';
  const body = activation ? { activation_mode: activation } : { name };

  let res;
  try {
    res = await fetchImpl(`${baseUrl}/api/groups/${encodeURIComponent(jid)}`, {
      method: 'PATCH',
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return { ok: false, why: `刷新请求失败：${err.message}` };
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    return {
      ok: false,
      why: `刷新工作区缓存失败：HTTP ${res.status} ${detail}`,
    };
  }
  return { ok: true, field, value: body[field] };
}

// ── 命令行 ───────────────────────────────────────────────────────────────────
if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : null;
  };
  const jid = arg('--jid');
  const logDir = arg('--log-dir');
  const expectedParent = arg('--expect-parent');
  if (!jid) {
    console.error(
      '用法：node incident/sandbox/grant-log-dir.mjs --jid <jid> [--log-dir <dir> | --show]',
    );
    process.exit(2);
  }
  if (process.argv.includes('--show')) {
    console.log(readWorkspaceConfig(jid));
    process.exit(0);
  }
  if (!logDir) {
    console.error(
      '用法：node incident/sandbox/grant-log-dir.mjs --jid <jid> --log-dir <dir>',
    );
    process.exit(2);
  }
  const res = grantLogDir({ jid, logDir, expectedParent });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 1);
}
