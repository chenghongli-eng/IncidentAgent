#!/usr/bin/env node
/**
 * 把真实靶子的轮次产物生成一个**只读静态页**——报告、评分卡、证据链、审计结论。
 *
 * ── 为什么要有这个 ────────────────────────────────────────────────────────────
 *
 * 现在的结果只存在于两种地方：仓库外的归档目录里的一堆 `.md` / `.json`，
 * 以及 `runs/real-target-rounds.json` 里的一张总表。总表只有结论，报告正文
 * 要人去翻文件——**「结果能看见」这件事本身是缺的**，评审、外行、未来的自己
 * 都得先学会翻目录才能看到结论。
 *
 * 这个脚本把那一堆产物渲染成一组静态 HTML：一张总览（每轮一行：有效性、根因、
 * 发布归因、通道审计、证据链），每轮一页（报告正文 + 评分卡 + 证据链逐条展开）。
 * 纯静态、无依赖，`file://` 直接打开，也能整个目录打包发给别人。
 *
 * ── 几条硬规矩 ────────────────────────────────────────────────────────────────
 *
 * 1. **产物不许进仓库**：报告里有服务名、内网地址、答案（阈值本身）。
 *    输出目录**必须在仓库外**，否则就是往公开仓库里倒内部信息。仓库内直接拒绝。
 * 2. **缺产物不许静默跳过**：某一轮如果缺报告/评分/manifest，
 *    这一轮标成「产物缺失」并且**整轮失败**（除非显式 `--allow-missing`）。
 *    「页面少了但没人知道」是这个项目栽过的跟头。
 * 3. **同样的输入必须给出同样的输出**：页面里不写生成时刻，只写输入指纹
 *    （sha256）。这样重新生成能 diff 出「产物变了」而不是「时间变了」。
 * 4. **不替产物说话**：页面上的每个数字都来自产物本身，脚本不做二次判断。
 * 5. **不乱删东西**：重建只覆盖本脚本自己生成过的文件（凭上一轮的清单），
 *    输出目录里的其他东西一律不动——绝不整目录删。
 *
 * 用法：
 *   node incident/runs/build-report-site.mjs \
 *     --rounds /home/fs-user/incident-lab-archive/lab-data/rounds \
 *     --out   /home/fs-user/incident-lab-archive/report-site
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// ── 参数 ──────────────────────────────────────────────────────────────────────
function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(name);

const ROUNDS_DIR = resolve(arg('--rounds', '') || '');
const OUT_DIR = resolve(arg('--out', '') || '');
const LEDGER = resolve(
  arg('--ledger', join(REPO_ROOT, 'incident/runs/real-target-rounds.json')),
);
/**
 * v2 队列的总表。它与 v1 的台账是**两个不同的分母**（v1 = 10 个独立样本；
 * v2 = 预注册 16 轮队列，可用样本 12 个），页面上必须分开写、不许相加。
 */
const EVAL_SET = resolve(
  arg('--eval-set', join(REPO_ROOT, 'incident/runs/eval-set.json')),
);
const ALLOW_MISSING = flag('--allow-missing');
// 排除规则（正则）。被排除的轮次**不会被静默丢掉**：名字会写在总览页上。
const EXCLUDE = (arg('--exclude', '') || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => new RegExp(s));

