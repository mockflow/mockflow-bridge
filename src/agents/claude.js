/**
 * Claude Code adapter.
 *
 * Everything specific to the `claude` CLI lives here: how to detect it, how to
 * turn one turn into a command line, and how to read its stream-json output.
 * agentManager owns the orchestration around this (sessions, attachments,
 * capture arming, timeline bookkeeping, fallback) and knows none of these flags.
 *
 * This is the reference implementation of the adapter contract - see
 * src/agents/index.js for the contract itself.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../config');
const folderTrust = require('../folderTrust');
const { spawnCli, spawnCliSync } = require('./spawnPortable');

const BIN = 'claude';

let writeSeq = 0;

/**
 * The bridge's MCP endpoint, as a config file this CLI can be pointed at.
 *
 * When a projectid is given the URL is board-scoped (/mcp/<token>/<projectid>), so
 * the daemon routes this turn's draws to THAT board and a concurrent turn on another
 * tab cannot redirect them. The config is written to a per-board filename so two
 * concurrent turns never clobber each other's file. Without a projectid it is the
 * plain /mcp/<token> endpoint (external agents, the CLI-wiring hint).
 */
// sid: a Claude Code Session component; its calls carry it as ?session=, so the
// endpoint can tell them from a Mida turn on the same board.
function mcpConfigPath(projectid, sid) {
	let token = '';
	try { token = fs.readFileSync(config.MCP_TOKEN_FILE, 'utf8').trim(); } catch (e) {}
	const suffix = (projectid ? '/' + encodeURIComponent(String(projectid)) : '')
		+ (sid ? '?session=' + encodeURIComponent(String(sid)) : '');
	const cfg = {
		mcpServers: {
			mockflow: { type: 'http', url: 'http://127.0.0.1:' + config.PORT + '/mcp/' + token + suffix }
		}
	};
	const fileSuffix = (projectid ? '-' + String(projectid).replace(/[^\w.-]/g, '_') : '')
		+ (sid ? '-session-' + String(sid).replace(/[^\w.-]/g, '_').slice(0, 80) : '');
	const p = path.join(config.HOME_DIR, 'bridge-agent-mcp' + fileSuffix + '.json');
	fs.mkdirSync(config.HOME_DIR, { recursive: true });
	// Written through a temp file and renamed into place: turns on the SAME board
	// share this path (the items of a board plan are rendered several at a time),
	// and a plain write truncates first - so a turn starting up could read a file
	// another turn was half way through writing and come up with no board tools.
	// The content is identical either way; the rename is what makes it atomic.
	const tmp = p + '.' + process.pid + '.' + (writeSeq++) + '.tmp';
	fs.writeFileSync(tmp, JSON.stringify(cfg, null, '\t'));
	try { fs.renameSync(tmp, p); }
	catch (e) { fs.writeFileSync(p, JSON.stringify(cfg, null, '\t')); try { fs.unlinkSync(tmp); } catch (e2) {} }
	return p;
}

// Settings files in a project can run commands as soon as Claude starts, so only
// a folder the user trusts gets to load them.
function settingSources(cwd) {
	return folderTrust.isTrusted(cwd) ? [] : ['--setting-sources', 'user'];
}

let _available = null;

/**
 * How this user's Claude Code authenticates to a custom gateway: 'token', 'key',
 * or null when there is no gateway or no credential for one (then "not logged in"
 * means what it says). Reads what the CLI itself reads: the environment the turn
 * inherits, with the user's settings.json `env` applied over it. Settings in other
 * places are not looked for; missing them only keeps the ordinary message.
 */
function gatewayCredential() {
	let settings = {};
	try {
		const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
		settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) || {};
	} catch (e) {}
	const env = Object.assign({}, process.env, settings.env);
	let host = '';
	try { host = new URL(env.ANTHROPIC_BASE_URL).hostname; } catch (e) { return null; }
	if (!host || /(^|\.)anthropic\.com$/i.test(host)) return null;
	if (env.ANTHROPIC_API_KEY || settings.apiKeyHelper) return 'key';
	return env.ANTHROPIC_AUTH_TOKEN ? 'token' : null;
}

