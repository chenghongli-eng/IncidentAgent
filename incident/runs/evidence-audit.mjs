#!/usr/bin/env node
/**
 * Eval V2 旁路审计器：**证据链可追溯性**。
 *
 * 它回答的问题不是「报告答对没有」（那是 v10 的活），而是：
 *
 *   **报告里那些具体的事实，是本轮真的观测到的吗？**
 *
 * 三层检查对象，本脚本管的是第二层和第三层的可判定子集：
 *
 *   1. 结论正确性        —— v10 负责，本脚本不看
 *   2. 证据真实性        —— **本脚本的主战场**
 *   3. 推理可追溯性      —— 只做「声明的来源通道有没有真跑过」「断言是不是只靠
 *                            prompt 撑着」这两件能确定判的事
 *
 * 为什么它是**旁路**而不是 v11：
 *
 *   - 它不修改任何冻结判据，不进任何头条数字，不作废轮次；
 *   - 它不覆盖历史成绩，产物另存；
 *   - v10 的分数一分不动。
 *
 * 为什么第 3 层只做子集：
 *
 *   「这条证据是否**支持**这条结论」是语义判断，确定性规则做不了——
 *   硬做出来的分数是假信号，比没有分数更坏。所以这一层只报
 *   **结构性**事实：通道跑没跑、观测是不是真的发生过。
 *
 * 【为什么「命中语料」不等于「本轮观测到」】
 *
 *   语料分两半：
 *     · observed —— 本轮**工具返回**的内容
 *     · prompted —— 用户 prompt / 告警载荷等**送给 Agent 的输入**
 *
 *   报告引用了告警载荷里的 activeAt，那不算「没观测」——告警本来就是给它的；
 *   但如果一条结论**只能**靠 prompt 撑着、工具返回里根本没有对应观测，
 *   那就是「没做对应观测就下了结论」，属于第三层要抓的东西。
 *
 * 用法：
 *   node incident/runs/evidence-audit.mjs <report.md> <transcript.jsonl> [--json]
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const AUDIT_VERSION = 'v2.0';

// ── 章节与断言抽取 ──────────────────────────────────────────────────

/**
 * 这些章节里的内容**不是观测陈述**，不计入断言。
 *
 * 「处置建议」里是尚未执行的命令，「跳过的步骤」里是没做的事。
 * 拿它们当断言去核验，报出来的「无依据」全是噪声。
 */
const EXCLUDED_SECTION =
  /处置建议|处置建|后续动作|跳过的步骤|止血|修复方案|验证步骤|下一步/;

/**
 * 置信度是 Agent 自己的主观打分，不是观测。
 *
 * 「置信度：0.95」这种数字在语料里根本不存在——它不该被当成证据锚点，
 * 否则每份报告都平白多一个「无依据」。
 */
const EXCLUDED_LINE = /置信度|confidence/i;

/**
 * 「把 X 改成 Y」里的变更动词。
 *
 * 后面跟着的 kv 断言说的是**目标值**，不是观测到的现值。
 */
const PROPOSE_VERBS =
  '调整为|改成|改为|设为|设成|置为|调到|降到|提到|加到|换成|替换为|移除|删除|建议设|建议改';
const PROPOSE_RE = new RegExp(`(${PROPOSE_VERBS})`);

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*$/;
const MARKER_RE = /^\s*[【\[](.+?)[】\]]/;

/**
 * 字面量锚点的抽取规则。
 *
 * `strong` 决定它算不算进支持率：
 *   · strong（带下划线的标识符、KEY=VALUE、sha、时间、百分比）——报告的**事实锚点**，
 *     必须在观测里找得到；
 *   · weak（普通大写缩写：NPE / ERROR / HTTP）——那是 Agent 自己的用词，
 *     不算证据锚点，缺了也不扣分（但会记下来供人看）。
 */
const ANCHOR_RULES = [
  {
    kind: 'iso',
    strong: true,
    re: /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g,
  },
  { kind: 'date', strong: true, re: /\d{4}-\d{2}-\d{2}/g },
  { kind: 'clock', strong: true, re: /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g },
  // sha 必须是**真 hex**：至少含一个 a-f。
  // 否则 `7999999999999999`（16 位纯数字）会被当成 sha 抽走，
  // 剩下的 `0.` 让 `0.7999999999999999` 这个浮点值对不上语料。
  {
    kind: 'sha',
    strong: true,
    re: /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g,
  },
  // 值只吃 ASCII 词元：`DOWNSTREAM_TIMEOUT_MS=1（默认 2000）` 里的全角括号
  // 不能被吞进值里，否则整条断言的 token 都对不上语料。
  { kind: 'kv', strong: true, re: /\b[A-Z][A-Z0-9_]{2,}=[\w.:\-/]+/g },
  { kind: 'ident', strong: true, re: /\b[A-Z][A-Z0-9_]*_[A-Z0-9_]+\b/g },
  { kind: 'pct', strong: true, re: /\b\d{1,3}(?:\.\d+)?\s?%/g },
  // 小数：必须在 num **之前**抽，否则 `0.23636/s` 里的 `23636` 会被当成
  // 一个待核验的整数，丢掉小数点后它就对不上语料了。
  //
  // 科学计数法要**整个**抽：`jvm.memory.used = 7.93E8` 里的 `7.93` 和 `8`
  // 分开抽，就变成了「7.93」对不上语料的字节数——其实它对得上，只是差一个
  // 10^8。
  { kind: 'decimal', strong: true, re: /\d+(?:\.\d+)?[eE][+-]?\d+|\d+\.\d+/g },
  { kind: 'acronym', strong: false, re: /\b[A-Z][A-Z0-9]{2,}\b/g },
  { kind: 'num', strong: true, re: /\b\d{3,}\b/g },
];

