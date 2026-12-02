#!/usr/bin/env node
/**
 * 简历包校验：把仓库外的成稿与仓库里的证据对账。
 *
 * 为什么要有这个：简历包在仓库外（`~/Desktop/文档/overleaf/miniclaw_incident相关/`），
 * 仓库里的证据改了它不会跟着改。2026-11-02 就出过这种事——通道审计口径修订后
 * 0738Z 的越界数由 9 变 10，包里还是 9，全靠人肉同步才没贴出去。
 *
 * 这个校验只查**可机械核对**的东西，不查文笔、不查「讲得好不好」：
 *   A 结构    必备文件在不在、台账能不能解析
 *   B 放行    正文每条 bullet 是否逐字来自 allowed_uses 含 resume_final 的 claim
 *              （含该 claim 的精简措辞 candidate_wording_compact）
 *   C 数字回指 包里的每个关键数字能不能在仓库证据里原样找到
 *   D 禁写    正文里有没有踩「无论怎么决定都不能写」那几条
 *   E 引用    台账里引用的仓库文件是否真的存在；正文有没有引用已作废的轮次
 *
 * 任何一条不过就 exit 1。**查不到就报错，不许静默跳过**——这条是这个工具存在的意义。
 *
 * 用法：node incident/runs/validate-resume-package.mjs [包目录]
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '../..');
const PKG =
  process.argv[2] ??
  '/home/fs-user/Desktop/文档/overleaf/miniclaw_incident相关';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function readRepo(rel) {
  const p = join(ROOT, rel);
  return existsSync(p) ? readFileSync(p, 'utf8') : null;
}
function readPkg(name) {
  const p = join(PKG, name);
  return existsSync(p) ? readFileSync(p, 'utf8') : null;
}

/** 正文 bullet：`- **标题** ……` 开头的一整行。 */
function bullets(md) {
  if (!md) return [];
  return md
    .split('\n')
    .filter((l) => /^- \*\*/.test(l))
    .map((l) => l.replace(/^- /, '').trim());
}

console.log(`简历包校验：${PKG}\n`);

// ---- A 结构 ------------------------------------------------------------
const REQUIRED = [
  'paste-ready-当前可贴.md',
  'paste-ready-最终版.md',
  'paste-ready-精简版.md',
  'paste-ready-审计区.md',
  'claim-ledger.json',
];
const missing = REQUIRED.filter((f) => !existsSync(join(PKG, f)));
check(
  'A1 必备文件齐全',
  missing.length === 0,
  missing.length ? `缺：${missing.join('、')}` : REQUIRED.join('、'),
);

let ledger = null;
try {
  ledger = JSON.parse(readPkg('claim-ledger.json') ?? 'null');
  check('A2 台账可解析', !!ledger && Array.isArray(ledger.claims));
} catch (e) {
  check('A2 台账可解析', false, e.message);
}

if (!ledger) {
  console.log('\n台账都解析不了，后面的检查没有意义。');
  process.exit(1);
}

const claims = ledger.claims;

// 禁写清单在 B5 与 D1 都要用，先定义在这里。
const FORBIDDEN = [
  { re: /F5/, why: 'F5 连接池类资源故障不可观测' },
  {
    re: /MCP\s*Server|MCP 服务端/i,
    why: '只读通道交付形态是 CLI，不是 MCP Server',
  },
  {
    re: /向量(知识库|检索)|RAG/i,
    why: '底座是结构化知识表 + FTS5，不是向量库',
  },
  {
    re: /100\s*%\s*无泄漏|完全无干扰|无干扰环境/i,
    why: '101 观察窗混有前两轮容器活动（L1）',
  },
  { re: /贡献上游|实现了\s*Miniclaw\s*运行时/, why: '底座零改动' },
  { re: /完美排除|完全排除所有误判/, why: '报告有 5 处数字问题' },
  {
    re: /\d+(\.\d+)?\s*%\s*(准确率|命中率)/,
    why: 'claim-201 pending，无打分器',
  },
];

