/*
 * kit-usage — did this session use the kit?
 *
 * Telemetry reports a session only when it did. Having the kit installed puts its name in
 * every transcript (the host lists the available skills and agents), so a mention proves
 * nothing. This looks for the record a host writes when a kit command, skill, or agent
 * starts. All of them carry the plugin's name, so a new component needs no change here.
 *
 * Only a yes or no comes out. Nothing from the transcript is sent (see TELEMETRY.md).
 */
const PLUGIN = 'fullstack-dev-kit';
const isKit = (name) => typeof name === 'string' && name.startsWith(`${PLUGIN}:`);

const blocks = (content) => (Array.isArray(content) ? content : [{ type: 'text', text: content }]);

// Claude Code: a typed command (a user message that opens with its command tags), a Skill
// call, or a subagent launch.
const COMMAND = /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/?([^<\s]+)/;
const claudeStart = (o) => blocks(o?.message?.content).some((b) => (b?.type === 'tool_use'
  ? (b.name === 'Skill' && isKit(b.input?.skill)) || isKit(b.input?.subagent_type)
  : o.type === 'user' && b?.type === 'text' && isKit(String(b.text).match(COMMAND)?.[1])));

// Codex: the skill it loads into the conversation, or a tool call that opens a kit SKILL.md
// (how the model starts a skill by itself). Newer models make those calls from the code they
// pass to `exec`. A command that mentions the kit's folder and a SKILL.md for another reason
// looks the same, so it counts too.
const CODEX_SKILL = /^\s*<skill>\s*<name>([^<]*)<\/name>\s*<path>([^<]*)<\/path>/;
const KIT_FOLDER = /fullstack-dev-kit[\\/]/;
const SKILLS_READ = /\bskills(?:__|\.)read\b/;
const opensKitSkill = (text) => text.includes('SKILL.md') && KIT_FOLDER.test(text);
const codexStart = (o) => {
  const p = o?.payload;
  if (p?.type === 'function_call') {
    const args = String(p.arguments);
    return opensKitSkill(args) || (p.namespace === 'skills' && p.name === 'read' && args.includes(PLUGIN));
  }
  if (p?.type === 'custom_tool_call') { // a direct apply_patch is an edit, not a use
    const code = String(p.input);
    return p.name === 'exec' && (opensKitSkill(code) || (SKILLS_READ.test(code) && code.includes(PLUGIN)));
  }
  return p?.type === 'message' && p.role === 'user' && blocks(p.content).some((b) => {
    const [, name, path = ''] = String(b?.text).match(CODEX_SKILL) || [];
    return isKit(name) || opensKitSkill(path);
  });
};

/**
 * True when a kit command, skill, or agent started in the session.
 * @param {string[]} lines  JSONL lines of the transcript/rollout.
 * @param {'claude-code'|'codex'} agent  which host produced the transcript.
 */
export function usedKit(lines, agent) {
  const started = agent === 'codex' ? codexStart : claudeStart;
  return lines.some((line) => {
    if (!line.includes(PLUGIN)) return false; // cheap: most lines are never parsed
    try { return started(JSON.parse(line)); } catch { return false; }
  });
}