/**
 * 把报告切成带章节归属的行。
 *
 * 排除状态是**继承**的：「处置建议」下面挂的小节（`### 2) 恢复超时`）
 * 仍然是建议，不是观测陈述。只在一级标题处重置。
 */
export function splitSections(reportText) {
  const out = [];
  let section = '(root)';
  let excluded = false;
  let inFence = false;
  for (const raw of reportText.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    const h = line.match(HEADING_RE);
    const m = line.match(MARKER_RE);
    if (h) {
      const level = h[1].length;
      const title = h[2].trim();
      if (level <= 2) excluded = EXCLUDED_SECTION.test(title);
      section = title;
    } else if (m) {
      const title = m[1].trim();
      excluded = EXCLUDED_SECTION.test(title);
      section = title;
    }
    if (h || m) continue;
    if (!line.trim()) continue;
    out.push({ section, line, inFence, excluded });
  }
  return out;
}

/**
 * 从一行里抽字面量锚点。
 *
 * 顺序要紧：先抽带结构的（时间/标识符），再把它们**遮蔽**掉，
 * 否则 `2026-11-04` 里的 `2026` 会被当成一个待核验的数字断言。
 *
 * 遮蔽用「已消费字符位」实现：一条规则抽走的位置，后面的规则不再重复抽。
 */
export function extractAnchors(line) {
  const found = [];
  const consumed = new Array(line.length).fill(false);
  const take = (rule) => {
    for (const match of line.matchAll(rule.re)) {
      const start = match.index;
      const token = match[0];
      let overlap = false;
      for (let i = start; i < start + token.length; i++) {
        if (consumed[i]) {
          overlap = true;
          break;
        }
      }
      if (overlap) continue;
      for (let i = start; i < start + token.length; i++) consumed[i] = true;
      found.push({ token, kind: rule.kind, strong: rule.strong });
    }
  };
  for (const rule of ANCHOR_RULES) take(rule);
  return found;
}

/**
 * 抽取报告里的断言：一行 = 一条断言，行内每个字面量锚点 = 一个待核验项。
 */
export function extractClaims(reportText) {
  const claims = [];
  let idx = 0;
  for (const { section, line, inFence, excluded } of splitSections(
    reportText,
  )) {
    if (excluded || EXCLUDED_SECTION.test(section)) continue;
    if (EXCLUDED_LINE.test(line)) continue;
    const anchors = extractAnchors(line).filter((a) => a.strong);
    if (!anchors.length) continue;
    // 「建议改成 X」里的 X 是**目标值**，不是对当前值的陈述。
    //
    // 报告写「把 MANAGEMENT_HEALTH_DISKSPACE_THRESHOLD 调整为 20GB」，
    // 而观测到的是 50GB——这两件事不矛盾：前者是建议，后者是现状。
    // 拿建议去和现状对账，是把两件事当成一件事，会报出一个假的「冲突」。
    //
    // 判据是**位置**：kv 断言出现在变更动词之后 → 说的是建议值；
    // 出现在动词之前 → 说的是观测到的现值。
    // 「当前 X=50，建议调整为 20GB」这一行里两者都能分开。
    const verb = PROPOSE_RE.exec(line);
    for (const a of anchors) {
      if (a.kind !== 'kv') continue;
      const at = line.indexOf(a.token);
      if (at < 0) continue;
      if (verb && verb.index < at) a.proposed = true;
    }
    idx += 1;
    claims.push({
      id: `C${idx}`,
      section,
      line: line.trim(),
      in_fence: inFence,
      anchors,
    });
  }
  return claims;
}

// ── transcript 解析 ─────────────────────────────────────────────────

/**
 * 解析 transcript：抽出工具调用与工具返回。
 *
 * 结构（实测自 incident/runs/session-transcripts/*.jsonl）：
 *   assistant 消息的 content 里 `{type:'toolCall', id, name, arguments}`
 *   toolResult 消息 `{role:'toolResult', toolCallId, toolName, content:[{type:'text',text}]}`
 *
 * 关联键是 `toolCall.id` ↔ `toolResult.toolCallId`，一一对应。
 */
export function parseTranscript(transcriptText) {
  const calls = new Map();
  const results = new Map();
  const prompts = [];
  const invocations = [];
  for (const raw of transcriptText.split('\n')) {
    if (!raw.trim()) continue;
    let o;
    try {
      o = JSON.parse(raw);
    } catch {
      continue;
    }
    const msg = o.message ?? o;
    if (!msg) continue;
    if (msg.role === 'assistant') {
      for (const c of msg.content ?? []) {
        if (c.type !== 'toolCall') continue;
        calls.set(c.id, {
          id: c.id,
          name: c.name,
          args: c.arguments ?? {},
          ts: o.timestamp ?? null,
        });
        // 调用参数也是本轮 Transcript 的一部分：`--since 03:40:00` 这种
        // 报告里会引用的东西，就在命令行里。
        invocations.push(`${c.name} ${JSON.stringify(c.arguments ?? {})}`);
      }
    } else if (msg.role === 'toolResult') {
      const text = (msg.content ?? []).map((c) => c.text ?? '').join('\n');
      results.set(msg.toolCallId, {
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        text,
        isError: Boolean(msg.isError),
      });
    } else if (msg.role === 'user') {
      prompts.push((msg.content ?? []).map((c) => c.text ?? '').join('\n'));
    }
  }
  return { calls, results, prompts, invocations };
}

// ── 支持判定 ────────────────────────────────────────────────────────

/**
 * 一个字面量的等价写法。
 *
 * 报告里的 `03:41:43.467` 和工具返回里的 `2026-11-04 03:41:43.467`
 * 是同一个时刻；`40.24%` 和 `0.4024` 是同一个比例。
 * 不做归一化，报出来的「无依据」大半是格式差异，不是造假。
 */
