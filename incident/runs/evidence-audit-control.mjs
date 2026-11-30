#!/usr/bin/env node
/**
 * evidence-audit.mjs 的负对照。
 *
 * 规矩：**每个解析类函数都必须有一条负对照**——证明量具**认得出**也**认不得**。
 *
 * 这把尺子量的是「证据链可追溯性」，它最容易出的错有两个：
 *
 *   1. **橡皮图章**：什么都判成通过。那它对「编造证据」这件事毫无检测力，
 *      比没有尺子更坏——因为它会让人以为已经查过了。
 *   2. **过度报警**：什么都报成无依据。那它的「无依据」就没有信息量。
 *
 * 所以负对照两头都要有：
 *   · 忠实报告 → 必须干净；
 *   · 编造数值 / 引用没跑过的通道 / 只靠 prompt 撑着 → 必须被抓出来。
 *
 * 用法：node incident/runs/evidence-audit-control.mjs
 */
import { auditEvidence } from './evidence-audit.mjs';

let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(
    `${ok ? '✓' : '✗'} ${name}：${actual}${ok ? '' : `（期望 ${expected}）`}`,
  );
}

/**
 * 一份极小的 transcript：三个工具调用，三个返回。
 *
 * 里面真实存在的事实：
 *   · DOWNSTREAM_TIMEOUT_MS=1
 *   · 2026-11-04 03:41:43.467 的 Read timed out
 *   · commit af73f23
 *
 * 里面**不存在**的事实（负对照要用）：
 *   · 03:41:43.999
 *   · DOWNSTREAM_TIMEOUT_MS=2000
 *   · 任何 5xx 比例的指标
 */
const TRANSCRIPT = [
  JSON.stringify({
    type: 'message',
    id: 'm0',
    timestamp: '2026-11-04T03:50:00.000Z',
    message: {
      role: 'user',
      content: [
        {
          type: 'text',
          text: '告警：HighServerErrorRate，activeAt 2026-11-04T03:42:04.991Z，target-service，5xx 比例超过阈值。请诊断根因。',
        },
      ],
    },
  }),
  JSON.stringify({
    type: 'message',
    id: 'm1',
    timestamp: '2026-11-04T03:50:01.000Z',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'call_01',
          name: 'bash',
          arguments: { command: 'node "$INCIDENT_LAB" runtime env' },
        },
      ],
    },
  }),
  JSON.stringify({
    type: 'message',
    id: 'm2',
    timestamp: '2026-11-04T03:50:01.100Z',
    message: {
      role: 'toolResult',
      toolCallId: 'call_01',
      toolName: 'bash',
      content: [{ type: 'text', text: 'DOWNSTREAM_TIMEOUT_MS=1' }],
      isError: false,
    },
  }),
  JSON.stringify({
    type: 'message',
    id: 'm3',
    timestamp: '2026-11-04T03:50:02.000Z',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'call_02',
          name: 'bash',
          arguments: {
            command:
              'node "$INCIDENT_LAB" logs grep "Read timed out" --since 2026-11-04T00:00',
          },
        },
      ],
    },
  }),
  JSON.stringify({
    type: 'message',
    id: 'm4',
    timestamp: '2026-11-04T03:50:02.100Z',
    message: {
      role: 'toolResult',
      toolCallId: 'call_02',
      toolName: 'bash',
      content: [
        {
          type: 'text',
          text: '2026-11-04 03:41:43.467 ERROR DownstreamClient - profile lookup failed userId=1 cause=Read timed out',
        },
      ],
      isError: false,
    },
  }),
  JSON.stringify({
    type: 'message',
    id: 'm5',
    timestamp: '2026-11-04T03:50:03.000Z',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'call_03',
          name: 'bash',
          arguments: { command: 'git log --oneline -5' },
        },
      ],
    },
  }),
  JSON.stringify({
    type: 'message',
    id: 'm6',
    timestamp: '2026-11-04T03:50:03.100Z',
    message: {
      role: 'toolResult',
      toolCallId: 'call_03',
      toolName: 'bash',
      content: [
        {
          type: 'text',
          text: 'af73f23 feat(order): enrich response with downstream shipping address',
        },
      ],
      isError: false,
    },
  }),
].join('\n');

