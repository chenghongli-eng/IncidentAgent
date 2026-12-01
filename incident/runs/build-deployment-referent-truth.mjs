#!/usr/bin/env node
/**
 * 用仓库里的「指代物绑定规则」把一份真值升级成下一版。
 *
 * 真值文件本身在**仓库外**（`~/incident-lab-archive/real-ground-truth/`），
 * 但判据的词表在仓库里（`./deployment-referent.mjs`）。
 * 这个脚本是这两者之间唯一的接口：
 * 版本号文件在仓库外生成，内容由仓库里的单一词表决定。
 *
 * 用法：
 *   node incident/runs/build-deployment-referent-truth.mjs <src.json> <dst.json> [--dry-run]
 */
import { readFileSync, writeFileSync } from 'node:fs';

import {
  R2_D1_PATTERN,
  withNotTriggerPattern,
} from './deployment-referent.mjs';

const [src, dst, ...rest] = process.argv.slice(2);
if (!src || !dst) {
  console.error(
    '用法：node build-deployment-referent-truth.mjs <src.json> <dst.json> [--dry-run]',
  );
  process.exit(2);
}
const dry = rest.includes('--dry-run');

const truth = JSON.parse(readFileSync(src, 'utf8'));
const next = withNotTriggerPattern(truth, 'R2-D1', R2_D1_PATTERN);

if (dry) {
  console.log(`dry-run：${src} → ${dst}（不写文件）`);
} else {
  writeFileSync(dst, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`已写入 ${dst}`);
}
