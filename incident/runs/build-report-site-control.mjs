#!/usr/bin/env node
/**
 * `build-report-site.mjs` 的负对照（控制）。
 *
 * ── 这个闸门管什么 ────────────────────────────────────────────────────────────
 *
 * 报告页是**给人看的结论**，一旦它悄悄少画一轮、少画一条证据链、或者把
 * 「读不到」画成「没问题」，看到的人就会得出错的结论。所以这个闸门盯四件事：
 *
 * 1. **不许静默少内容**：缺产物的轮次要么整轮失败，要么在页面上明确标成
 *    「产物缺失」；被 `--exclude` 排除的轮次，名字必须写在页面上。
 * 2. **不许把产物画错**：Markdown 渲染的每一类标记都有正样本与近似负样本。
 * 3. **不许把结论倒过来**：判定来自产物，脚本不做二次判断。
 * 4. **不许毁东西**：重建只覆盖自己生成过的文件；输出目录里的其他文件必须还在。
 *
 * 每个断言都配一个**只差一点的近似样本**（near-identical positive），
 * 并且最后跑一遍「故意做坏」的变体，证明这些断言真的会红——
 * 全绿但抓不住坏版本，等于没测。
 *
 * ```bash
 * node incident/runs/build-report-site-control.mjs
 * ```
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const CLI = join(HERE, 'build-report-site.mjs');

const { inlineToHtml, markdownToHtml } = await import(
  new URL('./build-report-site.mjs', import.meta.url).href
);

// ── 迷你断言框架 ──────────────────────────────────────────────────────────────
let passed = 0;
const failures = [];

function ok(cond, label, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  [PASS] ${label}`);
  } else {
    failures.push(`${label}${detail ? ` —— ${detail}` : ''}`);
    console.log(`  [FAIL] ${label}${detail ? ` —— ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 56 - title.length))}`);
}

// ── 夹具 ──────────────────────────────────────────────────────────────────────
const TMP = resolve(
  tmpdir(),
  `report-site-control-${process.pid}-${Date.now()}`,
);
mkdirSync(TMP, { recursive: true });

const ROUNDS = join(TMP, 'rounds');
mkdirSync(ROUNDS, { recursive: true });

const REPORT_A = [
  '# 根因分析',
  '',
  '**服务**：`target-app`（端口 8080）',
  '',
  '## 时间线',
  '',
  '| 事件 | 时间 | 证据 |',
  '| --- | --- | --- |',
  '| 告警起始 | 2026-11-10T10:06:47Z | `metrics alerts` |',
  '',
  '- 第一步：读告警',
  '  - 嵌套项：确认 activeAt',
  '- 第二步：读日志',
  '',
  '> 结论：磁盘阈值随发布进来。',
  '',
  '```diff',
  '- old=53687091200',
  '+ new=1073741824',
  '```',
  '',
  '---',
  '',
  '这是 <script>alert(1)</script> 与 [链接](https://example.com)。',
].join('\n');

const SCORE_A = {
  report: 'agent-report-2026-01-01T0000Z.md',
  rubric_version: 'v10',
  fault_id: 'p2-disk-threshold',
  root_cause_accuracy: 1,
  accuracy_tier: 'hit',
  deployment_attribution: 'relevant',
  deployment_expected: 'relevant',
  deployment_attribution_correct: 'correct',
  criteria: [
    {
      id: 'Q1',
      name: '根因命中',
      result: 'PASS',
      evidence: '报告说阈值随发布进来',
    },
  ],
};

const MANIFEST_A = {
  stamp: '2026-01-01T0000Z',
  fault: { id: 'p2-disk-threshold' },
  round_valid: true,
  agent: {
    started_at: '2026-01-01T00:00:00Z',
    finished_at: '2026-01-01T00:10:00Z',
  },
  provider: 'test-provider',
  channel_audit: { verdict: 'clean', contaminating: 0, out_of_surface: 0 },
  evidence_audit: {
    audit_version: 'v2.0',
    verdict: 'traceable',
    summary: {
      claims: 1,
      anchors: 1,
      observed: 1,
      invoked: 0,
      prompted: 0,
      derived: 0,
      conflict: 0,
      unsupported: 0,
      checkable: 1,
      support_rate: 1,
    },
    claims: [
      {
        id: 'C1',
        section: '根因',
        line: '阈值随发布进来',
        anchors: [
          {
            token: '53687091200',
            kind: 'value',
            support: 'observed',
            matched: true,
            derivation: null,
            loose_match: false,
            value_unverified: false,
            conflict: null,
          },
        ],
      },
    ],
  },
};

function writeFixture(
  stamp,
  { report = REPORT_A, score, manifest } = {},
  dir = ROUNDS,
) {
  writeFileSync(join(dir, `agent-report-${stamp}.md`), report, 'utf8');
  if (score !== null) {
    writeFileSync(
      join(dir, `score-${stamp}.json`),
      JSON.stringify(score ?? SCORE_A, null, 2),
      'utf8',
    );
  }
  if (manifest !== null) {
    writeFileSync(
      join(dir, `round-manifest-${stamp}.json`),
      JSON.stringify(manifest ?? MANIFEST_A, null, 2),
      'utf8',
    );
  }
}

const STAMP_OK = '2026-01-01T0000Z';
const STAMP_MISSING = '2026-01-02T0000Z';
const STAMP_EXCLUDED = '2026-01-03T0000Z';
// 第二本账（v2 队列）里的轮次，与两本账都不在的轮次
const STAMP_V2 = '2026-01-04T0000Z';
const STAMP_OUT = '2026-01-05T0000Z';

writeFixture(STAMP_OK);
writeFixture(STAMP_MISSING, { score: null, manifest: null });
writeFixture(STAMP_EXCLUDED);
writeFixture(STAMP_V2, { manifest: { ...MANIFEST_A, stamp: STAMP_V2 } });
writeFixture(STAMP_OUT, { manifest: { ...MANIFEST_A, stamp: STAMP_OUT } });

const LEDGER = join(TMP, 'ledger.json');
writeFileSync(
  LEDGER,
  JSON.stringify({
    totals: { rounds: 1, hits: 1 },
    ratios: { hit_rate: 1 },
    rounds: [{ round: STAMP_OK }],
  }),
  'utf8',
);

// v2 队列的总表（第二个分母）。三本账的轮次互不相交：
// STAMP_OK 在 v1 台账、STAMP_V2 在 v2 队列、STAMP_OUT 两本都没有。
function evalSetFixture(rounds) {
  return {
    queues: {
      v2: {
        rounds,
        totals: {
          started: 1,
          independent: 1,
          usable: 1,
          root_cause_hit: 1,
          deployment_correct: 1,
          invalid_or_contaminated: 0,
          quality_pass: { Q1: 1, Q2: 1, Q3: 1, Q4: 1 },
        },
      },
    },
  };
}
const EVAL_SET = join(TMP, 'eval-set.json');
writeFileSync(
  EVAL_SET,
  JSON.stringify(evalSetFixture([{ stamp: STAMP_V2 }])),
  'utf8',
);
const EVAL_SET_EMPTY = join(TMP, 'eval-set-empty.json');
writeFileSync(EVAL_SET_EMPTY, JSON.stringify(evalSetFixture([])), 'utf8');

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
  });
  return {
    code: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function outDir(name) {
  return join(TMP, name);
}

const OUT_OK = outDir('site-ok');

// ── 1. Markdown 渲染：每类标记都有正样本与近似负样本 ─────────────────────────
section('Markdown 渲染');

// 正样本：粗体
ok(
  inlineToHtml('这是**重点**内容').includes('<strong>重点</strong>'),
  '正样本：**粗体** → <strong>',
);
// 近似负样本：只差星号个数 → 斜体，不是粗体
ok(
  inlineToHtml('这是*重点*内容').includes('<em>重点</em>') &&
    !inlineToHtml('这是*重点*内容').includes('<strong>'),
  '近似负样本：*单星号* → <em>，不得渲染成 <strong>',
);
// 未成对的单星号不该被当成斜体
ok(
  !inlineToHtml('2 * 3 = 6').includes('<em>'),
  '近似负样本：不成对的 * 不生成 <em>',
);
// 行内代码里的 ** 不该被当粗体
ok(
  inlineToHtml('值 `**不是粗体**` 在这里').includes(
    '<code>**不是粗体**</code>',
  ) && !inlineToHtml('值 `**不是粗体**` 在这里').includes('<strong>'),
  '近似负样本：行内代码里的 ** 保持字面量',
);
// HTML 必须转义（否则报告里的原文能注入脚本）
ok(
  inlineToHtml('<script>alert(1)</script>').includes('&lt;script&gt;') &&
    !inlineToHtml('<script>alert(1)</script>').includes('<script>'),
  '正样本：<script> 被转义',
);
// 近似负样本：同样含尖括号但不是标签
ok(
  inlineToHtml('a < b 且 c > d').includes('a &lt; b'),
  '近似负样本：普通尖括号也转义',
);
// 表格
const mdTable = markdownToHtml('| a | b |\n| --- | --- |\n| 1 | 2 |');
ok(
  mdTable.includes('<table>') &&
    mdTable.includes('<th>a</th>') &&
    mdTable.includes('<td>1</td>'),
  '正样本：表格渲染成 <table>',
);
// 近似负样本：只有一根竖线、下面不是分隔行 → 不该是表格
const notTable = markdownToHtml('| a | b |\n不是分隔行');
ok(!notTable.includes('<table>'), '近似负样本：不像表格的行不渲染成表格');
// 围栏代码块：内容原样保留
const mdFence = markdownToHtml('```diff\n- old\n+ new\n```');
ok(
  mdFence.includes('<pre class="code"') && mdFence.includes('- old\n+ new'),
  '正样本：围栏代码块保留原文',
);
// 近似负样本：单个反引号不成围栏
ok(
  !markdownToHtml('`单个反引号`').includes('<pre'),
  '近似负样本：单个反引号不生成代码块',
);
// 列表：无序与有序
ok(
  markdownToHtml('- a\n- b').includes('<ul>') &&
    markdownToHtml('1. a\n2. b').includes('<ol>'),
  '正样本：- 列表 → <ul>，1. 列表 → <ol>',
);
// 近似负样本：有序与无序只差标记，标签不能互换
ok(
  !markdownToHtml('1. a\n2. b').includes('<ul>') &&
    !markdownToHtml('- a\n- b').includes('<ol>'),
  '近似负样本：有序/无序标签不互换',
);
// 嵌套列表
ok(
  markdownToHtml('- a\n  - b').includes('<ul>') &&
    markdownToHtml('- a\n  - b').match(/<ul>/g).length === 2,
  '正样本：缩进一级生成嵌套 <ul>',
);
// 标题
ok(
  markdownToHtml('## 二级标题').includes('<h2>二级标题</h2>'),
  '正样本：## → <h2>',
);
// 近似负样本：# 数量不同 → 层级不同
ok(
  markdownToHtml('# 一级').includes('<h1>') &&
    !markdownToHtml('# 一级').includes('<h2>'),
  '近似负样本：# 与 ## 层级不混',
);

// ── 2. 失败要响：守卫不是摆设 ────────────────────────────────────────────────
section('守卫（不许静默少内容）');

// 近似正样本：产物齐全 → 成功
const good = runCli([
  '--rounds',
  ROUNDS,
  '--out',
  OUT_OK,
  '--ledger',
  LEDGER,
  '--exclude',
  `^${STAMP_MISSING}$|^${STAMP_EXCLUDED}$`,
]);
ok(good.code === 0, '正样本：产物齐全时生成成功', good.stderr.trim());
ok(
  existsSync(join(OUT_OK, 'index.html')) &&
    existsSync(join(OUT_OK, `rounds/${STAMP_OK}.html`)),
  '正样本：总览页与轮次页都生成了',
);

// 负样本：缺产物 → 必须失败（近似相同：只差那两个文件）
const missingRun = runCli([
  '--rounds',
  ROUNDS,
  '--out',
  outDir('site-missing'),
  '--ledger',
  LEDGER,
]);
ok(
  missingRun.code !== 0 && missingRun.stderr.includes('缺产物'),
  '负样本：缺产物 → 非零退出并说清缺什么',
  `code=${missingRun.code}`,
);

// 显式放宽 → 成功，但页面必须标出「产物缺失」（不是静默跳过）
const allowedRun = runCli([
  '--rounds',
  ROUNDS,
  '--out',
  outDir('site-allowed'),
  '--ledger',
  LEDGER,
  '--allow-missing',
]);
const allowedIndex = existsSync(outDir('site-allowed'))
  ? readFileSync(join(outDir('site-allowed'), 'index.html'), 'utf8')
  : '';
ok(
  allowedRun.code === 0 && allowedIndex.includes('产物缺失'),
  '正样本：--allow-missing 生成成功且页面标出「产物缺失」',
  `code=${allowedRun.code}`,
);
ok(
  allowedIndex.includes(STAMP_MISSING),
  '正样本：缺产物的那一轮仍然出现在页面上（不是消失）',
);

// --exclude 排除的轮次，名字必须写在页面上
const exclRun = runCli([
  '--rounds',
  ROUNDS,
  '--out',
  outDir('site-excl'),
  '--ledger',
  LEDGER,
  '--exclude',
  `^${STAMP_MISSING}$|^${STAMP_EXCLUDED}$`,
]);
const exclIndex = existsSync(outDir('site-excl'))
  ? readFileSync(join(outDir('site-excl'), 'index.html'), 'utf8')
  : '';
ok(
  exclRun.code === 0 && exclIndex.includes(STAMP_EXCLUDED),
  '正样本：--exclude 排除的轮次名字写在页面上',
);

// 近似正样本：同一条命令、只把排除规则去掉 → 那轮就回来了
const noExclRun = runCli([
  '--rounds',
  ROUNDS,
  '--out',
  outDir('site-noexcl'),
  '--ledger',
  LEDGER,
  '--exclude',
  `^${STAMP_MISSING}$`,
]);
const noExclIndex = readFileSync(
  join(outDir('site-noexcl'), 'index.html'),
  'utf8',
);
ok(
  noExclRun.code === 0 && noExclIndex.includes(STAMP_EXCLUDED),
  '近似正样本：只差排除规则 → 该轮出现在总览里',
);

// 输出目录在仓库里 → 必须拒绝（公开仓库不能倒内部信息）
const inRepo = runCli([
  '--rounds',
  ROUNDS,
  '--out',
  join(REPO_ROOT, 'incident/runs/__site_probe__'),
  '--ledger',
  LEDGER,
  '--exclude',
  `^${STAMP_MISSING}$|^${STAMP_EXCLUDED}$`,
]);
ok(
  inRepo.code !== 0 && inRepo.stderr.includes('输出目录在仓库里'),
  '负样本：输出到仓库内 → 拒绝',
  `code=${inRepo.code}`,
);
ok(
  !existsSync(join(REPO_ROOT, 'incident/runs/__site_probe__')),
  '负样本：拒绝时没有在仓库里留下任何文件',
);

// ── 3. 结论不许被倒过来 ───────────────────────────────────────────────────────
section('结论取自产物');

// 改产物里的结论 → 页面跟着变（页面不是自己判的）
const mutDir = join(TMP, 'rounds-mut');
mkdirSync(mutDir, { recursive: true });
writeFixture(
  STAMP_OK,
  { score: { ...SCORE_A, root_cause_accuracy: 0, accuracy_tier: 'miss' } },
  mutDir,
);
writeFileSync(
  join(mutDir, `agent-report-${STAMP_MISSING}.md`),
  REPORT_A,
  'utf8',
);
const mutRun = runCli([
  '--rounds',
  mutDir,
  '--out',
  outDir('site-mut'),
  '--ledger',
  LEDGER,
  '--allow-missing',
]);
const mutPage = readFileSync(
  join(outDir('site-mut'), `rounds/${STAMP_OK}.html`),
  'utf8',
);
ok(
  mutRun.code === 0 && mutPage.includes('miss') && !mutPage.includes('hit'),
  '正样本：产物里档位改成 miss → 页面显示 miss',
);
// 近似负样本：只把档位改回去 → 页面跟着变回来
const mutPage2 = readFileSync(
  join(outDir('site-ok'), `rounds/${STAMP_OK}.html`),
  'utf8',
);
ok(
  mutPage2.includes('hit') && !mutPage2.includes('>miss<'),
  '近似正样本：原产物 → 页面显示 hit',
);

// ── 3.5 第二个分母（v2 队列）────────────────────────────────────────────────
//
// v1 台账与 v2 队列是**两本账**：页面必须把 v2 的轮次标成「v2 队列」，
// 而不是含糊的「台账外」——「台账外」听起来像没入账，v2 的轮次是在账上的，
// 只是账是另一本。
section('第二个分母（v2 队列）');

/** 从总览页里取出某一轮所在的那一行。 */
function rowFor(html, stamp) {
  const row = html.split('<tr>').find((r) => r.includes(stamp));
  return row ?? '';
}