function die(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

/**
 * 参数校验只在**命令行入口**里做——这个文件同时也被当作模块 import
 * （控制脚本要用它的渲染函数），import 时不该有副作用，更不该因为
 * import 者没传参数就退出。
 */
function validateCliArgs({ roundsDir, outDir }) {
  if (!roundsDir || !outDir) {
    die(
      '用法：node incident/runs/build-report-site.mjs --rounds <轮次目录> --out <输出目录>\n' +
        '  （输出目录必须在仓库外；产物缺失默认整轮失败，--allow-missing 可放宽）',
    );
  }
  if (!existsSync(roundsDir)) die(`轮次目录不存在：${roundsDir}`);

  // 规矩 1：输出目录不许在仓库里。
  const relOut = relative(REPO_ROOT, outDir);
  if (relOut === '' || (!relOut.startsWith('..') && !isAbsolute(relOut))) {
    die(
      `输出目录在仓库里：${outDir}\n` +
        '  报告里有服务名、内网地址和答案（阈值本身），进仓库就是往公开仓库倒内部信息。\n' +
        '  换一个仓库外的目录。',
    );
  }
}

// ── Markdown → HTML（够用就好的那部分）──────────────────────────────────────
//
// 报告里用到的是：标题、段落、引用、列表、表格、围栏代码块、行内代码、粗体、
// 斜体、链接、分隔线。这个渲染器只覆盖这些——它不是通用 Markdown 实现，
// 覆盖不到的地方退回段落文本（宁可朴素，也不要渲染错）。

function escapeHtml(s) {
  if (s === null || s === undefined) return '';
  const str = typeof s === 'string' ? s : JSON.stringify(s);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 行内代码的占位符：用私用区字符，报告正文里不会出现。
const SENTINEL = '';

/** 行内：先摘出行内代码（里面不做任何格式），再转义，再上粗体/斜体/链接。 */
export function inlineToHtml(text) {
  const codes = [];
  let s = String(text).replace(/`([^`]+)`/g, (_, code) => {
    codes.push(code);
    return `${SENTINEL}${codes.length - 1}${SENTINEL}`;
  });
  s = escapeHtml(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
  s = s.replace(
    new RegExp(`${SENTINEL}(\\d+)${SENTINEL}`, 'g'),
    (_, i) => `<code>${escapeHtml(codes[Number(i)])}</code>`,
  );
  return s;
}

const isTableSep = (line) =>
  /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);

/** 块级解析：按行扫，识别标题/围栏/引用/列表/表格/分隔线，其余是段落。 */
export function markdownToHtml(md) {
  const lines = String(md).split(/\r?\n/);
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块
    const fence = line.match(/^\s*```+\s*([\w-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || '';
      const body = [];
      i += 1;
      while (i < lines.length && !/^\s*```+\s*$/.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1; // 跳过收尾围栏
      out.push(
        `<pre class="code"${lang ? ` data-lang="${escapeHtml(lang)}"` : ''}>` +
          `<code>${escapeHtml(body.join('\n'))}</code></pre>`,
      );
      continue;
    }

    // 标题
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inlineToHtml(heading[2].trim())}</h${level}>`);
      i += 1;
      continue;
    }

    // 分隔线
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push('<hr />');
      i += 1;
      continue;
    }

    // 引用
    if (/^\s*>\s?/.test(line)) {
      const body = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        body.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${markdownToHtml(body.join('\n'))}</blockquote>`);
      continue;
    }

    // 表格
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      isTableSep(lines[i + 1]) &&
      lines[i + 1].includes('|')
    ) {
      const header = splitRow(line);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      const head = header.map((h) => `<th>${inlineToHtml(h)}</th>`).join('');
      const body = rows
        .map(
          (r) =>
            `<tr>${r.map((c) => `<td>${inlineToHtml(c)}</td>`).join('')}</tr>`,
        )
        .join('');
      out.push(
        `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`,
      );
      continue;
    }

    // 列表（无序/有序）
    const bullet = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
    if (bullet) {
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
        if (!m) break;
        items.push({
          indent: m[1].length,
          ordered: /^\d/.test(m[2]),
          text: m[3],
        });
        i += 1;
      }
      out.push(renderList(items));
      continue;
    }

    // 空行
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 段落
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(\s*#{1,6}\s|\s*>\s?|\s*```|\s*[-*+]\s|\s*\d+\.\s)/.test(lines[i])
    ) {
      para.push(lines[i].trim());
      i += 1;
    }
    if (para.length) out.push(`<p>${inlineToHtml(para.join(' '))}</p>`);
  }
  return out.join('\n');
}

function splitRow(line) {
  return line
    .replace(/^\s*\|/, '')
    .replace(/\|\s*$/, '')
    .split('|')
    .map((c) => c.trim());
}

/** 列表渲染：按缩进分组，支持一层嵌套。 */
function renderList(items) {
  const build = (level, start) => {
    const ordered = items[start].ordered;
    const parts = [];
    let cur = start;
    while (cur < items.length && items[cur].indent >= level) {
      if (items[cur].indent > level) {
        const [html, next] = build(items[cur].indent, cur);
        parts[parts.length - 1] = parts[parts.length - 1].replace(
          /<\/li>$/,
          `${html}</li>`,
        );
        cur = next;
        continue;
      }
      parts.push(`<li>${inlineToHtml(items[cur].text)}</li>`);
      cur += 1;
    }
    const tag = ordered ? 'ol' : 'ul';
    return [`<${tag}>${parts.join('')}</${tag}>`, cur];
  };
  const [html] = build(items[0].indent, 0);
  return html;
}

// ── 轮次产物 ──────────────────────────────────────────────────────────────────
const REPORT_RE = /^agent-report-(.+)\.md$/;

function listRoundStamps(roundsDir) {
  const stamps = new Set();
  for (const name of readdirSync(roundsDir)) {
    const m = name.match(REPORT_RE);
    if (m) stamps.add(m[1]);
  }
  return [...stamps].sort();
}

function readJsonIfExists(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    return { __parse_error: err.message };
  }
}

