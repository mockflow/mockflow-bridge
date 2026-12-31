/**
 * MockFlow Bridge - daemon.
 *
 * One long-running localhost process with two faces:
 *   POST /mcp/<token>  JSON-RPC MCP endpoint for agents (Claude Code, Codex, ...)
 *                     token-gated: the endpoint has no other auth and browsers
 *                     can reach localhost, so the secret is the door
 *   WS   /board  live editor tabs (pairing + tool execution), see boardHub.js
 *   GET  /status health + connected boards
 *
 * Binds 127.0.0.1 ONLY. Never expose beyond the machine.
 */

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const config = require('./config');
const log = require('./log');
const ui = require('./ui');
const catalogLoader = require('./catalog');
const BoardHub = require('./boardHub');
const McpEndpoint = require('./mcpEndpoint');
const GenerationCap = require('./generationCap');

async function start(opts) {
	const loaded = await catalogLoader.load();
	const hub = new BoardHub({ log: log });
	// Basic-plan daily generation cap. Only draws targeting a basic board are
	// metered (mcpEndpoint checks hub.isTargetBasic); Pro/trial users are not.
	const genCap = new GenerationCap({ log: log });
	// The hub reports the running count to basic tabs (register snapshot + a live
	// gen-usage frame after each draw) so the editor can warn as it runs low,
	// mirroring the AI-credits balance UI.
	hub.genCap = genCap;
	const mcp = new McpEndpoint({
		registry: loaded.registry,
		catalogSource: loaded.source,
		hub: hub,
		genCap: genCap,
		log: log
	});

	// Mode B: Mida/CB "Local agent" chat turns run on the user's own headless
	// Claude Code, spawned by the agent manager.
	const AgentManager = require('./agentManager');
	// Which CLI runs local turns. Resolved before anything starts so the startup
	// box can report it, and so an ambiguous setup is settled by the user once
	// rather than guessed on every turn.
	const agentRegistry = require('./agents');
	const picked = await resolveAgent(agentRegistry, opts && opts.agent);
	const agents = new AgentManager({
		log: log,
		workspace: opts && opts.workspace,
		registry: loaded.registry,
		agent: picked.agent
	});
	// Any installed agent counts, because it can be switched while running. A
	// bridge that restarted itself must not wait for an answer.
	if (agents.hasWorkspace && picked.choices.some(function(c) { return c.agent.usesFolderSettings; })) {
		await require('./folderTrust').check(agents.workspace, !!process.stdin.isTTY && !process.env.MFBRIDGE_RESTARTED, log);
	}
	hub.onChat = function(tab, frame, sendToTab) {
		agents.handleChat(tab, frame, sendToTab, hub);
	};
	hub.onChatCancel = function(tab) { agents.cancel(tab); };
	// Attachments are session-scoped: they live on disk while the board tab is
	// open (so follow-up questions about the same file work) and go when it closes.
	// Claude Code Session components: one long-lived Claude Code process each.
	const CodeSessionManager = require('./codeSession');
	const codeSessions = new CodeSessionManager({ log: log, agents: agents });
	hub.onCodeSession = function(tab, frame, sendToTab) { codeSessions.handle(tab, frame, sendToTab); };
	hub.onTabGone = function(tab) {
		agents.clearAttachments(tab.projectid || tab.id);
		codeSessions.tabGone(tab);
	};
	// Component QuickSettings AI (Generate / Modify / Convert) run on the same agent.
	hub.onCompGen = function(tab, frame, sendToTab) {
		agents.handleCompGen(tab, frame, sendToTab, hub);
	};
	hub.onCompGenCancel = function(tab) { agents.cancelCompGen(tab); };
	// Artifact tiles' tools.ai calls, answered on the same agent.
	hub.onArtifactAi = function(tab, frame, sendToTab) { agents.handleArtifactAi(tab, frame, sendToTab); };
	// Automations set to "my local agent": runs taken from the MockFlow server
	// once a signed-in tab has handed over its account's token.
	const AutomationJobs = require('./automationJobs');
	const automationJobs = new AutomationJobs({ log: log, agents: agents, hub: hub, agentLabel: picked.agent ? picked.agent.label : null });
	hub.onAutomationAuth = function(tab, frame) { automationJobs.addAccount(frame, tab); };
	if (agents.detect()) automationJobs.start();
	// Whether a component turn is still running for a board - asked when a tab
	// reconnects saying it is still waiting on one.
	hub.isCompGenRunning = function(tab) { return agents.compgenProcs.has(tab.projectid || tab.id); };
	// plan_board continuation: the user clicked Generate Board in their tab -
	// render the chosen items on a fresh headless turn (briefs are self-contained).
	hub.onPlanGenerate = function(tab, plan, sendToTab) { agents.handlePlanGenerate(tab, plan, hub, sendToTab); };
	hub.onPlanCancel = function(tab) { agents.cancelPlanGenerate(tab); };
	// The user said yes to images on a component that was already rendered without
	// them: a fresh turn renders it again with image slots (nothing waited).
	hub.onImageRerender = function(tab, req, sendToTab) { agents.handleImageRerender(tab, req, hub, sendToTab); };
	// A render shipped with a required follow-up after the calling turn had ended
	// (the image question ended it): a fresh turn carries the follow-up out.
	hub.onFollowUp = function(tab, req, sendToTab) { agents.handleFollowUp(tab, req, hub, sendToTab); };
	// Decide-then-draw: the agent said what it will draw, then (once any question
	// is answered) the drawing step of that same chat turn runs.
	hub.onDeclared = function(projectid, tool, held) { agents.noteDeclared(projectid, tool, held); };
	hub.onCompose = function(projectid, cancelled) { agents.resumeCompose(projectid, cancelled); };
	// An intake-eligible turn declared a draw: end the tab turn and hand it back
	// to the tab for the quicksetup form (the tab re-sends with the answers).
	hub.onIntakeAsk = function(projectid, info) { agents.noteIntakeAsk(projectid, info); };

	// Reported to the editor tab on connect so Mida can educate the user honestly
	// (only offer "brainstorm your files" when a workspace is actually set).
	hub.agentInfo = {
		hasLocalAgent: agents.detect(),
		// Which agent is answering, so the editor can say so instead of assuming.
		agentId: picked.agent ? picked.agent.id : null,
		agentName: picked.agent ? picked.agent.label : null,
		// The model that answered the last turn. Unknown until the first turn runs
		// (and never known for an agent that does not report it, e.g. Codex).
		model: null,
		agents: picked.choices.map(function(c) { return { id: c.id, label: c.label }; }),
		hasWorkspace: !!agents.hasWorkspace,
		workspaceName: agents.hasWorkspace ? path.basename(agents.workspace) : null,
		port: config.PORT,
		// Dev setup (catalog points at a local MockFlow, or MFBRIDGE_DEBUG=1). The
		// tab mirrors it to turn on its own console tracing, so bridge-side and
		// browser-side logs are on together without anyone setting a flag by hand.
		debug: config.DEBUG,
		// Answers 'artifact-ai' frames (tools.ai from Artifact tiles).
		artifactAi: true
	};

	// Secret path segment for the MCP endpoint. Local HTTP has no other
	// authentication, and browsers can POST cross-origin to localhost, so without
	// this any page the user visits could drive the board tools and read their
	// connected sources through them. Persisted so the agent's saved MCP config
	// keeps working across restarts.
	const mcpToken = loadOrCreateMcpToken();

	const server = http.createServer(function(req, res) {
		const url = (req.url || '').split('?')[0];

		// DNS rebinding: a web page re-pointed at 127.0.0.1 still sends its own Host
		if (!localHost(req)) {
			res.writeHead(403);
			return res.end();
		}

		if (req.method === 'OPTIONS') {
			// Preflight is answered for the status route only. /mcp is not a browser
			// endpoint and must not be reachable cross-origin.
			if (url === '/' || url === '/status') {
				cors(req, res);
				res.writeHead(204);
				return res.end();
			}
			res.writeHead(404);
			return res.end();
		}

		if (req.method === 'GET' && (url === '/' || url === '/status')) {
			cors(req, res);
			res.writeHead(200, { 'Content-Type': 'application/json' });
			return res.end(JSON.stringify({
				status: 'ok',
				server: 'MockFlow Bridge',
				version: config.ENGINE_VERSION,
				catalog: loaded.source,
				tools: loaded.registry.length,
				// Which CLI is answering right now (it can be switched while running),
				// so `mockflow-bridge status` reports the live one, not a re-resolution.
				agent: agents.agent ? agents.agent.id : null,
				agentLabel: agents.agent ? agents.agent.label : null,
				agentAvailable: agents.detect(),
				model: agents.currentModel || null,
				workspace: agents.hasWorkspace ? agents.workspace : null,
				boards: hub.listBoards()
			}));
		}

		// Live agent switch from `mockflow-bridge agent <id>`, so changing agent does
		// not mean restarting a paired bridge. Token-gated and CORS-less for the
		// same reason as /mcp: a web page must not be able to drive it.
		if (req.method === 'POST' && url === '/agent/' + mcpToken) {
			var abody = '';
			req.on('data', function(c) {
				abody += c;
				if (abody.length > 4096) req.destroy();
			});
			req.on('end', function() {
				var wanted;
				try { wanted = (JSON.parse(abody) || {}).agent; } catch (e) {}
				const target = agentRegistry.byId(wanted);
				const isInstalled = !!agentRegistry.installed().filter(function(r) { return r.id === wanted; })[0];
				res.writeHead(200, { 'Content-Type': 'application/json' });
				if (!target) {
					return res.end(JSON.stringify({ ok: false, error: 'unknown agent "' + wanted + '"' }));
				}
				if (!isInstalled) {
					return res.end(JSON.stringify({ ok: false, error: target.label + ' is not installed' }));
				}
				agents.setAgent(target);
				hub.agentInfo.agentId = target.id;
				hub.agentInfo.agentName = target.label;
				hub.agentInfo.hasLocalAgent = agents.detect();
				hub.broadcast({ t: 'agent-info', agentInfo: hub.agentInfo });
				res.end(JSON.stringify({ ok: true, agent: target.id, label: target.label }));
			});
			return;
		}

		// MCP clients are local processes, so this route deliberately sends NO CORS
		// headers: a browser must not be able to read its responses even if it
		// somehow learns the token.
		// A turn is spawned pointed at /mcp/<token>/<projectid> so its tool calls
		// carry the board they belong to; an unscoped /mcp/<token> (external agents,
		// the CLI-wiring hint) still works and falls back to the selected board.
		const mcpBase = '/mcp/' + mcpToken;
		if (req.method === 'POST' && (url === mcpBase || url.indexOf(mcpBase + '/') === 0)) {
			var boardId = null;
			if (url.length > mcpBase.length) {
				try { boardId = decodeURIComponent(url.slice(mcpBase.length + 1)) || null; } catch (e) { boardId = null; }
			}
			// Set only by a Claude Code Session's own config (agents/claude.js)
			var sid = '';
			try { sid = new URL(req.url, 'http://localhost').searchParams.get('session') || ''; } catch (e) {}
			const ctx = { boardId: boardId, session: sid ? codeSessions.creditsFor(boardId, sid) : null };
			var body = '';
			req.on('data', function(c) {
				body += c;
				if (body.length > 16 * 1024 * 1024) req.destroy();
			});
			req.on('end', async function() {
				var rpc;
				try { rpc = JSON.parse(body); } catch (e) {
					return sendRpc(res, null, null, { code: -32700, message: 'Parse error' });
				}
				const id = rpc && rpc.id;
				// A JSON-RPC notification (no id, e.g. notifications/initialized) must
				// get NO response body - Streamable HTTP answers it with 202. Replying
				// `{"id":null,"result":{}}` is not a valid message and strict clients
				// drop the connection over it: Codex's rmcp transport quits with
				// "did not match any variant of untagged enum JsonRpcMessage", which
				// leaves the agent with no MockFlow tools at all.
				const isNotification = !rpc || rpc.id === undefined || rpc.id === null;
				try {
					const result = await mcp.handle(rpc && rpc.method, (rpc && rpc.params) || {}, ctx);
					if (isNotification) {
						res.writeHead(202);
						return res.end();
					}
					sendRpc(res, id, result, null);
				} catch (err) {
					if (isNotification) {
						res.writeHead(202);
						return res.end();
					}
					sendRpc(res, id, null, { code: -32603, message: String((err && err.message) || err) });
				}
			});
			return;
		}

		res.writeHead(404);
		res.end();
	});

	hub.attach(server);

	function listenOnce() {
		return new Promise(function(resolve, reject) {
			function onError(err) { server.removeListener('error', onError); reject(err); }
			server.once('error', onError);
			server.listen(config.PORT, config.HOST, function() {
				server.removeListener('error', onError);
				resolve();
			});
		});
	}

	try {
		await listenOnce();
	} catch (err) {
		if (err && err.code === 'EADDRINUSE') {
			// Port busy: if an older MockFlow Bridge is holding it, stop it and take
			// over automatically (so users never have to kill it by hand). Never
			// touch an unrelated program that happens to use the port.
			const wasOurs = await freePortIfOurs(config.PORT);
			if (!wasOurs) {
				throw new Error('Port ' + config.PORT + ' is in use by another program (not a MockFlow '
					+ 'Bridge). Free it, or run with MFBRIDGE_PORT set to a different port.');
			}
			try {
				await listenOnce();
			} catch (e2) {
				throw new Error('Port ' + config.PORT + ' is still busy just after stopping the old '
					+ 'bridge. Please run the command again.');
			}
		} else {
			throw err;
		}
	}

	writePortFile(config.PORT);

	const endpoint = 'http://' + config.HOST + ':' + config.PORT;
	const paint = ui.err;

	// Agent health for the picked agent — computed once, used by dashboard + banner.
	const agentHealth = require('./agents/health');
	const healthProblems = picked.agent
		? agentHealth.problems([agentHealth.checkOne(picked.agent)])
		: [];
	// ...plus what LIVE turns learned in earlier runs (agents/runtimeHealth): a
	// parser that went blind against the installed CLI is reported at the next
	// boot too, not just in the turn that discovered it.
	if (picked.agent) {
		require('./agents/runtimeHealth').problems(picked.agent)
			.forEach(function (p) { healthProblems.push(p); });
	}
	const updateCheck = require('./updateCheck');

	function stopServices() {
		agents.clearAllAttachments();
		codeSessions.closeAll();
		hub.stop();
		server.close();
		removePortFile();
	}

	function shutdown() {
		log('Shutting down');
		stopServices();
		process.exit(0);
	}

	/**
	 * Restart this process, running whatever is on disk now. Used after a
	 * self-update: the running daemon keeps the OLD code in memory (and would
	 * load a mix of old and new for anything required later), so the new version
	 * only takes effect here.
	 *
	 * The port is released FIRST and the replacement is detached and given this
	 * terminal, so the user sees the new bridge come up in the same window. Board
	 * tabs reconnect on their own (browser/mockflow-bridge-client.js backs off and
	 * retries), so nobody has to touch the editor.
	 */
	// Set in dashboard mode: the alternate screen has to be handed back before the
	// replacement inherits this terminal, or it starts up drawing into a screen
	// buffer the user cannot see.
	var beforeRestart = null;

	function restart(why) {
		log('Restarting' + (why ? ' (' + why + ')' : ''));
		if (beforeRestart) { try { beforeRestart(); } catch (e) {} }
		stopServices();
		try {
			const child = require('child_process').spawn(
				process.execPath, process.argv.slice(1),
				{ stdio: 'inherit', detached: true, cwd: process.cwd(),
					env: Object.assign({}, process.env, { MFBRIDGE_RESTARTED: '1' }) });
			child.unref();
		} catch (e) {
			// Nothing is running now, and pretending otherwise would leave the user
			// with a dead bridge and no message.
			console.error('The bridge could not restart itself: ' + (e && e.message));
			console.error('Start it again with: mockflow-bridge');
		}
		process.exit(0);
	}
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);

	/**
	 * --auto-update (or MFBRIDGE_AUTO_UPDATE=1): install a newer published bridge
	 * and restart into it, unattended. Opt-in on purpose - rewriting the global
	 * node_modules of a machine is not something to do because a version check came
	 * back positive.
	 *
	 * Never mid-turn: a turn is an agent process drawing on someone's board, so a
	 * busy bridge waits and looks again shortly rather than killing it.
	 */
	const autoUpdate = !!((opts && opts.autoUpdate) || process.env.MFBRIDGE_AUTO_UPDATE === '1');
	const BUSY_RETRY_MS = 60 * 1000;
	var updating = false, busyRetry = null;
	function autoInstall(info) {
		if (!autoUpdate || updating) return;
		const where = updateCheck.installInfo();
		if (!where.selfUpdate) {
			// Said once per version by the caller's own "behind" notice; this adds the
			// reason --auto-update did nothing, which is otherwise invisible.
			log('Update v' + info.latest + ' is available but this copy cannot be replaced from here ('
				+ where.kind + (where.needsSudo ? ', not writable by this user' : '') + '). Run: '
				+ updateCheck.command(where));
			return;
		}
		if (agents.isBusy() || codeSessions.isBusy()) {
			if (busyRetry) return;
			log('Update v' + info.latest + ' available - waiting for the running turn to finish');
			busyRetry = setTimeout(function () { busyRetry = null; autoInstall(info); }, BUSY_RETRY_MS);
			if (busyRetry.unref) busyRetry.unref();
			return;
		}
		updating = true;
		log('Auto-update: installing v' + info.latest + ' (v' + config.ENGINE_VERSION + ' now)');
		updateCheck.install(
			function (line) { log('npm: ' + line); },
			function (err, version) {
				updating = false;
				if (err) return log('Auto-update failed: ' + err.message);
				log('Updated to v' + version);
				restart('updated to v' + version);
			});
	}

	// Full-screen dashboard in a real terminal (best for non-devs); plain banner +
	// line output only when piped, in CI, or headless. In DEBUG the dashboard stays
	// on and captures the render dumps into its scrolling Activity feed.
	const useDashboard = !!(process.stdout.isTTY && process.stderr.isTTY)
		&& !process.env.MFBRIDGE_NO_UI && !(opts && opts.noUi);
	if (useDashboard) {
		const dashboard = require('./dashboard');
		dashboard.start({
			hub: hub, agents: agents, registry: agentRegistry, config: config,
			endpoint: endpoint, mcpToken: mcpToken, healthProblems: healthProblems,
			onQuit: shutdown,
			// Pressing u installs the update and comes back on the new version.
			onRestart: restart
		});
		// The dashboard owns this terminal, so it hands it back before the
		// replacement process inherits it.
		beforeRestart = dashboard.stop;
		// After start(), so a verdict from a still-fresh cache lands on a live screen.
		// Re-checked while we run too - this process outlives an npm publish.
		startUpdateWatch(updateCheck, function (info) {
			dashboard.notifyUpdate(info);
			autoInstall(info);
		});
		return { server: server, hub: hub, mcp: mcp };
	}

	console.error('');
	console.error(ui.banner(config.ENGINE_VERSION, paint));
	console.error('');
	console.error(ui.infoBox([
		['MCP endpoint', endpoint + '/mcp/' + mcpToken],
		['Board socket', 'ws://' + config.HOST + ':' + config.PORT + '/board'],
		['Catalog', loaded.source + ' (' + loaded.registry.length + ' tools)'],
		['Local agent', agents.detect()
			? paint.green('✓') + ' ' + picked.agent.label + ' ' + paint.dim('(' + describeAgents(picked.choices)
				+ (picked.choices.length > 1 ? '; change: mockflow-bridge agent' : '') + ')')
			: paint.yellow('✗ no supported agent CLI found - Mida local chat unavailable')],
		['Workspace', agents.hasWorkspace
			? ui.shortenPath(agents.workspace)
			: paint.dim('off - add --workspace <path> to let Mida read one folder')],
		// Debug tracing (auto-on against a local MockFlow): every render_* call prints
		// what the agent generated plus the conversion diagnostics. See src/debug.js.
		['Debug', config.DEBUG
			? paint.green('on') + ' - render output + diagnostics printed, dumps in '
				+ ui.shortenPath(config.DEBUG_DIR)
			: paint.dim('off - set MFBRIDGE_DEBUG=1 to trace what each render generates')]
	], paint));
	console.error('');

	if (healthProblems.length) {
		const lines = [];
		healthProblems.forEach(function (p) {
			if (p.kind === 'capability') {
				if (p.helpFailed) {
					lines.push(paint.bold(p.label + ' — could not read its --help') + '; the CLI invocation may have changed.');
				}
				(p.critical || []).forEach(function (c) {
					lines.push(paint.bold(p.label + ' — turns will draw nothing') + ': ' + c.label
						+ paint.dim(' (' + c.needle + ' missing)'));
				});
				(p.degraded || []).forEach(function (d) {
					lines.push(p.label + ': ' + d.label + ' unavailable' + paint.dim(' (' + d.needle + ' missing)'));
				});
			} else if (p.kind === 'version') {
				lines.push(paint.bold(p.label + ' ' + p.installed) + ' is newer than the tested '
					+ p.tested + '.');
				lines.push(paint.dim('  Turns may misbehave; re-run test/fake-*.js, then bump testedVersion.'));
			} else if (p.kind === 'runtime') {
				if (p.parserBlind) {
					lines.push(paint.bold(p.label + ' — output format not recognized in live turns')
						+ (p.version ? paint.dim(' (v' + p.version + ')') : ''));
					lines.push(paint.dim('  Board work still completes; replies, progress and session memory are '
						+ 'degraded. Update mockflow-bridge.'));
				} else {
					lines.push(p.label + ': tool progress events not recognized in live turns'
						+ paint.dim(' — timeline rows may be missing.'));
				}
			} else {
				lines.push(paint.bold(p.label) + ' parser canary failed:');
				p.failures.forEach(function (f) { lines.push(paint.dim('  ' + f)); });
			}
		});
		console.error(ui.noticeBox('⚠ Agent check', lines, paint.yellow, paint));
		console.error('');
	}

	// "You are behind the published version" - read from a cache a previous run left.
	let shownUpdate = null;
	const printUpdate = function () {
		const lines = updateCheck.notice(paint);
		if (!lines) return;
		console.error(ui.noticeBox('⬆ mockflow-bridge update', lines, paint.teal, paint));
		console.error('');
	};
	const updateLines = updateCheck.notice(paint);
	if (updateLines) {
		shownUpdate = (updateCheck.available() || {}).latest;
		printUpdate();
	}
	// Fire-and-forget: schedules one HTTPS GET on the event loop (after this
	// synchronous startup finishes). When it comes back behind, say so now rather
	// than leaving it for the next start - but never twice for the same version.
	startUpdateWatch(updateCheck, function (info) {
		if (shownUpdate !== info.latest) {
			shownUpdate = info.latest;
			printUpdate();
		}
		autoInstall(info);
	});

	console.error(ui.pairingLine(hub.pairingCode,
		'enter this in the MockFlow editor when it asks', paint));
	console.error('');
	if (agents.hasWorkspace) {
		console.error(ui.noticeBox('✓ File access is ON', [
			'Mida can read: ' + paint.bold(ui.shortenPath(agents.workspace)),
			'',
			paint.dim('Mida reads the workspace locally and only what it draws is sent to MockFlow.'),
			paint.dim('A Claude Code Session also shows the files it reads to everyone on that board.'),
			paint.dim('Try: "read this repo and draw its architecture".')
		], paint.green, paint));
	} else {
		console.error(ui.noticeBox('⚠ File access is OFF', [
			'Mida cannot read any files on this computer. To let it read one',
			'folder (e.g. a repo to brainstorm or diagram), restart with:',
			'',
			'  ' + paint.teal('mockflow-bridge --workspace <path-to-folder>'),
			'',
			paint.dim('Files are only read locally. Nothing is ever uploaded to MockFlow.')
		], paint.yellow, paint));
	}
	console.error('');
	// Wiring hint for the agent that is actually in use - telling a Codex user how
	// to configure Claude Code is noise. Only for driving the CLI directly; the
	// in-editor turns the bridge runs itself need no setup. The catalog may carry
	// the line (so vendor syntax changes ship without a publish); the adapter's own
	// mcpAddHint is the fallback.
	const wiring = catalogLoader.wiringFor(loaded.registry, picked.agent, endpoint + '/mcp/' + mcpToken);
	if (wiring) {
		console.error('  ' + paint.bold(wiring.title));
		wiring.lines.forEach(function(l) { console.error('    ' + paint.teal(l)); });
		console.error('  ' + paint.dim('Only needed to use the CLI directly - in-editor chat already works.'));
		console.error('');
	}
	console.error('  ' + paint.dim('Commands:') + '  ' + paint.teal('mockflow-bridge help')
		+ paint.dim('  ·  ') + paint.teal('status')
		+ paint.dim('  ·  ') + paint.teal('agent') + paint.dim(' (switch agent)')
		+ paint.dim('  ·  ') + paint.teal('reset'));
	console.error('');

	return { server: server, hub: hub, mcp: mcp };
}