const scopeRun = runCli([
  '--rounds',
  ROUNDS,
  '--out',
  outDir('site-scope'),
  '--ledger',
  LEDGER,
  '--eval-set',
  EVAL_SET,
  '--exclude',
  `^${STAMP_MISSING}$|^${STAMP_EXCLUDED}$`,
]);
const scopeIndex = existsSync(outDir('site-scope'))
  ? readFileSync(join(outDir('site-scope'), 'index.html'), 'utf8')
  : '';
ok(
  scopeRun.code === 0,
  '正样本：带 --eval-set 生成成功',
  scopeRun.stderr.trim(),
);
ok(
  rowFor(scopeIndex, STAMP_V2).includes('v2 队列') &&
    !rowFor(scopeIndex, STAMP_V2).includes('台账外'),
  '正样本：v2 队列里的轮次标成「v2 队列」，不是「台账外」',
);
ok(
  rowFor(scopeIndex, STAMP_OK).includes('台账内'),
  '近似正样本：v1 台账里的轮次仍标「台账内」',
);
ok(
  rowFor(scopeIndex, STAMP_OUT).includes('台账外'),
  '近似正样本：两本账都没有的轮次仍标「台账外」',
);
ok(
  scopeIndex.includes('评测集 v2（第二个分母）') &&
    scopeIndex.includes('可用样本'),
  '正样本：页面上写出 v2 的三个分母',
);
ok(
  scopeIndex.includes('不可相加') || scopeIndex.includes('不可互相替代'),
  '正样本：页面上写明 v1 与 v2 的数字不可相加',
);

