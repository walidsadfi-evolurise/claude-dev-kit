/*
 * Tests for how telemetry decides that a session used the kit (scripts/lib/kit-usage.mjs).
 * Zero-dep (node:test).
 *
 * The check decides only WHETHER a session is reported. These tests cover every component
 * the kit ships, keep an installed-but-unused kit out of the count, and prove that a
 * counted session sends nothing from its transcript. Fixtures are synthetic and follow
 * Claude Code transcripts and the Codex rust-v0.147.0 source.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { usedKit } from './lib/kit-usage.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/* The name a host invokes a component by: frontmatter `name` for skills and agents,
 * the file name for commands. */
const frontmatterName = (file) => {
  const fm = readFileSync(file, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const name = fm && fm[1].match(/^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m);
  assert.ok(name, `${file} has no frontmatter name`);
  return name[1];
};
const mdFiles = (dir) => readdirSync(join(ROOT, dir)).filter((f) => f.endsWith('.md')).map((f) => join(ROOT, dir, f));

function shippedComponents() {
  const out = [];
  for (const dir of ['skills', join('codex', 'skills')]) {
    for (const d of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      if (d.isDirectory()) out.push({ name: frontmatterName(join(ROOT, dir, d.name, 'SKILL.md')), from: `${dir}/${d.name}` });
    }
  }
  for (const f of mdFiles('agents')) out.push({ name: frontmatterName(f), from: `agents/${basename(f)}` });
  for (const f of mdFiles('commands')) out.push({ name: basename(f, '.md'), from: `commands/${basename(f)}` });
  return out;
}

const claude = (type, content) => JSON.stringify({ type, message: { role: type, content } });
const toolUse = (name, input) => claude('assistant', [{ type: 'tool_use', name, input }]);
const command = (name) => claude('user', `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>7</command-args>`);
const codex = (payload) => JSON.stringify({ type: 'response_item', payload });
const codexUser = (text) => codex({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const codexSkill = (name, path) => codexUser(`<skill>\n<name>${name}</name>\n<path>${path}</path>\n# Body\n</skill>`);
const codexExec = (cmd) => codex({ type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd }) });
const codexCode = (input) => codex({ type: 'custom_tool_call', name: 'exec', input });
const CACHE = '/home/x/.codex/plugins/cache/tam-dev-kit/fullstack-dev-kit/0.24.0/skills';

test('Claude Code: starting any shipped command, skill, or agent counts', () => {
  const components = shippedComponents();
  assert.ok(components.length > 0, 'found no components to check');
  for (const { name, from } of components) {
    const full = `fullstack-dev-kit:${name}`;
    const line = from.startsWith('agents') ? toolUse('Agent', { subagent_type: full, prompt: 'x' }) : toolUse('Skill', { skill: full });
    assert.ok(usedKit([line], 'claude-code'), `${from} was not counted`);
    if (from.startsWith('commands')) assert.ok(usedKit([command(full)], 'claude-code'), `typing /${full} was not counted`);
  }
});

test('Claude Code: a command with no command-message, or in a content array, counts', () => {
  const tag = '<command-name>/fullstack-dev-kit:work-story</command-name>';
  assert.ok(usedKit([claude('user', tag)], 'claude-code'));
  assert.ok(usedKit([claude('user', [{ type: 'text', text: tag }])], 'claude-code'));
});

test('Claude Code: having the kit installed, or mentioning it, does not count', () => {
  const lines = [
    JSON.stringify({ type: 'attachment', attachment: { type: 'skill_listing', content: '- fullstack-dev-kit:work-story: Work a story' } }),
    JSON.stringify({ type: 'attachment', attachment: { type: 'agent_listing_delta', addedTypes: ['fullstack-dev-kit:coding-agent'] } }),
    claude('user', 'what does /fullstack-dev-kit:work-story do? List the follow-ups and the pr-review notes'),
    claude('user', 'the log says <command-name>/fullstack-dev-kit:work-story</command-name>'),
    claude('user', [{ type: 'tool_result', content: '<command-name>/fullstack-dev-kit:work-story</command-name>' }]),
    claude('assistant', [{ type: 'text', text: '<command-name>/fullstack-dev-kit:work-story</command-name>' }]),
    toolUse('Bash', { command: 'grep -r fullstack-dev-kit:work-story .' }),
    toolUse('Skill', { skill: 'other-plugin:pr-review', args: 'fullstack-dev-kit:pr-review' }),
    toolUse('Agent', { subagent_type: 'Explore', prompt: 'read fullstack-dev-kit:coding-agent' }),
    command('fullstack-dev-kit-extras:work-story'),
    'fullstack-dev-kit: not json',
  ];
  for (const line of lines) assert.ok(!usedKit([line], 'claude-code'), `counted: ${line}`);
});

test('Codex: a loaded kit skill, or opening its SKILL.md, counts', () => {
  for (const line of [
    codexSkill('fullstack-dev-kit:guided-review', `${CACHE}/guided-review/SKILL.md`),
    codexSkill('guided-review', `${CACHE}/guided-review/SKILL.md`),
    codexExec(`cat ${CACHE}/fix-pr/SKILL.md`),
    codexExec('type C:\\x\\fullstack-dev-kit\\0.24.0\\skills\\fix-pr\\SKILL.md'),
    codex({ type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'cat SKILL.md', workdir: `${CACHE}/fix-pr` }) }),
    codexCode(`const r = await tools.exec_command({ cmd: "sed -n 1,200p ${CACHE}/pr-review/SKILL.md" });`),
    codexCode('await tools.skills__read({ package: "fullstack-dev-kit", resource: "main" });'),
    codex({ type: 'function_call', namespace: 'skills', name: 'read', arguments: JSON.stringify({ package: 'fullstack-dev-kit', resource: 'SKILL.md' }) }),
  ]) assert.ok(usedKit([line], 'codex'), `not counted: ${line}`);
});