// What a session shared on a board may use. Grep and Glob are named so searching
// code needs no shell command, which would ask every time.
const SHARED_SESSION_TOOLS = 'Task,AskUserQuestion,EnterPlanMode,ExitPlanMode,Read,Grep,Glob,Edit,Write,NotebookEdit,Bash,WebFetch,WebSearch,TodoWrite,Skill';

// Files that hold secrets. Everyone on the board sees what is read, so these stay closed.
const SECRET_FILES = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.jks', '**/*.keystore',
	'**/id_rsa*', '**/id_ed25519*', '**/id_ecdsa*', '**/.npmrc', '**/.netrc', '**/.pgpass', '**/.git-credentials',
	'**/credentials', '**/credentials.json', '**/secrets.json', '**/secrets.yml', '**/secrets.yaml',
	'~/.ssh/**', '~/.aws/**', '~/.gnupg/**', '~/.kube/**', '~/.docker/config.json', '~/.config/gcloud/**', '~/.claude/.credentials.json', '~/.mockflow/**'];

const SHARED_SESSION_RULES = {
	ask: ['Edit', 'Write', 'NotebookEdit', 'Bash', 'WebFetch'],
	deny: SECRET_FILES.map(function(p) { return 'Read(' + p + ')'; }),
	defaultMode: 'default',
	disableBypassPermissionsMode: 'disable'
};