/**
 * If a MockFlow Bridge is already listening on `port`, stop it and return true.
 * Returns false (without touching anything) if the port is held by some other
 * program - we verify identity via GET /status before killing.
 */
async function freePortIfOurs(port) {
	var isOurs = false;
	try {
		const controller = new AbortController();
		const timer = setTimeout(function() { controller.abort(); }, 1500);
		const resp = await fetch('http://127.0.0.1:' + port + '/status', { signal: controller.signal });
		clearTimeout(timer);
		const data = await resp.json();
		isOurs = !!(data && data.server === 'MockFlow Bridge');
	} catch (e) {
		// Nothing answered, or it is not our HTTP server - leave it alone.
	}
	if (!isOurs) return false;
	log('An older MockFlow Bridge is running on port ' + port + '; stopping it and taking over.');
	await killByPort(port);
	await new Promise(function(r) { setTimeout(r, 800); }); // let the OS release the port
	return true;
}

/** Kill whatever process is listening on `port` (used only after freePortIfOurs
 *  confirmed it is our own bridge). */
function killByPort(port) {
	return new Promise(function(resolve) {
		var cmd, args;
		if (process.platform === 'win32') {
			cmd = 'cmd';
			args = ['/c', 'for /f "tokens=5" %a in (\'netstat -ano ^| findstr :' + port + ' ^| findstr LISTENING\') do taskkill /F /PID %a'];
		} else {
			cmd = 'sh';
			args = ['-c', 'lsof -ti tcp:' + port + ' | xargs kill 2>/dev/null || true'];
		}
		try {
			const child = require('child_process').spawn(cmd, args, { stdio: 'ignore' });
			child.on('close', function() { resolve(); });
			child.on('error', function() { resolve(); });
		} catch (e) { resolve(); }
	});
}