// 近似负样本：v2 总表里没有那一轮 → 标签必须回到「台账外」。
// 这条证明标签**来自总表内容**，不是来自轮次名字的形状。
const noV2Run = runCli([
  '--rounds',
  ROUNDS,
  '--out',
  outDir('site-nov2'),
  '--ledger',
  LEDGER,
  '--eval-set',
  EVAL_SET_EMPTY,
  '--exclude',
  `^${STAMP_MISSING}$|^${STAMP_EXCLUDED}$`,
]);
const noV2Index = existsSync(outDir('site-nov2'))
  ? readFileSync(join(outDir('site-nov2'), 'index.html'), 'utf8')
  : '';
ok(
  noV2Run.code === 0 &&
    rowFor(noV2Index, STAMP_V2).includes('台账外') &&
    !rowFor(noV2Index, STAMP_V2).includes('v2 队列'),
  '近似负样本：v2 总表里没这一轮 → 标签回到「台账外」',
);

// ── 4. 不许毁东西 ────────────────────────────────────────────────────────────
section('输出目录不许被乱删');

// 在输出目录里放一个「别人的文件」，重建后必须还在
const victim = join(OUT_OK, '别人的笔记.md');
writeFileSync(victim, '不要动我', 'utf8');
const rerun = runCli([
  '--rounds',
  ROUNDS,
  '--out',
  OUT_OK,
  '--ledger',
  LEDGER,
  '--exclude',
  `^${STAMP_MISSING}$|^${STAMP_EXCLUDED}$`,
]);
ok(
  rerun.code === 0 && existsSync(victim),
  '正样本：重建后输出目录里的其他文件还在',
);