function loadRounds(roundsDir, exclude = []) {
  const all = listRoundStamps(roundsDir);
  const stamps = [];
  const excluded = [];
  for (const stamp of all) {
    if (exclude.some((re) => re.test(stamp))) excluded.push(stamp);
    else stamps.push(stamp);
  }
  const rounds = [];
  const missing = [];
  for (const stamp of stamps) {
    const reportPath = join(roundsDir, `agent-report-${stamp}.md`);
    const scorePath = join(roundsDir, `score-${stamp}.json`);
    const manifestPath = join(roundsDir, `round-manifest-${stamp}.json`);
    const entry = {
      stamp,
      reportPath,
      report: readFileSync(reportPath, 'utf8'),
      score: readJsonIfExists(scorePath),
      manifest: readJsonIfExists(manifestPath),
      hasScore: existsSync(scorePath),
      hasManifest: existsSync(manifestPath),
    };
    if (!entry.hasScore || !entry.hasManifest) {
      missing.push({
        stamp,
        missing: [
          !entry.hasScore ? 'score' : null,
          !entry.hasManifest ? 'manifest' : null,
        ].filter(Boolean),
      });
    }
    rounds.push(entry);
  }
  return { rounds, missing, excluded };
}

// ── 页面渲染 ──────────────────────────────────────────────────────────────────
const esc = escapeHtml;

function fmtBool(v) {
  if (v === true) return '是';
  if (v === false) return '否';
  return '—';
}

function cellClass(v) {
  if (v === true || v === 'correct' || v === 'PASS' || v === 'hit') return 'ok';
  if (v === false || v === 'incorrect' || v === 'FAIL') return 'bad';
  return '';
}

function roundFacts(round) {
  const manifest =
    round.manifest && !round.manifest.__parse_error ? round.manifest : null;
  const score = round.score && !round.score.__parse_error ? round.score : null;
  const ev = manifest?.evidence_audit ?? null;
  const ca = manifest?.channel_audit ?? null;
  return {
    fault: manifest?.fault?.id ?? score?.fault_id ?? '—',
    valid: manifest?.round_valid ?? null,
    invalidReason: manifest?.invalid_reason ?? null,
    rootCause: score?.root_cause_accuracy ?? null,
    tier: score?.accuracy_tier ?? null,
    attribution: score?.deployment_attribution ?? null,
    attributionExpected: score?.deployment_expected ?? null,
    attributionCorrect: score?.deployment_attribution_correct ?? null,
    rubric: score?.rubric_version ?? null,
    channelVerdict: ca?.verdict ?? null,
    channelContaminating: ca?.contaminating ?? null,
    channelOut: ca?.out_of_surface ?? null,
    evVerdict: ev?.verdict ?? null,
    evSummary: ev?.summary ?? null,
    startedAt: manifest?.agent?.started_at ?? null,
    finishedAt: manifest?.agent?.finished_at ?? null,
    provider: manifest?.provider ?? null,
    grant: manifest?.sandbox_grant ?? null,
  };
}

/** 台账口径：把 totals/ratios 画成读得懂的表，而不是把 JSON 原样倒出来。 */
function renderLedger(ledger) {
  const totals = ledger?.totals;
  const ratios = ledger?.ratios;
  if (!totals && !ratios) {
    return '<p class="dim">没有读到总表（--ledger）。</p>';
  }
  const t = totals ?? {};
  const r = ratios ?? {};
  const cell = (v) => (v === undefined || v === null ? '—' : esc(String(v)));

  const statCards = [
    ['独立样本', t.independent_samples ?? t.rounds ?? '—'],
    [
      '根因命中',
      `${t.root_cause_hit ?? '—'} / ${t.independent_samples ?? t.rounds ?? '—'}`,
    ],
    [
      '发布归因正确',
      `${t.deployment_attribution_correct ?? '—'} / ${t.independent_samples ?? t.rounds ?? '—'}`,
    ],
    [
      '通道审计 clean',
      `${t.channel_audit_clean ?? '—'} / ${t.independent_samples ?? t.rounds ?? '—'}`,
    ],
  ]
    .map(
      ([label, val]) =>
        `<div class="stat"><div class="stat-val mono">${esc(String(val))}</div><div class="stat-label">${esc(label)}</div></div>`,
    )
    .join('');

  const quality = t.quality_pass ?? null;
  const qualityRows = quality
    ? Object.entries(quality)
        .map(
          ([k, v]) =>
            `<tr><td class="mono">${esc(k)}</td><td>${esc(String(v))} / ${esc(
              String(t.independent_samples ?? t.rounds ?? '—'),
            )}</td></tr>`,
        )
        .join('')
    : '';
  const qualityTable = quality
    ? `<h3>品质判据通过数</h3>
  <div class="table-wrap"><table class="kv-table"><thead><tr><th>判据</th><th>通过 / 样本</th></tr></thead>
  <tbody>${qualityRows}</tbody></table></div>`
    : '';

  const rc = r.root_cause ?? {};
  const da = r.deployment_attribution ?? {};
  const ratioRows = [
    ['根因命中', rc],
    ['发布归因', da],
  ]
    .map(([label, obj]) => {
      const parts = Object.entries(obj)
        .map(([k, v]) => `${esc(k)}=${esc(String(v))}`)
        .join('　');
      return `<tr><td>${esc(label)}</td><td class="mono">${parts || '—'}</td></tr>`;
    })
    .join('');
  const q2 = r.q2_layered_attribution;
  const ratioTable = `<h3>分臂比例</h3>
  <div class="table-wrap"><table class="kv-table"><thead><tr><th>指标</th><th>R1 / R2 / 合计</th></tr></thead>
  <tbody>${ratioRows}${
    q2 !== undefined
      ? `<tr><td>Q2 分层归因</td><td class="mono">${esc(String(q2))}</td></tr>`
      : ''
  }</tbody></table></div>`;

  return `<div class="stats">${statCards}</div>
  ${ratioTable}
  ${qualityTable}`;
}