// ---- B 放行口径 --------------------------------------------------------
const finalizable = claims.filter(
  (c) =>
    Array.isArray(c.allowed_uses) && c.allowed_uses.includes('resume_final'),
);
const wording = new Set();
for (const c of finalizable) {
  wording.add((c.candidate_wording ?? '').trim());
  if (c.candidate_wording_compact) {
    wording.add(c.candidate_wording_compact.trim());
  }
}
const bulletsNow = bullets(readPkg('paste-ready-当前可贴.md'));
const bulletsFinal = bullets(readPkg('paste-ready-最终版.md'));
const bulletsSlim = bullets(readPkg('paste-ready-精简版.md'));
const allBullets = [...bulletsNow, ...bulletsFinal, ...bulletsSlim];

check(
  'B1 当前可贴 有 bullet',
  bulletsNow.length > 0,
  `${bulletsNow.length} 条`,
);
check(
  'B2 最终版 有 bullet',
  bulletsFinal.length > 0,
  `${bulletsFinal.length} 条`,
);

const unmatched = [];
for (const b of allBullets) {
  if (!wording.has(b.trim())) unmatched.push(b.slice(0, 40));
}
check(
  'B3 每条 bullet 逐字来自 resume_final claim 的 candidate_wording（或其精简措辞）',
  unmatched.length === 0,
  unmatched.length
    ? `对不上：${unmatched.join(' / ')}`
    : `${allBullets.length} 条全部对得上`,
);

// B5 精简措辞保真：精简是「重新措辞」，机器拦不住语义夸大，但能拦住数字。
// 规则：精简措辞必须短于原文、必须带人工复核说明、且它出现的每个数字都必须出自原文。
// 数字是简历上唯一能把「实测」变成「吹牛」的地方，所以这条比看起来重要。
const compactProblems = [];
for (const c of finalizable) {
  const k = c.candidate_wording_compact;
  if (!k) continue;
  const full = c.candidate_wording ?? '';
  const nums = (s) => new Set(s.match(/\d+(?:\.\d+)?/g) ?? []);
  const extra = [...nums(k)].filter((n) => !nums(full).has(n));
  if (extra.length) {
    compactProblems.push(`${c.id} 引入原文没有的数字：${extra.join('、')}`);
  }
  if (k.trim().length >= full.trim().length) {
    compactProblems.push(`${c.id} 精简措辞不短于原文`);
  }
  if (k.trim().length < 30) {
    compactProblems.push(`${c.id} 精简措辞过短`);
  }
  const forbidden = FORBIDDEN.filter((f) => f.re.test(k));
  if (forbidden.length) {
    compactProblems.push(
      `${c.id} 精简措辞踩禁写：${forbidden.map((f) => f.why).join('；')}`,
    );
  }
  if (!c.compact_review_note || !c.compact_review_note.trim()) {
    compactProblems.push(`${c.id} 精简措辞缺人工复核说明 compact_review_note`);
  }
}
check(
  'B5 精简措辞保真（数字不新增、不踩禁写、有复核说明）',
  compactProblems.length === 0,
  compactProblems.length
    ? compactProblems.join(' / ')
    : `${finalizable.filter((c) => c.candidate_wording_compact).length} 条精简措辞全过`,
);

// B6 精简版正文必须真的用上精简措辞，否则这个文件只是摆设。
check(
  'B6 精简版正文用的是精简措辞',
  bulletsSlim.length > 0 &&
    bulletsSlim.every((b) =>
      finalizable.some(
        (c) => (c.candidate_wording_compact ?? '').trim() === b.trim(),
      ),
    ),
  `${bulletsSlim.length} 条`,
);

// 放行但没采用的 claim（001/004/005）不应出现在正文里——它们不在 wording 集合里，
// 上面那条检查已经覆盖；这里额外确认正文没有引用 pending claim。
const pendingIds = claims
  .filter((c) => c.verification_status !== 'confirmed')
  .map((c) => c.id);
