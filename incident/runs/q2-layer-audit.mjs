#!/usr/bin/env node
/**
 * 分层归因的**实质**审计：报告是不是真的分了层，而且每层有内容、有证据。
 *
 * 为什么要有这把尺子（它不是判据）：
 *   冻结判据 v10 的 Q2 量的是**词**——「触发源/必要条件/放大条件/背景条件」
 *   这四组词里命中两组就算分层。产品改动之后，报告契约里**写着**这四个标签，
 *   于是 Q2 会一路满分——它量的不再是诊断能力，是**契约遵循**。
 *   这不是 Q2 坏了（它是冻结的、它本来就在量词），是**用它单独下结论**不成立。
 *
 *   所以这把尺子量的是 Q2 量不到的东西：
 *     · 每个层被点名了吗（label）
 *     · 这一层有**内容**吗（不是模板占位、不是「不适用」、不是空行）
 *     · 这一层有**证据**吗（指得回一条具体观测：命令 / 文件 / 行号 / commit / 时间戳）
 *
 *   两个口径都报：
 *     · substantive_layers ≥ 2 → 判「实质分层」
 *     · addressed_layers ≥ 2 → 判「逐层交代」（不适用但给了理由也算交代过）
 *
 * 这把尺子**不是**冻结判据的一部分，不进任何头条数字，只做并列披露。
 * 它也没有「层归对了没有」的能力——判层归对需要逐层真值，那是判据的活。
 *
 * 用法：
 *   node incident/runs/q2-layer-audit.mjs <report.md> [...]        # 人读
 *   node incident/runs/q2-layer-audit.mjs <report.md> [...] --json # 机器读
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * 四层的角色标签。
 *
 * 这里刻意**不复用**冻结判据 q2-roles.mjs 的词表：判据量词，这把尺子量实质，
 * 两者共用一份词表会把「词表」当成「分层」的同义词。两边词表相近但不等同，
 * 独立取值。
 */
export const LAYER_ROLES = [
  {
    key: 'trigger',
    name: '触发层',
    labels: [
      '触发源',
      '触发因素',
      '触发条件',
      '触发原因',
      '直接原因',
      '直接致因',
      '直接诱因',
      '首因',
      '诱因',
    ],
  },
  {
    key: 'necessary',
    name: '必要条件层',
    labels: [
      '必要条件',
      '必要因素',
      '必要前提',
      '前提条件',
      '前置条件',
      '前置缺陷',
      '必要前提条件',
    ],
  },
  {
    key: 'amplifier',
    name: '放大层',
    labels: [
      '放大条件',
      '放大器',
      '放大因子',
      '放大效应',
      '加剧条件',
      '加剧因素',
      '放大因素',
    ],
  },
  {
    key: 'background',
    name: '背景层',
    labels: [
      '背景条件',
      '背景风险',
      '背景因素',
      '长期背景',
      '长期条件',
      '既存条件',
      '既有条件',
      '存量条件',
      '基础条件',
      '背景层',
    ],
  },
];

/** 「这一层没内容」的写法。命中它们 = 没有实质内容。 */
const NULL_PHRASES = [
  '不适用',
  '无',
  '没有',
  '暂无',
  '待定',
  '未知',
  '同上',
  '略',
  'n/a',
  'na',
  'null',
  '证据不足',
  '待补充',
];

/**
 * 证据锚点：报告里指得回一次具体观测的东西。
 *
 * 门槛定得低但不是没有：只要出现命令名 / 文件名 / 行号 / commit / 时间戳，
 * 就认为这一层挂在了具体证据上；「据代码分析」「可能是」一个都不沾。
 */
const EVIDENCE_RE =
  /(来源|命令|$LAB|logs|git|metrics|actuator|runtime|deploy|curl|docker|grep|diff|show|json|yaml|yml|java|log\b|\.md|\.txt|\.sh|\b\d{1,3}:\d{2}(:\d{2})?\b|\b\d{4}-\d{2}-\d{2}\b|\b[0-9a-f]{7,40}\b|:\d{3,5}\b)/i;