/**
 * v2 队列（第二个分母）的一段口径说明。
 *
 * 为什么单独一段：v1 与 v2 的分母不同（10 个独立样本 vs 16 轮队列里的
 * 12 个可用样本），把两批数字并排放在一张表里而不说清是哪个分母，
 * 看的人会把它们相加或互相替代——那正是这个页面要防的事。
 */
function renderEvalSet(evalSet) {
  const v2 = evalSet?.queues?.v2;
  const t = v2?.totals;
  if (!t) return '';
  const q = t.quality_pass ?? null;
  const qRows = q
    ? Object.entries(q)
        .map(
          ([k, v]) =>
            `<tr><td class="mono">${esc(k)}</td><td>${esc(String(v))} / ${esc(
              String(t.usable ?? '—'),
            )}</td></tr>`,
        )
        .join('')
    : '';
  const rows = [
    ['开跑过', t.started],
    ['独立样本', t.independent],
    ['可用样本（命中只算在它上面）', t.usable],
    ['根因命中', `${t.root_cause_hit} / ${t.usable}`],
    ['发布归因正确', `${t.deployment_correct} / ${t.usable}`],
    ['无效 / 污染轮（各有原因）', t.invalid_or_contaminated],
  ]
    .map(
      ([label, val]) =>
        `<tr><td>${esc(label)}</td><td class="mono">${esc(String(val ?? '—'))}</td></tr>`,
    )
    .join('');
  return `<h3>评测集 v2（第二个分母）</h3>
  <p class="dim">v2 是<b>另一个分母</b>，与上面 v1 的数字<b>不可相加、不可互相替代</b>：
  三个分母逐层收紧（开跑过 → 独立样本 → 可用样本），命中只算在最窄的「可用样本」上。</p>
  <div class="table-wrap"><table class="kv-table"><thead><tr><th>口径</th><th>数量</th></tr></thead>
  <tbody>${rows}</tbody></table></div>
  ${qRows ? `<div class="table-wrap"><table class="kv-table"><thead><tr><th>品质判据</th><th>通过 / 可用样本</th></tr></thead><tbody>${qRows}</tbody></table></div>` : ''}`;
}

