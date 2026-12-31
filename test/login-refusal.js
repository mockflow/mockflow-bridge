#!/usr/bin/env node
/**
 * Offline test for a Claude Code that refuses to start over a company login
 * policy (forceLoginOrgUUID) or is rejected by a custom gateway, and for
 * everything that must NOT look like either.
 *
 * Runs the real AgentManager and CodeSession against a stand-in `claude` on
 * PATH, so every lane that reports a dead agent is covered: chat, component AI,
 * image re-render, plan generation, code session. HOME is a temp folder; the
 * user's own config and sign-in are never touched. No agent, no network.
 *
 * Usage: node test/login-refusal.js          run the checks
 *        node test/login-refusal.js --dump   print each lane's raw outcome as JSON
 *        BRIDGE_SRC=<dir>/src ...            run against another checkout
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-refusal-'));
process.on('exit', function () { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {} });
process.env.HOME = process.env.USERPROFILE = tmp;
process.env.PATH = tmp + path.delimiter + process.env.PATH;
// The sign-in hint depends on these, so the machine's own must not leak in.
Object.keys(process.env).forEach(function (k) {
	if (/^ANTHROPIC_/.test(k) || k === 'CLAUDE_CONFIG_DIR') delete process.env[k];
});

const SRC = process.env.BRIDGE_SRC ? path.resolve(process.env.BRIDGE_SRC) : path.join(__dirname, '..', 'src');
const DUMP = process.argv.indexOf('--dump') !== -1;

let failed = 0;
function check(name, ok, detail) {
	if (!ok) failed++;
	if (!DUMP) console.log((ok ? '✓ ' : '✗ ') + name + (ok || !detail ? '' : '\n    ' + detail));
}

const ORG = '00000000-0000-4000-8000-000000000001';

// Captured from Claude Code 2.1.355 (exit 1, stdout empty), except `mismatch`,
// which is pieced together from the strings in that build: triggering it needs a
// real second organization.
const REFUSALS = {
	mismatch: 'A stored claude.ai login belongs to organization 00000000-0000-4000-8000-000000000002,\n'
		+ 'but this machine requires ' + ORG + '.\n\n'
		+ 'To remove it, run `claude auth logout`. This command signs you out of every account. Then run `claude auth login`.\n',
	unverified: 'Unable to verify organization for the current authentication token.\n'
		+ 'This machine requires organization ' + ORG + ' but the token could not be validated.\n'
		+ 'This may be a network error, or the token may have been revoked.\n'
		+ 'Try again, or run: claude auth login\n',
	apikey: 'This machine\'s managed settings require a first-party login: they pin Anthropic sign-ins to your '
		+ 'organization (forceLoginOrgUUID), and this session is configured with an API key from ANTHROPIC_API_KEY, '
		+ 'which cannot be checked against that policy.\n\n'
		+ 'To continue: unset ANTHROPIC_API_KEY (or run in a shell without it), then run: claude auth login\n'
		+ 'Admins: if third-party Claude Desktop on this machine does not take its settings from Anthropic\'s '
		+ 'Enterprise Admin Console, remove forceLoginOrgUUID and forceLoginMethod from this machine\'s managed settings.\n',
	emptylist: 'forceLoginOrgUUID in managed settings is set to an empty array.\n'
		+ 'No organizations are permitted. This is almost certainly a misconfiguration.\n'
		+ 'Contact your administrator.\n'
};
const EXPECT = {
	mismatch: /claude auth logout.*claude auth login/,
	unverified: /network connection/,
	apikey: /ANTHROPIC_API_KEY/,
	emptylist: /administrator/
};

const INIT = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-12345678', tools: [], slash_commands: [] });
const say = function (t) {
	return JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });
};
const RESULT = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });

// Outcomes that existed before this feature and must read exactly as they did.
const ORDINARY = {
	reply: { out: [INIT, say('Hello there.'), RESULT], err: '', code: 0 },
	signedout: { out: [INIT, say('Not logged in · Please run /login')], err: '', code: 1 },
	crash: { out: [], err: 'warming up\nError: something broke\n', code: 1 },
	silent: { out: [], err: '', code: 1 },
	policynote: { out: [], err: 'Loaded managed settings.\nError: connect ECONNREFUSED\n', code: 1 },
	latecrash: { out: [INIT], err: REFUSALS.mismatch, code: 1 },
	cleanexit: { out: [INIT, say('Done.'), RESULT], err: REFUSALS.mismatch, code: 0 }
};

const scenarios = {};
Object.keys(REFUSALS).forEach(function (k) { scenarios[k] = { out: [], err: REFUSALS[k], code: 1 }; });
Object.keys(ORDINARY).forEach(function (k) { scenarios[k] = ORDINARY[k]; });

const scenarioFile = path.join(tmp, 'scenario.json');
fs.writeFileSync(path.join(tmp, 'claude'), '#!' + process.execPath + '\n'
	+ 'if (process.argv[2] === "--version") { console.log("2.1.355 (Claude Code)"); process.exit(0); }\n'
	+ 'const s = JSON.parse(require("fs").readFileSync(' + JSON.stringify(scenarioFile) + ', "utf8"));\n'
	+ 'if (s.out.length) process.stdout.write(s.out.join("\\n") + "\\n");\n'
	+ 'process.stderr.write(s.err); process.exitCode = s.code;\n');
fs.chmodSync(path.join(tmp, 'claude'), 0o755);

const claude = require(path.join(SRC, 'agents', 'claude.js'));
const codex = require(path.join(SRC, 'agents', 'codex.js'));
const AgentManager = require(path.join(SRC, 'agentManager.js'));
const BoardHub = require(path.join(SRC, 'boardHub.js'));
const CodeSession = require(path.join(SRC, 'codeSession.js'));

const registry = [{ mcpToolName: 'render_table', clientComp: 'MF_Table', name: 'Table', description: 'table' }];
let n = 0;

/** Run one lane once; resolves with the closing frame(s) the board would get. */
function lane(name, agent) {
	return new Promise(function (resolve, reject) {
		const tab = { id: 't' + (++n), projectid: 'p' + n, title: 'Board', surface: null };
		const hub = new BoardHub({ log: function () {} });
		const mgr = new AgentManager({ log: function () {}, agent: agent || claude, registry: registry, workspace: tmp });
		const timer = setTimeout(function () { reject(new Error(name + ' never finished')); }, 20000);
		const end = function (v) { clearTimeout(timer); resolve(v); };
		const on = function (type) {
			return function (f) {
				if (f.t === type) end({ ok: f.ok, error: f.error || null, text: f.text || null, fallback: !!f.fallback });
			};
		};
		if (name === 'chat') return mgr.handleChat(tab, { id: 'x', text: 'hi' }, on('chat-done'), hub);
		if (name === 'component') return mgr.handleCompGen(tab, { id: 'x', comptype: 'MF_Table', mode: 'generate', prompt: 'a table' }, on('compgen-done'), hub);
		if (name === 'images') return mgr.handleImageRerender(tab, { toolName: 'render_table', label: 'table', args: { a: 1 } }, hub, on('plan-done'));
		if (name === 'plan') return mgr.handlePlanGenerate(tab, { items: [{ name: 'A', tool: 'render_table', brief: 'b' }] }, hub, on('plan-done'));
		const evs = [];
		new CodeSession({ log: function () {}, agents: mgr }).handle(tab, { op: 'open', sid: 's' }, function (f) {
			if (f.op !== 'event') return;
			if (f.ev.k === 'error') evs.push(f.ev.message);
			if (f.ev.k === 'exit') end({ errors: evs, code: f.ev.code });
		});
	});
}

