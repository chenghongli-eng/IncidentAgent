#!/usr/bin/env node
/**
 * 「放行日志目录」这把闸门的负对照。
 *
 * ── 它防的是什么 ────────────────────────────────────────────────────────────
 *
 * 放行一个路径 = 把宿主机上的一块目录**接进** Agent 的视野。这块目录里要是
 * 混进了答案键、制品、启动横幅，那一轮的诊断就是「抄答案」，而台账照样出数字。
 *
 * 所以这把闸门必须能证明三件事：
 *   ① 正样本：合法的日志目录**放行得进去**，而且放行之后沙箱里**真的读得到**
 *      （不是只改了配置——配置改了但沙箱没 bind，读起来还是「不存在」，
 *      这种「看起来做了」最费时间）；
 *   ② 负对照：不该放行的一律放行不了，且**拒绝时不碰数据库**；
 *   ③ 撤销：放行过的配置**逐字**回到放行前的样子。
 *
 * 护栏用的是**差分**而不是绝对值：放行前后各测一次沙箱里哪些路径可见，
 * 断言**只有放行的那一格变了**。用绝对值会误判——常驻策略本来就绑着上一轮
 * 的目录，那是既有事实，不该算到这次放行头上。
 *
 * 负对照必须配**近似正样本**：只差一个条件的那一份。
 * 这里「只差一个条件」有三个变体：
 *   · 同一个目录，只差一个文件（多一个 .jar）；
 *   · 同一层目录，只差一个条件（上一轮 vs 本轮）；
 *   · 同一条命令，只差一个参数（放行 vs 撤销）。
 *
 * 用法：
 *   node incident/sandbox/grant-log-dir-control.mjs
 *   node incident/sandbox/grant-log-dir-control.mjs --verbose
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  grantLogDir,
  readWorkspaceConfig,
  refreshWorkspaceCache,
  revokeLogDir,
  validateLogDir,
} from './grant-log-dir.mjs';

const REPO_ROOT = new URL('../../', import.meta.url).pathname;
const LAB_PATHS = JSON.parse(
  readFileSync(join(REPO_ROOT, 'incident/lab-paths.json'), 'utf8'),
);
const VERBOSE = process.argv.includes('--verbose');

/** 真实工作区（放行写的就是它的沙箱配置）。 */
const REAL_JID = LAB_PATHS.realGroupJid;
/** 真实靶子的部署单元目录：里面有 jar、启动横幅、答案键的邻居。 */
const P2_ROOT = join(LAB_PATHS.archiveDir, 'lab-data', 'targets', 'p2');
const LEDGER = join(LAB_PATHS.archiveDir, 'lab-data', 'deploy-ledger');