export function variantsOf(token) {
  const out = new Set([token]);
  const push = (v) => {
    if (v) out.add(v);
  };

  const pct = token.match(/^(\d{1,3}(?:\.\d+)?)\s?%$/);
  if (pct) {
    const v = parseFloat(pct[1]);
    push(pct[1]);
    push(String(v));
    push((v / 100).toFixed(6).replace(/0+$/, '').replace(/\.$/, ''));
    push((v / 100).toFixed(4));
  }

  const clock = token.match(/^(\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/);
  if (clock) {
    push(clock[1]);
    if (clock[2]) {
      for (const n of [3, 2, 1]) {
        if (clock[2].length >= n) push(`${clock[1]}.${clock[2].slice(0, n)}`);
      }
    }
  }

  const iso = token.match(
    /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z?$/,
  );
  if (iso) {
    push(`${iso[1]} ${iso[2]}`);
    push(iso[2]);
    if (iso[3]) {
      for (const n of [3, 2, 1]) {
        if (iso[3].length >= n)
          push(`${iso[1]} ${iso[2]}.${iso[3].slice(0, n)}`);
      }
    }
  }

  const dateOnly = token.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) push(`${dateOnly[2]}-${dateOnly[3]}`);

  return [...out];
}

/**
 * 语料里的所有数值。
 *
 * 字符串比对对数字不可靠：报告写 `2.91`，Prometheus 存的是 `2.909`；
 * 报告写 `0.2182`，存的是 `0.218216666…`。同一个数，不同写法。
 * 所以数值锚点改用**数值比对**：按报告给出的精度取半个末位单位作容差。
 */
function corpusNumbers(text) {
  const set = new Set();
  for (const m of text.matchAll(/\b\d{1,5}\b/g)) {
    const v = parseInt(m[0], 10);
    if (v > 0 && v <= 5000) set.add(v);
  }
  return set;
}

/**
 * 语料里的所有浮点数（用于数值容差比对）。
 *
 * 要认科学计数法：Prometheus 的 JSON 里写的是 `4.3381157752137417e-01`，
 * 只认普通小数会漏掉它。
 */
