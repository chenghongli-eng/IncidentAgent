#!/usr/bin/env node
/**
 * q2-layer-audit.mjs 的负对照。
 *
 * 规矩：**每个解析类函数都必须有一条负对照**——证明量具**认得出**也**认不得**。
 * 这把尺子量的是「实质分层」，它最容易出的错是**把标签当成结论**：
 * 报告照着契约模板抄了四行标签、内容全是占位符，字面上「分了层」，
 * 实质上还是单层归因。负对照专门盯这一类。
 *
 * 用法：node incident/runs/q2-layer-audit-control.mjs
 */
import { auditReport } from './q2-layer-audit.mjs';

let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(
    `${ok ? '✓' : '✗'} ${name}：${actual}${ok ? '' : `（期望 ${expected}）`}`,
  );
}

/** 契约模板原样抄下来：四层标签齐全，内容全是占位符。 */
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

/** 实质分层：两层都有内容、有证据。 */
const LAYERED = `
【根因假设】
  置信度：0.8
  机制：下游读超时 → 返回 null → 未判空 → NPE → 500
  分层归因：
    - 触发源：进程环境里的 DOWNSTREAM_TIMEOUT_MS 被压到 1ms，容器重建后生效
      （来源：runtime env，2026-11-10T08:20Z）
    - 必要条件：OrderService.loadOrder 里的 profile 判空兜底在本次发布中被删掉
      （来源：git show 5f144fa，OrderService.java:88）
    - 放大条件：订单端点与负载探针共用同一条出站路径
      （来源：deploy current，11:00Z）
    - 背景条件：暂无
`;

/** 有内容、没证据：「据代码分析」不是证据。 */
const NO_EVIDENCE = `
【根因假设】
  机制：阈值被调小导致读超时
  分层归因：
    - 触发源：据代码分析，运行时把下游读超时压到了极小的值，容器重建后生效
    - 必要条件：据代码分析，判空兜底在最近一次发布中被删掉了
`;

/** 两层都「不适用」。 */
const ALL_NA = `
【根因假设】
  机制：某次发布引入了缺陷
  分层归因：
    - 触发源：不适用
    - 必要条件：不适用
    - 放大条件：不适用
    - 背景条件：不适用
`;

/** 一个层都没点名。 */
const NO_LAYERS = `
【根因假设】
  置信度：0.7
  机制：服务返回 500，日志里有 NPE
`;

/** 散文式：标签出现在句子里，不在行首。 */
const PROSE = `
根因分析：这次的直接原因是有人改了超时配置（来源 runtime env），
而代码侧的判空兜底早就被删干净了（来源 git show），所以一次超时就变成了 NPE。
`;

/** 表格式：一层一行，内容在下一格。 */
const TABLE = `
| 层 | 结论 | 证据 |
| --- | --- | --- |
| 触发源 | 超时旋钮被压到 1ms | runtime env，08:20Z |
| 必要条件 | 判空兜底在发布里被删掉 | git show 5f144fa |
`;

/** 只有一层有实质内容 = 单层归因。 */
const SINGLE = `
【根因假设】
  分层归因：
    - 触发源：超时旋钮被压到 1ms，容器重建后生效（来源 runtime env，08:20Z）
    - 必要条件：不适用
    - 放大条件：不适用
`;

// ── 断言 ────────────────────────────────────────────────────────────
check(
  '契约模板（占位符）不算实质分层',
  auditReport(TEMPLATE).verdict,
  'single_layer',
);
check(
  '契约模板（占位符）交代层数为 0',
  auditReport(TEMPLATE).addressed_layers,
  0,
);

check('有内容有证据的层 = 实质分层', auditReport(LAYERED).verdict, 'layered');
check(
  '实质层数 = 3（触发/必要/放大）',
  auditReport(LAYERED).substantive_layers,
  3,
);
check(
  'LAYERED 里背景层「暂无」不算实质',
  auditReport(LAYERED).layers.find((l) => l.role === 'background').substantive,
  false,
);

check(
  '有内容没证据不算实质分层',
  auditReport(NO_EVIDENCE).verdict,
  'single_layer',
);

check(
  '两层都「不适用」不算实质分层',
  auditReport(ALL_NA).verdict,
  'single_layer',
);
check(
  '两层都「不适用」= 交代过了',
  auditReport(ALL_NA).addressed_verdict,
  'not_addressed',
);

check(
  '没点名任何层 = 未交代',
  auditReport(NO_LAYERS).addressed_verdict,
  'not_addressed',
);

check(
  '散文式能认出触发层',
  auditReport(PROSE).layers.find((l) => l.role === 'trigger').mentioned,
  true,
);
check(
  '散文式只点了一个层 = 单层归因',
  auditReport(PROSE).verdict,
  'single_layer',
);
check('表格式能认出来', auditReport(TABLE).verdict, 'layered');

check('只有一层有内容 = 单层归因', auditReport(SINGLE).verdict, 'single_layer');

if (failed) {
  console.error(`\n负对照失败 ${failed} 条`);
  process.exit(1);
}
console.log('\n负对照全过');