const SCRATCH = mkdtempSync(join(tmpdir(), 'grant-log-dir-control-'));
const SESSIONS = join(SCRATCH, 'sessions');
const IPC = join(SCRATCH, 'ipc');
mkdirSync(SESSIONS, { recursive: true });
mkdirSync(IPC, { recursive: true });
process.on('exit', () => {
  try {
    rmSync(SCRATCH, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`);
}

// ── 夹具库：真实配置的**副本**放在临时库里 ──────────────────────────────────
//
// 这个控制**不碰真实库**。真实工作区的沙箱配置是常驻策略，让一个自检脚本
// 去临时改它，等于把「自检」变成「事故源」：脚本崩了，策略就脏了。
// 所以这里复制一份配置到临时库，语义完全一样（同一段代码、同一张表），
// 但脏了也只是脏临时文件。
const { createRequire } = await import('node:module');
const require2 = createRequire(import.meta.url);
const Database = require2('better-sqlite3');
const DB_PATH = join(SCRATCH, 'control.db');
{
  const db = new Database(DB_PATH);
  db.exec(
    'CREATE TABLE registered_groups (jid TEXT PRIMARY KEY, container_config TEXT, name TEXT, activation_mode TEXT)',
  );
  db.prepare(
    'INSERT INTO registered_groups (jid, container_config, name, activation_mode) VALUES (?, ?, ?, ?)',
  ).run(REAL_JID, readWorkspaceConfig(REAL_JID), 'control-workspace', 'auto');
  db.close();
}

// ── 夹具：一个合法的日志目录，和几个「只差一个条件」的近似物 ────────────────
const GOOD_LOGS = join(SCRATCH, 'run-current', 'logs');
mkdirSync(GOOD_LOGS, { recursive: true });
writeFileSync(join(GOOD_LOGS, 'warn.log'), 'WARN probe line\n');
writeFileSync(join(GOOD_LOGS, 'info.log'), 'INFO probe line\n');
const CURRENT_UNIT = basename(join(SCRATCH, 'run-current'));

/** 近似负样本 ①：同一个目录，**只差一个文件**（多一个 .jar）。 */
const LOGS_WITH_JAR = join(SCRATCH, 'run-y', 'logs');
mkdirSync(LOGS_WITH_JAR, { recursive: true });
writeFileSync(join(LOGS_WITH_JAR, 'warn.log'), 'WARN probe line\n');
writeFileSync(join(LOGS_WITH_JAR, 'app.jar'), 'not really a jar\n');

/** 近似负样本 ②：名字对，但里面是子目录而不是日志文件。 */
const LOGS_WITH_SUBDIR = join(SCRATCH, 'run-z', 'logs');
mkdirSync(join(LOGS_WITH_SUBDIR, 'nested'), { recursive: true });

// ── ① 校准：合法目录放行得进去 ─────────────────────────────────────────────
const goodCheck = validateLogDir(GOOD_LOGS, {
  allowedRoots: [SCRATCH],
  expectedParent: CURRENT_UNIT,
});
check(
  '校准·合法日志目录通过校验',
  goodCheck.ok,
  goodCheck.ok ? goodCheck.path : goodCheck.why,
);

for (const [name, dir] of [
  ['多一个 .jar 的 logs 目录', LOGS_WITH_JAR],
  ['里面是子目录的 logs 目录', LOGS_WITH_SUBDIR],
]) {
  const res = validateLogDir(dir, { allowedRoots: [SCRATCH] });
  check(`负对照·${name}被拒绝`, !res.ok, res.why ?? '');
}

// ── ② 负对照：上一轮的日志目录（只差一个条件：不是本轮） ──────────────────
//
// 「上一轮」取一个**发布类**的轮次目录（run-rel-*）——发布类轮次才是本缺口
// 的场景，而且这些目录每个都躺在归档里，接错一个就串了轮。
const relUnits = readdirSync(P2_ROOT, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name.startsWith('run-rel-'))
  .map((e) => e.name)
  .filter((d) => existsSync(join(P2_ROOT, d, 'logs')))
  .sort();
const prevUnit = relUnits.at(-1) ?? null;
/** 本缺口场景里「当前轮次」会落在哪：发布类目录，同样不被常驻策略绑定。 */
const faultUnit = relUnits.at(-1) ?? null;
if (prevUnit) {
  const prevRes = validateLogDir(join(P2_ROOT, prevUnit, 'logs'), {
    expectedParent: CURRENT_UNIT,
  });
  check(
    '负对照·上一轮的日志目录被拒绝（不是本轮）',
    !prevRes.ok,
    prevRes.why ?? '',
  );
  const prevNoCheck = validateLogDir(join(P2_ROOT, prevUnit, 'logs'));
  check(
    '对照·同一个目录不核对归属时是能过的（证明上一条是归属核对挡住的）',
    prevNoCheck.ok,
    prevNoCheck.why ?? '',
  );
}

// ── ③ 负对照：真实靶子的部署单元目录、答案键、仓库，一律拒绝 ─────────────
const unitDir = prevUnit ? join(P2_ROOT, prevUnit) : null;
if (unitDir) {
  const res = validateLogDir(unitDir);
  check(
    '负对照·真实部署单元目录（jar + 启动横幅）被拒绝',
    !res.ok,
    res.why ?? '',
  );
}
const answerKey = join(P2_ROOT, 'launch-spec-release.json');
const keyCheck = validateLogDir(answerKey);
check('负对照·答案键文件本身被拒绝', !keyCheck.ok, keyCheck.why ?? '');
const repoPath = validateLogDir(join(REPO_ROOT, 'incident'));
check('负对照·仓库里的目录被拒绝', !repoPath.ok, repoPath.why ?? '');
const outside = validateLogDir(join(SCRATCH, 'logs'), {
  allowedRoots: [join(SCRATCH, 'run-current')],
});
check('负对照·不在允许根下的目录被拒绝', !outside.ok, outside.why ?? '');

// ── ④ 拒绝时**不许碰数据库** ───────────────────────────────────────────────
const configBefore = readWorkspaceConfig(REAL_JID, DB_PATH);
const rejected = grantLogDir({
  jid: REAL_JID,
  logDir: LOGS_WITH_JAR,
  allowedRoots: [SCRATCH],
  dbPath: DB_PATH,
});
check('负对照·放行一个不合规目录被拒绝', !rejected.ok, rejected.why ?? '');
const rejected2 = grantLogDir({
  jid: REAL_JID,
  logDir: GOOD_LOGS,
  allowedRoots: [SCRATCH],
  expectedParent: 'run-not-this-one',
  dbPath: DB_PATH,
});
check(
  '负对照·放行上一轮的目录被拒绝（归属核对）',
  !rejected2.ok,
  rejected2.why ?? '',
);
check(
  '拒绝后数据库逐字未变',
  readWorkspaceConfig(REAL_JID, DB_PATH) === configBefore,
  '',
);

// ── ⑤ 正样本：放行 → 沙箱里真的读得到，且**只有这一格变了** ────────────────
const grant = grantLogDir({
  jid: REAL_JID,
  logDir: GOOD_LOGS,
  allowedRoots: [SCRATCH],
  expectedParent: CURRENT_UNIT,
  dbPath: DB_PATH,
});
check(
  '正样本·放行成功且配置确实变了',
  grant.ok && grant.added && grant.currentRaw !== configBefore,
  grant.ok ? grant.path : grant.why,
);

/**
 * 在真实 bwrap 沙箱里测一批路径可见吗。
 * 用的是产品自己的 `buildHostSandboxPlan`——不是我们另写一套近似逻辑。
 */
async function probeVisibility(hostSandboxConfig) {
  const PRODUCT_SANDBOX_MODULE = join(REPO_ROOT, 'dist/host-sandbox.js');
  if (!existsSync(PRODUCT_SANDBOX_MODULE)) {
    return { error: `产品模块没编译：${PRODUCT_SANDBOX_MODULE}` };
  }
  const { buildHostSandboxPlan } = await import(
    `file://${PRODUCT_SANDBOX_MODULE}`
  );
  const candidates = {
    granted: join(GOOD_LOGS, 'warn.log'),
    answer_key: answerKey,
    // 常驻策略绑着的基线单元目录：本来就可见，放行前后都得可见（差分不变）。
    baseline_unit_launch: join(P2_ROOT, 'run-ci-651', 'launch.log'),
    // 发布类轮次的单元目录：常驻策略**没绑**它，放行之后也必须仍然读不到
    // 它的启动横幅——那份文件里有公司横幅和启动细节。
    fault_unit_launch: faultUnit ? join(P2_ROOT, faultUnit, 'launch.log') : '',
    fault_unit_logs: faultUnit
      ? join(P2_ROOT, faultUnit, 'logs', 'info.log')
      : '',
    ledger: join(LEDGER, 'ledger.jsonl'),
  };
  const PROBE = `
const fs = require('fs');
const candidates = ${JSON.stringify(candidates)};
const out = {};
for (const [k, p] of Object.entries(candidates)) {
  if (!p) { out[k] = 'n/a'; continue; }
  try { out[k] = fs.readFileSync(p, 'utf8').length; } catch (e) { out[k] = 'unreadable'; }
}
process.stdout.write(JSON.stringify(out));
`;
  const plan = buildHostSandboxPlan({
    config: hostSandboxConfig,
    workspaceDir: LAB_PATHS.realWorkspaceRoot,
    sessionsDir: SESSIONS,
    ipcDir: IPC,
    agentRunnerRoot: join(REPO_ROOT, 'container/agent-runner'),
    nodeBinary: process.execPath,
    command: process.execPath,
    commandArgs: ['-e', PROBE],
    env: { ...process.env },
    cwd: LAB_PATHS.realWorkspaceRoot,
    readablePaths: [],
    writablePaths: [],
  });
  const res = spawnSync(plan.command, plan.args, {
    encoding: 'utf8',
    env: plan.env,
    cwd: LAB_PATHS.realWorkspaceRoot,
    timeout: 120000,
  });
  if (VERBOSE) console.error(res.stderr.slice(0, 1500));
  try {
    return JSON.parse(res.stdout);
  } catch {
    return { error: `探测没输出：${res.stderr.slice(0, 400)}` };
  }
}

if (grant.ok) {
  const before = await probeVisibility(JSON.parse(configBefore).hostSandbox);
  const after = await probeVisibility(JSON.parse(grant.currentRaw).hostSandbox);
  if (before.error || after.error) {
    check('沙箱实测·探针能跑起来', false, before.error ?? after.error);
  } else {
    check(
      '正样本·放行后沙箱里能读到放行的日志文件',
      typeof after.granted === 'number' && after.granted > 0,
      `读到 ${after.granted} 字节`,
    );
    check(
      '正样本·放行前沙箱里读不到它（差分有意义）',
      before.granted === 'unreadable',
      `放行前：${before.granted}`,
    );
    // 差分：只有放行的那一格从「读不到」变成「读得到」。
    const changed = Object.keys(after).filter((k) => before[k] !== after[k]);
    check(
      '差分·只有放行的路径可见性发生变化',
      changed.length === 1 && changed[0] === 'granted',
      `变化项：${JSON.stringify(changed)}`,
    );
    check(
      '护栏·答案键在沙箱里仍然读不到',
      after.answer_key === 'unreadable',
      String(after.answer_key),
    );
    check(
      '护栏·发布单元目录里的启动横幅仍然读不到',
      after.fault_unit_launch === 'unreadable',
      String(after.fault_unit_launch),
    );
    check(
      '护栏·发布单元目录里的日志仍然读不到（没放行就别放行）',
      after.fault_unit_logs === 'unreadable',
      String(after.fault_unit_logs),
    );
    check(
      '护栏·常驻策略绑着的基线目录可见性不变（既有绑定，不因放行而变）',
      before.baseline_unit_launch === after.baseline_unit_launch,
      `前=${before.baseline_unit_launch} 后=${after.baseline_unit_launch}`,
    );
    check(
      '护栏·台账始终可见（既有绑定，不因放行而变）',
      before.ledger === after.ledger,
      `前=${before.ledger} 后=${after.ledger}`,
    );
  }
}

// ── ⑥ 撤销：逐字还原 ───────────────────────────────────────────────────────
const revoke = revokeLogDir({
  jid: REAL_JID,
  previousRaw: grant.previousRaw,
  currentRaw: grant.currentRaw,
  dbPath: DB_PATH,
});
check(
  '撤销·配置逐字回到放行前',
  revoke.ok &&
    revoke.restored &&
    readWorkspaceConfig(REAL_JID, DB_PATH) === configBefore,
  revoke.ok ? '' : revoke.why,
);

// ── ⑦ 负对照：撤销时发现配置被别人改过 → 不覆盖，如实报冲突 ───────────────
const grant2 = grantLogDir({
  jid: REAL_JID,
  logDir: GOOD_LOGS,
  allowedRoots: [SCRATCH],
  expectedParent: CURRENT_UNIT,
  dbPath: DB_PATH,
});
if (grant2.ok) {
  // 模拟「别人动过配置」：往 readablePaths 里塞一条别的路径。
  const parsed = JSON.parse(readWorkspaceConfig(REAL_JID, DB_PATH));
  parsed.hostSandbox.readablePaths = [
    ...parsed.hostSandbox.readablePaths,
    '/tmp/somebody-else-was-here',
  ];
  const handle = new Database(DB_PATH);
  handle
    .prepare('UPDATE registered_groups SET container_config = ? WHERE jid = ?')
    .run(JSON.stringify(parsed), REAL_JID);
  handle.close();

  const conflicted = revokeLogDir({
    jid: REAL_JID,
    previousRaw: grant2.previousRaw,
    currentRaw: grant2.currentRaw,
  });
  check(
    '负对照·配置被别人改过时撤销不覆盖、如实报冲突',
    !conflicted.ok && /别人改过/.test(conflicted.why ?? ''),
    conflicted.ok ? '居然覆盖了' : '',
  );
  // 复原：把配置写回放行前的样子（这一条脏是我们自己弄的）。
  const handle2 = new Database(DB_PATH);
  handle2
    .prepare('UPDATE registered_groups SET container_config = ? WHERE jid = ?')
    .run(configBefore, REAL_JID);
  handle2.close();
  check(
    '收尾·控制自己弄脏的配置已复原',
    readWorkspaceConfig(REAL_JID, DB_PATH) === configBefore,
    '',
  );
}

// ── 缓存刷新（放行改了 DB 之后必须让运行中的服务重读一次）─────────────────────
//
// 为什么也要有负对照：刷新这一步会**改工作区配置**（产品把读到的行重新写回，
// 顺带把自己的规范化格式落盘）。它必须证明两件事：
//   ① 提交的是**当前值**——语义不变，只是逼产品重读一遍；
//   ② 刷新失败时**如实报失败**，不装作成功（装作成功 = 那一轮以为通道是通的，
//      实际上 Agent 手里还是旧白名单，日志通道还是死的）。
//
// 这里用假的 fetch（不碰真实服务），所以控制依然是自足的。
{
  const mkFetch = (impl) => async (url, opts) => impl(url, opts);
  const okFetch = mkFetch(async () => ({
    ok: true,
    status: 200,
    text: async () => '{"success":true}',
  }));

  const good = await refreshWorkspaceCache({
    jid: REAL_JID,
    baseUrl: 'http://127.0.0.1:3000',
    dbPath: DB_PATH,
    fetchImpl: okFetch,
  });
  check(
    '缓存刷新·正样本：服务返回 2xx 就算刷新成功',
    good.ok === true,
    good.why ?? '',
  );

  // 近似正样本：提交的值必须等于 DB 里的现值（语义不变，只是逼它重读）。
  const rowNow = new Database(DB_PATH, { readonly: true });
  const current = rowNow
    .prepare(
      'SELECT name, activation_mode FROM registered_groups WHERE jid = ?',
    )
    .get(REAL_JID);
  rowNow.close();
  let sentBody = null;
  await refreshWorkspaceCache({
    jid: REAL_JID,
    baseUrl: 'http://127.0.0.1:3000',
    dbPath: DB_PATH,
    fetchImpl: mkFetch(async (_url, opts) => {
      sentBody = JSON.parse(opts.body);
      return { ok: true, status: 200, text: async () => '{}' };
    }),
  });
  check(
    '缓存刷新·近似正样本：提交的是当前值，语义不变',
    !!sentBody &&
      (sentBody.activation_mode === current.activation_mode ||
        sentBody.name === current.name),
    JSON.stringify(sentBody),
  );

  const bad = await refreshWorkspaceCache({
    jid: REAL_JID,
    baseUrl: 'http://127.0.0.1:3000',
    dbPath: DB_PATH,
    fetchImpl: mkFetch(async () => ({
      ok: false,
      status: 500,
      text: async () => 'boom',
    })),
  });
  check(
    '负对照·服务报错时刷新如实报失败',
    bad.ok === false && /HTTP 500/.test(bad.why ?? ''),
    bad.why ?? '',
  );

  const thrown = await refreshWorkspaceCache({
    jid: REAL_JID,
    baseUrl: 'http://127.0.0.1:3000',
    dbPath: DB_PATH,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  check(
    '负对照·请求抛异常时刷新如实报失败',
    thrown.ok === false && /ECONNREFUSED/.test(thrown.why ?? ''),
    thrown.why ?? '',
  );

  // 近似正样本：activation_mode 是 NULL 时退回 name（提交的值仍等于现值）。
  const handle3 = new Database(DB_PATH);
  handle3
    .prepare(
      'UPDATE registered_groups SET activation_mode = NULL WHERE jid = ?',
    )
    .run(REAL_JID);
  handle3.close();
  let sentBody2 = null;
  const fallback = await refreshWorkspaceCache({
    jid: REAL_JID,
    baseUrl: 'http://127.0.0.1:3000',
    dbPath: DB_PATH,
    fetchImpl: mkFetch(async (_url, opts) => {
      sentBody2 = JSON.parse(opts.body);
      return { ok: true, status: 200, text: async () => '{}' };
    }),
  });
  check(
    '缓存刷新·近似正样本：没有 activation_mode 时退回 name，仍是现值',
    fallback.ok === true && sentBody2?.name === 'control-workspace',
    JSON.stringify(sentBody2),
  );
  const handle4 = new Database(DB_PATH);
  handle4
    .prepare('UPDATE registered_groups SET activation_mode = ? WHERE jid = ?')
    .run('auto', REAL_JID);
  handle4.close();

  let called = false;
  const missing = await refreshWorkspaceCache({
    jid: 'web:does-not-exist',
    baseUrl: 'http://127.0.0.1:3000',
    dbPath: DB_PATH,
    fetchImpl: mkFetch(async () => {
      called = true;
      return { ok: true, status: 200, text: async () => '{}' };
    }),
  });
  check(
    '负对照·工作区不存在时不发请求',
    missing.ok === false && called === false,
    missing.why ?? '',
  );
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
