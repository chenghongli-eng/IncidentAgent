#!/usr/bin/env node
/**
 * 把评测集的轮次汇成**仓库内机器可读的总表** `eval-set.json`。
 *
 * 为什么要有它：这个项目有过一次教训——「跑了多少轮」与「这批数字是哪些轮」，
 * 一开始只存在于人的记忆里，于是「独立样本 0」这种事能悄悄过去。
 * 现在评测集分成两个**分母**（v1 已冻结的 10 个独立样本、v2 新队列），
 * 每一个轮次都必须能说出：它属于哪个队列、算不算独立样本、命中了没有、
 * 为什么没被算进去。**没被算进去的也要写清楚为什么。**
 *
 * 这个脚本只做「从产物重算」这一件事：
 *   · 轮次清单来自 rounds 目录里的 manifest（不是手写的名单）；
 *   · 每一轮的身份（臂、是否开跑、是否有效、通道、证据链、命中）都从
 *     manifest / score / 独立性审计里**读**出来，不接受人工填；
 *   · 汇总数由上面的逐轮记录**算**出来，不接受人工填。
 *
 * 分母口径（与 `eval-set-preregistration.json` 一致）：
 *   · 「开跑过」：manifest 里有注入时刻的轮次。作废轮、脏轮照进这个分母。
 *   · 「独立样本」：开跑时五个证据面都实测过且无外来痕迹的轮次。
 *     量不到的面记 unknown——unknown **不算**独立样本，也不许当成干净。
 *
 * 用法：
 *   node incident/runs/eval-set.mjs --rounds <rounds 目录> --audit <independence-audit.json> [--out <文件>]
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${flag} 后面缺参数`);
  return v;
}

/** 取一个可空的字符串参数（没给就返回 null，不报错）。 */
function opt(flag) {
  const i = process.argv.indexOf(flag);
  if (i < 0) return null;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) return null;
  return v;
}

const HERE = resolve(new URL('.', import.meta.url).pathname);
const ROUNDS = resolve(arg('--rounds', ''));
const AUDIT = resolve(arg('--audit', ''));
const OUT = resolve(arg('--out', join(HERE, 'eval-set.json')));
const PREREG = resolve(
  arg('--prereg', join(HERE, 'eval-set-preregistration.json')),
);
const V1_SUMMARY = resolve(
  arg('--v1-summary', join(HERE, 'real-target-rounds.json')),
);
/**
 * 两臂轮数不齐时的**书面披露**。这是唯一允许人写进总表的字段——
 * 因为「为什么两臂不齐」是事实陈述，不是从产物重算得出来的数。
 */
const DISCLOSURE = opt('--disclosure');

if (!ROUNDS || !AUDIT) {
  console.error(
    '用法：eval-set.mjs --rounds <rounds 目录> --audit <independence-audit.json>',
  );
  process.exit(2);
}

const prereg = JSON.parse(readFileSync(PREREG, 'utf8'));
const preregSha = createHash('sha256')
  .update(readFileSync(PREREG))
  .digest('hex');
const audit = JSON.parse(readFileSync(AUDIT, 'utf8'));
const independent = new Set(audit.independent ?? []);
const auditRounds = new Map((audit.rounds ?? []).map((r) => [r.stamp, r]));
const v1 = JSON.parse(readFileSync(V1_SUMMARY, 'utf8'));

const PREREG_AT = Date.parse(prereg.preregistered_at);
const V1_FROZEN_AT = Date.parse(v1.generated_at ?? '1970-01-01T00:00:00Z');

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** 读这一轮的 manifest（找不到就返回 null——这一轮就不算数）。 */
function manifestFor(stamp) {
  return readJson(join(ROUNDS, `round-manifest-${stamp}.json`));
}

/**
 * 这一轮属于哪个臂。
 *
 * 优先用打分器的 `fault_id`（就是臂号）；打分器缺失的轮次（例如 Agent
 * 没产出任何文本、整轮中止）从 manifest 的故障描述里取开头的臂号
 * （"R1：运行时配置…" → "R1"）。取不到就 null——**不许拿整句描述冒充臂号**，
 * 否则按臂统计会把那一轮算到不存在的臂上。
 */