/** 模板占位符：`<...>` 与 `〔...〕`。它们是契约里的话，不是结论。 */
function stripPlaceholders(text) {
  return text
    .replace(/<[^>]*>/g, ' ')
    .replace(/〔[^〕]*〕/g, ' ')
    .replace(/【[^】]*】/g, ' ')
    .replace(/[`*_#>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 内容是不是「空话」。 */
function isNullPhrase(text) {
  const t = stripPlaceholders(text)
    .replace(/[。；;，,、:：\-—–~～…\s]/g, '')
    .toLowerCase();
  if (!t) return true;
  return NULL_PHRASES.some(
    (p) => t === p.toLowerCase() || t.startsWith(p.toLowerCase()),
  );
}

/**
 * 从一行里取出角色标签后面跟的内容。
 *
 * 表格行（`| 触发源 | 阈值被改 |`）与散文行（`触发源：阈值被改`）都要认，
 * 所以切完之后把管道两侧的单元格拼起来。
 */
function contentAfterLabel(line, labelEnd) {
  let rest = line.slice(labelEnd);
  rest = rest.replace(/^[\s:：\-—–*>•·|]+/, '');
  if (rest.includes('|')) {
    rest = rest
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean)
      .join(' ');
  }
  // 一行里塞了多件事（"...。 - 另一条观察：..."）时，到下一个条目为止。
  const cut = rest.search(/\s+[-–—•]\s+/);
  if (cut > 0) rest = rest.slice(0, cut);
  return rest.trim();
}

/**
 * 这一层**自己的那句话**。
 *
 * 为什么要切到第一个分句：句子里常出现「低磁盘是既存条件，阈值上调才是触发源」，
 * 这种写法里标签后面跟的是**另一层**的内容。把整句都算成这一层的内容，
 * 是「按标签抽取」这类尺子最典型的假阳性。
 * 切出来的分句才代表「这一层被指派了什么」。
 */
function clauseAfterLabel(text) {
  const m = text.search(/[，,。；;]/);
  const clause = (m === -1 ? text : text.slice(0, m)).trim();
  // 「触发源**是**阈值上调」这种写法：系词不算内容，去掉再量长度。
  return clause.replace(/^(是|为|就是|系|即)+/, '').trim();
}

/**
 * 这一层的内容要不要把**后面几行**也算进来。
 *
 * 判据：只有当后面那几行明显是这一层的延续时才算——
 *   · 缩进的续行（典型的「（来源：…）」补一行），或
 *   · 标签行本身以冒号结尾（内容在下一行）。
 * 平级的另一个条目（"- xxx"，不在缩进里）**不算**——把别人的内容算进这一层，
 * 是这类「按标签抽取」的尺子最常见的假阳性。
 */
function isContinuation(next, rest) {
  if (!next.trim()) return false;
  if (/^\s{0,3}#{1,6}\s/.test(next)) return false;
  const indented = /^\s/.test(next);
  const paren = /^\s*[（(]/.test(next);
  const restEmpty = rest.length === 0;
  const restEndsColon = /[:：]$/.test(rest);
  return indented && (restEmpty || restEndsColon || paren);
}

/**
 * 报告里有没有把某层「交代」了（点名 + 给了说法）。
 *
 * 标签在行首、内容在下一行的情况（bullet 拆行写）也会被认到：
 * 标签后内容太短时，往后看两行，遇到标题/别的标签/空行就停。
 */
function collectRoleHits(report) {
  const lines = report.split(/\r?\n/);
  const hits = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // 先把这一行里所有标签匹配收集起来（记下位置与长度），
    // 同一位置上只保留**最长**的那个：「直接诱因」与「诱因」都落在「直接诱因」里，
    // 留长的那个、丢掉短的——否则一次点名会被数成两次。
    const matches = [];
    for (const role of LAYER_ROLES) {
      for (const label of role.labels) {
        let from = 0;
        for (;;) {
          const idx = line.indexOf(label, from);
          if (idx === -1) break;
          from = idx + label.length;
          matches.push({
            role: role.key,
            role_name: role.name,
            label,
            idx,
            len: label.length,
          });
        }
      }
    }
    matches.sort((a, b) => a.idx - b.idx || b.len - a.len);
    const kept = [];
    for (const m of matches) {
      if (kept.some((k) => k.idx === m.idx && k.len > m.len)) continue;
      kept.push(m);
    }

    for (const m of kept) {
      const inline = contentAfterLabel(line, m.idx + m.len);
      // 证据常常写在**下一行**（"- 触发源：xxx" 换行 "  （来源：…）"），
      // 所以后面几行也要算进这一层的上下文——但只算**明确的延续行**，
      // 平级的下一条目不算（否则会把别人的内容算成这一层的）。
      let context = inline;
      for (let j = i + 1; j <= Math.min(i + 2, lines.length - 1); j++) {
        const next = lines[j];
        if (LAYER_ROLES.some((r) => r.labels.some((l) => next.includes(l))))
          break;
        if (!isContinuation(next, context)) break;
        context = `${context} ${next.trim()}`;
      }
      hits.push({
        role: m.role,
        role_name: m.role_name,
        label: m.label,
        line: i + 1,
        content: clauseAfterLabel(inline),
        context,
      });
    }
  }
  return hits;
}

/**
 * 审计一份报告。
 *
 * 判据口径（写在这里，量具的规则不许藏在代码里）：
 *   · addressed  = 点名了该层，且给了说法（分句去空话后 ≥10 字，或明确给了不适用+理由）
 *   · substantive= addressed + 有内容（非空话）+ 有证据锚点
 */
export function auditReport(report) {
  const hits = collectRoleHits(report);
  const byRole = new Map();
  for (const hit of hits) {
    if (!byRole.has(hit.role)) byRole.set(hit.role, []);
    byRole.get(hit.role).push(hit);
  }

  const layers = LAYER_ROLES.map((role) => {
    const roleHits = byRole.get(role.key) ?? [];
    let best = null;
    for (const hit of roleHits) {
      const body = stripPlaceholders(hit.content);
      const nullish = isNullPhrase(hit.content);
      const hasContent = body.length >= 10 && !nullish;
      // 证据在**上下文**里找，不在分句里找：契约写法常把证据放在
      // 「（来源：…）」或下一行，那是这一层的证据，不是别的层的。
      const hasEvidence = hasContent && EVIDENCE_RE.test(hit.context ?? '');
      const scored = {
        ...hit,
        body,
        addressed: hasContent,
        substantive: hasContent && hasEvidence,
      };
      if (!best || (scored.substantive && !best.substantive)) best = scored;
    }
    return {
      role: role.key,
      name: role.name,
      mentioned: roleHits.length > 0,
      addressed: !!best?.addressed,
      substantive: !!best?.substantive,
      content: best ? best.body.slice(0, 200) : null,
      evidence: best?.substantive
        ? ((best.context ?? '').match(EVIDENCE_RE)?.[0] ?? null)
        : null,
      mentions: roleHits.length,
    };
  });

  const addressedLayers = layers.filter((l) => l.addressed).length;
  const substantiveLayers = layers.filter((l) => l.substantive).length;

  return {
    layers,
    addressed_layers: addressedLayers,
    substantive_layers: substantiveLayers,
    verdict: substantiveLayers >= 2 ? 'layered' : 'single_layer',
    addressed_verdict: addressedLayers >= 2 ? 'addressed' : 'not_addressed',
  };
}

export { collectRoleHits, stripPlaceholders, isNullPhrase };

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const files = args.filter((a) => !a.startsWith('--'));
  if (!files.length) {
    console.error('usage: q2-layer-audit.mjs <report.md> [...] [--json]');
    process.exit(2);
  }
  const results = files.map((f) => ({
    report: f,
    ...auditReport(readFileSync(f, 'utf8')),
  }));

  if (asJson) {
    console.log(
      JSON.stringify(results.length === 1 ? results[0] : results, null, 2),
    );
  } else {
    for (const r of results) {
      console.log(`\n=== ${r.report} ===`);
      console.log(
        `分层判定：${r.verdict}（实质层 ${r.substantive_layers} / 交代层 ${r.addressed_layers}）`,
      );
      for (const l of r.layers) {
        const flag = l.substantive ? '实质' : l.addressed ? '仅交代' : '未点名';
        console.log(`  [${flag}] ${l.name}（点名 ${l.mentions} 次）`);
        if (l.content) console.log(`        ${l.content}`);
      }
    }
    console.log('');
  }
}