const pendingInBody = pendingIds.filter((id) =>
  allBullets.some((b) => b.includes(id)),
);
check(
  'B4 正文没有引用未确认的 claim',
  pendingInBody.length === 0,
  pendingInBody.length
    ? `出现：${pendingInBody.join('、')}`
    : pendingIds.join('、') || '（无）',
);

// ---- C 数字回指 --------------------------------------------------------
const manifest0738 = JSON.parse(
  readRepo('incident/runs/round-manifest-2026-10-30T0738Z.json') ?? '{}',
);
const ca0738 = manifest0738.channel_audit ?? {};
const oosExpected = ca0738.out_of_surface;
const contamExpected = ca0738.contaminating;

const pkgText = REQUIRED.map((f) => readPkg(f) ?? '').join('\n');
const oosSeen = [...pkgText.matchAll(/(\d+)\s*次越界/g)].map((m) =>
  Number(m[1]),
);
const oosSet = [...new Set(oosSeen)];
check(
  'C1 包里的「N 次越界」与 0738Z manifest 一致',
  oosSet.length === 1 && oosSet[0] === oosExpected,
  `包内取值 ${JSON.stringify(oosSet)} / manifest out_of_surface=${oosExpected}`,
);

check(
  'C2 0738Z 污染数仍为 0',
  contamExpected === 0,
  `manifest contaminating=${contamExpected}`,
);

