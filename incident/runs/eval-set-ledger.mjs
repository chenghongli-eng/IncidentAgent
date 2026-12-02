/**
 * 两本账之间唯一的转换点。
 *
 * v1（已冻结）与 v2（2026-12-02 预注册的新队列）是**两个分母**：
 * 不得相加、不得互相替代。v2 的数字只在 `incident/runs/eval-set.json` 里维护，
 * 这里是唯一把 v2 队列折成「第二本账」块的地方——生成器与闸门都调用它，
 * 这样生成出来的表和校验时读到的表不可能对不上。
 */

export const SECOND_LEDGER_SOURCE = 'incident/runs/eval-set.json';

/** v1 总表的表头说明（生成器与补写工具共用一份，免得两份话术对不上）。 */
export const V1_SUMMARY_COMMENT =
  '真实靶子轮次的机器可读总表：只放计数与判定，不放报告正文、不放靶子标识。' +
  '分母只算独立性审计判为 independent 的轮次（contaminated 与 unknown 都不算数）。' +
  '由 `incident/runs/build-real-target-summary.mjs` 从仓库外的产物生成，' +
  '简历包里的数字由 `validate-resume-package.mjs` 的 C6 与本表对账。' +
  '`second_ledger` 是第二本账（v2 队列）的引用块，折法见 `eval-set-ledger.mjs`，' +
  '由 `eval-set-check.mjs` 的 G15 对账——两本账并列，不得相加。';

export const SECOND_LEDGER_NOTE =
  '第二本账：2026-12-02 预注册的新队列（N=16），数字由 incident/runs/eval-set.json 的 ' +
  'queues.v2 折出。与本表的 v1（10 个独立样本）是两个分母——不得相加、不得互相替代。' +
  '命中只算在可用样本上；被污染或中止的轮次命中不是命中。';

/**
 * 从评测集总表折出第二本账的引用块。
 *
 * @param {object} evalSet `eval-set.json` 的内容
 * @returns {object} 第二本账的机器可读块
 */
export function buildSecondLedgerBlock(evalSet) {
  const v2 = evalSet?.queues?.v2;
  const totals = v2?.totals;
  if (!v2 || !totals) {
    throw new Error('eval-set.json 里没有 queues.v2 —— 第二本账折不出来');
  }
  const usable = totals.usable;
  const ratio = (n) => `${n}/${usable}`;
  return {
    ledger: 'v2',
    status: v2.status,
    preregistered_at: v2.preregistered_at,
    planned_rounds: v2.planned_rounds,
    started: totals.started,
    independent_samples: totals.independent,
    usable_samples: usable,
    root_cause_hit: ratio(totals.root_cause_hit),
    deployment_attribution: ratio(totals.deployment_correct),
    quality_pass: { ...totals.quality_pass },
    by_arm: JSON.parse(JSON.stringify(totals.by_arm ?? {})),
    invalid_or_contaminated: totals.invalid_or_contaminated,
    source: SECOND_LEDGER_SOURCE,
    note: SECOND_LEDGER_NOTE,
  };
}