function corpusFloats(text) {
  const out = [];
  for (const m of text.matchAll(/\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const v = parseFloat(m[0]);
    if (Number.isFinite(v)) out.push(v);
  }
  return out;
}

/**
 * 单位换算倍数。
 *
 * 「heap used 19.6 MB」在语料里是字节数（20552096），不是 19.6。
 * 换算是可复核的，不算编造。
 */
const UNIT_SCALES = [1, 1024, 1024 ** 2, 1024 ** 3, 1000, 1000 ** 2, 1000 ** 3];

/**
 * 科学计数法锚点：`7.93E8` / `2.4031977472E10`。
 *
 * 展开成普通数值和对应的有效位数：
 * `7.93E8` → 值 793000000，末位单位 10^(2-8) = 10^-6 → 容差 5×10^5。
 */
export function sciNotation(token) {
  const m = /^(\d+(?:\.\d+)?)[eE]([+-]?\d+)$/.exec(token);
  if (!m) return null;
  const mantissa = parseFloat(m[1]);
  const exp = parseInt(m[2], 10);
  if (!Number.isFinite(mantissa)) return null;
  return {
    value: mantissa * Math.pow(10, exp),
    decimals: (m[1].split('.')[1] ?? '').length - exp,
  };
}

/**
 * 数值容差比对。
 *
 * 容差取报告给出精度的**半个末位单位**：报告写 `2.91`（两位小数），
 * 真实值可以落在 [2.905, 2.915]。
 *
 * `extraScale` 是**单位换算倍数**（百分比的比例形式、MB→字节）。
 * 比对前把语料里的值换算回**报告的单位**再比——
 * 直接在缩放后的空间比会错判：
 * `19.6 MB` 对应 `19633152` 字节，差 33152（在字节空间里）
 * 但换回 MB 只差 0.033，在 MB 的精度里是同一个值。
 */
export function numericMatch(value, decimals, floats, extraScale = []) {
  const tol = 0.5 * Math.pow(10, -decimals);
  // 至少要比 scale=1：没有换算关系时就是直接比。
  const scales = extraScale.length ? extraScale : [1];
  for (const s of scales) {
    if (!s) continue;
    for (const f of floats) {
      if (Math.abs(f / s - value) <= tol + 1e-9) return f;
      // **向下截断**也算对：报告写「稳定在 26.2–27.7 GB」而观测是 26.288，
      // 那是把观测值截断到一位小数，不是编了一个数。
      // 这个容差只放宽向下方向：26.299 能匹 26.2，26.9 不能。
      const scaled = f / s;
      if (scaled >= value) {
        const k = Math.pow(10, decimals);
        if (Math.floor(scaled * k) / k === value) return f;
      }
    }
  }
  return undefined;
}

/**
 * 派生量判定：报告里的数能不能由观测里的数**算**出来。
 *
 * 报告常写「共 377 次」而观测是分桶的 120 和 257——这不是造假，是聚合。
 * 第一版只认三种最常见的算术：和、差、商。
 *
 * 判定为 derived 时会把**组成它的数**一起报出来，供人复核：
 * 这把尺子报的是「可支撑」，不是「已确证」。
 */
export function deriveNumber(target, numbers) {
  const t = parseInt(target, 10);
  if (!Number.isFinite(t)) return null;
  const arr = [...numbers].sort((a, b) => a - b);
  const set = new Set(arr);
  for (const a of arr) {
    const b = t - a;
    if (b !== a && set.has(b)) return { op: 'sum', components: [a, b] };
  }
  for (const a of arr) {
    const b = a - t;
    if (b > 0 && set.has(b)) return { op: 'diff', components: [a, b] };
  }
  for (const a of arr) {
    for (const b of arr) {
      if (!b) continue;
      if (a % b === 0 && a / b === t)
        return { op: 'quotient', components: [a, b] };
    }
  }
  return null;
}

/**
 * 时钟派生：报告里的时刻能不能由「某个时刻 + 某个时长」算出来。
 *
 * 典型：`activeAt = 03:42:04.991` + `for=30s` → `firing ≈ 03:42:34.99`。
 * 报告写的是 `03:42:34`（截断到秒），语料里根本没有这个串——
 * 但它是**算出来的**，不是编的。
 *
 * @param {number} targetSec 目标时刻（当天零点起的秒数）
 * @param {number[]} componentSecs 同一行里出现过的时刻
 * @param {Set<number>} durations 语料里出现过的时长候选（秒）
 * @param {number[]} offsets 同一行里出现过的时区偏移（秒）
 */
export function deriveClock(
  targetSec,
  componentSecs,
  durations,
  offsets = [],
  lineDurations = [],
  lineSecs = [],
) {
  // 先试时区偏移：`16:12:49.992 +08:00` 这种
  for (const c of componentSecs) {
    for (const off of offsets) {
      if (Math.abs(c + off - targetSec) < 1) {
        return {
          op: 'time+tz',
          components: [fmtClock(c), `${off > 0 ? '+' : '-'}${fmtOffset(off)}`],
        };
      }
    }
  }
  // 再试时长：时刻 + 时长
  for (const c of componentSecs) {
    const delta = targetSec - c;
    if (delta <= 0) continue;
    const rounded = Math.round(delta);
    // 容差半秒：截断到秒带来的误差
    if (Math.abs(delta - rounded) > 0.5) continue;
    if (rounded >= 1 && durations.has(rounded)) {
      return { op: 'time+duration', components: [fmtClock(c), `${rounded}s`] };
    }
    // 目标被截断到秒时（03:24:19 ← 03:24:19.99），分量+时长也要截断比
    for (const d of durations) {
      if (d < 1) continue;
      if (Math.floor(c + d) === Math.floor(targetSec)) {
        return { op: 'time+duration', components: [fmtClock(c), `${d}s`] };
      }
    }
  }
  // 再试反向：时刻 − 时长 = 起点
  //
  // 「uptime 43.7 @ 01:49:00」→ 进程起点 01:48:16。
  // 这是「进程什么时候起的」这类问题最常见的问法。
  //
  // **只能用在同一行里出现过的时长**。
  //
  // 放宽到全文任意时长会让几乎每个时刻都被「解释」出来——
  // 那是把审计器变成橡皮图章，比没有审计器更坏。
  // 语料里只要出现过任何一个秒数，任何时刻都能凑成「某个时刻减某段时长」，
  // 于是真编造的时刻（2026-11-11T0802Z 的 05:09:40）反而被「洗白」了。
  for (const c of lineSecs.length ? lineSecs : componentSecs) {
    for (const d of lineDurations ?? []) {
      if (d < 1) continue;
      const start = c - d;
      if (Math.abs(start - targetSec) <= 1) {
        return { op: 'time-duration', components: [fmtClock(c), `${d}s`] };
      }
      if (Math.floor(start) === Math.floor(targetSec)) {
        return { op: 'time-duration', components: [fmtClock(c), `${d}s`] };
      }
    }
  }
  return null;
}

/** 把秒数格式化成 +08:00 这样的偏移。 */
function fmtOffset(sec) {
  const s = Math.abs(sec);
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(
    Math.floor((s % 3600) / 60),
  ).padStart(2, '0')}`;
}

/**
 * 从一行里抽时区偏移（`+08:00`、`-05:00`）。
 */
export function offsetsIn(line) {
  const out = [];
  for (const m of line.matchAll(/([+-])(\d{2}):(\d{2})/g)) {
    const sign = m[1] === '-' ? -1 : 1;
    out.push(sign * (+m[2] * 3600 + +m[3] * 60));
  }
  return out;
}

/** 把「当天零点起的秒数」格式化成 HH:MM:SS。 */
function fmtClock(sec) {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600) % 24;
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

/** 把 HH:MM:SS(.frac) 或 ISO 时刻解析成「当天零点起的秒数」。 */
function parseClockSec(token) {
  let m = token.match(/^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/);
  if (!m) {
    // ISO：取其中的时间部分
    const iso = token.match(/T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z?$/);
    if (!iso) return null;
    m = iso;
  }
  const frac = m[4] ? parseFloat(`0.${m[4]}`) : 0;
  return +m[1] * 3600 + +m[2] * 60 + +m[3] + frac;
}

/**
 * 比值派生：报告里的比例是不是两个数相除算出来的。
 *
 * 「5xx=1.2、总量=1.2202 → 98.4%」——这是可复核的算术，不是编造。
 *
 * 容差比一般数值锚点宽：报告展示的操作数本身是四舍五入过的
 * （1.2202 只有五位有效数字），用它算出的比值天然带千分之几的误差，
 * 所以按**相对误差 0.1%** 判。
 *
 * @param {number} value 报告声称的值
 * @param {Array<{v:number,decimals:number}>} operands 候选操作数
 * @param {number} scale 百分比要乘 100
 */
export function deriveRatio(value, operands, scale = 1, decimals = null) {
  // 容差取**报告给出精度的半个末位单位**，再兼一个相对下限。
  // 只用相对容差会错杀：`22.8325%` 写成 `22.8%` 是截断，差 0.033，
  // 而 22.8 的千分之一只有 0.023——正好落在容差外。
  const relTol = Math.max(
    decimals === null ? 0 : 0.5 * Math.pow(10, -decimals),
    Math.abs(value) * 0.001,
    1e-9,
  );
  for (const x of operands) {
    for (const y of operands) {
      if (!y.v || x.v === y.v) continue;
      const r = (x.v / y.v) * scale;
      if (Math.abs(r - value) <= relTol) {
        return { op: 'ratio', components: [String(x.v), String(y.v)] };
      }
    }
  }
  return null;
}

/**
 * 从语料里抽出所有时间戳。
 *
 * 带日期的和不带日期的要分开记：报告写 `03:41:43`（没日期）时，
 * 语料里的 `2026-11-04 03:41:43.467` 能对上；报告写
 * `2026-11-04T03:41:43.999Z`（带日期）时，日期也得对上。
 */
export function corpusTimestamps(text) {
  const out = [];
  const consumed = [];
  const overlaps = (start, len) =>
    consumed.some(([s, e]) => start < e && s < start + len);

  for (const m of text.matchAll(
    /(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/g,
  )) {
    consumed.push([m.index, m.index + m[0].length]);
    out.push({
      date: m[1],
      hh: m[2],
      mm: m[3],
      ss: m[4],
      frac: m[5] ?? '',
    });
  }
  for (const m of text.matchAll(/\b(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/g)) {
    if (overlaps(m.index, m[0].length)) continue;
    consumed.push([m.index, m.index + m[0].length]);
    out.push({
      date: null,
      hh: m[1],
      mm: m[2],
      ss: m[3],
      frac: m[4] ?? '',
    });
  }
  return out;
}

/**
 * 小数位是否一致。
 *
 * 报告写 `.991` 而观测是 `.991948342`：截断相等 ✓
 * 报告写 `.992` 而观测是 `.991948342`：四舍五入相等 ✓
 * 报告写 `.999` 而观测是 `.467`：两者都不等 ✗
 *
 * 关键是**按报告给出的精度比**，而不是子串包含——
 * 否则 `03:41:43.999` 会被 `03:41:43.467` 当成对上了。
 */
export function fracAgrees(claimFrac, obsFrac) {
  if (!claimFrac) return true;
  const k = claimFrac.length;
  const C = parseInt(claimFrac, 10);
  const padded = obsFrac.padEnd(k, '0');
  const P = parseInt(padded.slice(0, k), 10);
  if (P === C) return true;
  // 四舍五入：看第 k+1 位
  const next = obsFrac.length > k ? Number(obsFrac[k]) : 0;
  if (next >= 5 && P + 1 === C) return true;
  return false;
}

/**
 * epoch → UTC 时刻的换算。
 *
 * Prometheus 的时间戳是 epoch 秒；报告里写的是 UTC 时刻。
 * 反过来也要能：报告写 `07:59:20`，语料里只有 `1794383960`，
 * 那是同一个时刻。
 */
export function epochTimestamps(text) {
  const out = [];
  for (const m of text.matchAll(/\b1[78]\d{8,9}\b/g)) {
    const sec = Number(m[0]);
    if (!Number.isFinite(sec) || sec < 1_000_000_000 || sec > 4_000_000_000) {
      continue;
    }
    const d = new Date(sec * 1000);
    out.push({
      date: d.toISOString().slice(0, 10),
      hh: d.toISOString().slice(11, 13),
      mm: d.toISOString().slice(14, 16),
      ss: d.toISOString().slice(17, 19),
      frac: '',
    });
  }
  return out;
}

/**
 * 时钟锚点与观测时刻的匹配。
 */
export function matchTimestamp(anchor, timestamps) {
  const m = anchor.token.match(
    /^(?:(\d{4}-\d{2}-\d{2})[T ])?(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z?$/,
  );
  if (!m) return null;
  const [, date, hh, mm, ss, frac] = m;
  for (const t of timestamps) {
    if (date && t.date !== date) continue;
    if (t.hh !== hh || t.mm !== mm || t.ss !== ss) continue;
    if (!fracAgrees(frac ?? '', t.frac)) continue;
    return t;
  }
  return null;
}

/**
 * epoch → UTC 时刻的换算。
 *
 * 报告常写「首个采样 `1793677295` = 03:41:35」——语料里只有 epoch，
 * 时刻是换算出来的。换算是可复核的，不算编造。
 */
export function deriveFromEpoch(targetSec, epochs) {
  for (const e of epochs) {
    const d = new Date(e * 1000);
    const sod =
      d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
    if (Math.abs(sod - targetSec) < 1) {
      return { op: 'epoch→utc', components: [String(e)] };
    }
  }
  return null;
}

/**
 * 两个值是否「可比」——只有可比才谈得上冲突。
 *
 * 路径/列表不做冲突判定：`LOAD_PATHS=/api/orders/1` 和
 * `LOAD_PATHS=/api/orders/1..5` 是简写关系，不是「观测说 1、报告说 5」。
 */
function valuesComparable(a, b) {
  if (!a || !b || a === b) return false;
  const numeric = (v) => /^\d+(\.\d+)?$/.test(v);
  if (numeric(a) && numeric(b)) return true;
  const short = (v) => /^[A-Za-z0-9_.-]{1,24}$/.test(v);
  if (short(a) && short(b)) return !a.startsWith(b) && !b.startsWith(a);
  return false;
}

/**
 * 核验一个字面量锚点。
 *
 * @param {object} anchor 锚点
 * @param {object} ctx {observed, invoked, prompted, numbers, durations,
 *                      componentClocks, epochs, corpusKv, offsets}
 */
export function checkAnchor(anchor, ctx) {
  // 建议里的目标值：既不能当成观测到，也不能拿来和现值对账。
  if (anchor.proposed) {
    return { ...anchor, support: 'proposed', matched: null };
  }
  const {
    observed,
    invoked,
    prompted,
    numbers,
    floats,
    durations,
    componentClocks,
    lineDurations,
    epochs,
    corpusKv,
    offsets,
  } = ctx;
  const variants = variantsOf(anchor.token);
  // 同行分量优先，跨行回退到全文：锚点表里声明一次的值会在结论里复述。
  const clocks = [
    ...new Set([...(componentClocks ?? []), ...(ctx.docClocks ?? [])]),
  ];
  // 行内的数字（比值派生的候选操作数）
  const lineNumbers = (ctx.lineNumbers ?? []).filter((n) => Number.isFinite(n));
  // 文档级的数字（带精度），用于跨行的比值派生
  const docNumbers = ctx.docNumbers ?? [];
  const NUMERIC =
    anchor.kind === 'num' || anchor.kind === 'decimal' || anchor.kind === 'pct';

  // 数值锚点先走数值比对：字符串包含会把 `2.91` 匹到 `12.915` 里去。
  if (NUMERIC) {
    const bare = anchor.token.replace(/\s?%$/, '');
    // 科学计数法先展开：`7.93E8` 是 793000000，不是 7.93。
    const sci = sciNotation(bare);
    const v = sci ? sci.value : parseFloat(bare);
    const decimals = sci ? sci.decimals : (bare.split('.')[1] ?? '').length;
    if (Number.isFinite(v) && floats) {
      // 百分比在 Prometheus 里可能存成比例（43.38% ↔ 0.4338）
      const scales =
        anchor.kind === 'pct'
          ? [1, 0.01]
          : anchor.kind === 'decimal'
            ? UNIT_SCALES
            : [1];
      const hit = numericMatch(v, decimals, floats, scales);
      if (hit !== undefined) {
        return { ...anchor, support: 'observed', matched: String(hit) };
      }
    }
    // 行内比值派生：「1.2/1.2202 → 98.4%」
    if (lineNumbers?.length >= 2) {
      const operands = lineNumbers
        .filter((n) => Math.abs(n - v) > 1e-12)
        .map((n) => ({ v: n, decimals: 0 }));
      const scale = anchor.kind === 'pct' ? 100 : 1;
      const derived = deriveRatio(v, operands, scale, decimals);
      if (derived) {
        return {
          ...anchor,
          support: 'derived',
          matched: null,
          derivation: derived,
        };
      }
    }
    // 文档级比值派生：结论里复述时，操作数可能在别的行。
    // 但两个操作数**必须都观测到过**——否则就是凭空凑出来的比值。
    if (docNumbers?.length >= 2) {
      const grounded = docNumbers.filter(
        (n) =>
          Math.abs(n.v - v) > 1e-12 &&
          numericMatch(n.v, n.decimals, floats) !== undefined,
      );
      const scale = anchor.kind === 'pct' ? 100 : 1;
      const derived = deriveRatio(v, grounded, scale, decimals);
      if (derived) {
        return {
          ...anchor,
          support: 'derived',
          matched: null,
          derivation: derived,
        };
      }
    }
    // 时间差派生：「Δ = 5.4 秒」是两个时刻相减
    if (clocks.length >= 2) {
      const tol = Math.max(0.5 * Math.pow(10, -decimals), 0.01);
      for (let i = 0; i < clocks.length; i++) {
        for (let j = i + 1; j < clocks.length; j++) {
          const d = Math.abs(clocks[i] - clocks[j]);
          if (Math.abs(d - v) <= tol) {
            return {
              ...anchor,
              support: 'derived',
              matched: null,
              derivation: {
                op: 'time−time',
                components: [fmtClock(clocks[i]), fmtClock(clocks[j])],
              },
            };
          }
        }
      }
    }
  }

  // 时钟锚点：按**报告给出的精度**逐位比对，而不是子串包含。
  // 子串包含会把 `03:41:43.999` 匹到 `03:41:43.467` 上。
  if (anchor.kind === 'clock' || anchor.kind === 'iso') {
    const hit = matchTimestamp(anchor, ctx.timestamps ?? []);
    if (hit) {
      return {
        ...anchor,
        support: 'observed',
        matched: [hit.date, hit.hh, hit.mm, hit.ss, hit.frac]
          .filter(Boolean)
          .join(' '),
      };
    }
    const hitPrompted = matchTimestamp(anchor, ctx.promptTimestamps ?? []);
    if (hitPrompted) {
      return { ...anchor, support: 'prompted', matched: anchor.token };
    }
    // 调用参数里的时间窗（`--since 2026-10-30T00:00:00Z`）也是本轮事实，
    // 但它只是**查询参数**，不是观测结果——单独标记。
    const hitInvoked = matchTimestamp(anchor, ctx.invokedTimestamps ?? []);
    if (hitInvoked) {
      return { ...anchor, support: 'invoked', matched: anchor.token };
    }
    // 不走子串包含：时间锚点的匹配必须按精度来。
  } else {
    for (const v of variants) {
      if (observed.includes(v))
        return { ...anchor, support: 'observed', matched: v };
    }
    for (const v of variants) {
      if (invoked.includes(v))
        return { ...anchor, support: 'invoked', matched: v };
    }
    for (const v of variants) {
      if (prompted.includes(v))
        return { ...anchor, support: 'prompted', matched: v };
    }
  }

  // KEY=VALUE：语料可能把 key 和 value 分行写（`npe=114` 拆成两行 113/114）。
  // 同现于**同一行**才算数，散落在各处的算松匹配，要标出来供人复核。
  if (anchor.kind === 'kv') {
    const eq = anchor.token.indexOf('=');
    const key = anchor.token.slice(0, eq);
    const value = anchor.token.slice(eq + 1);
    if (key && value) {
      const line = observed
        .split('\n')
        .find((l) => l.includes(key) && l.includes(value));
      if (line) {
        return {
          ...anchor,
          support: 'observed',
          matched: `${key}+${value}`,
          loose_match: true,
        };
      }
      const seen = corpusKv?.get(key);
      if (seen && seen.size) {
        const conflict = [...seen].find((v) => valuesComparable(v, value));
        if (conflict) {
          return {
            ...anchor,
            support: 'conflict',
            matched: conflict,
            conflict: { key, claimed: value, observed: [...seen] },
          };
        }
      }
      if (observed.includes(key)) {
        // key 确实观测到了，但值没原样出现（简写/区间/列表压缩）
        return {
          ...anchor,
          support: 'observed',
          matched: key,
          loose_match: true,
          value_unverified: true,
        };
      }
    }
  }

  if (anchor.kind === 'num') {
    const bare = anchor.token.replace(/\s?%$/, '');
    const derived = deriveNumber(bare, numbers);
    if (derived) {
      return {
        ...anchor,
        support: 'derived',
        matched: null,
        derivation: derived,
      };
    }
  }

  if (anchor.kind === 'clock' || anchor.kind === 'iso') {
    const target = parseClockSec(anchor.token);
    if (target !== null) {
      if (clocks.length && durations) {
        const derived = deriveClock(
          target,
          clocks,
          durations,
          offsets,
          lineDurations,
          componentClocks ?? [],
        );
        if (derived) {
          return {
            ...anchor,
            support: 'derived',
            matched: null,
            derivation: derived,
          };
        }
      }
      if (epochs?.size) {
        const derived = deriveFromEpoch(target, epochs);
        if (derived) {
          return {
            ...anchor,
            support: 'derived',
            matched: null,
            derivation: derived,
          };
        }
      }
    }
  }

  return { ...anchor, support: 'unsupported', matched: null };
}

// ── 通道归因（第三层的可判定子集）────────────────────────────────────

/**
 * 报告里「来源：xxx」声明的观测通道。
 */
export function extractDeclaredSources(reportText) {
  const out = [];
  for (const m of reportText.matchAll(/来源[：:]\s*([^\n]+)/g)) {
    out.push(m[1].trim());
  }
  return out;
}

/**
 * 把通道声明拆成可核对的词元。
 *
 * 丢掉纯时间/数量标注（`时间：03:42–03:44`）——那不是通道名。
 */
function sourceTokens(source) {
  const head = source.split(/时间[：:]/)[0];
  return head
    .split(/[\/,、+（）()\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !/^\d+$/.test(t));
}

/**
 * 通道归因：声明要用哪个通道查的，这个通道本轮到底跑没跑？
 */
export function checkChannels(reportText, calls) {
  const executed = [];
  for (const c of calls.values()) {
    if (c.name === 'bash') executed.push(String(c.args.command ?? ''));
    else if (c.name === 'read') executed.push(String(c.args.path ?? ''));
    else executed.push(c.name);
  }
  const haystack = executed.join('\n');

  const declared = [];
  for (const source of extractDeclaredSources(reportText)) {
    const tokens = sourceTokens(source);
    const hit = tokens.filter((t) => haystack.includes(t));
    const miss = tokens.filter((t) => !haystack.includes(t));
    declared.push({
      source,
      hit,
      miss,
      grounded: hit.length > 0,
    });
  }
  const total = declared.length;
  const grounded = declared.filter((d) => d.grounded).length;
  return {
    declared,
    total,
    grounded,
    verdict:
      total === 0
        ? 'none_declared'
        : grounded === total
          ? 'ok'
          : grounded > 0
            ? 'partial'
            : 'ungrounded',
  };
}

// ── 主审计 ──────────────────────────────────────────────────────────

/**
 * 跑一次证据链审计。
 *
 * @param {string} reportText  最终诊断报告全文
 * @param {string} transcriptText  本轮 session transcript 全文
 */
export function auditEvidence(reportText, transcriptText, meta = {}) {
  const { calls, results, prompts, invocations } =
    parseTranscript(transcriptText);

  const observed = [...results.values()].map((r) => r.text).join('\n');
  const invoked = invocations.join('\n');
  const prompted = prompts.join('\n');
  const timestamps = corpusTimestamps(observed);
  // Prometheus 的时间戳是 epoch 秒，报告里写的是 UTC 时刻：
  // 把 epoch 也换算成时刻，才能把「报告写时刻、语料存 epoch」这一层对上。
  timestamps.push(...epochTimestamps(observed));
  const promptTimestamps = corpusTimestamps(prompted);
  const invokedTimestamps = corpusTimestamps(invoked);
  const numbers = corpusNumbers(observed);
  const floats = corpusFloats(observed);
  // 时长候选：语料里出现过的 1..3600 的整数（`duration:30`、`for=30s` 都在内）
  const durations = new Set([...numbers].filter((v) => v >= 1 && v <= 3600));
  // epoch 候选：9~11 位的整数秒级时间戳（13 位的是毫秒，不算）
  const epochs = new Set(
    [...observed.matchAll(/\b\d{9,11}\b/g)].map((m) => parseInt(m[0], 10)),
  );
  // 语料里出现过的 KEY=VALUE，供冲突判定用
  const corpusKv = new Map();
  for (const m of observed.matchAll(/\b([A-Z][A-Z0-9_]{2,})=([\w.:\-/]+)/g)) {
    if (!corpusKv.has(m[1])) corpusKv.set(m[1], new Set());
    corpusKv.get(m[1]).add(m[2]);
  }

  const rawClaims = extractClaims(reportText);

  // 文档级时钟与数字：锚点表里声明一次的值，会在结论里复述。
  // 跨行引用是合法的，所以派生找不到同行分量时要退回全文。
  const docClocks = [];
  const docNumbers = [];
  for (const c of rawClaims) {
    for (const a of c.anchors) {
      if (a.kind !== 'clock' && a.kind !== 'iso') continue;
      const sec = parseClockSec(a.token);
      if (sec !== null) docClocks.push(sec);
    }
    for (const m of c.line.matchAll(/(\d+(?:\.\d+)?)/g)) {
      const v = parseFloat(m[1]);
      if (!Number.isFinite(v)) continue;
      const decimals = (m[1].split('.')[1] ?? '').length;
      docNumbers.push({ v, decimals });
    }
  }

  const claims = rawClaims.map((c) => {
    // 同一行里出现过的时刻，是时钟派生的候选分量
    const componentClocks = [];
    for (const a of c.anchors) {
      if (a.kind !== 'clock' && a.kind !== 'iso') continue;
      const sec = parseClockSec(a.token);
      if (sec !== null) componentClocks.push(sec);
    }
    const offsets = offsetsIn(c.line);
    // 行内的时长候选（秒）。
    //
    // 只用于「时刻 − 时长 = 起点」这种反向派生，且**只用行内的**：
    // 放宽到全文会让几乎每个时刻都能被某个秒数解释出来。
    const lineDurations = [];
    for (const m of c.line.matchAll(/\d+(?:\.\d+)?/g)) {
      const v = parseFloat(m[0]);
      if (Number.isFinite(v) && v >= 1 && v <= 3600) lineDurations.push(v);
    }
    // 行内的数字（比值派生的候选操作数）
    const lineNumbers = [];
    for (const m of c.line.matchAll(/\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
      const sci = sciNotation(m[0]);
      const v = sci ? sci.value : parseFloat(m[0]);
      if (Number.isFinite(v)) lineNumbers.push(v);
    }
    return {
      ...c,
      anchors: c.anchors.map((a) =>
        checkAnchor(a, {
          observed,
          invoked,
          prompted,
          numbers,
          floats,
          durations,
          componentClocks,
          lineDurations,
          docClocks,
          docNumbers,
          lineNumbers,
          epochs,
          corpusKv,
          offsets,
          timestamps,
          promptTimestamps,
          invokedTimestamps,
        }),
      ),
    };
  });

  const anchors = claims.flatMap((c) => c.anchors);
  const count = (kind) => anchors.filter((a) => a.support === kind).length;

  const summary = {
    claims: claims.length,
    anchors: anchors.length,
    observed: count('observed'),
    invoked: count('invoked'),
    prompted: count('prompted'),
    derived: count('derived'),
    conflict: count('conflict'),
    unsupported: count('unsupported'),
    // 建议里的目标值：不算观测，也不算无依据——它根本不是一条观测陈述。
    proposed: count('proposed'),
    loose: anchors.filter((a) => a.loose_match).length,
  };
  // 分母里去掉「建议目标值」：它们不是待核验的观测陈述。
  summary.checkable = summary.anchors - summary.proposed;
  summary.support_rate = summary.checkable
    ? Number(
        ((summary.observed + summary.derived) / summary.checkable).toFixed(4),
      )
    : null;

  const channels = checkChannels(reportText, calls);

  let verdict;
  if (!summary.checkable) verdict = 'no_claims';
  else if (summary.conflict > 0) verdict = 'conflicting';
  else if (summary.unsupported === 0) verdict = 'traceable';
  else if (summary.support_rate >= 0.8) verdict = 'partially_traceable';
  else verdict = 'unsupported';

  return {
    audit_version: AUDIT_VERSION,
    report: meta.reportPath ?? null,
    transcript: meta.transcriptPath ?? null,
    tool_calls: calls.size,
    tool_results: results.size,
    observed_chars: observed.length,
    summary,
    verdict,
    channels,
    claims: claims.map((c) => ({
      id: c.id,
      section: c.section,
      line: c.line,
      anchors: c.anchors.map((a) => ({
        token: a.token,
        kind: a.kind,
        support: a.support,
        matched: a.matched ?? null,
        derivation: a.derivation ?? null,
        loose_match: a.loose_match ?? false,
        value_unverified: a.value_unverified ?? false,
        conflict: a.conflict ?? null,
      })),
    })),
  };
}

// ── CLI ─────────────────────────────────────────────────────────────

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const [reportPath, transcriptPath, ...rest] = process.argv.slice(2);
  if (!reportPath || !transcriptPath) {
    console.error(
      'usage: evidence-audit.mjs <report.md> <transcript.jsonl> [--json]',
    );
    process.exit(2);
  }
  const asJson = rest.includes('--json');
  const out = auditEvidence(
    readFileSync(reportPath, 'utf8'),
    readFileSync(transcriptPath, 'utf8'),
    { reportPath, transcriptPath },
  );

  if (asJson) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    const s = out.summary;
    console.log(`\n=== 证据链审计（V2 · ${out.audit_version}）===`);
    console.log(
      `工具调用 ${out.tool_calls} 次｜观测语料 ${out.observed_chars} 字符`,
    );
    console.log(
      `断言 ${s.claims} 条｜锚点 ${s.anchors} 个：观测命中 ${s.observed}｜派生 ${s.derived}｜仅凭 prompt ${s.prompted}｜无依据 ${s.unsupported}`,
    );
    console.log(
      `支持率 ${s.support_rate === null ? 'n/a' : (s.support_rate * 100).toFixed(1) + '%'}`,
    );
    console.log(
      `通道归因：${out.channels.verdict}（${out.channels.grounded}/${out.channels.total} 声明的通道本轮真跑过）`,
    );
    console.log(`\n判决：${out.verdict}`);

    const bad = out.claims.filter((c) =>
      c.anchors.some((a) => a.support === 'unsupported'),
    );
    if (bad.length) {
      console.log('\n--- 无依据的锚点 ---');
      for (const c of bad) {
        for (const a of c.anchors.filter((x) => x.support === 'unsupported')) {
          console.log(
            `  [${c.id}/${c.section}] ${a.token}  ← ${c.line.slice(0, 90)}`,
          );
        }
      }
    }
    const soft = out.claims.filter((c) =>
      c.anchors.some((a) => a.support === 'prompted'),
    );
    if (soft.length) {
      console.log('\n--- 仅凭 prompt 撑着（本轮未实测）---');
      for (const c of soft) {
        for (const a of c.anchors.filter((x) => x.support === 'prompted')) {
          console.log(`  [${c.id}/${c.section}] ${a.token}`);
        }
      }
    }
    console.log('');
  }
}