const review0738 = readRepo('incident/runs/audit-2026-10-30T0738Z.md');
const defectCount = review0738
  ? (review0738.match(/^### D\d+/gm) ?? []).length
  : null;
const defectSeen = [
  ...new Set(
    [...pkgText.matchAll(/(\d+)\s*处数字问题/g)].map((m) => Number(m[1])),
  ),
];
check(
  'C3 包里的「N 处数字问题」与复核件 §3 条数一致',
  defectCount !== null &&
    defectSeen.length === 1 &&
    defectSeen[0] === defectCount,
  `包内取值 ${JSON.stringify(defectSeen)} / 复核件 §3 = ${defectCount} 条`,
);

const report0738 = readRepo('incident/runs/agent-report-2026-10-30T0738Z.md');
check(
  'C4 受控对照数字 237 可回指到 0738Z 报告',
  !!report0738 && report0738.includes('237'),
  'agent-report-2026-10-30T0738Z.md',
);

// C6 / C7：简历包里那批真实靶子的数字，要和仓库内的机器可读总表对得上。
//
// 为什么加这两条：103 那条 claim 的数字（几个独立样本、命中几轮、归因对几轮、
// 分层归因几轮）原先只能回指到**仓库外**的产物——公开仓库里查不到，
// 等于简历上挂了一串没人能核的数。`incident/runs/real-target-rounds.json`
// 把它们落成仓库内可读的总表，这里就拿它跟简历包对账。
// **查不到就报错，不许静默跳过**：总表缺失也算失败。
const summaryRaw = readRepo('incident/runs/real-target-rounds.json');
let summary = null;
let summaryProblem = null;
if (!summaryRaw) {
  summaryProblem = '缺 incident/runs/real-target-rounds.json';
} else {
  try {
    summary = JSON.parse(summaryRaw);
  } catch (e) {
    summaryProblem = `总表解析失败：${e.message}`;
  }
}

// v2 队列的机器可读总表。**它和 v1 是两个不同的分母**——
// v1 是冻结的 10 个独立样本，v2 是预注册 16 轮、开跑 16 轮、
// 可用样本 12 个。简历包里两批数字必须能分清，所以这里把 v2 单独读出来。
const evalSetRaw = readRepo('incident/runs/eval-set.json');
let evalSet = null;
let evalSetProblem = null;
if (!evalSetRaw) {
  evalSetProblem = '缺 incident/runs/eval-set.json';
} else {
  try {
    evalSet = JSON.parse(evalSetRaw);
  } catch (e) {
    evalSetProblem = `v2 总表解析失败：${e.message}`;
  }
}
const v2 = evalSet?.queues?.v2?.totals ?? null;

if (!summary) {
  check('C6 简历包的独立样本数字与仓库总表一致', false, summaryProblem);
  check('C7 简历包没有落后于总表的旧口径', false, summaryProblem);
  check('C8 简历包披露了分层归因判据的口径变更', false, summaryProblem);
} else {
  const totals = summary.totals ?? {};
  const ratios = summary.ratios ?? {};
  const knownRootCause = new Set(
    Object.values(ratios.root_cause ?? {}).map(String),
  );
  const knownAttribution = new Set(
    Object.values(ratios.deployment_attribution ?? {}).map(String),
  );

  /**
   * 允许出现的数字集合 = **v1 口径 ∪ v2 口径**。
   *
   * 两个队列是两个不同的分母，简历包里可以同时出现两批数字——但每一批都必须
   * 能在某个分母下对上总表。哪一批属于哪个分母，由 C9 的标记检查来保证。
   */
  const v2Root = v2 ? `${v2.root_cause_hit}/${v2.usable}` : null;
  const v2Dep = v2 ? `${v2.deployment_correct}/${v2.usable}` : null;
  const allowedRoot = new Set([...knownRootCause, ...(v2Root ? [v2Root] : [])]);
  const allowedAttribution = new Set([
    ...knownAttribution,
    ...(v2Dep ? [v2Dep] : []),
  ]);
  const allowedSamples = new Set([
    String(totals.independent_samples),
    ...(v2 ? [String(v2.independent)] : []),
  ]);

  const sampleSeen = [
    ...new Set([...pkgText.matchAll(/(\d+)\s*个独立样本/g)].map((m) => m[1])),
  ];
  const sampleBad = sampleSeen.filter((n) => !allowedSamples.has(n));
  check(
    'C6 简历包的独立样本数字与仓库总表一致（v1 或 v2 分母）',
    sampleBad.length === 0,
    sampleSeen.length === 0
      ? '包内未出现独立样本数字（不校验）'
      : `包内取值 ${JSON.stringify(sampleSeen)} / 总表允许 ${JSON.stringify([...allowedSamples])}`,
  );

  const rcSeen = [
    ...new Set(
      [...pkgText.matchAll(/根因命中\s*(\d+)\s*\/\s*(\d+)/g)].map(
        (m) => `${m[1]}/${m[2]}`,
      ),
    ),
  ];
  const rcBad = rcSeen.filter((r) => !allowedRoot.has(r));
  check(
    'C6 简历包写的根因命中数与仓库总表一致（v1 或 v2 分母）',
    rcBad.length === 0,
    rcSeen.length === 0
      ? '包内未出现根因命中数字（不校验）'
      : `包内取值 ${JSON.stringify(rcSeen)} / 总表允许 ${JSON.stringify([...allowedRoot])}`,
  );

  const atSeen = [
    ...new Set(
      [...pkgText.matchAll(/发布归因\s*(\d+)\s*\/\s*(\d+)/g)].map(
        (m) => `${m[1]}/${m[2]}`,
      ),
    ),
  ];
  const atBad = atSeen.filter((r) => !allowedAttribution.has(r));
  check(
    'C6 简历包写的发布归因数与仓库总表一致（v1 或 v2 分母）',
    atBad.length === 0,
    atSeen.length === 0
      ? '包内未出现发布归因数字（不校验）'
      : `包内取值 ${JSON.stringify(atSeen)} / 总表允许 ${JSON.stringify([...allowedAttribution])}`,
  );

  /**
   * 分层归因（Q2）的期望值**按分母取**：v1 的分母是轮次数，v2 的分母是可用样本数。
   * 别的分母（校准 31/31、分臂命中 5/5）不是 Q2 命中率的写法，
   * 让这条检查去判它，就是**量错了东西**——判据自己犯过的毛病。
   */
  const q2Expected = (denom) => {
    const d = Number(denom);
    if (d === Number(totals.rounds))
      return String(ratios.q2_layered_attribution);
    if (v2 && d === Number(v2.usable)) {
      return `${v2.quality_pass?.Q2}/${v2.usable}`;
    }
    return null;
  };
  const q2Seen = [
    ...new Set(
      [...pkgText.matchAll(/分层归因[^0-9]{0,8}(\d+)\s*\/\s*(\d+)/g)]
        .map((m) => ({ raw: `${m[1]}/${m[2]}`, hits: +m[1], denom: +m[2] }))
        .filter((m) => q2Expected(m.denom) !== null)
        .map((m) => m.raw),
    ),
  ];
  const q2Bad = q2Seen.filter((r) => r !== q2Expected(r.split('/')[1]));
  check(
    'C6 简历包写的分层归因命中数与仓库总表一致（按分母取期望值）',
    q2Bad.length === 0 && q2Seen.length > 0,
    q2Seen.length === 0
      ? '包内没写分层归因命中数——查不到就报错，不许静默跳过'
      : q2Bad.length === 0
        ? `包内取值 ${JSON.stringify(q2Seen)} / 总表允许 v1 ${ratios.q2_layered_attribution}${v2 ? `、v2 ${v2.quality_pass?.Q2}/${v2.usable}` : ''}`
        : `包内取值 ${JSON.stringify(q2Seen)} / 总表允许 v1 ${ratios.q2_layered_attribution}${v2 ? `、v2 ${v2.quality_pass?.Q2}/${v2.usable}` : ''}`,
  );

  // C7：总表已经跑出新结果，包里却还在说「重跑未执行」——那是**事实性过期**，
  // 不是措辞问题。过期必须报错，不能靠人记得同步。
  //
  // 扫描范围只取**正文 bullet 与台账措辞**：文件抬头里引用旧措辞是合法的
  // （比如成稿抬头写「已把原来的『重跑未执行』披露换成实测后的披露」），
  // 那是历史说明，不是当前口径。台账那几段要扫——它同样是当前口径的载体。
  const claimText = (ledger?.claims ?? [])
    .map((c) =>
      [
        c.candidate_wording,
        c.candidate_wording_compact,
        c.interview_details?.result,
        c.boundary,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n');
  const currentText = [allBullets.join('\n'), claimText].join('\n');
  const STALE_MARKERS = [
    '修复后重跑未执行',
    '重跑未执行',
    '重跑批次待执行',
    '发布类命中率暂缺',
    '发布类的独立样本数与命中率目前未知',
    // Q2（分层归因）判据从「数层级词出现次数」改成「数不同层级角色」之后，
    // 旧口径的这些说法都不再成立：命中数变了（5/10 → 7/10），而且
    // 「未改判据迁就」这句话本身已经与事实相反——判据**改过**。
    '分层归因 5/10',
    '分层归因只命中 5/10',
    'Q2 5/10',
    '未改判据迁就',
  ];
  const staleHits = STALE_MARKERS.filter((m) => currentText.includes(m));
  check(
    'C7 简历包没有落后于总表的旧口径',
    staleHits.length === 0,
    staleHits.length === 0
      ? `总表口径：独立样本 ${totals.independent_samples}，命中 ${ratios.root_cause?.all}`
      : `包里仍写着旧口径：${staleHits.join('、')}；总表已是 ${totals.independent_samples} 个独立样本`,
  );

  // C8：Q2 的命中数这次**变了**（判据从「数层级词出现次数」改成
  // 「数不同层级角色」）。数字变了就必须带着披露一起走——
  // 「披露义务随数字一起走」是这批 claim 的放行条件之一。
  //
  // 怎么判有没有披露：包内必须出现「层级角色」这个词组。
  // 它是**新口径自身的名字**（命中≥2 个不同层级角色组才算分层），
  // 旧口径的说法里不可能出现它——所以它出现 = 新口径被写出来了。
  // 反过来，如果哪天口径又改了，这个词也得跟着换。
  const disclosed = pkgText.includes('层级角色');
  check(
    'C8 简历包披露了分层归因判据的口径变更',
    disclosed,
    disclosed
      ? '包内已写明新口径（按不同层级角色计数）'
      : '包里没有「层级角色」字样——命中数变了却没有披露口径变更',
  );
}

const review0727 = readRepo('incident/runs/audit-2026-10-27T0727Z.md');
check(
  'C5 「23h55m」可回指到 0727Z 复核件',
  !!review0727 && review0727.includes('23h55m'),
  'audit-2026-10-27T0727Z.md',
);

// ---- C9 v2 队列的三个分母 ------------------------------------------------
//
// v1 与 v2 是**两个不同的分母**：v1 是冻结的 10 个独立样本；v2 是 2026-12-02
// 预注册的 16 轮队列（开跑 16 轮、独立样本 16 个、可用样本 12 个）。
// 两批数字同时出现在简历包里时，读者必须能分清哪批是哪个分母——所以：
//   ① 包内的 v2 数字必须与仓库总表逐个对得上（分母取自总表，不是写死的）；
//   ② 只要写了 v2 的数字，就必须带「评测集 v2」标记，否则会被读成 v1 的数；
//   ③ 带了标记就必须把三个分母写全（开跑 / 独立 / 可用），不许只甩一个命中数。
const V2_MARK = '评测集 v2';
// 双项目包属同一个简历包家族，一并扫（它不在必备文件清单里）。
const pkgTextAll = [pkgText, readPkg('paste-ready-双项目.md') ?? ''].join('\n');

if (!v2) {
  check('C9 包内 v2 数字与仓库总表一致', false, evalSetProblem);
  check('C9b 写了 v2 数字就必须带 v2 分母标记', false, evalSetProblem);
  check('C9c 带 v2 标记就必须写全三个分母', false, evalSetProblem);
} else {
  const usableSeen = [
    ...new Set(
      [...pkgTextAll.matchAll(/(\d+)\s*个?可用样本/g)].map((m) => +m[1]),
    ),
  ];
  const startedSeen = [
    ...new Set(
      [...pkgTextAll.matchAll(/(\d+)\s*轮开跑|开跑\s*(\d+)\s*轮/g)].map(
        (m) => +(m[1] ?? m[2]),
      ),
    ),
  ];
  // v2 的命中比：**分母等于可用样本数**的那种才算 v2 口径（v1 的分母是轮次数）。
  const v2RootSeen = [
    ...new Set(
      [...pkgTextAll.matchAll(/根因命中\s*(\d+)\s*\/\s*(\d+)/g)]
        .map((m) => ({ hits: +m[1], denom: +m[2] }))
        .filter((m) => m.denom === Number(v2.usable))
        .map((m) => m.hits),
    ),
  ];
  const v2DepSeen = [
    ...new Set(
      [...pkgTextAll.matchAll(/发布归因\s*(\d+)\s*\/\s*(\d+)/g)]
        .map((m) => ({ hits: +m[1], denom: +m[2] }))
        .filter((m) => m.denom === Number(v2.usable))
        .map((m) => m.hits),
    ),
  ];
  const independentSeen = [
    ...new Set(
      [...pkgTextAll.matchAll(/(\d+)\s*个独立样本/g)].map((m) => +m[1]),
    ),
  ];

  const usableBad = usableSeen.filter((n) => n !== Number(v2.usable));
  const startedBad = startedSeen.filter((n) => n !== Number(v2.started));
  const rootBad = v2RootSeen.filter((n) => n !== Number(v2.root_cause_hit));
  const depBad = v2DepSeen.filter((n) => n !== Number(v2.deployment_correct));
  const hasV2Numbers =
    usableSeen.length +
      startedSeen.length +
      v2RootSeen.length +
      v2DepSeen.length >
    0;
  const markerPresent = pkgTextAll.includes(V2_MARK);

  check(
    'C9 包内 v2 数字与仓库总表一致',
    usableBad.length === 0 &&
      startedBad.length === 0 &&
      rootBad.length === 0 &&
      depBad.length === 0,
    hasV2Numbers
      ? `总表：开跑 ${v2.started}、独立 ${v2.independent}、可用 ${v2.usable}、根因 ${v2.root_cause_hit}、发布 ${v2.deployment_correct}` +
          (usableBad.length + startedBad.length + rootBad.length + depBad.length
            ? `；包内对不上：可用 ${JSON.stringify(usableBad)}、开跑 ${JSON.stringify(startedBad)}、根因 ${JSON.stringify(rootBad)}、发布 ${JSON.stringify(depBad)}`
            : '')
      : '包内未出现 v2 数字（不校验）',
  );

  check(
    'C9b 写了 v2 数字就必须带 v2 分母标记',
    !hasV2Numbers || markerPresent,
    hasV2Numbers
      ? markerPresent
        ? `已写明「${V2_MARK}」`
        : `包里写了 v2 的数字却没写「${V2_MARK}」——读者会把它当成 v1 的分母`
      : '包内未出现 v2 数字（不校验）',
  );

  const denomComplete =
    usableSeen.includes(Number(v2.usable)) &&
    startedSeen.includes(Number(v2.started)) &&
    independentSeen.includes(Number(v2.independent));
  check(
    'C9c 带 v2 标记就必须写全三个分母',
    !markerPresent || denomComplete,
    markerPresent
      ? denomComplete
        ? `开跑 ${v2.started} / 独立 ${v2.independent} / 可用 ${v2.usable} 都写了`
        : `带标记但分母没写全：开跑 ${JSON.stringify(startedSeen)}、独立 ${JSON.stringify(independentSeen)}、可用 ${JSON.stringify(usableSeen)}`
      : '包内未出现 v2 标记（不校验）',
  );
}

// ---- D 禁写 ------------------------------------------------------------
const bodyText = allBullets.join('\n');
const hits = FORBIDDEN.filter((f) => f.re.test(bodyText));
check(
  'D1 正文没有踩禁写清单',
  hits.length === 0,
  hits.length
    ? hits.map((h) => h.why).join('；')
    : `${FORBIDDEN.length} 条全过`,
);

// ---- E 引用 ------------------------------------------------------------
const sourceLocations = claims.flatMap((c) =>
  (c.sources ?? []).map((s) => ({ claim: c.id, loc: s.location ?? '' })),
);
const repoPaths = sourceLocations.filter(
  (s) => s.loc.startsWith('incident/') || s.loc.startsWith('docs/'),
);
// location 常在路径后面跟中文说明（「…/SKILL.md（报告契约段…）」），只取前导 ASCII 路径。
const missingFiles = repoPaths
  .map((s) => ({ ...s, path: (s.loc.match(/^[A-Za-z0-9._/-]+/) ?? [''])[0] }))
  .filter((s) => s.path && !existsSync(join(ROOT, s.path)));
check(
  'E1 台账引用的仓库文件都存在',
  missingFiles.length === 0,
  missingFiles.length
    ? missingFiles.map((m) => `${m.claim}→${m.path}`).join('、')
    : `${repoPaths.length} 条引用全部命中`,
);

const VOID_ROUNDS = ['2026-10-30T0350Z'];
const bodyVoid = VOID_ROUNDS.filter((stamp) => bodyText.includes(stamp));
check(
  'E2 正文没有把已作废轮次当证据',
  bodyVoid.length === 0,
  bodyVoid.length
    ? `出现：${bodyVoid.join('、')}`
    : `作废轮 ${VOID_ROUNDS.join('、')} 均未进正文`,
);

const manifestVoid = VOID_ROUNDS.map((s) =>
  JSON.parse(readRepo(`incident/runs/round-manifest-${s}.json`) ?? '{}'),
);
const voidStillValid = manifestVoid.filter((m) => m.round_valid === true);
check(
  'E3 作废轮在 manifest 里确实标记为无效',
  voidStillValid.length === 0,
  voidStillValid.length === 0
    ? VOID_ROUNDS.map((s) => `${s} round_valid=false`).join('、')
    : '作废轮竟被标成有效',
);

const failed = results.filter((r) => !r.ok);
console.log(
  failed.length === 0
    ? `\n简历包校验：${results.length}/${results.length} 通过`
    : `\n简历包校验：${results.length - failed.length}/${results.length} 通过（${failed
        .map((f) => f.name)
        .join('；')}）`,
);
process.exitCode = failed.length === 0 ? 0 : 1;