module.exports = {
	id: 'claude',
	// Loads settings from the workspace folder, so the daemon asks about it first.
	usesFolderSettings: true,
	label: 'Claude Code',

	// The CLI version this adapter's flags and parser were last verified against
	// on a real board. detect() reads the installed version; agents/health.js
	// warns at startup when it is newer. Bump this after re-running test/fake-*.js.
	testedVersion: '2.1.340',

	// Flags a turn depends on, checked against `claude --help` at startup
	// (agents/health.js). Needles verified present in 2.1.226, 2.1.263 and 2.1.340 - not guessed.
	// Critical = generation produces nothing; optional = a feature is lost.
	capabilityProbe: {
		bin: BIN,
		help: ['--help'],
		requires: [
			{ needle: '--output-format', critical: true, label: 'stream-json output (the bridge cannot read a turn without it)' },
			{ needle: '--mcp-config', critical: true, label: 'MCP wiring (without it the agent has no board tools)' },
			{ needle: '--print', critical: true, label: 'headless prompt mode (-p)' },
			{ needle: '--setting-sources', critical: true, label: 'keeping a project\'s own settings out until its folder is trusted' },
			{ needle: '--allowedTools', critical: false, label: 'per-turn tool allowlist' },
			{ needle: '--append-system-prompt', critical: false, label: 'persona / system prompt' },
			{ needle: '--add-dir', critical: false, label: 'attachments & workspace file reading' },
			{ needle: '--resume', critical: false, label: 'multi-turn session memory' },
			{ needle: '--include-partial-messages', critical: false, label: 'live drawing progress' }
		]
	},

	/**
	 * What the orchestrator may rely on. Anything false here has a documented
	 * fallback in agentManager, so a weaker CLI degrades instead of breaking.
	 */
	capabilities: {
		streamsPartialText: true,   // text arrives incrementally
		textChunks: 'block',        // whole blocks, joined with a blank line
		announcesToolsEarly: true,  // a tool is named before it runs
		restrictTools: 'per-run',   // an allowlist can be passed per turn
		resume: 'by-id',            // sessions resume by an id we captured
		systemPrompt: 'flag',       // per-turn instructions ride a flag
		// --append-system-prompt is applied on every run, --resume included, so a
		// turn's own instructions really are its own (contrast codex).
		systemPromptPerTurn: true,
		extraDirs: true,            // extra readable directories per turn
		// -p reads the prompt from argv, but piped stdin is available to the turn as
		// context. On Windows that lets a large/multi-line prompt bypass the cmd.exe
		// command line (8191-char limit + newline breakage) - see agentManager._deliverPrompt.
		acceptsStdinPrompt: true,
		// Preferred large-prompt delivery on Windows: stage the prompt in a file and
		// have the agent read it with this tool. Unlike stdin it does not depend on the
		// pipe surviving the cmd.exe wrapper, and unlike an inline prompt nothing large
		// or multi-line rides the command line - see agentManager._deliverPrompt.
		promptFileTool: 'Read'
	},

	detect() {
		if (_available !== null) return _available;
		try {
			const r = spawnCliSync(BIN, ['--version'], { encoding: 'utf8' });
			_available = { available: r.status === 0, version: (r.stdout || '').trim() };
		} catch (e) {
			_available = { available: false, version: '' };
		}
		return _available;
	},

	installHint() {
		return 'Claude Code is not installed on this machine. Install it with: '
			+ 'npm i -g @anthropic-ai/claude-code, sign in once with `claude`, then try again.';
	},

	/**
	 * When Claude Code has no valid credentials it does not fail the turn: it
	 * answers with a short line like "Not logged in - Please run /login", which
	 * the board would otherwise show as Mida's reply. Recognise that so the
	 * orchestrator can surface a real "sign in first" message instead.
	 *
	 * Gated on a short reply so a genuine drawing answer that happens to mention
	 * a "/login" screen is never mistaken for the failure. Returns the message to
	 * show, or null when the text is a normal reply.
	 *
	 * A custom gateway that rejects the request (401/403) produces the very same
	 * "Not logged in" line, and there signing in does not help: since 2.1.353 a
	 * saved login key is no longer sent to it. Only the configuration tells the two
	 * apart - see gatewayCredential.
	 */
	authFailureHint(text) {
		const t = String(text || '').trim();
		if (!t || t.length > 200) return null;
		if (/please run\s*\/login|\bnot logged in\b|\binvalid api key\b|^failed to authenticate\b.*\b40[13]\b/i.test(t)) {
			const credential = gatewayCredential();
			if (credential) {
				return 'Your AI gateway (ANTHROPIC_BASE_URL) rejected Claude Code\'s credentials. '
					+ (credential === 'token'
						? 'If it needs an API key, set ANTHROPIC_API_KEY as well as ANTHROPIC_AUTH_TOKEN, '
						: 'Check the API key it was given, ')
					+ 'then start the bridge again from a terminal that has the new settings.';
			}
		}
		if (/please run\s*\/login/i.test(t) || /\bnot logged in\b/i.test(t)
			|| /\binvalid api key\b/i.test(t)) {
			return 'Claude Code is not signed in. Open a terminal, run `claude`, sign in once, '
				+ 'then start the bridge again with `mockflow-bridge`.';
		}
		return null;
	},

	/**
	 * The other sign-in failure: a company's managed settings pin Claude Code to
	 * its organization (forceLoginOrgUUID), and this login is not allowed. Here the
	 * CLI does NOT answer the turn - it exits 1 before any session starts, stdout
	 * empty, with a several-line explanation on stderr whose last line is often
	 * advice for administrators. So this reads the whole stderr text.
	 *
	 * The causes need different fixes, hence the order: a refused API key or token
	 * is not cured by logging out, and neither is a network failure. Returns null
	 * for anything unrecognised, which keeps the generic message.
	 */
	startRefusalHint(stderrText) {
		const t = String(stderrText || '').replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+/g, ' ');
		if (!/forceLogin(OrgUUID|Method)|this machine('s managed settings)? requires?\b|managed (policy )?settings/i.test(t)) return null;

		if (/no organizations are permitted|unable to read managed policy settings/i.test(t)) {
			return 'Claude Code could not start because of your company\'s managed settings on this machine. '
				+ 'Ask your administrator to check the Claude Code login policy.';
		}
		const cred = /API key from ([A-Z][A-Z0-9_]+)/.exec(t)
			|| /([A-Z][A-Z0-9_]+) environment variable provides a token/.exec(t);
		if (cred) {
			return 'Your company\'s settings do not allow the Claude Code credential in ' + cred[1] + '. '
				+ 'Remove that variable, run `claude auth login` with your work account, '
				+ 'then start the bridge again from a new terminal.';
		}
		if (/unable to verify organization/i.test(t)) {
			return 'Claude Code could not confirm that your login belongs to your company\'s organization. '
				+ 'Check your network connection and try again. If it keeps failing, open a terminal and '
				+ 'run `claude auth login` with your work account.';
		}
		if (/login belongs to (a different )?organization|claude auth logout/i.test(t)) {
			return 'Claude Code is signed in to an organization your company does not allow on this machine. '
				+ 'Open a terminal, run `claude auth logout`, then `claude auth login` with your work account, '
				+ 'and try again.';
		}
		return null;
	},

	/**
	 * How to point this CLI at the bridge when the user drives it themselves in a
	 * terminal. (In-editor turns need none of this - agentManager passes the MCP
	 * config per run.) Fallback only: a catalog that carries `agentWiring.claude`
	 * wins, so a syntax change ships without an npm publish - see src/catalog.js.
	 */
	mcpAddHint(endpoint) {
		return {
			title: 'Add to Claude Code:',
			lines: ['claude mcp add --transport http -s user mockflow ' + endpoint]
		};
	},

	/**
	 * One turn as a command line.
	 * turn: { prompt, systemPrompt, allowedTools, resume, extraDirs[], partialMessages }
	 * Returns { args, env } - env is empty here, other CLIs use it to carry config.
	 */
	buildArgs(turn) {
		const args = [
			'-p', turn.prompt,
			'--output-format', 'stream-json',
			'--verbose'
		];
		// Announces each tool as it starts, so the board shows "Drawing ..." while the
		// agent is still writing the call instead of after it.
		if (turn.partialMessages) args.push('--include-partial-messages');
		args.push('--mcp-config', mcpConfigPath(turn.projectid));
		args.push.apply(args, settingSources(turn.cwd));
		if (turn.allowedTools) args.push('--allowedTools', turn.allowedTools);
		if (turn.systemPrompt) args.push('--append-system-prompt', turn.systemPrompt);
		// Attachments live outside the workspace (and there may be no workspace at
		// all), so the agent needs those folders added to its readable set.
		(turn.extraDirs || []).forEach(function(dir) { if (dir) args.push('--add-dir', dir); });
		if (turn.resume) args.push('--resume', turn.resume);
		return { args: args, env: {} };
	},

	/**
	 * A long-lived interactive session (Claude Code Session component): prompts,
	 * permission answers and interrupts go in on stdin as stream-json, and every
	 * tool needing approval comes out as a can_use_tool control request.
	 * The board shares it with other people, so SHARED_SESSION_RULES win over the
	 * host's own allow rules, and only the mockflow MCP server is connected.
	 * askTools: board tools that spend the host's credits, so they ask as well.
	 * session: { projectid, sid, askTools[], resume, extraDirs[], systemPrompt }
	 */
	buildSessionArgs(session) {
		const args = [
			'-p',
			'--input-format', 'stream-json',
			'--output-format', 'stream-json',
			'--verbose',
			'--include-partial-messages',
			'--permission-prompt-tool', 'stdio',
			'--tools', SHARED_SESSION_TOOLS,
			'--settings', JSON.stringify({ permissions: Object.assign({}, SHARED_SESSION_RULES,
				{ ask: SHARED_SESSION_RULES.ask.concat(session.askTools || []) }) }),
			'--strict-mcp-config',
			'--mcp-config', mcpConfigPath(session.projectid, session.sid)
		].concat(settingSources(session.cwd));
		if (session.systemPrompt) args.push('--append-system-prompt', session.systemPrompt);
		(session.extraDirs || []).forEach(function(dir) { if (dir) args.push('--add-dir', dir); });
		if (session.resume) args.push('--resume', session.resume);
		return { args: args, env: {} };
	},

	spawn(args, opts) {
		return spawnCli(BIN, args, opts);
	},

	/**
	 * Whether a tool the agent reached for is one this turn is allowed to run,
	 * read off the same allowlist buildArgs was given. Keeps denied tools out of
	 * the board's timeline, where they would only ever resolve as red failures.
	 */
	isRunnableTool(toolName, allowedTools) {
		const name = String(toolName || '');
		if (!name) return false;
		const allowed = String(allowedTools || '').split(',');
		for (let i = 0; i < allowed.length; i++) {
			const a = allowed[i].trim();
			if (!a) continue;
			if (a === name) return true;
			if (a.slice(-1) === '*' && name.indexOf(a.slice(0, -1)) === 0) return true;
		}
		return false;
	},

	/**
	 * One line of stream-json to normalized events:
	 *   { type: 'session',   id }
	 *   { type: 'text',      text }        one assistant text block
	 *   { type: 'tool-start', id, name }
	 *   { type: 'tool-end',   id, ok }
	 * Unknown lines produce nothing. The caller decides what to do with each -
	 * the chat turn streams text, the component turn ignores it, and so on.
	 */
	parseLine(line) {
		let evt;
		try { evt = JSON.parse(line); } catch (e) { return []; }
		const out = [];

		if (evt.session_id) out.push({ type: 'session', id: evt.session_id });

		// The model that actually answered, so the editor can show it. The `system`
		// init event and every `assistant` event carry it; the manager keeps the
		// first it sees for the turn.
		if (evt.model) out.push({ type: 'model', id: evt.model });
		else if (evt.message && evt.message.model) out.push({ type: 'model', id: evt.message.model });

		// Partial stream: content_block_start names the tool as soon as the model
		// starts calling it. Without it the row only appears once the whole tool_use
		// block is written, which for the HTML tools means a long silent gap.
		if (evt.type === 'stream_event') {
			const sev = evt.event || {};
			if (sev.type === 'content_block_start' && sev.content_block
				&& sev.content_block.type === 'tool_use') {
				out.push({ type: 'tool-start', id: sev.content_block.id, name: sev.content_block.name });
			}
			return out;
		}

		if (evt.type === 'assistant') {
			const content = (evt.message && evt.message.content) || [];
			for (let i = 0; i < content.length; i++) {
				const block = content[i];
				if (block.type === 'text' && block.text) {
					out.push({ type: 'text', text: block.text });
				} else if (block.type === 'tool_use') {
					out.push({ type: 'tool-start', id: block.id, name: block.name });
				}
			}
		} else if (evt.type === 'user') {
			const ucontent = (evt.message && evt.message.content) || [];
			for (let j = 0; j < ucontent.length; j++) {
				const ublock = ucontent[j];
				if (ublock.type === 'tool_result') {
					out.push({ type: 'tool-end', id: ublock.tool_use_id, ok: !ublock.is_error });
				}
			}
		}
		return out;
	},

	/**
	 * Committed fixtures for the startup canary (agents/health.js). Each line is a
	 * real stream-json shape; `expect` is the normalized events it must still
	 * produce, in order. If a parseLine edit stops honouring one of these, boot
	 * fails loudly instead of a turn drawing nothing.
	 */
	selfTest: {
		lines: [
			{ line: '{"type":"system","subtype":"init","session_id":"sess_abc","model":"claude-opus-4-8"}',
				expect: ['session', 'model'] },
			{ line: '{"type":"assistant","message":{"model":"claude-opus-4-8","content":[{"type":"text","text":"Hello"}]}}',
				expect: ['model', 'text'] },
			{ line: '{"type":"assistant","message":{"model":"claude-opus-4-8","content":[{"type":"tool_use","id":"tu_1","name":"mcp__mockflow__render_wireframelite"}]}}',
				expect: ['model', 'tool-start'] },
			{ line: '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","id":"tu_1","name":"mcp__mockflow__render_wireframelite"}}}',
				expect: ['tool-start'] },
			{ line: '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","is_error":false}]}}',
				expect: ['tool-end'] }
		]
	}
};
