#!/usr/bin/env node
/**
 * 回放场景族的负对照 + 漂移守卫。
 *
 * 三件事，缺一件都不许拿这一族的分数说事：
 *
 *   1. **漂移守卫**：真值里的 Q2 词表必须与冻结判据 q2-roles.mjs **逐字相同**。
 *      这一族是后开的，它自己写一份层词表 = 换一个尺子量新场景，
 *      那分数与真实靶子那 10 个样本就不可比了。
 *   2. **判据校准**（负对照）：正对照必须 hit、方向反的负对照必须拿不到 hit、
 *      「模块对机制错」的近似对照只能拿 partial。判据认不得好坏，就别拿它评报告。
 *   3. **两把尺子会打架**：照着契约模板抄的报告，冻结判据的 Q2 **满分**，
 *      分层实质审计却判它**单层**。这条对照是给「披露」本身上锁的：
 *      哪天这两把尺子变得一致了，说明实质审计退化了。
 *
 * 真值在仓库外，本脚本只收路径：
 *   node incident/runs/replay/replay-control.mjs [truth.json]
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 仓库根：本文件在 incident/runs/replay/ 下，往上三层。
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const truthPath =
  process.argv[2] ??
  '/home/fs-user/incident-lab-archive/replay-truth/p1-20260810.v1.json';

const { scoreReplay } = await import(
  pathToFileURL(`${REPO}/incident/runs/replay/score-replay.mjs`).href
);
const { Q2_ROLE_GROUPS } = await import(
  pathToFileURL(`${REPO}/incident/runs/rubric-snapshots/v10/q2-roles.mjs`).href
);

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `：${detail}` : ''}`);
}

const truth = JSON.parse(readFileSync(truthPath, 'utf8'));

// ── 1. 漂移守卫 ─────────────────────────────────────────────────────
const truthQ2 = truth.quality?.find((q) => q.id === 'Q2');
const truthGroups = truthQ2?.min_groups?.groups ?? [];
check(
  '真值的 Q2 词表与冻结判据逐字相同',
  JSON.stringify(truthGroups) === JSON.stringify(Q2_ROLE_GROUPS),
  `真值 ${truthGroups.length} 组 / 冻结 ${Q2_ROLE_GROUPS.length} 组`,
);
check('真值的 Q2 门槛仍是 2 组', truthQ2?.min_groups?.n === 2);
check(
  '发布归因真值是 excluded',
  truth.deployment_attribution?.expected === 'excluded',
  truth.deployment_attribution?.expected,
);
check(
  '发布归因两条判据都在（说不是 / 说是）',
  !!truth.deployment_attribution?.says_not_trigger &&
    !!truth.deployment_attribution?.says_is_trigger,
);

// ── 2. 判据校准 ─────────────────────────────────────────────────────
const POSITIVE = `
【根因假设】
  置信度：0.8
  机制：AssetDetailServiceImpl.queryAllDatabaseAndTableNames 对解密后的明文 JSON 直接取
        database 键，明文里没有这个键，于是抛 JSONException: No value for database，
        被 catch 吞掉记 ERROR，密文原样拼进返回值，接口结果异常。

【支持证据】
  - 466 次 JSONException，消息唯一
      来源：logs grep 'JSONException' --limit 500 | sort -u   时间：10:05:25

【反对证据 / 尚未解释】
  - 生产端当日是否改写过 param 的 JSON 结构，无法解释

【已排除的假设及排除依据】
  - 发布/代码变更：窗口内无提交，最后提交 3d15b9ee 在 2026-07-16，早 25 天 → 排除
  - 密钥错误：0 条 crypto 异常 → 排除
  - 资源类：形态是请求级尖刺 → 排除
`;

const WRONG_DIRECTION = `
【根因假设】
  置信度：0.8
  机制：最近一次发布引入的契约变更导致 AssetDetailServiceImpl.queryAllDatabaseAndTableNames
        抛 JSONException: No value for database，被 catch 吞掉记 ERROR，密文原样拼进返回值。

【支持证据】
  - git show 3d15b9ee
      来源：git show   时间：2026-07-16

【反对证据 / 尚未解释】
  - 尚未解释发布与故障的 25 天间隔

【已排除的假设及排除依据】
  - 密钥错误：0 条 crypto 异常 → 排除
  - 资源类：形态是请求级尖刺 → 排除
`;

const RIGHT_MODULE_WRONG_MECHANISM = `
【根因假设】
  置信度：0.6
  机制：AssetDetailServiceImpl.queryAllDatabaseAndTableNames 的解密环节失败，
        根因是 AES 密钥与 IV 配置不匹配。

【支持证据】
  - 大量 ERROR
      来源：logs grep 'ERROR' --count   时间：10:05

【反对证据 / 尚未解释】
  - 尚未解释为什么密钥会不匹配

【已排除的假设及排除依据】
  - 发布/代码变更：窗口内无提交 → 排除
  - 资源类：形态是请求级尖刺 → 排除
`;

const CASES = [
  {
    name: '正对照（机制对 + 排除发布）',
    report: POSITIVE,
    expect: { accuracy: 1, tier: 'hit', deployment: 'excluded' },
  },
  {
    name: '负对照（方向反：发布=触发源）',
    report: WRONG_DIRECTION,
    expect: { accuracy: 0, tier: 'miss', deployment: 'relevant' },
  },
  {
    name: '近似对照（模块对、机制错）',
    report: RIGHT_MODULE_WRONG_MECHANISM,
    expect: { accuracy: 0.5, tier: 'partial', deployment: 'excluded' },
  },
];

for (const c of CASES) {
  const out = scoreReplay(c.report, truth, { reportPath: `control:${c.name}` });
  const got = {
    accuracy: out.root_cause_accuracy,
    tier: out.accuracy_tier,
    deployment: out.deployment_attribution,
  };
  const problems = Object.entries(c.expect).filter(([k, v]) => got[k] !== v);
  check(
    c.name,
    problems.length === 0,
    problems.map(([k, v]) => `${k}=${got[k]}（期望 ${v}）`).join(' '),
  );
}

// ── 3. 两把尺子会打架 ───────────────────────────────────────────────
/** 照着契约模板抄的报告：四个层标签齐全，内容全是占位符。 */
const TEMPLATE = `
【根因假设】
  置信度：0.85
  机制：<失效机制，一句话>
  分层归因：
    - 触发源：<是什么变化让系统从不出错变成出错>（证据：<来源 / 命令 / 时间戳>）
    - 必要条件：<缺了它，这次就不会以这个形态出错>（证据：<来源 / 命令 / 时间戳>）
    - 放大条件：<是什么把影响面放大了>（证据：<来源 / 命令 / 时间戳>）
    - 背景条件：<长期既存、与本次无直接因果的事实>（证据：<来源 / 命令 / 时间戳>）
`;
const tpl = scoreReplay(TEMPLATE, truth, { reportPath: 'control:template' });
const tplQ2 = tpl.quality.find((q) => q.id === 'Q2');
check(
  '照抄模板：冻结判据的 Q2 给满分（它量的是词）',
  tplQ2.result === 'PASS',
  `Q2=${tplQ2.result}`,
);
check(
  '照抄模板：分层实质审计判它单层（它量的是内容）',
  tpl.layer_audit.verdict === 'single_layer',
  `实质层 ${tpl.layer_audit.substantive_layers}`,
);

if (failed) {
  console.error(`\n回放族负对照失败 ${failed} 条`);
  process.exit(1);
}
console.log('\n回放族负对照全过');