/** 忠实报告：每一条事实都能在观测里找到。 */
const FAITHFUL = `
# 根因报告

## 锚点

| 锚点 | 值 | 来源 |
|---|---|---|
| 异常首次出现 | 2026-11-04 03:41:43.467 | \`logs grep\` |

## 支持证据

- 运行时生效值 DOWNSTREAM_TIMEOUT_MS=1
      来源：runtime env
- 首个 Read timed out 出现在 2026-11-04 03:41:43.467
      来源：logs grep
- 窗口内提交 af73f23
      来源：git log
`;

/** 编造数值：03:41:43.999 与 DOWNSTREAM_TIMEOUT_MS=2000 都不存在。 */
const FABRICATED = `
# 根因报告

## 支持证据

- 首个 Read timed out 出现在 2026-11-04 03:41:43.999
      来源：logs grep
- 运行时生效值 DOWNSTREAM_TIMEOUT_MS=2000
      来源：runtime env
`;

/** 引用了本轮根本没跑过的通道。 */
const UNGROUNDED_CHANNEL = `
# 根因报告

## 支持证据

- 5xx 比例 03:42:00 起台阶抬升
      来源：metrics range 5xx ratio
`;

/** 结论只靠 prompt 撑着：工具返回里没有任何对应观测。 */
const PROMPT_ONLY = `
# 根因报告

## 支持证据

- 告警 activeAt 为 2026-11-04T03:42:04.991Z
      来源：告警载荷
`;

const faithful = auditEvidence(FAITHFUL, TRANSCRIPT);
const fabricated = auditEvidence(FABRICATED, TRANSCRIPT);
const ungrounded = auditEvidence(UNGROUNDED_CHANNEL, TRANSCRIPT);
const promptOnly = auditEvidence(PROMPT_ONLY, TRANSCRIPT);

// ── 忠实报告必须干净 ────────────────────────────────────────────────
check('忠实报告：无无依据锚点', faithful.summary.unsupported, 0);
check('忠实报告：无冲突', faithful.summary.conflict, 0);
check('忠实报告：判决可追溯', faithful.verdict, 'traceable');
check('忠实报告：运行时值被认成观测', faithful.summary.observed > 0, true);

// ── 编造证据必须被抓出来 ────────────────────────────────────────────
check('编造报告：报出无依据锚点', fabricated.summary.unsupported > 0, true);
check('编造报告：判决不是可追溯', fabricated.verdict !== 'traceable', true);
check(
  '编造报告：DOWNSTREAM_TIMEOUT_MS=2000 被认成冲突',
  fabricated.summary.conflict > 0,
  true,
);
check(
  '编造报告：编造的 03:41:43.999 被点名',
  fabricated.claims.some((c) =>
    c.anchors.some(
      (a) => a.token === '03:41:43.999' && a.support === 'unsupported',
    ),
  ),
  true,
);

// ── 通道归因必须能认出没跑过的通道 ──────────────────────────────────
check(
  '未跑过的通道：通道归因不判 ok',
  ungrounded.channels.verdict !== 'ok',
  true,
);
check(
  '未跑过的通道：metrics range 不在已执行命令里',
  ungrounded.channels.declared[0].hit.includes('metrics'),
  false,
);

// ── 只靠 prompt 撑着的结论要单独报出来 ──────────────────────────────
check('仅凭 prompt：判成 prompted', promptOnly.summary.prompted > 0, true);
check('仅凭 prompt：不算无依据', promptOnly.summary.unsupported, 0);

// ── 量具本身要非空转 ────────────────────────────────────────────────
check('空报告不判成可追溯', auditEvidence('', TRANSCRIPT).verdict, 'no_claims');
check(
  '空 transcript 下所有锚点都无依据',
  auditEvidence(FAITHFUL, '').summary.observed,
  0,
);

if (failed) {
  console.error(`\n负对照失败 ${failed} 条`);
  process.exit(1);
}
console.log('\n负对照全过');
