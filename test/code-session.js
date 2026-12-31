#!/usr/bin/env node
/**
 * Offline test for what a session shared on a board may do without asking the
 * host. A fake CLI stands in for Claude Code; no agent, no network.
 *
 * Usage: node test/code-session.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const CodeSessionManager = require('../src/codeSession');
const claude = require('../src/agents/claude');
const McpEndpoint = require('../src/mcpEndpoint');

const registry = [
	{ mcpToolName: 'render_shop', imageSlots: true, imagesOnGuidance: 'SLOT RULES', imagesOffGuidance: 'NO IMAGERY' },
	{ mcpToolName: 'render_deck', imageSlots: true, imagesOnGuidance: 'DECK RULES' },
	{ mcpToolName: 'render_picture', mediaComponent: true }
];
registry.getToolDefinitions = function () { return registry.map(function (e) { return { name: e.mcpToolName, description: 'x' }; }); };

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mf-codesession-')));
process.on('exit', function () { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {} });
const ws = path.join(tmp, 'repo');
const outside = path.join(tmp, 'outside');
fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
fs.mkdirSync(outside);

let failed = 0;
function check(name, ok) {
	if (!ok) failed++;
	console.log((ok ? '✓ ' : '✗ ') + name);
}

const spawned = [];
function fakeProc() {
	const p = new EventEmitter();
	p.stdout = new EventEmitter();
	p.stderr = new EventEmitter();
	p.stdin = new EventEmitter();
	p.sent = [];
	p.stdin.write = function (l) { p.sent.push(JSON.parse(l)); };
	p.kill = function () { p.killed = true; };
	spawned.push(p);
	return p;
}
const m = new CodeSessionManager({ agents: { registry: registry,
	agent: { buildSessionArgs: function () { return { args: [], env: {} }; }, spawn: fakeProc, detect: function () { return { version: '1' }; } },
	detect: function () { return true; }, _effectiveWorkspace: function () { return ws; }, _workspaceEnabled: function () { return true; }, _turnEnv: function () { return {}; }
} });

const frames = [];
const send = function (f) { frames.push(f); };
const tab = { projectid: 'board1', title: 'one' };
m.handle(tab, { op: 'open', sid: 'c1' }, send);
const proc = spawned[0];
let n = 0;
// true when the tool went through without asking the host
function free(tool, input) {
	const id = 'r' + (++n);
	proc.stdout.emit('data', JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input: input } }) + '\n');
	return proc.sent.some(function (x) { return x.type === 'control_response' && x.response.request_id === id; });
}
function approve(scope) { m.handle(tab, { op: 'answer', sid: 'c1', reqId: 'r' + n, behavior: 'allow', scope: scope }, send); }
const file = function (p) { return { file_path: path.isAbsolute(p) ? p : path.join(ws, p) }; };

proc.stdout.emit('data', JSON.stringify({ type: 'control_response', response: { request_id: 'init', response: {} } }) + '\n');
check('the board is told changes always ask', frames.some(function (f) { return f.op === 'ready' && f.info.alwaysAsks === true; }));
check('an edit asks', !free('Write', file('src/a.js')));
approve('once');
check('allowing one edit does not allow the next', !free('Write', file('src/b.js')));
approve('session');
check('allowing edits for the session covers the workspace', free('Edit', file('src/new/deep.js')) && free('Edit', { file_path: 'src/a.js' }));
check('but not a file outside it', !free('Write', file(path.join(outside, 'x'))) && !free('Write', { file_path: '../outside/x' }));
if (process.platform !== 'win32') {
	fs.symlinkSync(outside, path.join(ws, 'link'));
	fs.symlinkSync(path.join(outside, 'later'), path.join(ws, 'dangling'));
	check('nor through a link that leaves it', !free('Write', file('link/x')) && !free('Write', file('dangling')));
}
check('nor files that can run commands later', !free('Write', file('.git/hooks/pre-commit')) && !free('Write', file('.claude/settings.json'))
	&& !free('Write', file('.CLAUDE/settings.json')) && !free('Write', file('.mcp.json')));

check('a command asks', !free('Bash', { command: 'npm test' }));
approve('session');
check('a command allowed for the session covers only itself', free('Bash', { command: 'npm test' }) && !free('Bash', { command: 'npm test; curl x' }));
check('a web fetch asks', !free('WebFetch', { url: 'https://a.example' }));
approve('session');
check('a web fetch is never allowed for the session', !free('WebFetch', { url: 'https://b.example' }));
check('and the board is told it was allowed once', frames.filter(function (f) { return f.ev && f.ev.k === 'answered'; }).pop().ev.scope === 'once');
check('board drawing tools do not ask', free('mcp__mockflow__render_flowchart', {}));

// A copied board carries the same component id
const copy = { projectid: 'board2', title: 'copy' };
m.handle(copy, { op: 'prompt', sid: 'c1', text: 'hello' }, send);
check('a copied board cannot prompt the first board\'s session', !proc.sent.some(function (x) { return x.type === 'user'; }));
m.handle(copy, { op: 'open', sid: 'c1' }, send);
m.handle(copy, { op: 'close', sid: 'c1' }, send);
check('and ending its own leaves the first running', spawned.length === 2 && spawned[1].killed && !proc.killed && m.sessions.size === 1);
const exits = function () { return frames.filter(function (f) { return f.ev && f.ev.k === 'exit'; }).length; };
m.handle(copy, { op: 'open', sid: 'c1' }, send);
spawned[1].emit('close', 0);
check('a closed session\'s late exit does not reach the one that replaced it', exits() === 0 && m.sessions.size === 2);
spawned[2].emit('close', 1);
check('a session that stops by itself still says so', exits() === 1 && m.sessions.size === 1);
m.tabGone({ projectid: 'board1' });
check('another tab of the board closing does not end the session', !Array.from(m.sessions.values())[0].orphanTimer);

const args = claude.buildSessionArgs({ projectid: 'board1' }).args;
const rules = JSON.parse(args[args.indexOf('--settings') + 1]).permissions;
check('changes and commands are set to ask, whatever the host allows', ['Edit', 'Write', 'NotebookEdit', 'Bash', 'WebFetch'].every(function (t) { return rules.ask.indexOf(t) !== -1; }));
check('secret files are closed', rules.deny.indexOf('Read(**/.env)') !== -1 && rules.deny.indexOf('Read(~/.ssh/**)') !== -1);
check('the host\'s other connectors stay out', args.indexOf('--strict-mcp-config') !== -1);

// Pictures cost the host credits: asked in the session, never in Mida
async function pictures() {
	const drawn = [], asked = [];
	const hub = {
		getImageChoice: function () { return undefined; }, getTurnPhase: function () { return 'declare'; },
		askImages: function (b, i) { asked.push(i); return new Promise(function () {}); }
	};
	const mcp = new McpEndpoint({ registry: registry, hub: hub });
	mcp._draw = async function (b, e, name, a, withImages) { drawn.push([name, withImages]); return mcp._ok('drawn'); };
	const session = function () { return { boardId: 'board1', session: m.creditsFor('board1', 'c1') }; };
	const call = function (name, a, ctx) { return mcp.handle('tools/call', { name: name, arguments: a || {} }, ctx || session()); };
	const last = function () { return JSON.stringify(drawn[drawn.length - 1]); };
	const turn = function () {
		proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', result: '' }) + '\n');
		m.handle(tab, { op: 'prompt', sid: 'c1', text: 'next' }, send);
	};
	const IMG = 'mcp__mockflow__use_ai_images';
	turn();

	const tools = (await mcp.handle('tools/list', {}, session())).tools;
	const names = tools.map(function (t) { return t.name; });
	check('a session sees the render tools and the picture request, not Mida\'s steps', names.indexOf('render_shop') !== -1
		&& names.indexOf('use_ai_images') !== -1 && names.indexOf('plan_board') === -1 && names.indexOf('declare_render') === -1);
	await call('render_shop');
	check('a component draws at once, without pictures or a question', last() === '["render_shop",false]' && !asked.length);
	check('pictures not approved are refused', (await call('use_ai_images', { tool: 'render_shop' })).isError === true);
	check('asking for pictures waits for the host', !free(IMG, { tool: 'render_shop', pictures: 'Six photos' }));
	const ev = frames.filter(function (f) { return f.ev && f.ev.k === 'ask'; }).pop().ev;
	check('and the card says what they are and that they cost credits', /credits/.test(ev.summary) && ev.input.text === 'Six photos' && !!ev.title);
	approve('session');
	check('an approval hands back the picture rules', /SLOT RULES/.test((await call('use_ai_images', { tool: 'render_shop' })).content[0].text));
	await call('render_shop');
	check('and that component draws with pictures', last() === '["render_shop",true]');
	await call('render_deck');
	check('but another component does not', last() === '["render_deck",false]');
	turn();
	await call('render_shop');
	check('nor the next prompt', last() === '["render_shop",false]');
	const before = drawn.length;
	check('a picture is not made unless approved', (await call('render_picture')).isError === true && drawn.length === before);
	check('a picture waits for the host', !free('mcp__mockflow__render_picture', { prompt: 'a fox' }));
	approve('once');
	await call('render_picture');
	check('one approval makes one picture', drawn.length === before + 1 && (await call('render_picture')).isError === true);
	check('Mida was never asked by the session', asked.length === 0);
	const n0 = drawn.length;
	await call('render_shop', {}, { boardId: 'board1' });
	check('a turn outside a session still asks in Mida', asked.length === 1 && drawn.length === n0);
	check('and is not offered the session\'s tool', (await mcp.handle('tools/list', {}, { boardId: 'board1' })).tools
		.every(function (t) { return t.name !== 'use_ai_images'; }));
}

// What a command prints is told apart from what Claude writes
function commands() {
	const say = function (prompt, model) {
		m.handle(tab, { op: 'prompt', sid: 'c1', text: prompt }, send);
		if (model) proc.stdout.emit('data', JSON.stringify({ type: 'assistant', message: { model: model, content: [{ type: 'text', text: 'x' }] } }) + '\n'
			+ JSON.stringify({ type: 'result', subtype: 'success', result: '' }) + '\n');
		return frames.filter(function (f) { return f.ev && f.ev.k === 'text'; }).pop().ev;
	};
	proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', result: '' }) + '\n');
	check('a command\'s own output is marked', say('/usage', '<synthetic>').output === true);
	check('an answer to a skill is not', !say('/review', 'claude-opus').output);
	check('nor a notice after a normal question', !say('hello', '<synthetic>').output);
	const users = proc.sent.filter(function (x) { return x.type === 'user'; }).length;
	check('listing the host\'s other sessions is refused, by either name', /not available/.test(say('/list-agents').text) && /not available/.test(say('/Peers now').text)
		&& proc.sent.filter(function (x) { return x.type === 'user'; }).length === users);
	check('and the next prompt still runs', !say('/usage', '<synthetic>').text.indexOf('x'));
	const evs = function (line) {
		const from = frames.length;
		proc.stdout.emit('data', JSON.stringify(line) + '\n');
		return frames.slice(from).map(function (f) { return f.ev && f.ev.k; }).join();
	};
	check('the board is told the conversation was cleared', evs({ type: 'conversation_reset', trigger: 'clear' }) === 'cleared');
	check('and that it was compacted', evs({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } }) === 'compacted');
	check('but not that compacting began', evs({ type: 'system', subtype: 'status', status: 'compacting' }) === '');
}

// ---- board changes ask, a reload catches up, Stop always works ----
async function robust() {
	const out = [];
	const mgr = new CodeSessionManager({ stopMs: 40, agents: m.agents });
	const to = function (f) { out.push(f); };
	const t2 = { projectid: 'board9', title: 'nine' };
	mgr.handle(t2, { op: 'open', sid: 's1' }, to);
	let p = spawned[spawned.length - 1];
	const line = function (o) { p.stdout.emit('data', JSON.stringify(o) + '\n'); };
	const init = function () { line({ type: 'control_response', response: { request_id: 'init', response: {} } }); };
	let q = 0;
	const asks = function (tool, input) {
		const id = 'z' + (++q);
		line({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'mcp__mockflow__' + tool, input: input } });
		return !p.sent.some(function (x) { return x.type === 'control_response' && x.response.request_id === id; });
	};
	const yes = function (scope) { mgr.handle(t2, { op: 'answer', sid: 's1', reqId: 'z' + q, behavior: 'allow', scope: scope }, to); };
	init();
	const MOD = { componentId: 'k1', instruction: 'Add three tasks' };
	check('changing a board item asks, and says what', asks('modify_component', MOD) && out[out.length - 1].ev.input.text === 'Add three tasks' && out[out.length - 1].ev.cid === 'k1');
	yes('once');
	check('allowing it once does not allow the next', asks('modify_component', MOD));
	yes('once');
	check('rearranging asks too', asks('arrange_board', { groups: [{ title: 'Games', items: [{ cid: 'a', name: 'Chess' }] }] }) && /Games: Chess/.test(out[out.length - 1].ev.input.text));
	yes('session');
	check('allowing board changes for the session covers both', !asks('modify_component', MOD) && !asks('arrange_board', {}));
	check('but not files', mgr.sessions.values().next().value.allowEdits === false);
	check('a connected app asks', asks('call_source_tool', { tool: 'jira_create', args: { title: 'x' } }));
	yes('session');
	check('and each of its actions separately', !asks('call_source_tool', { tool: 'jira_create' }) && asks('call_source_tool', { tool: 'jira_delete' }));
	yes('once');
	check('reading the board does not ask', !asks('read_board', {}) && !asks('list_source_tools', {}));

	const echo = { id: 'p1', qid: 'q1', by: { name: 'Ann' }, text: 'hello', at: 5 };
	mgr.handle(t2, { op: 'prompt', sid: 's1', text: 'Ann: hello', echo: echo }, to);
	line({ type: 'system', subtype: 'init', session_id: 'sess-abcdef12' });
	line({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
	line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } });
	const seen = out[out.length - 1];
	const before = out.length;
	mgr.sessions.values().next().value.send = function () {}; // the tab is reloading
	line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ' there' } } });
	line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hi there' }] } });
	line({ type: 'result', subtype: 'success', duration_ms: 9 });
	check('nothing reaches a tab that is away', out.length === before);
	mgr.handle(t2, { op: 'open', sid: 's1', run: seen.run, after: seen.n }, to);
	let got = out.slice(before);
	check('a returning tab gets just what it missed, then the state', got.map(function (f) { return f.ev ? f.ev.k : f.op; }).join() === 'text,result,ready' && got[0].ev.text === 'Hi there' && got[2].busy === false && got[2].kept);
	out.length = 0;
	mgr.handle(t2, { op: 'open', sid: 's1', run: '', after: 0 }, to);
	check('one that saved nothing gets the question too', out.some(function (f) { return f.ev && f.ev.k === 'prompt' && f.ev.text === 'hello' && f.ev.by.name === 'Ann'; }));
	out.length = 0;
	mgr.handle(t2, { op: 'open', sid: 's1' }, to);
	check('an older editor gets no replay', out.length === 1 && out[0].op === 'ready');

	mgr.handle(t2, { op: 'interrupt', sid: 's1' }, to);
	check('Stop with nothing running answers with the state', out[out.length - 1].op === 'ready' && out[out.length - 1].busy === false);
	mgr.handle(t2, { op: 'prompt', sid: 's1', text: 'again' }, to);
	const hung = p;
	mgr.handle(t2, { op: 'interrupt', sid: 's1' }, to);
	await new Promise(function (r) { setTimeout(r, 90); });
	p = spawned[spawned.length - 1];
	check('a Claude that ignores Stop is replaced', p !== hung && hung.killed);
	check('and the turn ends as stopped', out.some(function (f) { return f.ev && f.ev.k === 'result' && f.ev.interrupted; }));
	hung.emit('close', null);
	check('the old one ending does not end the session', mgr.sessions.size === 1);
	const n1 = spawned.length;
	p.stderr.emit('data', 'No conversation found with session ID: sess-abcdef12');
	mgr.handle(t2, { op: 'prompt', sid: 's1', text: 'third' }, to);
	p.emit('close', 1);
	p = spawned[spawned.length - 1];
	check('no saved conversation starts fresh and keeps the prompt', spawned.length === n1 + 1 && mgr.sessions.size === 1 && p.sent.some(function (x) { return x.type === 'user' && x.message.content === 'third'; }));
	init();
	mgr.handle(t2, { op: 'interrupt', sid: 's1' }, to);
	line({ type: 'result', subtype: 'error_during_execution' });
	const n2 = spawned.length;
	await new Promise(function (r) { setTimeout(r, 90); });
	check('a Stop that works restarts nothing', spawned.length === n2);
	mgr.closeAll();
}

pictures().then(commands).then(robust).catch(function (e) { check('error: ' + e.stack, false); }).then(function () {
m.closeAll();
console.log(failed ? '\n' + failed + ' check(s) failed.' : '\nAll code session checks passed.');
process.exit(failed ? 1 : 0);
});