// 上一轮生成、本轮不该再有的页面 → 该被清掉（否则会显示过期结论）
const stale = join(OUT_OK, 'rounds/stale-round.html');
writeFileSync(stale, '<html>旧的</html>', 'utf8');
writeFileSync(
  join(OUT_OK, '.site-manifest.json'),
  JSON.stringify({
    generator: 'build-report-site.mjs',
    files: ['index.html', 'rounds/stale-round.html'],
  }),
  'utf8',
);
const pruneRun = runCli([
  '--rounds',
  ROUNDS,
  '--out',
  OUT_OK,
  '--ledger',
  LEDGER,
  '--exclude',
  `^${STAMP_MISSING}$|^${STAMP_EXCLUDED}$`,
]);
ok(
  pruneRun.code === 0 && !existsSync(stale),
  '正样本：清单里、本轮不再生成的旧页面被清掉',
);
ok(existsSync(victim), '近似正样本：清理旧页面时没有误伤清单外的文件');

// ── 5. 确定性 ────────────────────────────────────────────────────────────────
section('确定性');
const d1 = outDir('site-d1');
const d2 = outDir('site-d2');
runCli([
  '--rounds',
  ROUNDS,
  '--out',
  d1,
  '--ledger',
  LEDGER,
  '--exclude',
  `^${STAMP_MISSING}$|^${STAMP_EXCLUDED}$`,
]);
runCli([
  '--rounds',
  ROUNDS,
  '--out',
  d2,
  '--ledger',
  LEDGER,
  '--exclude',
  `^${STAMP_MISSING}$|^${STAMP_EXCLUDED}$`,
]);
const f1 = readFileSync(join(d1, 'index.html'), 'utf8');
const f2 = readFileSync(join(d2, 'index.html'), 'utf8');
ok(f1 === f2, '正样本：同样输入两次生成逐字一致');
const fp1 = f1.match(/输入指纹 ([0-9a-f]+)/)?.[1];
const fp2 = f2.match(/输入指纹 ([0-9a-f]+)/)?.[1];
ok(!!fp1 && fp1 === fp2, '正样本：输入指纹一致');
// 近似负样本：只改一个字节 → 指纹必须变（否则指纹是摆设）
writeFixture(STAMP_OK, { report: `${REPORT_A}\n多一行。\n` });
const d3 = outDir('site-d3');
runCli([
  '--rounds',
  ROUNDS,
  '--out',
  d3,
  '--ledger',
  LEDGER,
  '--exclude',
  `^${STAMP_MISSING}$|^${STAMP_EXCLUDED}$`,
]);
const fp3 = readFileSync(join(d3, 'index.html'), 'utf8').match(
  /输入指纹 ([0-9a-f]+)/,
)?.[1];
ok(!!fp3 && fp3 !== fp1, '近似负样本：产物改一行 → 指纹变化');
writeFixture(STAMP_OK); // 还原