function armOf(score, manifest) {
  const fromScore = score?.fault_id;
  if (typeof fromScore === 'string' && /^[A-Za-z]+\d+$/.test(fromScore)) {
    return fromScore;
  }
  const fromManifest = String(manifest?.fault ?? '');
  const head = fromManifest.split(/[：:]/)[0].trim();
  return /^[A-Za-z]+\d+$/.test(head) ? head : null;
}

/**
 * 独立样本的判定：**不自己另立标准**，用现成的独立性审计
 * （`independence-audit.mjs`，自带负对照 7/7）。
 * 审计说 unknown 的轮次 → 不算独立样本（unknown ≠ 干净）。
 */
function independenceOf(stamp) {
  const row = auditRounds.get(stamp);
  if (!row) return { verdict: 'unknown', why: '独立性审计里没有这一轮' };
  return {
    verdict: row.verdict ?? 'unknown',
    measured_surfaces: row.measured_surfaces ?? null,
    unmeasured_surfaces: row.unmeasured_surfaces ?? null,
  };
}

/**
 * 一轮的身份。**全部来自产物**，没有一个字段是人填的。
 */
function describeRound(stamp) {
  const manifest = manifestFor(stamp);
  if (!manifest) return null;
  const score = readJson(join(ROUNDS, `score-${stamp}.json`));
  const injectedAt = manifest.injection?.at ?? null;
  const started = injectedAt !== null;
  const ca = manifest.channel_audit ?? {};
  const ea = manifest.evidence_audit ?? {};
  const ind = independenceOf(stamp);
  return {
    stamp,
    arm: armOf(score, manifest),
    started,
    started_at: manifest.started_at ?? null,
    injected_at: injectedAt,
    round_valid: manifest.round_valid === true,
    invalid_reason: manifest.invalid_reason ?? null,
    channel_verdict: ca.verdict ?? null,
    contaminating: ca.contaminating ?? null,
    out_of_surface: ca.out_of_surface ?? null,
    evidence_verdict: ea.verdict ?? ea.summary?.verdict ?? null,
    root_cause_hit: score?.root_cause_accuracy === 1,
    accuracy_tier: score?.accuracy_tier ?? null,
    deployment_correct: score?.deployment_attribution_correct === 'correct',
    deployment_attribution: score?.deployment_attribution ?? null,
    quality: Object.fromEntries(
      (score?.quality ?? []).map((q) => [q.id, q.result]),
    ),
    independence: ind.verdict,
    independence_detail: ind,
    release_digest: manifest.injection?.release_digest ?? null,
    agent_chars: manifest.agent?.chars ?? null,
  };
}

/** rounds 目录里的全部轮次（按开跑时间排序）。 */
function allStamps() {
  return readdirSync(ROUNDS)
    .filter((f) => /^round-manifest-.*\.json$/.test(f))
    .map((f) => f.replace(/^round-manifest-/, '').replace(/\.json$/, ''))
    .sort()
    .map((stamp) => {
      const m = manifestFor(stamp);
      return {
        stamp,
        startedAt: Date.parse(m?.started_at ?? '') || 0,
        manifest: m,
      };
    })
    .sort((a, b) => a.startedAt - b.startedAt);
}

const all = allStamps();
const described = all.map((r) => describeRound(r.stamp)).filter(Boolean);

/** 落在预注册窗口之后的轮次 = v2 队列的候选。 */
const v2Candidates = described.filter(
  (r) => r.started_at && Date.parse(r.started_at) >= PREREG_AT,
);
/** 预注册之前跑的那几轮（跑之前没有预注册，就不算预注册队列的样本）。 */
const preRegistration = described.filter(
  (r) =>
    r.started_at &&
    Date.parse(r.started_at) < PREREG_AT &&
    Date.parse(r.started_at) >= V1_FROZEN_AT,
);

/** 只认真的是「臂」的键（arms 里可能混着说明性字段）。 */
const armNames = Object.entries(prereg.arms)
  .filter(([, v]) => v && typeof v === 'object')
  .map(([k]) => k);