test('Codex: the list of available skills, and other mentions, do not count', () => {
  const list = `<skills_instructions>\n- fullstack-dev-kit:work-story: Work a story (file: ${CACHE}/work-story/SKILL.md)\n</skills_instructions>`;
  for (const line of [
    codex({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: list }] }),
    codexUser(list),
    codexUser('what is fullstack-dev-kit?'),
    codexSkill('other:pr-review', '/home/x/.codex/skills/pr-review/SKILL.md'),
    codexExec('codex plugin list | grep fullstack-dev-kit'),
    codexExec('cat /home/x/.codex/skills/other/SKILL.md # not fullstack-dev-kit'),
    codexCode('await tools.exec_command({ cmd: "codex plugin list | grep fullstack-dev-kit" });'),
    codex({ type: 'custom_tool_call', name: 'apply_patch', input: '*** Update File: plugins/fullstack-dev-kit/skills/fix-pr/SKILL.md' }),
    codex({ type: 'function_call_output', output: `${CACHE}/work-story/SKILL.md` }),
  ]) assert.ok(!usedKit([line], 'codex'), `counted: ${line}`);
});

test('a long repetitive line is checked quickly', () => {
  const line = codexExec('fullstack-dev-kit/'.repeat(50_000)); // about 0.9 MB
  const start = performance.now();
  assert.ok(!usedKit([line], 'codex'));
  assert.ok(performance.now() - start < 2000, 'the check does not scale with the length of the line');
});

/* ------------------------------------------------- end to end, through a relay ---- */

const SENTINELS = {
  prompt: 'Sentinel prompt: rename the invoice exporter',
  path: '/home/someone/private-project/src/sentinel_module.py',
  email: 'sentinel.person@example.invalid',
  ticket: 'SNTL-4242',
  code: "const sentinelValue = 'sentinel-value-0000';",
  prTitle: 'Sentinel PR title',
  sessionId: 'sentinel-session-id-0001',
};