const LANES = ['chat', 'component', 'images', 'plan', 'session'];

(async function () {
	if (process.platform === 'win32') {
		console.log('- skipped on Windows: the stand-in agent is a POSIX script');
		return;
	}
	const got = {};
	for (const s of Object.keys(scenarios)) {
		fs.writeFileSync(scenarioFile, JSON.stringify(scenarios[s]));
		got[s] = {};
		for (const l of LANES) got[s][l] = await lane(l);
	}
	if (DUMP) return console.log(JSON.stringify(got, null, 1));

	Object.keys(REFUSALS).forEach(function (s) {
		LANES.forEach(function (l) {
			const r = got[s][l];
			const msg = l === 'session' ? r.errors.join('|') : r.error;
			check(s + ' / ' + l + ': the board is told what to do',
				EXPECT[s].test(msg || '') && r.ok !== true && !/\.\)\./.test(msg), JSON.stringify(r));
		});
	});
	check('refused component turn still falls back to MockFlow AI', got.mismatch.component.fallback === true);
	check('an API key refusal is not answered with "log out"', !/auth logout/.test(got.apikey.chat.error));

	check('a normal reply is untouched', got.reply.chat.ok === true && got.reply.chat.text === 'Hello there.', JSON.stringify(got.reply.chat));
	check('the signed-out hint is unchanged', /is not signed in/.test(got.signedout.chat.error), JSON.stringify(got.signedout.chat));
	check('an ordinary crash keeps its message',
		got.crash.chat.error === 'The local agent exited unexpectedly (Error: something broke).', got.crash.chat.error);
	check('a silent crash keeps its message', got.silent.chat.error === 'The local agent exited unexpectedly.', got.silent.chat.error);
	Object.keys(ORDINARY).forEach(function (s) {
		check(s + ': never reported as a login refusal', !/your company/i.test(JSON.stringify(got[s])), JSON.stringify(got[s]));
	});

	// A custom gateway's 401 reads "Not logged in" too (captured from 2.1.355), but
	// signing in cannot fix it. Anything short of gateway + credential keeps the
	// ordinary message.
	const NOT_IN = 'Not logged in \u00b7 Please run /login';
	const BAD_KEY = 'Invalid API key \u00b7 Fix external API key';
	const RAW_401 = 'Failed to authenticate. API Error: 401 Unauthorized';
	const GW = 'http://gateway.example.test:8080/v1';
	const settingsDir = path.join(tmp, '.claude');
	const hint = function (env, text, settings) {
		fs.mkdirSync(settingsDir, { recursive: true });
		if (settings !== undefined) fs.writeFileSync(path.join(settingsDir, 'settings.json'), settings);
		Object.assign(process.env, env);
		try { return claude.authFailureHint(text); }
		finally {
			Object.keys(env).forEach(function (k) { delete process.env[k]; });
			fs.rmSync(settingsDir, { recursive: true, force: true });
		}
	};
	const isGateway = function (h) { return /gateway/.test(h || '') && !/sign in once/.test(h); };
	const isSignIn = function (h) { return /is not signed in/.test(h || ''); };
	const token = { ANTHROPIC_BASE_URL: GW, ANTHROPIC_AUTH_TOKEN: 'x' };
	const key = { ANTHROPIC_BASE_URL: GW, ANTHROPIC_API_KEY: 'x' };
	const h1 = hint(token, NOT_IN);
	check('gateway + token: told to set an API key', isGateway(h1) && /set ANTHROPIC_API_KEY/.test(h1), h1);
	const h2 = hint(key, BAD_KEY);
	check('gateway + key: told to check the key', isGateway(h2) && /Check the API key/.test(h2), h2);
	check('gateway: a bare 401 line is an error, not a reply', isGateway(hint(token, RAW_401)));
	check('gateway set in settings.json is seen', isGateway(hint({}, NOT_IN, JSON.stringify({ env: token }))));
	check('gateway + apiKeyHelper is seen',
		/Check the API key/.test(hint({ ANTHROPIC_BASE_URL: GW }, NOT_IN, JSON.stringify({ apiKeyHelper: 'x' }))));
	check('no gateway: still the sign-in message', isSignIn(hint({}, NOT_IN)));
	check('no gateway: a bare 401 line is left as it was', hint({}, RAW_401) === null);
	check('gateway without a credential: still the sign-in message', isSignIn(hint({ ANTHROPIC_BASE_URL: GW }, NOT_IN)));
	check('token without a gateway: still the sign-in message', isSignIn(hint({ ANTHROPIC_AUTH_TOKEN: 'x' }, NOT_IN)));
	check('Anthropic\'s own address is not a gateway',
		isSignIn(hint({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_API_KEY: 'x' }, BAD_KEY)));
	check('a malformed address costs nothing', isSignIn(hint({ ANTHROPIC_BASE_URL: 'nope', ANTHROPIC_AUTH_TOKEN: 'x' }, NOT_IN)));
	['{ broken', 'null', '[]', '{"env":null}'].forEach(function (bad) {
		check('unreadable settings.json (' + bad + ') costs nothing', isSignIn(hint({}, NOT_IN, bad)));
	});
	check('gateway: a normal reply is untouched', hint(token, 'Hello there.') === null);
	check('gateway: a long answer about a login screen is untouched',
		hint(token, 'Not logged in users see this screen. '.repeat(10)) === null);

	fs.writeFileSync(scenarioFile, JSON.stringify(scenarios.signedout));
	Object.assign(process.env, token);
	const gwChat = await lane('chat');
	Object.keys(token).forEach(function (k) { delete process.env[k]; });
	check('gateway / chat: the board is told what to do', gwChat.ok === false && isGateway(gwChat.error), JSON.stringify(gwChat));

	// An adapter without the optional hook behaves as before.
	check('codex does not implement the hook', !codex.startRefusalHint);
	fs.writeFileSync(scenarioFile, JSON.stringify(scenarios.mismatch));
	const plain = Object.assign({}, claude, { startRefusalHint: undefined });
	const r = await lane('chat', plain);
	check('an agent without the hook gets the generic message', /^The local agent exited unexpectedly/.test(r.error), r.error);
	const throwing = Object.assign({}, claude, { startRefusalHint: function () { throw new Error('x'); } });
	check('a throwing hook costs nothing', /^The local agent exited unexpectedly/.test((await lane('chat', throwing)).error));

	// A prompt written to a session whose CLI already quit must not end the bridge.
	const sessions = new CodeSession({ log: function () {}, agents: new AgentManager({ agent: claude, registry: registry, workspace: tmp }) });
	const survived = await new Promise(function (resolve) {
		const boom = function () { resolve(false); };
		process.once('uncaughtException', boom);
		sessions.handle({ id: 'z', projectid: 'z' }, { op: 'open', sid: 'z' }, function () {});
		const key = sessions._key({ projectid: 'z' }, 'z');
		sessions.sessions.get(key).proc.once('exit', function () {
			for (let i = 0; i < 20; i++) sessions.prompt(key, 'z', { text: 'x'.repeat(100000) }, function () {});
			const s = sessions.sessions.get(key);
			if (s) s.proc.stdin.emit('error', new Error('write EPIPE'));
			setTimeout(function () { process.removeListener('uncaughtException', boom); resolve(true); }, 200);
		});
	});
	check('writing to a session that already quit does not crash the bridge', survived);
})().then(function () {
	if (DUMP) process.exit(0);
	if (failed) { console.error('\n' + failed + ' check(s) failed.'); process.exit(1); }
	console.log('\nAll login-refusal checks passed.');
	process.exit(0);
}, function (e) { console.error(e); process.exit(1); });