/**
 * Check npm for a newer bridge now, then every few hours for as long as we run.
 * `onUpdate({current, latest})` only fires when we are actually behind. The timer
 * is unref'd, so it never keeps the process alive by itself.
 */
const UPDATE_WATCH_MS = 3 * 60 * 60 * 1000;
function startUpdateWatch(updateCheck, onUpdate) {
	updateCheck.refresh(onUpdate);
	const timer = setInterval(function () { updateCheck.refresh(onUpdate); }, UPDATE_WATCH_MS);
	if (timer.unref) timer.unref();
	return timer;
}

// /status lists open boards and the workspace path, so only MockFlow pages may read it
function cors(req, res) {
	res.setHeader('Vary', 'Origin');
	const origin = req.headers.origin;
	if (!origin || config.ALLOWED_ORIGINS.indexOf(origin) === -1) return;
	res.setHeader('Access-Control-Allow-Origin', origin);
	res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Headers',
		'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version');
}

function localHost(req) {
	const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
	return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

/**
 * Decide which local agent CLI to run turns on.
 *
 * An explicit choice (flag or env) wins, then a previously saved one, then the
 * only installed CLI. Only a genuinely ambiguous setup - several installed and
 * nothing chosen yet - asks, and the answer is remembered. A non-interactive
 * start never blocks: it takes the first installed agent and says so.
 */
async function resolveAgent(registry, explicit) {
	const picked = registry.resolve(explicit);

	if (picked.reason === 'unknown-agent') {
		const known = registry.AGENTS.map(function(a) { return a.id; }).join(', ');
		throw new Error('Unknown agent "' + explicit + '". Known agents: ' + known
			+ '. Run `mockflow-bridge agent` to see which are installed.');
	}
	if (picked.reason !== 'ambiguous') return picked;

	if (!process.stdin.isTTY) {
		const first = picked.choices[0];
		log('Several agent CLIs installed and no choice saved; using ' + first.label
			+ '. Set --agent or MFBRIDGE_AGENT to pick another.');
		return { agent: first.agent, reason: 'auto', choices: picked.choices };
	}

	const chosen = await require('./agentPicker').ask(picked.choices, null);
	registry.savePreference(chosen.id);
	return { agent: chosen.agent, reason: 'asked', choices: picked.choices };
}

function describeAgents(choices) {
	if (!choices.length) return 'none installed';
	if (choices.length === 1) return 'the only one installed';
	return choices.map(function(c) { return c.label; }).join(', ') + ' installed';
}

/** Read the persisted MCP token, creating one on first run. */
function loadOrCreateMcpToken() {
	try {
		const existing = fs.readFileSync(config.MCP_TOKEN_FILE, 'utf8').trim();
		if (existing) return existing;
	} catch (e) {}
	const token = crypto.randomBytes(24).toString('hex');
	try {
		fs.mkdirSync(config.HOME_DIR, { recursive: true });
		fs.writeFileSync(config.MCP_TOKEN_FILE, token, { mode: 0o600 });
	} catch (e) {}
	return token;
}

function sendRpc(res, id, result, error) {
	// No CORS: /mcp is for local agent processes, never browsers
	res.writeHead(200, { 'Content-Type': 'application/json' });
	const msg = { jsonrpc: '2.0', id: id == null ? null : id };
	if (error) msg.error = error; else msg.result = result;
	res.end(JSON.stringify(msg));
}

function writePortFile(port) {
	try {
		fs.mkdirSync(config.HOME_DIR, { recursive: true });
		fs.writeFileSync(config.PORT_FILE, String(port));
	} catch (e) {
		log('Could not write port file:', e && e.message);
	}
}

function removePortFile() {
	try { fs.unlinkSync(config.PORT_FILE); } catch (e) {}
}

module.exports = { start: start };