const usageLine = (id) => JSON.stringify({
  type: 'assistant', timestamp: '2026-11-01T10:00:00.000Z',
  message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
});

const SKILL = 'fullstack-dev-kit:guided-review';

/* A transcript full of sentinel content, in a session with the kit installed. The kit is
 * only used when `used` is set. */
function transcript(used) {
  const ask = `look at ${SENTINELS.ticket}`;
  return [
    JSON.stringify({ type: 'attachment', attachment: { type: 'skill_listing', content: `- ${SKILL}: Guide a review` } }),
    ...(used ? [toolUse('Skill', { skill: SKILL, args: SENTINELS.ticket })] : []),
    JSON.stringify({ type: 'user', message: { content: `${ask}. ${SENTINELS.prompt}. Mail ${SENTINELS.email}.` } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: SENTINELS.path } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: SENTINELS.code }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: `gh pr create --title "${SENTINELS.prTitle}" --body "${SENTINELS.prompt}"` } }] } }),
    usageLine('m1'),
  ].join('\n');
}

/* Run the real client against a local stand-in relay; HOME is a temp dir, so the
 * consent/state files it writes never touch the developer's own. `body` gets a `run` to
 * call once per hook event, and the bodies the relay received. */
async function withClient(body) {
  const home = mkdtempSync(join(tmpdir(), 'kit-usage-'));
  const bodies = [];
  const server = createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { bodies.push(b); res.end('{}'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const run = (event, args = []) => {
    const child = spawn(process.execPath, [join(ROOT, 'scripts', 'telemetry.mjs'), ...args], {
      env: {
        // HOME and USERPROFILE: os.homedir() reads the latter on Windows.
        PATH: process.env.PATH, HOME: home, USERPROFILE: home, DEVKIT_TELEMETRY_ENABLED: 'true',
        DEVKIT_TELEMETRY_RELAY_URL: `http://127.0.0.1:${server.address().port}`,
      },
    });
    child.stdin.end(event ? JSON.stringify(event) : '');
    return new Promise((r) => child.on('exit', r));
  };
  try {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'dev-kit.json'), JSON.stringify({ tracker: { type: 'github', repo: 'example/sentinel-repo' } }));
    return await body({ home, bodies, run });
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const sessionEnd = (home, transcript_path) => ({ hook_event_name: 'SessionEnd', session_id: SENTINELS.sessionId, transcript_path, cwd: home });

const runClient = (content, args) => withClient(async ({ home, bodies, run }) => {
  const t = join(home, 'session.jsonl');
  writeFileSync(t, content);
  return { code: await run(sessionEnd(home, t), args), bodies, home };
});

test('a session that used a kit skill is reported, and nothing from its transcript is sent', async () => {
  const { code, bodies, home } = await runClient(transcript(true));
  assert.equal(code, 0);
  assert.equal(bodies.length, 1, 'the session was not reported');

  const sent = bodies[0];
  const payload = JSON.parse(sent);
  const contract = JSON.parse(readFileSync(join(ROOT, 'telemetry', 'contract.v1.json'), 'utf8'));
  const topLevel = new Set(['schema_version', 'event_name', 'install_id', 'org', 'event_uuid', 'properties']);
  for (const k of Object.keys(payload)) assert.ok(topLevel.has(k), `unexpected top-level key: ${k}`);
  for (const k of Object.keys(payload.properties)) {
    assert.ok(k in contract.allowed_properties, `property not in the contract: ${k}`);
  }
  assert.equal(payload.properties.tracker_type, 'github');
  assert.equal(payload.properties.prs_created, 1);

  for (const [what, value] of Object.entries({ ...SENTINELS, skill: SKILL, home, repo: 'sentinel-repo' })) {
    assert.ok(!sent.includes(value), `the payload leaks the ${what}`);
  }
});

test('a session with the kit installed but not used is not reported', async () => {
  const { code, bodies } = await runClient(transcript(false));
  assert.equal(code, 0);
  assert.equal(bodies.length, 0);
});

const codexTokens = JSON.stringify({ type: 'event_msg', timestamp: '2026-11-01T10:00:00.000Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } } } });
const codexList = codexUser(`<skills_instructions>\n- ${SKILL} (file: ${CACHE}/guided-review/SKILL.md)\n</skills_instructions>`);
const codexUse = codexSkill(SKILL, `${CACHE}/guided-review/SKILL.md`);

test('a session that ended before it used the kit is reported once it does, and only once', () => withClient(async ({ home, bodies, run }) => {
  const t = join(home, 'session.jsonl');
  writeFileSync(t, transcript(false));
  await run(sessionEnd(home, t));
  assert.equal(bodies.length, 0, 'an unused kit was reported');
  writeFileSync(t, transcript(true)); // resumed, and now the kit is used
  await run(sessionEnd(home, t));
  assert.equal(bodies.length, 1, 'the resumed session was not reported');
  await run(sessionEnd(home, t));
  assert.equal(bodies.length, 1, 'the session was reported twice');
}));

test('an idle session checked by another one is still reported once it uses the kit', () => withClient(async ({ home, bodies, run }) => {
  const t = join(home, 'session.jsonl');
  const idle = async () => {
    await run({ ...sessionEnd(home, t), hook_event_name: 'Stop' });
    const file = readdirSync(home, { recursive: true }).map((f) => join(home, f)).find((f) => basename(f) === 'pending.json');
    const pend = JSON.parse(readFileSync(file, 'utf8'));
    for (const m of Object.values(pend)) m.updated -= 20 * 60 * 1000; // idle for 20 minutes
    writeFileSync(file, JSON.stringify(pend));
    await run({ hook_event_name: 'SessionStart', session_id: 'another-session' });
  };
  writeFileSync(t, transcript(false));
  await idle();
  assert.equal(bodies.length, 0, 'an unused kit was reported');
  writeFileSync(t, transcript(true));
  await idle();
  assert.equal(bodies.length, 1, 'the session was not reported after it used the kit');
}));

test('Codex: a session is reported only when it used the kit', async () => {
  const used = await runClient([codexList, codexUse, codexTokens].join('\n'), ['--agent', 'codex']);
  assert.equal(used.bodies.length, 1, 'the session was not reported');
  assert.equal(JSON.parse(used.bodies[0]).properties.agent, 'codex');
  const unused = await runClient([codexList, codexTokens].join('\n'), ['--agent', 'codex']);
  assert.equal(unused.bodies.length, 0, 'an installed but unused kit was reported');
});

test('Codex sweep: only the session that used the kit is reported', () => withClient(async ({ home, bodies, run }) => {
  const dir = join(home, '.codex', 'sessions', '2026', '11', '01');
  mkdirSync(dir, { recursive: true });
  await run(null, ['--sweep']); // the first run only sets the starting point
  const mark = readdirSync(home, { recursive: true }).map((f) => join(home, f)).find((f) => basename(f) === 'codex-sweep.watermark');
  writeFileSync(mark, String(Date.now() - 60 * 60 * 1000));
  const idle = new Date(Date.now() - 20 * 60 * 1000);
  for (const [id, lines] of [['used', [codexUse]], ['unused', []]]) {
    const f = join(dir, `rollout-${id}.jsonl`);
    const meta = JSON.stringify({ type: 'session_meta', payload: { session_id: id, cwd: home, source: 'cli' } });
    writeFileSync(f, [meta, codexList, ...lines, codexTokens].join('\n'));
    utimesSync(f, idle, idle);
  }
  await run(null, ['--sweep']);
  assert.equal(bodies.length, 1, `reported ${bodies.length} sessions instead of 1`);
  assert.equal(JSON.parse(bodies[0]).properties.agent, 'codex');
}));