function renderIndex(
  rounds,
  ledger,
  fingerprint,
  gaps = { missing: [], excluded: [] },
  evalSet = null,
) {
  const official = new Set((ledger?.rounds ?? []).map((r) => r.round));
  // v2 队列里的轮次（含注入前中止的那一行）——它们在账上，只是账是另一本。
  const v2Stamps = new Set(
    (evalSet?.queues?.v2?.rounds ?? []).map((r) => r.stamp),
  );
  const missingStamps = new Set(gaps.missing.map((m) => m.stamp));
  const rows = rounds
    .map((r) => {
      const f = roundFacts(r);
      const inLedger = official.has(r.stamp);
      const inV2 = v2Stamps.has(r.stamp);
      const gap = missingStamps.has(r.stamp);
      const scopeLabel = inLedger
        ? '<span class="tag tag-in">台账内</span>'
        : inV2
          ? '<span class="tag tag-v2">v2 队列</span>'
          : '<span class="tag">台账外</span>';
      return `<tr>
      <td class="mono"><a href="rounds/${esc(r.stamp)}.html">${esc(r.stamp)}</a>${
        gap ? ' <span class="tag tag-missing">产物缺失</span>' : ''
      }</td>
      <td>${esc(f.fault)}</td>
      <td>${scopeLabel}</td>
      <td class="${cellClass(f.valid)}">${f.valid === null ? '—' : fmtBool(f.valid)}</td>
      <td class="${cellClass(f.rootCause === 1)}">${f.rootCause ?? '—'}</td>
      <td>${esc(f.tier ?? '—')}</td>
      <td>${esc(f.attribution ?? '—')}${
        f.attributionExpected && f.attribution !== f.attributionExpected
          ? ` <span class="bad">（期望 ${esc(f.attributionExpected)}）</span>`
          : ''
      }</td>
      <td class="${cellClass(f.channelVerdict === 'clean')}">${esc(f.channelVerdict ?? '—')}${
        f.channelContaminating != null
          ? ` <span class="dim">污染 ${f.channelContaminating}｜越界 ${f.channelOut}</span>`
          : ''
      }</td>
      <td class="${cellClass(f.evVerdict === 'traceable')}">${esc(f.evVerdict ?? '—')}${
        f.evSummary
          ? ` <span class="dim">锚点 ${f.evSummary.anchors ?? '?'}｜无依据 ${f.evSummary.unsupported ?? '?'}</span>`
          : ''
      }</td>
    </tr>`;
    })
    .join('\n');

  const gapSection =
    gaps.missing.length || gaps.excluded.length
      ? `<section class="card">
  <h2>这一页没盖住的东西</h2>
  ${
    gaps.missing.length
      ? `<p class="dim">有 ${gaps.missing.length} 轮的产物不齐（页面照列，但结论/评分/证据链那几栏是空的）：</p>
  <ul>${gaps.missing
    .map(
      (m) =>
        `<li class="mono">${esc(m.stamp)}</li> <span class="dim">缺 ${esc(m.missing.join('、'))}</span>`,
    )
    .join('')}</ul>`
      : ''
  }
  ${
    gaps.excluded.length
      ? `<p class="dim">有 ${gaps.excluded.length} 个文件按 <code>--exclude</code> 规则排除了（名字列在这里，避免它们凭空消失）：</p>
  <ul>${gaps.excluded.map((s) => `<li class="mono">${esc(s)}</li>`).join('')}</ul>`
      : ''
  }
</section>`
      : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>真实靶子轮次总览</title>
<link rel="stylesheet" href="assets/site.css" />
</head>
<body>
<header class="page-head">
  <h1>真实靶子轮次总览</h1>
  <p class="dim">只读页 · 数据来自轮次产物本身（报告 / 评分卡 / manifest），页面不做任何二次判断。</p>
  <p class="dim mono">输入指纹 ${esc(fingerprint)}</p>
</header>

<section class="card">
  <h2>台账口径</h2>
  ${renderLedger(ledger)}
  ${renderEvalSet(evalSet)}
  <p class="dim">总表的口径是<b>预注册的独立样本队列</b>；不在表里的轮次同样列在下面
  （那些是机制调试轮或未达独立性的轮次），列出来是为了不让任何一轮凭空消失。</p>
</section>

<section class="card">
  <h2>全部轮次（${rounds.length}）</h2>
  <div class="table-wrap">
  <table class="rounds">
    <thead><tr>
      <th>轮次</th><th>故障</th><th>口径</th><th>有效</th><th>根因分</th>
      <th>档位</th><th>发布归因</th><th>通道审计</th><th>证据链</th>
    </tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>
  </div>
</section>
${gapSection}
</body>
</html>`;
}

/** provider 在 manifest 里可能是字符串，也可能是对象；对象只取人看得懂的字段。 */
function providerLabel(p) {
  if (!p) return '—';
  if (typeof p === 'string') return p;
  const name = p.name ?? p.provider ?? '';
  const model = p.model ?? '';
  if (name && model) return `${name} / ${model}`;
  if (name) return String(name);
  if (model) return String(model);
  return JSON.stringify(p);
}

function renderRound(round, fingerprint) {
  const f = roundFacts(round);
  const manifest =
    round.manifest && !round.manifest.__parse_error ? round.manifest : null;
  const score = round.score && !round.score.__parse_error ? round.score : null;

  const criteria = Array.isArray(score?.criteria) ? score.criteria : [];
  const criteriaRows = criteria
    .map(
      (c) => `<tr>
      <td class="mono">${esc(c.id ?? '')}</td>
      <td>${esc(c.name ?? '')}</td>
      <td class="${cellClass(c.result)}">${esc(c.result ?? '—')}</td>
      <td class="evidence-cell">${esc(c.evidence ?? '')}</td>
    </tr>`,
    )
    .join('\n');

  const claims = manifest?.evidence_audit?.claims ?? [];
  const claimsHtml = claims
    .map((c) => {
      const anchors = (c.anchors ?? [])
        .map((a) => {
          const bad = a.conflict ? ' bad' : '';
          const loose = a.loose_match ? ' loose' : '';
          return `<li class="anchor${bad}${loose}">
            <code>${esc(a.token ?? '')}</code>
            <span class="tag tag-${esc(a.support ?? 'unknown')}">${esc(a.support ?? '—')}</span>
            <span class="dim">${esc(a.kind ?? '')}</span>
            ${
              a.derivation
                ? `<span class="dim">推导：${esc(a.derivation)}</span>`
                : ''
            }
            ${a.conflict ? `<span class="bad">冲突：${esc(JSON.stringify(a.conflict))}</span>` : ''}
          </li>`;
        })
        .join('');
      return `<details class="claim">
        <summary><span class="mono">${esc(c.id ?? '')}</span> <span class="dim">${esc(c.section ?? '')}</span></summary>
        <blockquote>${inlineToHtml(c.line ?? '')}</blockquote>
        <ul class="anchors">${anchors}</ul>
      </details>`;
    })
    .join('\n');

  const grant = f.grant;
  const grantHtml = grant
    ? `<table class="kv-table">
        <tr><th>放行路径</th><td class="mono">${esc(grant.path ?? '—')}</td></tr>
        <tr><th>归属核对（父目录）</th><td class="mono">${esc(grant.expected_parent ?? '—')}</td></tr>
        <tr><th>是否新增放行</th><td>${fmtBool(grant.added)}</td></tr>
        <tr><th>放行后刷新缓存</th><td>${fmtBool(grant.cache_refreshed)}</td></tr>
        <tr><th>已撤销</th><td>${fmtBool(grant.revoked)}${
          grant.revoke_error
            ? ` <span class="bad">${esc(grant.revoke_error)}</span>`
            : ''
        }</td></tr>
        <tr><th>撤销后刷新缓存</th><td>${fmtBool(grant.cache_refreshed_after_revoke)}</td></tr>
      </table>`
    : '<p class="dim">这一轮没有沙箱放行记录。</p>';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>轮次 ${esc(round.stamp)}</title>
<link rel="stylesheet" href="../assets/site.css" />
</head>
<body>
<header class="page-head">
  <p><a href="../index.html">← 总览</a></p>
  <h1 class="mono">${esc(round.stamp)}</h1>
  <p class="dim">故障 ${esc(f.fault)}｜判据 ${esc(f.rubric ?? '—')}｜provider ${esc(
    providerLabel(f.provider),
  )}</p>
  <p class="dim mono">输入指纹 ${esc(fingerprint)}</p>
</header>

${
  !round.hasScore || !round.hasManifest
    ? `<section class="card card-warn">
  <h2>产物不齐</h2>
  <p>这一轮缺 ${[
    !round.hasScore ? '评分卡（score-*.json）' : null,
    !round.hasManifest ? '轮次清单（round-manifest-*.json）' : null,
  ]
    .filter(Boolean)
    .join(
      '、',
    )}，下面的结论、评分卡、证据链几栏因此是空的——不是「没查出问题」，是**没有产物可查**。</p>
</section>`
    : ''
}
<section class="card">
  <h2>结论</h2>
  <table class="kv-table">
    <tr><th>轮次有效性</th><td class="${cellClass(f.valid)}">${fmtBool(f.valid)}${
      f.invalidReason ? ` <span class="bad">${esc(f.invalidReason)}</span>` : ''
    }</td></tr>
    <tr><th>根因准确度 / 档位</th><td class="${cellClass(f.rootCause === 1)}">${
      f.rootCause ?? '—'
    } / ${esc(f.tier ?? '—')}</td></tr>
    <tr><th>发布归因</th><td>${esc(f.attribution ?? '—')}（期望 ${esc(
      f.attributionExpected ?? '—',
    )}）<span class="${cellClass(f.attributionCorrect === 'correct')}">${esc(
      f.attributionCorrect ?? '—',
    )}</span></td></tr>
    <tr><th>通道审计</th><td>${esc(f.channelVerdict ?? '—')}（污染 ${
      f.channelContaminating ?? '—'
    }｜越界 ${f.channelOut ?? '—'}）</td></tr>
    <tr><th>证据链</th><td>${esc(f.evVerdict ?? '—')}（${
      f.evSummary
        ? `断言 ${f.evSummary.claims ?? '?'}｜锚点 ${f.evSummary.anchors ?? '?'}｜无依据 ${
            f.evSummary.unsupported ?? '?'
          }｜冲突 ${f.evSummary.conflict ?? '?'}｜仅凭 prompt ${
            f.evSummary.prompted ?? '?'
          }`
        : '—'
    }）</td></tr>
    <tr><th>时间</th><td class="mono">${esc(f.startedAt ?? '—')} → ${esc(
      f.finishedAt ?? '—',
    )}</td></tr>
  </table>
</section>

<section class="card">
  <h2>沙箱放行记录</h2>
  ${grantHtml}
</section>

<section class="card">
  <h2>评分卡</h2>
  ${
    criteriaRows
      ? `<div class="table-wrap"><table class="criteria">
      <thead><tr><th>判据</th><th>名称</th><th>结果</th><th>报告里的依据</th></tr></thead>
      <tbody>${criteriaRows}</tbody></table></div>`
      : '<p class="dim">没有评分产物。</p>'
  }
</section>

<section class="card">
  <h2>证据链（逐条断言）</h2>
  <p class="dim">每条断言列出它在报告里的原话与锚点；锚点的 support 表示证据强度：
  observed=观测到、invoked=调用过、derived=推导、prompted=只凭 prompt 说的。</p>
  ${claimsHtml || '<p class="dim">没有证据链产物。</p>'}
</section>

<section class="card report">
  <h2>Agent 报告原文</h2>
  ${markdownToHtml(round.report)}
</section>
</body>
</html>`;
}

