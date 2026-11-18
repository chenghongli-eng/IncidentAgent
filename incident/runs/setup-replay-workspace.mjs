#!/usr/bin/env node
/**
 * 历史故障回放（replay）那一轮的 Agent 侧准备：Agent Profile、工作区、只读 CLI。
 *
 * 与 setup-real-workspace.mjs 是同一件事的两个变体：
 *   · 真实靶子：工作区 workspace-real，诊断对象是**活着的**宿主进程
 *   · 历史回放：工作区 workspace-replay，诊断对象是**那天的日志切片 + 事发时刻源码**
 *
 * 两边不能混：提示词里的观测 CLI 路径不同，工作区边界也不同
 * （回放里没有 `repo/` 这个目录，源码在 `repo/` 里是快照这件事由提示词单独说明）。
 *
 * 回放 Profile 与真实 Profile 的提示词**逐字相同**，只有观测 CLI 的绝对路径不同——
 * 所以这里是「拿 identity-real.json 换掉路径」生成出来的，不另写一份提示词。
 * 另写一份的代价是：改本体时要多改一处，而漏改的那一处会安静地跑完一整轮。
 *
 * 幂等：按名字找现有的 Profile / 工作区，找到就更新，找不到才建。
 *
 * 用法：node incident/runs/setup-replay-workspace.mjs
 * 打印：JSON（profile id / group jid / folder / custom_cwd）
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const LAB_PATHS = JSON.parse(
  readFileSync(join(ROOT, 'incident/lab-paths.json'), 'utf8'),
);
const IDENTITY = JSON.parse(
  readFileSync(join(ROOT, 'incident/agent-profile/identity-real.json'), 'utf8'),
);
const MINICLAW = 'http://127.0.0.1:3000';

/** 回放工作区：lab-paths.json 里没有单独的键，用真实工作区那一套的同构路径。 */
const WORKSPACE = '/mnt/my-work/incident-lab/workspace-replay';
const CLI_DST = join(WORKSPACE, 'tools/incident-readonly.mjs');
const CLI_SRC = join(ROOT, 'incident/tools/incident-readonly.mjs');

/** 把提示词里的观测 CLI 路径换成回放工作区那一份。 */
function replayPrompt(identity) {
  const swap = (text) =>
    text.replaceAll(
      '/mnt/my-work/incident-lab/workspace-real',
      '/mnt/my-work/incident-lab/workspace-replay',
    );
  return {
    identity_prompt: swap(identity.identity_prompt),
    soul_prompt: swap(identity.soul_prompt),
    agents_prompt: swap(identity.agents_prompt),
    tools_prompt: swap(identity.tools_prompt),
  };
}

function cookie() {
  return execFileSync(
    process.execPath,
    [join(ROOT, 'incident/runs/mc-auth.mjs')],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

async function api(path, { method = 'GET', body = null, auth } = {}) {
  const res = await fetch(`${MINICLAW}${path}`, {
    method,
    headers: {
      ...(auth ? { Cookie: auth } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 响应留给调用方看原文 */
  }
  if (!res.ok) {
    throw new Error(
      `${method} ${path} → HTTP ${res.status}：${text.slice(0, 400)}`,
    );
  }
  return json;
}

function syncCli() {
  mkdirSync(dirname(CLI_DST), { recursive: true });
  const src = readFileSync(CLI_SRC, 'utf8');
  const cur = existsSync(CLI_DST) ? readFileSync(CLI_DST, 'utf8') : null;
  if (cur === src) return '一致';
  copyFileSync(CLI_SRC, CLI_DST);
  return '已更新';
}

async function main() {
  const auth = cookie();

  mkdirSync(WORKSPACE, { recursive: true });
  mkdirSync(join(WORKSPACE, 'tools'), { recursive: true });
  const cliState = syncCli();

  const prompts = replayPrompt(IDENTITY);
  const profiles = await api('/api/agent-profiles', { auth });
  const existing = profiles.profiles?.find(
    (p) => p.name === 'IncidentAgent-Replay',
  );
  const payload = {
    name: 'IncidentAgent-Replay',
    prompt_schema_version: 2,
    identity_prompt: prompts.identity_prompt,
    soul_prompt: prompts.soul_prompt,
    agents_prompt: prompts.agents_prompt,
    tools_prompt: prompts.tools_prompt,
    prompt_mode: 'replace',
    avatar_emoji: IDENTITY.avatar_emoji,
    avatar_color: IDENTITY.avatar_color,
    runtime_policy: IDENTITY.runtime_policy,
  };
  let profileId;
  let profileAction;
  if (existing) {
    await api(`/api/agent-profiles/${existing.id}`, {
      method: 'PATCH',
      body: payload,
      auth,
    });
    profileId = existing.id;
    profileAction = 'updated';
  } else {
    const created = await api('/api/agent-profiles', {
      method: 'POST',
      body: payload,
      auth,
    });
    profileId = created.profile?.id ?? created.id;
    profileAction = 'created';
  }

  const groups = await api('/api/groups', { auth });
  const existingGroup = Object.entries(groups.groups ?? {}).find(
    ([, g]) => g.custom_cwd === WORKSPACE,
  );
  let jid;
  let folder;
  let groupAction;
  if (existingGroup) {
    const [j, g] = existingGroup;
    if (g.agent_profile_id !== profileId) {
      await api(`/api/groups/${encodeURIComponent(j)}/agent-profile`, {
        method: 'PATCH',
        body: { agent_profile_id: profileId },
        auth,
      });
    }
    jid = j;
    folder = g.folder;
    groupAction = 'reused';
  } else {
    const created = await api('/api/groups', {
      method: 'POST',
      body: {
        name: 'incident-replay-p1',
        execution_mode: 'host',
        custom_cwd: WORKSPACE,
        agent_profile_id: profileId,
      },
      auth,
    });
    jid = created.jid ?? created.group?.jid;
    folder = created.folder ?? created.group?.folder;
    groupAction = 'created';
  }

  console.log(
    JSON.stringify(
      {
        profile: {
          id: profileId,
          name: 'IncidentAgent-Replay',
          action: profileAction,
        },
        group: { jid, folder, custom_cwd: WORKSPACE, action: groupAction },
        cli: { path: CLI_DST, state: cliState },
        workspace: WORKSPACE,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(`✗ 准备失败：${err.message}`);
  process.exit(1);
});