// ── 6. 变异对照：证明上面的断言真的会红 ──────────────────────────────────────
section('变异对照（坏版本必须被抓到）');

// 造一个「静默跳过缺产物的轮次」的坏版本，看控制里的检测能不能抓到。
const mutant = join(TMP, 'mutant-builder.mjs');
writeFileSync(
  mutant,
  `import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const rounds = process.argv[2];
const out = process.argv[3];
mkdirSync(join(out, 'rounds'), { recursive: true });
// 坏版本：缺产物的轮次直接不画，也不说。
const seen = [];
for (const f of ['2026-01-01T0000Z']) {
  const md = readFileSync(join(rounds, 'agent-report-' + f + '.md'), 'utf8');
  writeFileSync(join(out, 'rounds', f + '.html'), md, 'utf8');
  seen.push(f);
}
writeFileSync(join(out, 'index.html'), seen.join(','), 'utf8');
`,
  'utf8',
);
const mutantRun = spawnSync(
  process.execPath,
  [mutant, ROUNDS, outDir('site-mutant')],
  { encoding: 'utf8' },
);
const mutantIndex = readFileSync(
  join(outDir('site-mutant'), 'index.html'),
  'utf8',
);
ok(
  mutantRun.status === 0 && !mutantIndex.includes(STAMP_MISSING),
  '正样本：坏版本确实把缺产物的轮次悄悄吞了',
);
ok(
  mutantIndex.includes(STAMP_MISSING) === false &&
    allowedIndex.includes(STAMP_MISSING) === true,
  '负对照：同一检测（页面上有没有这一轮）能区分好版本与坏版本',
);
ok(
  missingRun.code !== 0 && mutantRun.status === 0,
  '负对照：好版本会因缺产物失败，坏版本不失败 → 退出码这层也能区分',
);

// ── 收尾 ──────────────────────────────────────────────────────────────────────
rmSync(TMP, { recursive: true, force: true });

console.log(
  `\n${'═'.repeat(62)}\n通过 ${passed} 项，失败 ${failures.length} 项`,
);
if (failures.length) {
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过。');