// ── 输出目录：只覆盖本脚本生成过的文件 ───────────────────────────────────────
const MANIFEST_NAME = '.site-manifest.json';

function readPreviousManifest(outDir) {
  const p = join(outDir, MANIFEST_NAME);
  if (!existsSync(p)) return [];
  try {
    const data = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(data.files) ? data.files : [];
  } catch {
    return [];
  }
}

/** 删掉上一轮生成、这一轮不再生成的文件；只碰清单里列过的。 */
function prunePrevious(outDir, previous, keep) {
  const removed = [];
  for (const rel of previous) {
    if (keep.has(rel)) continue;
    const abs = join(outDir, rel);
    // 双保险：只删清单里记过的、且确实在输出目录下的普通文件。
    if (!abs.startsWith(outDir + '/')) continue;
    if (!existsSync(abs)) continue;
    if (!statSync(abs).isFile()) continue;
    unlinkSync(abs);
    removed.push(rel);
  }
  return removed;
}

// ── 主流程 ────────────────────────────────────────────────────────────────────
export function buildSite({
  roundsDir,
  outDir,
  ledgerPath,
  evalSetPath,
  allowMissing = false,
  exclude = [],
}) {
  const { rounds, missing, excluded } = loadRounds(roundsDir, exclude);
  if (!rounds.length) die(`轮次目录里没有报告：${roundsDir}`);

  if (missing.length && !allowMissing) {
    die(
      `有 ${missing.length} 轮缺产物：\n` +
        missing
          .map((m) => `  ${m.stamp}：缺 ${m.missing.join('、')}`)
          .join('\n') +
        '\n  缺产物的轮次会让页面少内容却没人知道。要么补齐，要么显式 --allow-missing\n' +
        '  （页面会把这些轮次标成「产物缺失」），要么用 --exclude 显式排除。',
    );
  }

  const ledger = existsSync(ledgerPath) ? readJsonIfExists(ledgerPath) : null;
  const evalSet =
    evalSetPath && existsSync(evalSetPath)
      ? readJsonIfExists(evalSetPath)
      : null;

  // 输入指纹：产物内容 + 两本总表的内容（不含生成时刻）。
  const hash = createHash('sha256');
  for (const r of rounds) {
    hash.update(r.stamp);
    hash.update(r.report);
    if (r.score) hash.update(JSON.stringify(r.score));
    if (r.manifest) hash.update(JSON.stringify(r.manifest));
  }
  if (ledger) hash.update(JSON.stringify(ledger));
  if (evalSet) hash.update(JSON.stringify(evalSet));
  const fingerprint = hash.digest('hex').slice(0, 16);

  mkdirSync(outDir, { recursive: true });
  mkdirSync(join(outDir, 'assets'), { recursive: true });
  mkdirSync(join(outDir, 'rounds'), { recursive: true });

  const previous = readPreviousManifest(outDir);
  const files = [];
  const write = (rel, content) => {
    writeFileSync(join(outDir, rel), content, 'utf8');
    files.push(rel);
  };

  write(
    'index.html',
    renderIndex(rounds, ledger, fingerprint, { missing, excluded }, evalSet),
  );
  for (const r of rounds) {
    write(`rounds/${r.stamp}.html`, renderRound(r, fingerprint));
  }
  write('assets/site.css', SITE_CSS);

  const keep = new Set(files);
  const removed = prunePrevious(outDir, previous, keep);

  writeFileSync(
    join(outDir, MANIFEST_NAME),
    JSON.stringify({ generator: 'build-report-site.mjs', files }, null, 2),
    'utf8',
  );

  return {
    rounds: rounds.length,
    missing,
    excluded,
    fingerprint,
    outDir,
    removed,
  };
}