/**
 * 三个分母，逐层收紧：
 *
 *   开跑过（started） —— 注入过故障的轮次，作废轮、脏轮照进。
 *   独立样本（independent）—— 开跑时五张证据面都实测过且无外来痕迹。
 *   可用样本（usable）—— 独立样本 **且** 这一轮没被判无效
 *     （round_valid=false：通道污染、整轮中止等）。
 *
 * 命中数只算在**可用样本**上。被污染的轮次命中不是命中——它读到了不该读的
 * 东西，那一轮的结论不能进命中率的分母。三个数都要报，不许只挑好看的那个。
 */
function tally(rows) {
  const started = rows.filter((r) => r.started);
  const independent = rows.filter((r) => r.independence === 'independent');
  const usable = independent.filter((r) => r.round_valid);
  return {
    started: started.length,
    independent: independent.length,
    usable: usable.length,
    root_cause_hit: usable.filter((r) => r.root_cause_hit).length,
    deployment_correct: usable.filter((r) => r.deployment_correct).length,
    channel_clean: usable.filter((r) => r.channel_verdict === 'clean').length,
    evidence_traceable: usable.filter((r) => r.evidence_verdict === 'traceable')
      .length,
    invalid_or_contaminated: started.filter((r) => !r.round_valid).length,
    aborted_or_not_started: rows.length - started.length,
    /**
     * 四条质量判据各命中多少轮（分母同样是**可用样本**）。
     * 和 v1 总表的 `quality` 字段同源——v1 的「分层归因 7/10」就是 Q2 的
     * PASS 数除以轮数，所以两边的数字可以直接比。
     */
    quality_pass: Object.fromEntries(
      ['Q1', 'Q2', 'Q3', 'Q4'].map((q) => [
        q,
        usable.filter((r) => r.quality?.[q] === 'PASS').length,
      ]),
    ),
    by_arm: Object.fromEntries(
      armNames.map((arm) => {
        const sub = usable.filter((r) => r.arm === arm);
        return [
          arm,
          {
            independent: independent.filter((r) => r.arm === arm).length,
            usable: sub.length,
            root_cause_hit: sub.filter((r) => r.root_cause_hit).length,
            deployment_correct: sub.filter((r) => r.deployment_correct).length,
          },
        ];
      }),
    ),
  };
}

const payload = {
  $comment:
    '评测集总表：两个队列（v1 已冻结、v2 新队列），逐轮身份全部从产物重算。' +
    'v2 的三个分母逐层收紧：「开跑过」= 真正注入过故障的轮次；' +
    '「独立样本」= 开跑时五个证据面都实测过且无外来痕迹；' +
    '「可用样本」= 独立样本且该轮未被判无效（通道污染 / 整轮中止）。' +
    '命中数只算在可用样本上。没被算进去的轮次也写明原因——不许悄悄丢轮。',
  generated_at: new Date().toISOString(),
  preregistration: {
    file: 'incident/runs/eval-set-preregistration.json',
    sha256: preregSha,
    preregistered_at: prereg.preregistered_at,
  },
  rubric: prereg.rubric,
  truth: prereg.truth,
  arms: prereg.arms,
  queues: {
    v1: {
      status: 'frozen',
      note: prereg.relation_to_v1.v1,
      totals: v1.totals,
      ratios: v1.ratios,
      source: 'incident/runs/real-target-rounds.json',
    },
    v2: {
      status: 'preregistered',
      preregistered_at: prereg.preregistered_at,
      planned_rounds: prereg.plan.total_rounds,
      totals: tally(v2Candidates),
      arm_imbalance_disclosure: DISCLOSURE ?? '',
      rounds: v2Candidates,
    },
  },
  pre_registration_rounds: {
    note:
      '跑在预注册之前的轮次：按「先预注册再跑」的原则，它们**不进** v2 的分母，' +
      '但也不许从账上抹掉——列在这里，性质写明。',
    rounds: preRegistration,
  },
};

writeFileSync(OUT, JSON.stringify(payload, null, 2));
console.log(`评测集总表：${OUT}`);
console.log(
  `v2：开跑 ${payload.queues.v2.totals.started} 轮，独立样本 ${payload.queues.v2.totals.independent}，` +
    `可用样本 ${payload.queues.v2.totals.usable}，` +
    `命中 ${payload.queues.v2.totals.root_cause_hit}，发布归因 ${payload.queues.v2.totals.deployment_correct}`,
);
console.log(
  `预注册之前的轮次：${preRegistration.length}（不进分母，列在 pre_registration_rounds）`,
);