const SITE_CSS = `
:root {
  --fg: #1c2024; --dim: #6b7280; --line: #e5e7eb; --bg: #ffffff;
  --ok: #15803d; --bad: #b91c1c; --code-bg: #f6f8fa; --accent: #2563eb;
}
* { box-sizing: border-box; }
body {
  margin: 0; background: #f7f8fa; color: var(--fg);
  font: 15px/1.7 -apple-system, "Segoe UI", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif;
}
.page-head, .card {
  max-width: 1080px; margin: 0 auto; padding: 0 20px;
}
.page-head { padding-top: 32px; padding-bottom: 8px; }
.page-head h1 { font-size: 24px; margin: 8px 0 4px; }
.card {
  background: var(--bg); border: 1px solid var(--line); border-radius: 10px;
  padding: 18px 20px; margin: 18px auto; box-shadow: 0 1px 2px rgba(0,0,0,.04);
}
.card h2 { font-size: 17px; margin: 0 0 12px; }
.dim { color: var(--dim); font-size: 13px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.ok { color: var(--ok); } .bad { color: var(--bad); }
code {
  background: var(--code-bg); border-radius: 4px; padding: 1px 5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px;
}
pre.code {
  background: var(--code-bg); border: 1px solid var(--line); border-radius: 8px;
  padding: 12px 14px; overflow-x: auto; line-height: 1.5;
}
pre.code code { background: none; padding: 0; font-size: 12.5px; }
pre.kv { background: var(--code-bg); border-radius: 8px; padding: 12px; overflow-x: auto; font-size: 12.5px; }
blockquote {
  margin: 8px 0; padding: 8px 14px; border-left: 3px solid var(--line);
  background: #fafbfc; color: #374151;
}
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 13.5px; }
th, td { border-bottom: 1px solid var(--line); padding: 7px 10px; text-align: left; vertical-align: top; }
th { background: #fafbfc; font-weight: 600; white-space: nowrap; }
tr:last-child td { border-bottom: none; }
.kv-table th { width: 210px; }
.rounds td, .criteria td { font-size: 13px; }
.evidence-cell { max-width: 420px; color: #374151; }
.tag {
  display: inline-block; border: 1px solid var(--line); border-radius: 999px;
  padding: 0 8px; font-size: 12px; color: var(--dim); background: #fafbfc;
}
.tag-in { border-color: #bfdbfe; color: #1d4ed8; background: #eff6ff; }
.tag-observed { border-color: #bbf7d0; color: #15803d; background: #f0fdf4; }
.tag-invoked { border-color: #bfdbfe; color: #1d4ed8; background: #eff6ff; }
.tag-derived { border-color: #e9d5ff; color: #7e22ce; background: #faf5ff; }
.tag-prompted { border-color: #fed7aa; color: #c2410c; background: #fff7ed; }
.tag-conflict, .tag-unsupported { border-color: #fecaca; color: var(--bad); background: #fef2f2; }
.tag-missing { border-color: #fed7aa; color: #c2410c; background: #fff7ed; }
.tag-v2 { border-color: #ddd6fe; color: #6d28d9; background: #f5f3ff; }
.card-warn { border-color: #fed7aa; background: #fffdf7; }
.card-warn h2 { color: #c2410c; }
.stats { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 16px; }
.stat {
  flex: 1 1 150px; border: 1px solid var(--line); border-radius: 8px;
  padding: 12px 14px; background: #fafbfc;
}
.stat-val { font-size: 22px; font-weight: 700; color: var(--accent); }
.stat-label { font-size: 12.5px; color: var(--dim); margin-top: 2px; }
.card h3 { font-size: 14.5px; margin: 18px 0 8px; color: #374151; }
.claim { border-top: 1px solid var(--line); padding: 8px 0; }
.claim summary { cursor: pointer; font-weight: 600; }
.anchors { list-style: none; margin: 6px 0 0; padding: 0; }
.anchor { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; padding: 2px 0; font-size: 13px; }
.anchor .bad { font-weight: 600; }
.report h1 { font-size: 22px; } .report h2 { font-size: 18px; margin-top: 26px; }
.report h3 { font-size: 16px; } .report h4 { font-size: 15px; }
.report table { margin: 10px 0; }
`;

if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
  validateCliArgs({ roundsDir: ROUNDS_DIR, outDir: OUT_DIR });
  const res = buildSite({
    roundsDir: ROUNDS_DIR,
    outDir: OUT_DIR,
    ledgerPath: LEDGER,
    evalSetPath: EVAL_SET,
    allowMissing: ALLOW_MISSING,
    exclude: EXCLUDE,
  });
  console.log(`✓ 生成报告页：${res.rounds} 轮 → ${res.outDir}`);
  console.log(`  输入指纹 ${res.fingerprint}`);
  if (res.removed.length) {
    console.log(`  已清理上一轮遗留 ${res.removed.length} 个页面`);
  }
  if (res.excluded.length) {
    console.log(
      `  已排除 ${res.excluded.length} 个（按 --exclude）：` +
        res.excluded.join('、'),
    );
  }
  if (res.missing.length) {
    console.log(
      `  ⚠ ${res.missing.length} 轮缺产物（已标在页面上）：` +
        res.missing
          .map((m) => `${m.stamp}(缺${m.missing.join('、')})`)
          .join('、'),
    );
  }
}
