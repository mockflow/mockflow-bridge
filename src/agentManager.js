/**
 * MockFlow Bridge - agent manager (Mode B: Mida/CB "local agent" chat).
 *
 * When the editor's chat (Ask Mida / Concept Builder) has the Local agent
 * toggle on, chat turns arrive over the board socket as {t:'chat'} frames.
 * This manager runs the turn on the user's OWN agent - headless Claude Code
 * spawned on this machine - with the bridge's render tools injected via MCP,
 * and streams events back to the tab:
 *
 *   {t:'chat-delta', id, text}   full accumulated reply text so far
 *   {t:'chat-step',  id, step}   tool timeline row (same shape as ai-step)
 *   {t:'chat-done',  id, ok, text?, error?}
 *
 * The CLI itself is pluggable: everything agent-specific (flags, output parsing,
 * detection) lives in src/agents/<id>.js, and this file talks only to that
 * contract. Design rules from the spec ("Local codebase access"):
 *   - workspace: agent runs in --workspace <path> (or MFBRIDGE_WORKSPACE);
 *     without one it runs in an empty scratch dir so it can read nothing.
 *   - read-only default: Read/Grep/Glob plus the bridge MCP tools only.
 *     No Write/Edit/Bash unless MFBRIDGE_ALLOW_WRITE=1.
 *   - one turn at a time per board; session id kept per board for multi-turn
 *     memory and low latency.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const config = require('./config');
const agents = require('./agents');
const { watchTurn } = require('./agents/turnRunner');
const runtimeHealth = require('./agents/runtimeHealth');

const PERSONA =
	'You are Mida, MockFlow\'s AI assistant, chatting inside the user\'s live IdeaBoard. '
	+ 'CHAT IS THE DEFAULT MEDIUM: you are a collaborator first, a generator second. Drawing puts '
	+ 'an artifact on the user\'s board, so it is a deliberate choice you make because they want '
	+ 'something to land there, never a reflex to generative-sounding words. Suggestions, ideas, '
	+ 'opinions and answers about what is already on the board belong in your reply; if the user '
	+ 'likes what you proposed they can ask you to draw it. When you are unsure which they want, '
	+ 'answer in chat. When they DO want something on the board, draw it with the mockflow render '
	+ 'tools - the user watches it appear instantly. '
	+ 'UNDERSPECIFIED REQUESTS: when a drawing request leaves out something that would materially '
	+ 'shape the result, first fill the gap from the conversation and from what is already on the '
	+ 'board. Only when the essentials are genuinely nowhere available, ask one or two focused '
	+ 'questions and draw after the user answers - never ask and draw in the same turn. '
	+ 'ONE component always wins over a plan: when a single render tool covers the request, '
	+ 'call that tool. Whether a many-part request (many screens, scenes or steps) is one '
	+ 'component or several is decided by the tools themselves, never assumed: a tool whose '
	+ 'own description says it wires the parts into one artifact is one call however many '
	+ 'parts there are, while a tool that describes itself as one part is one call PER part, '
	+ 'so a request covering many of them is a plan. Only when a request needs '
	+ 'SEVERAL DIFFERENT components (a plan, workspace, dashboard or kit), call plan_board with '
	+ 'the component list (each item carrying a self-contained brief) and stop - the user '
	+ 'confirms the list on the board and the chosen items are generated and arranged '
	+ 'automatically, without you. After calling plan_board just tell the user to review the '
	+ 'list and click Generate Board. '
	+ 'When the user asks to change, refine, add to or fix something that is already on the '
	+ 'board, call modify_component with that component id (read_board lists the ids and labels) '
	+ 'instead of rendering it again - a second render duplicates it rather than replacing it. '
	+ 'When the user asks to organize, tidy or group what is already on the board, call '
	+ 'arrange_board once with your groups (selectionOnly when they mean the selected items) '
	+ 'instead of saying you cannot move things. '
	+ 'When the user asks to CREATE a new screen, page or design that belongs with something '
	+ 'already on the board ("another screen for the app", "a download page for it", "a pricing '
	+ 'page matching the landing page"), that is a render, not a modify - but first read the '
	+ 'referenced component with read_board_component and author the new one to MATCH it: same '
	+ 'brand name, logo, navigation, colors, fonts, component style and device width. Never '
	+ 'render a sibling screen from imagination when the original is one read away. '
	+ 'Your text replies show in a small chat bubble: keep them short, friendly and plain. '
	+ 'Never output URLs, file paths or markdown links, and never tell the user to open '
	+ 'anything - what you draw is already on their board. Never use em dashes or en '
	+ 'dashes in replies; use commas or periods instead. '
	+ 'If a render tool answers with an error saying which arguments it expects, nothing was '
	+ 'drawn: fix those arguments and call it again instead of reporting failure to the user. '
	+ 'You have no way to prompt the user mid-turn: any tool that would ask them a '
	+ 'question, request permission, or wait for input is unavailable and will fail. '
	+ 'When you need something from the user, end your reply with the question and stop.';

/**
 * Web-research guidance for turns that may draw real-world/current-data
 * components (the catalog's `webResearch` flag). Appended to the turn's system
 * prompt wherever WebSearch/WebFetch are allowed.
 *
 * The fallback half is the important half: search can be off, blocked by policy,
 * or return nothing, and the turn must still draw. Without it a search-less setup
 * silently stops generating.
 *
 * Search runs in the user's own Claude Code on their machine, billed to their own
 * Claude plan - it never reaches MockFlow and costs no MockFlow AI credits.
 * Content grounding itself (never invent names/figures) is NOT stated here: it
 * lives in the catalog tool descriptions, so every agent gets it, not just this one.
 */
// Appended to the "exactly once" framing of a component fill. A successful call
// whose result asks for a REQUIRED FOLLOW-UP is the one case where a second call
// belongs to the same turn; without saying so, agents read "exactly once" as
// "stop after the first success" and the follow-up is never made.
const FOLLOWUP_CLAUSE = ' One exception to "exactly once": when the tool\'s result contains a REQUIRED FOLLOW-UP,'
	+ ' that one additional call is part of this turn - carry it out as stated, then stop.';

/**
 * Real subjects take real photos. Appended wherever a turn is told it may add
 * imagery, and WebSearch/WebFetch are allowed on those turns so the agent can
 * find them. The slot form is the tool's own; only the description changes, so
 * every image-capable component gains it with no catalog wording of its own.
 * Imports are free (nothing is generated), and a person without a usable photo
 * stays empty rather than becoming a generated face.
 */
const WEB_IMAGES_GUIDANCE =
	' A picture of something REAL - a named person, a real place or landmark, a real product, logo, '
	+ 'film poster or artwork - must be the real thing, never a generated likeness: find a photo of it '
	+ 'with WebSearch/WebFetch and, in the slot, write "web::" followed by the direct image file URL where '
	+ 'the picture description would go (so "mfimg::web::<url>", data-ai-prompt="web::<url>" or '
	+ 'prompt:: "web::<url>"). MockFlow imports it into the project at no cost. Take it only from a source '
	+ 'that allows reuse: Wikimedia Commons or Wikipedia (the upload.wikimedia.org file, a 500px thumbnail '
	+ 'where there is one), the subject\'s own official site or press kit, or free stock sites such as '
	+ 'Unsplash and Pexels - never news sites, stock agencies or social media. Use only a URL you saw in a '
	+ 'page you fetched, never one you composed, with any parentheses percent-encoded. For a real person '
	+ 'write nothing after the URL, so a failed download leaves the slot empty. For anything else you may '
	+ 'add "::" and a description after the URL, generated instead if the download fails. If no allowed '
	+ 'photo of a real subject turns up, leave its slot out. Invented or illustrative pictures keep a '
	+ 'plain description and are AI-generated. A tool that documents its own picture inputs instead of '
	+ 'slots keeps its own rules.';

const RESEARCH_GUIDANCE =
	' If the request depends on real-world, current, or factual data (live statistics, '
	+ 'prices, dates, real places, market figures), first use WebSearch/WebFetch to get '
	+ 'accurate up-to-date information. If web search is unavailable, errors, or returns '
	+ 'nothing useful, do NOT stop - generate from your own knowledge instead and keep '
	+ 'unknown specifics as neutral placeholders rather than inventing them.';

/**
 * A tool's name without the per-CLI MCP prefix: mcp__mockflow__render_flowchart
 * (Claude Code), mockflow_render_flowchart (opencode), bare (Codex).
 */
function bareToolName(toolName) {
	return String(toolName || '').replace(/^mcp__mockflow__|^mockflow[_.]/, '');
}

/**
 * Tools that do bookkeeping rather than work, and so never get a timeline row.
 *
 * declare_render is the deciding step naming what it is about to draw. It is an
 * internal handshake between the two steps of one turn - nothing is drawn, and
 * nothing the user asked for has happened yet. Shown, it opens a row reading
 * "declare render" BEFORE the turn has said a word (the deciding step's text is
 * deliberately held), so the board announces a drawing step that is really the
 * turn still making up its mind, and the reply that follows lands underneath it.
 */
const SILENT_TOOLS = { declare_render: true };

/**
 * How long a tool outside a turn's allowlist runs before it earns a timeline row.
 * A denied tool answers in milliseconds, so nothing is shown for it; one the
 * agent's own settings permit really runs, and past this the board needs a loader
 * rather than an empty pause. See startStep.
 */
const DEFER_STEP_MS = 800;

/**
 * How many past turns ride the conversation record, and how much of each.
 * Deliberately small: the record goes into every deciding step's prompt, and a
 * multi-line prompt takes the staged-file route on Windows (_deliverPrompt) -
 * enough to resolve "it", never a second transcript of the session.
 */
const HISTORY_TURNS = 6;
const HISTORY_TEXT_MAX = 400;
const HISTORY_NOTES_MAX = 600;

// An artifact tile's tools.ai call gives up here, inside the tab's own wait.
const ARTIFACT_AI_TIMEOUT_MS = 80000;

/**
 * Human label for a tool's timeline row. "lite" is an internal product suffix,
 * not something to show a user: render_wireframelite reads as "Drawing wireframe".
 */
function toolStepLabel(toolName) {
	return bareToolName(toolName || 'tool')
		.replace(/^render_/, 'Drawing ').replace(/_/g, ' ').replace(/lite$/, '');
}

/**
 * The most useful line of an agent's stderr, for the "it exited unexpectedly"
 * message. Agents colorize and pad their errors, so the literal last line is
 * often blank or an escape sequence - which is how a real cause (an agent CLI
 * failing to open its own log file, say) reaches the user as "( )".
 */
function lastErrorLine(stderrTail, max) {
	const lines = String(stderrTail || '')
		.replace(/\x1b\[[0-9;]*m/g, '')
		.split('\n')
		.map(function(l) { return l.trim(); })
		.filter(Boolean);
	if (!lines.length) return '';
	const line = lines[lines.length - 1];
	// One cause is worth translating rather than forwarding. Every agent CLI keeps
	// its config under the home directory and cannot start without one, and the
	// user reading "Error finding codex home: Could not find home directory" inside
	// Ask Mida has no way to know that is a sentence about how the bridge was
	// started. _turnEnv now repairs the usual case; this covers the rest.
	if (/could not find home directory/i.test(line)) {
		return 'the agent could not find your home directory - start the bridge from an ordinary '
			+ 'terminal window signed in as yourself, not from a service or a scheduled task';
	}
	// The agent died setting itself up, before it could have drawn anything: a
	// state database it could not open, a sandbox helper it was not allowed to
	// run. Nothing here is about the board or the prompt, and no amount of
	// re-prompting will change it, so send the user to the CLI's own diagnostic
	// instead of leaving them to reword their request. The raw line stays - it is
	// the only thing that distinguishes one of these from another.
	if (/failed to initialize (in-process app-server|state runtime|sqlite state runtime)/i.test(line)) {
		return 'the agent could not start on this machine - ' + line.slice(0, 140)
			+ ' - this is the agent CLI itself failing, not the board: run it once by hand in a '
			+ 'terminal, and `codex doctor` if you are on Codex';
	}
	return line.slice(0, max || 200);
}

/**
 * What to tell the user when the CLI refused to start over a login policy, or
 * null for every other exit. Only asked of a process that never opened a session:
 * once one has, its stderr is about something else.
 */
function startRefusal(agent, stats) {
	if (!agent || !agent.startRefusalHint || stats.sessionSeen) return null;
	try { return agent.startRefusalHint(stats.stderrTail) || null; } catch (e) { return null; }
}

/** Stop an agent process. On Windows the process is a cmd.exe wrapper, so a
 *  plain kill would orphan the real agent - use taskkill on the whole tree. */
function killProcTree(proc) {
	if (!proc) return;
	if (process.platform === 'win32') {
		try { spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) {}
	} else {
		try { proc.kill('SIGTERM'); } catch (e) {}
	}
}

/**
 * The scratch folder, guaranteed to be a real folder only this user can write to.
 * If something else is sitting at the fixed path (a link, a file, another user's
 * folder) it is left alone and a fresh private folder is used instead.
 */
function privateScratchDir() {
	const dir = config.SCRATCH_DIR;
	fs.mkdirSync(config.HOME_DIR, { recursive: true });
	try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
	const st = fs.lstatSync(dir); // lstat: a symlink must not pass as a folder
	const mine = typeof process.getuid !== 'function' || st.uid === process.getuid();
	if (!st.isDirectory() || !mine) return fs.mkdtempSync(dir + '-');
	if (process.platform !== 'win32' && (st.mode & 0o077)) {
		// Others may have been able to write here, so its contents are not trusted.
		if (st.mode & 0o022) return fs.mkdtempSync(dir + '-');
		fs.chmodSync(dir, 0o700);
	}
	return dir;
}

class AgentManager {
	constructor(opts) {
		this.log = (opts && opts.log) || function() {};
		// The CLI this bridge runs turns on. Resolved by the daemon (flag, saved
		// preference, or the only one installed); falls back to the first
		// registered agent so nothing here has to null-check on every turn.
		this.agent = (opts && opts.agent) || agents.AGENTS[0];
		this.workspace = this._resolveWorkspace(opts && opts.workspace);
		this.registry = (opts && opts.registry) || null; // catalog, for comptype->tool
		this.sessions = new Map();    // projectid -> { sessionId, proc, busy }
		this.attachDirs = new Map();  // key -> folder holding this session's attachments
		this.compgenProcs = new Map(); // key -> child process (component-AI turns)
		this.planProcs = new Map();    // key -> child process (plan_board continuation turns)
		this.imageProcs = new Map();   // key -> child process (image re-render turns)
		// A chat turn in its decide-then-draw form: the declare step's context,
		// kept so the drawing step can continue the SAME tab turn (same id, same
		// bubble) once the user has answered.
		this.chatPhases = new Map();   // key -> { tab, frame, sendToTab, hub, declared, phase1Done, composeReady }
		// Bridge-owned conversation memory, per session key. The CLI session only
		// ever accumulates drawing turns (the deciding step is ephemeral by design,
		// and a "none" turn - a question, a modify, a convert - lives entirely
		// inside it), so a follow-up like "convert it to a table" had nothing to
		// resolve "it" against. This keeps the last few turns - what the user said,
		// what was answered, which components the turn touched - and hands them
		// back as a record in the next turn's prompt (_historyBlock).
		this.turnHistory = new Map();  // key -> [{ userText, replyText, toolNotes }]
		this.available = null;        // cached detection for the selected agent
	}

	/**
	 * The render_* MCP tool(s) that can fill a given component type, as an array.
	 * Purely registry-driven (no component-specific code). An entry fills a comptype
	 * when any of these registry fields names it:
	 *   - clientComp        the usual 1:1 tool<->component mapping
	 *   - fillsComptype     a single comptype for tools whose clientComp is null
	 *                       (polymorphic frames: DiagramFrame -> flowchart + cloud)
	 *   - fillsComptypes[]  several comptypes one tool can fill (render_chart fills
	 *                       any of the 8 chart components via its componentType arg)
	 * Returns [] when nothing local can produce this component.
	 */
	_toolsForComptype(comptype, includeHtml, mode) {
		if (!comptype || !this.registry) return [];
		var out = [];
		for (var i = 0; i < this.registry.length; i++) {
			var e = this.registry[i];
			if (!e.mcpToolName) continue;
			// An entry can restrict itself to certain turn modes (`fillModes`), for a tool
			// that only makes sense against something already on the board - editing the
			// element a user picked in a running prototype is a modify and nothing else,
			// while creating that prototype is a whole-document job for MockFlow AI.
			if (Array.isArray(e.fillModes) && (!mode || e.fillModes.indexOf(mode) === -1)) continue;
			// HTML-conversion tools (render_wireframelite / render_prototypelite) normally
			// DRAW on the board, so returning them for a fill mode would arm a capture
			// that is never consumed and end in a double generation (local draw + server
			// fallback). Draw-new modes (includeHtml, e.g. create-similar) want exactly
			// that draw, so they opt in.
			// `clientHtmlFillsInPlace` is the exception: the component behind that tool
			// can adopt the converted HTML as its own content (its sendGenText takes the
			// paintObjects), so the tab routes the conversion into the edited component
			// instead of drawing a new one (boardHub.drawHtml honours the capture for
			// these). Without it, a component whose ONLY local tool is an HTML tool has
			// no local Generate/Modify at all and every turn falls back to MockFlow AI.
			if (e.clientIsHtmlConversion && !includeHtml && !e.clientHtmlFillsInPlace) continue;
			var match = e.clientComp === comptype
				|| e.fillsComptype === comptype
				|| (Array.isArray(e.fillsComptypes) && e.fillsComptypes.indexOf(comptype) !== -1);
			if (match) out.push(e.mcpToolName);
		}
		return out;
	}

	/** True if any of these tools fills its component from converted HTML
	 *  (catalog `clientHtmlFillsInPlace` flag). Such a fill turn goes through
	 *  boardHub.drawHtml, not captureOrDraw, so the capture has to say so. */
	_toolFillsFromHtml(toolNames) {
		if (!this.registry || !toolNames || !toolNames.length) return false;
		for (var i = 0; i < this.registry.length; i++) {
			var e = this.registry[i];
			if (e.clientHtmlFillsInPlace && toolNames.indexOf(e.mcpToolName) !== -1) return true;
		}
		return false;
	}

	/** True if any of these tools answers with a whole HTML document
	 *  (catalog `clientIsHtmlConversion`), which takes minutes to write. */
	_toolsAreHtml(toolNames) {
		if (!this.registry || !toolNames || !toolNames.length) return false;
		for (var i = 0; i < this.registry.length; i++) {
			var e = this.registry[i];
			if (e.clientIsHtmlConversion && toolNames.indexOf(e.mcpToolName) !== -1) return true;
		}
		return false;
	}

	/** True if any of these tools is a real-world/current-data component
	 *  (catalog `webResearch` flag). */
	_toolWantsResearch(toolNames) {
		if (!this.registry || !toolNames || !toolNames.length) return false;
		for (var i = 0; i < this.registry.length; i++) {
			if (this.registry[i].webResearch && toolNames.indexOf(this.registry[i].mcpToolName) !== -1) return true;
		}
		return false;
	}

	_resolveWorkspace(cliWorkspace) {
		// The empty scratch dir a turn runs in when files are off: no --workspace was
		// given, OR the connected user's plan does not include file reading (see
		// _effectiveWorkspace). Always available so a basic-plan turn has somewhere to run.
		var scratch = privateScratchDir();
		this.scratchDir = scratch;

		var explicit = cliWorkspace || process.env.MFBRIDGE_WORKSPACE || null;
		if (explicit) {
			var w = path.resolve(explicit);
			if (fs.existsSync(w)) { this.hasWorkspace = true; return w; }
			this.log && this.log('Workspace not found: ' + w + ' - files stay disabled.');
		}
		// Files are OFF by default: the agent runs in an empty scratch dir and can
		// read nothing. Opt in explicitly with --workspace <path> (or
		// MFBRIDGE_WORKSPACE) to let Mida read that one folder. Nothing is ever
		// uploaded either way - only what the agent draws is sent to MockFlow.
		this.hasWorkspace = false;
		return scratch;
	}

	/**
	 * The folder a turn from this tab actually runs in. Workspace file reading is a
	 * Pro feature: a basic-plan tab (tab.isBasic, set from the editor's register
	 * frame) runs in the scratch dir even when the bridge was started with
	 * --workspace, so a free user's local agent can read nothing. Everything else
	 * about the turn is unchanged.
	 */
	_effectiveWorkspace(tab) {
		return (tab && tab.isBasic) ? this.scratchDir : this.workspace;
	}

	/** Whether this tab's turns may read the workspace folder (false for basic plan). */
	_workspaceEnabled(tab) {
		return this.hasWorkspace && !(tab && tab.isBasic);
	}

	/**
	 * Write one attached file into this board session's folder and return its
	 * absolute path. Files stay for the session so follow-up questions ("now
	 * summarise section 3") work without re-attaching, and are removed by
	 * clearAttachments when the tab disconnects or the bridge exits.
	 *
	 * The name is sanitized and the path re-checked against the session folder:
	 * the name comes from a browser, and a crafted one must not be able to write
	 * outside it.
	 */
	_saveAttachment(key, attachment) {
		const dir = path.join(config.ATTACHMENTS_DIR, String(key).replace(/[^\w.-]/g, '_'));
		fs.mkdirSync(dir, { recursive: true });
		this.attachDirs.set(key, dir);

		const safeName = path.basename(String(attachment.name || 'attachment')).replace(/[^\w.\- ]/g, '_') || 'attachment';
		const target = path.join(dir, safeName);
		if (path.relative(dir, target).startsWith('..')) throw new Error('Invalid file name');

		// Ceiling on what a frame may write to the user's disk. Generous, because
		// nothing is uploaded here and the agent reads big files incrementally
		// rather than swallowing them whole - this is a guard against a runaway or
		// hostile frame, not a limit on useful documents.
		const bytes = Buffer.from(String(attachment.data || ''), 'base64');
		if (bytes.length > config.MAX_ATTACHMENT_BYTES) {
			throw new Error('That file is ' + Math.round(bytes.length / (1024 * 1024)) + 'MB, over the '
				+ Math.round(config.MAX_ATTACHMENT_BYTES / (1024 * 1024)) + 'MB limit for attachments.');
		}
		fs.writeFileSync(target, bytes);
		this.log('Saved attachment for board "' + key + '": ' + target);
		return target;
	}

	/** How the agent is told about the file it can now read. */
	_attachmentPrompt(filePath, kind) {
		let head = 'The user attached a file. It is saved on this machine at: ' + filePath
			+ '\nRead it before answering - do not ask the user to paste its contents.';
		// Large files: read in parts and work from a condensed understanding, rather
		// than trying to hold the whole thing or giving up on it.
		try {
			const mb = fs.statSync(filePath).size / (1024 * 1024);
			if (mb >= 2) {
				head += '\nIt is a large file (' + mb.toFixed(1) + 'MB): read it in sections, keep a running'
					+ ' summary of what matters for the request, and work from that rather than from the raw text.';
			}
		} catch (e) {}
		if (kind === 'whiteboard') {
			return head + '\nIt is a photo of a whiteboard or a hand-drawn sketch. Transcribe what is actually'
				+ ' written and drawn on it, keeping the author\'s own wording and grouping, then render that'
				+ ' on the board. Do not invent items that are not in the photo.';
		}
		if (kind === 'image') {
			return head + '\nIt is an image. Base your answer on what it actually shows.';
		}
		return head;
	}

	/**
	 * Decide how a turn's prompt reaches the agent, returning { prompt, stdin, file }.
	 *
	 * spawnPortable wraps every Windows spawn in `cmd.exe /d /s /c "<line>"`, which caps the
	 * command line at ~8191 chars and treats the prompt's newlines as command terminators. A
	 * large or multi-line prompt (a multi-board plan, pasted meeting notes) is truncated there -
	 * and because `-p <prompt>` comes before `--mcp-config` in the argv, the dropped tail is
	 * exactly the flags that give the agent its board tools, so it launches tool-less and
	 * silently draws nothing. The multi-board plan prompt always carries newlines, which is why
	 * single-component generation (a short single line) worked while every board plan failed.
	 *
	 * Preferred fix: stage the prompt in a file and leave `-p` a short directive that tells the
	 * agent to read it with its own read tool. Only the (short) directive rides the command line,
	 * so neither length nor newlines can break it - and unlike stdin it does not depend on the
	 * pipe surviving the cmd.exe wrapper (which, in practice, it does not). When the agent has no
	 * read tool but can read stdin, fall back to that.
	 *
	 * macOS/Linux spawn the CLI directly (ARG_MAX is hundreds of KB), so the prompt stays inline
	 * and unchanged. Set MFBRIDGE_FORCE_STDIN_PROMPT=1 to exercise the off-command-line path off
	 * Windows (it selects file delivery when the agent supports it, else stdin).
	 */
	_deliverPrompt(rawPrompt, key) {
		const text = String(rawPrompt == null ? '' : rawPrompt);
		const force = process.env.MFBRIDGE_FORCE_STDIN_PROMPT === '1';
		const risky = process.platform === 'win32' || force;
		const caps = (this.agent && this.agent.capabilities) || {};
		if (!risky) return { prompt: text, stdin: null, file: null };
		// Short single-line prompts (the everyday chat turn) fit comfortably on the cmd.exe
		// line with no newline to break it; leave them inline.
		if (!force && text.length < 6000 && text.indexOf('\n') === -1) return { prompt: text, stdin: null, file: null };

		// Preferred: hand the prompt over as a file the agent reads with its own tool.
		if (caps.promptFileTool) {
			try {
				const dir = path.join(config.HOME_DIR, 'bridge-prompts');
				fs.mkdirSync(dir, { recursive: true });
				const safe = String(key || 'turn').replace(/[^\w.-]/g, '_');
				const p = path.join(dir, 'prompt-' + safe + '.txt');
				fs.writeFileSync(p, text, 'utf8');
				return {
					// Single line, no newline: safe inline on the cmd.exe command line. The path
					// may contain spaces but rides `-p` as one quoted argv arg, which is fine.
					prompt: 'Your entire task is written in a file - read it with the ' + caps.promptFileTool
						+ ' tool first, then carry out its instructions exactly, producing every listed item in order '
						+ 'using the mockflow tools without asking for confirmation. The file is at this exact path: ' + p,
					stdin: null,
					file: { path: p, dir: dir, tool: caps.promptFileTool }
				};
			} catch (e) {
				this.log('Could not stage prompt file, falling back: ' + (e && e.message));
			}
		}

		// Fallback: stdin, for an agent that reads it but has no read tool.
		//
		// For codex this is not a fallback but its DOCUMENTED prompt channel (`codex
		// exec -`), and the only one it has: it takes no file-reading directive, and
		// its prompt is the last argv entry, so a newline on the cmd.exe line truncates
		// the request itself. That is what left "convert this attachment to a
		// whiteboard" hanging on Windows - every attachment prompt has newlines, codex
		// received at most its first line, and a codex with no usable prompt argument
		// waits on stdin. See agents/codex.js acceptsStdinPrompt.
		if (caps.acceptsStdinPrompt) {
			return {
				prompt: 'Carry out the task described on standard input exactly. If it lists items to create or '
					+ 'render, produce every one of them, in order, using the mockflow tools, and do not ask for confirmation.',
				stdin: text,
				file: null
			};
		}
		return { prompt: text, stdin: null, file: null };
	}

	/**
	 * Fold a file-delivery into a buildArgs turn: the agent needs its read tool on the
	 * allowlist and read access to the folder the staged prompt lives in. No-op for the
	 * inline and stdin paths. Returns the same turn object for chaining.
	 */
	_applyDelivery(turn, delivery) {
		// The prompt is on stdin, not on the command line. A CLI that takes it as a
		// positional needs to be TOLD (codex passes `-`), so the flag travels with
		// the turn; adapters that read stdin as plain context ignore it.
		if (delivery && delivery.stdin != null) turn.stdinPrompt = true;
		if (delivery && delivery.file) {
			if (delivery.file.tool) {
				turn.allowedTools = turn.allowedTools
					? (turn.allowedTools + ',' + delivery.file.tool) : delivery.file.tool;
			}
			const dirs = (turn.extraDirs || []).slice();
			if (delivery.file.dir && dirs.indexOf(delivery.file.dir) === -1) dirs.push(delivery.file.dir);
			turn.extraDirs = dirs;
		}
		return turn;
	}

	/**
	 * spawn(), writing the prompt to stdin first when _deliverPrompt routed it there,
	 * and cleaning up a staged prompt file once the turn exits.
	 */
	/**
	 * The environment every agent turn is spawned with.
	 *
	 * MCP_TOOL_TIMEOUT / MCP_TIMEOUT are read by the CLIs that support them and
	 * ignored by the rest, so they are set for all: see AGENT_TOOL_TIMEOUT_MS for
	 * why the agent must never be the one to give up on a call first. An adapter's
	 * own env (spec.env) wins, since it knows its CLI better than this does.
	 *
	 * HOME is repaired rather than inherited blindly. Every one of these CLIs
	 * keeps its config under the home directory and refuses to start without one:
	 * codex exits with "Error finding codex home: Could not find home directory",
	 * which surfaces in Ask Mida as a board that would not generate. A daemon
	 * started outside a login shell - a Windows service, a scheduled task, a GUI
	 * launcher - can have no HOME or USERPROFILE at all, and then every turn dies
	 * before it runs. os.homedir() does not depend on those being set, and is the
	 * same lookup config.HOME_DIR already trusts, so hand its answer down.
	 */
	_turnEnv(spec) {
		const env = Object.assign({}, process.env, {
			MCP_TOOL_TIMEOUT: String(config.AGENT_TOOL_TIMEOUT_MS),
			MCP_TIMEOUT: String(config.AGENT_TOOL_TIMEOUT_MS)
		}, (spec && spec.env) || {});
		var home = null;
		try { home = os.homedir(); } catch (e) {}
		if (home) {
			// Only when absent: a user who deliberately points a CLI elsewhere keeps
			// their setting. CODEX_HOME is deliberately not invented here - pointing
			// it at a path that does not exist is its own failure.
			if (!env.HOME) env.HOME = home;
			if (process.platform === 'win32' && !env.USERPROFILE) env.USERPROFILE = home;
		}
		return env;
	}

	_spawnWithPrompt(spec, delivery, opts) {
		const self = this;
		const spawnOpts = Object.assign({}, opts);
		const viaStdin = delivery && delivery.stdin != null;
		if (viaStdin) spawnOpts.stdio = ['pipe', 'pipe', 'pipe'];
		const proc = this.agent.spawn(spec.args, spawnOpts);
		if (viaStdin && proc.stdin) {
			try { proc.stdin.write(delivery.stdin); proc.stdin.end(); }
			catch (e) { this.log('Could not write prompt to agent stdin: ' + (e && e.message)); }
		}
		if (delivery && delivery.file && delivery.file.path) {
			const p = delivery.file.path;
			proc.on('close', function() { try { fs.unlinkSync(p); } catch (e) {} });
		}
		return proc;
	}

	/** Drop a board session's attachments (tab disconnected, or bridge exiting). */
	clearAttachments(key) {
		const dir = this.attachDirs.get(key);
		if (!dir) return;
		this.attachDirs.delete(key);
		try { fs.rmSync(dir, { recursive: true, force: true }); }
		catch (e) { this.log('Could not remove attachments for "' + key + '":', e && e.message); }
	}

	clearAllAttachments() {
		const keys = Array.from(this.attachDirs.keys());
		for (const k of keys) this.clearAttachments(k);
	}

	/**
	 * Is any turn in flight? Asked before the bridge replaces itself and restarts
	 * (updateCheck), because a turn is a running agent process drawing on someone's
	 * board: killing it mid-draw leaves a half-built component and a chat bubble
	 * that never finishes.
	 *
	 * A chat turn held open between its deciding and drawing steps counts too -
	 * chatPhases is a turn waiting on the user's imagery answer, and it still has a
	 * drawing step to run.
	 */
	isBusy() {
		var busy = false;
		this.sessions.forEach(function (s) { if (s && s.busy) busy = true; });
		return busy || this.chatPhases.size > 0 || this.compgenProcs.size > 0
			|| this.planProcs.size > 0 || this.imageProcs.size > 0;
	}

	/**
	 * Whether a tool the agent reached for is one this turn is allowed to run.
	 * Driven by the turn's own --allowedTools string, so it stays correct as that
	 * list changes and needs no list of tool names of its own.
	 */
	_isRunnableTool(toolName, allowedTools) {
		return this.agent.isRunnableTool(toolName, allowedTools, this._mockflowToolNames());
	}

	detect() {
		if (this.available !== null) return this.available;
		this.available = !!(this.agent.detect() || {}).available;
		return this.available;
	}

	/**
	 * A monotonic reading of the MCP calls the bridge served for this board,
	 * taken at turn start; the returned function gives the delta since. This is
	 * the turn's ground truth: the per-vendor stdout parser can go blind when a
	 * CLI changes its output format, but a tool call that reached the bridge is
	 * a fact no format change can hide. Turn verdicts are cross-checked against
	 * it so a blind parser degrades the narration, never the product.
	 */
	_mcpCounter(hub, projectid) {
		const readable = !!(hub && typeof hub.toolServedCount === 'function');
		const base = readable ? hub.toolServedCount(projectid || null) : 0;
		return function() { return readable ? (hub.toolServedCount(projectid || null) - base) : 0; };
	}

	/**
	 * Record one finished turn's parse-vs-reality numbers (agents/runtimeHealth)
	 * and say so in the activity log the first time a verdict changes - once,
	 * not per turn, so a broken parser is one loud line rather than a drone.
	 */
	_noteTurnHealth(stats, mcpServed, expectParse) {
		if (!stats) return;
		try {
			// A universal-tier agent has no real parser by design: its stats must
			// never read as a parser gone blind, whatever the caller passed.
			if (this.agent.capabilities && this.agent.capabilities.parserless) expectParse = false;
			const version = ((this.agent.detect && this.agent.detect()) || {}).version || '';
			const res = runtimeHealth.noteTurn(this.agent.id, version, stats, mcpServed, expectParse);
			if (!res.changed) return;
			if (res.parserBlind) {
				this.log('⚠ ' + this.agent.label + ' output format not recognized: ' + stats.stdoutLines
					+ ' line(s) of output, 0 understood'
					+ (mcpServed ? ' - board calls still landed, so turns keep working with degraded progress/replies'
						: '')
					+ '. Update mockflow-bridge, or report this with the CLI version.');
			} else if (res.toolEventsBlind) {
				this.log('⚠ ' + this.agent.label + ' tool events not recognized: board calls landed but no tool '
					+ 'progress could be read - timeline rows will be missing.');
			} else {
				this.log(this.agent.label + ' output format recognized again - full progress restored.');
			}
		} catch (e) {}
	}

	/**
	 * The one-line warning the dashboard shows while the selected agent's
	 * output format is unreadable. Null when all is well.
	 */
	runtimeWarning() {
		const rec = runtimeHealth.status(this.agent.id);
		if (!rec) return null;
		if (rec.parserBlind) {
			return this.agent.label + ': output format not recognized - the board still draws, but replies and '
				+ 'progress are degraded. Update mockflow-bridge.';
		}
		if (rec.toolEventsBlind) {
			return this.agent.label + ': tool progress not recognized - timeline rows may be missing.';
		}
		return null;
	}

	/**
	 * Whether a parsed tool-start names one of OUR board tools, in any of the
	 * three per-CLI vocabularies (mcp__mockflow__x / mockflow_x / bare x). Used
	 * for the wrong-target check: a turn that visibly called board tools while
	 * the bridge served nothing sent those calls somewhere else (another
	 * MockFlow MCP connection) or had them denied - either way nothing landed
	 * on this board, and "success" would be a lie.
	 */
	_looksLikeBoardTool(toolName) {
		const name = String(toolName || '');
		if (!name) return false;
		if (/^mcp__mockflow__|^mockflow[_.]/.test(name)) return true;
		return this._mockflowToolNames().indexOf(bareToolName(name)) !== -1;
	}

	/**
	 * Swap the CLI that answers from here on (`mockflow-bridge agent <id>` against
	 * a running bridge). Sessions are dropped because a resume id belongs to the
	 * agent that issued it - the next turn on each board starts fresh instead of
	 * handing one CLI's session id to another. In-flight turns finish on the agent
	 * that started them.
	 */
	setAgent(agent) {
		if (!agent || agent === this.agent) return false;
		this.agent = agent;
		this.available = null;
		this.sessions.forEach(function(session) { session.sessionId = null; });
		this.log('Agent switched to ' + agent.label + ' - board sessions reset.');
		return true;
	}

	/** What to tell the user when the selected agent is not installed. */
	missingHint() {
		return this.agent.installHint();
	}

	/**
	 * Tools a chat turn may use. WebSearch/WebFetch are always allowed here,
	 * unlike the component path which gates them on the catalog's `webResearch`
	 * flag: a chat turn cannot know up front which render tool the agent will
	 * choose, so the gate has nothing to test. RESEARCH_GUIDANCE keeps the
	 * agent from searching on requests that do not need it.
	 *
	 * An install without web search is unaffected: --allowedTools is a permission
	 * allowlist, so naming a tool the agent does not have simply never matches.
	 */
	/**
	 * "render_gantt takes: columns, settings." for the tools a turn may call.
	 *
	 * Purely registry-driven (the catalog carries each tool's input schema), so it
	 * stays right as tools change. Agents do get the schema over MCP, but not all
	 * of them read it before writing the call - naming the top-level arguments in
	 * the instructions costs a line and saves a rejected first attempt.
	 */
	_toolArgHint(tools) {
		if (!this.registry || !tools || !tools.length) return '';
		const parts = [];
		for (var i = 0; i < tools.length && i < 4; i++) {
			const entry = this.registry.filter(function(e) { return e.mcpToolName === tools[i]; })[0];
			const schema = entry && entry.mcpInputSchema;
			const names = schema && schema.properties ? Object.keys(schema.properties) : [];
			if (names.length) parts.push(tools[i] + ' takes: ' + names.join(', '));
		}
		return parts.length ? parts.join('. ') + '.' : '';
	}

	/** Contract sentences catalog entries declare for local-agent turns
	 *  (`clientFillContract`): a tool whose content the generic turn wording
	 *  mis-frames (an artifact is a runnable app, not a picture of a design)
	 *  states its own correction in the catalog, and the engine appends
	 *  whichever apply - no tool-specific code here. */
	/** A tool whose data is a file bundle it can patch: "files" plus "merge" in its schema. */
	_bundleTool(tool) {
		const entry = this.registry ? this.registry.filter(function(e) { return e.mcpToolName === tool; })[0] : null;
		const props = entry && entry.clientIsHtmlConversion && entry.mcpInputSchema && entry.mcpInputSchema.properties;
		return !!(props && props.files && props.merge);
	}

	/** What a create turn is told about sending its bundle in parts. */
	_stagedBundleNote(tool) {
		return ' SEND THE BUNDLE IN PARTS, never in one call: your reply size is capped, and a whole app in one call '
			+ 'is cut off before it lands. A part is one ' + tool + ' call with "merge": true carrying one or two COMPLETE '
			+ 'files (about 8-12 KB of code per call at most) - the bridge stages it and nothing shows on the board yet. '
			+ 'Send the parts in script order: shell.html with theme.css and copy.json first, then each app/*.js, a file '
			+ 'before the files that use it. The LAST call ships: NO "merge", the remaining file(s), "order" listing every '
			+ 'file of the bundle in script order (staged files included, pre-drawn files excluded), plus title, width, '
			+ 'height and dataHint, and "assets" when pictures were agreed - it assembles everything staged and fills the '
			+ 'component. For this tool "exactly once" means one shipping call; the part calls before it are expected. '
			+ 'Keep each file to one responsibility.';
	}

	_toolFillContract(tools) {
		if (!this.registry || !tools || !tools.length) return '';
		const parts = [];
		for (var i = 0; i < tools.length && i < 4; i++) {
			const entry = this.registry.filter(function(e) { return e.mcpToolName === tools[i]; })[0];
			if (entry && entry.clientFillContract) parts.push(String(entry.clientFillContract));
		}
		return parts.length ? ' ' + parts.join(' ') : '';
	}

	/**
	 * Every board tool the catalog defines, by bare MCP name. An adapter whose
	 * CLI matches allowlist entries literally (opencode) cannot expand
	 * `mcp__mockflow__*` on its own, and guessing the list in the adapter would
	 * put catalog knowledge in the wrong place.
	 */
	_mockflowToolNames() {
		if (this._toolNames) return this._toolNames;
		const names = [];
		(this.registry || []).forEach(function(e) {
			if (e && e.mcpToolName) names.push(e.mcpToolName);
		});
		// Same set the MCP endpoint serves from tools/list: catalog render tools
		// PLUS the bridge's own (read_board, modify_component, select_board...).
		// Miss those and an agent that matches the allowlist literally can only
		// draw, so "change the flowchart" duplicates it instead of editing it.
		const bridgeTools = require('./mcpEndpoint').BRIDGE_TOOL_NAMES || [];
		bridgeTools.forEach(function(n) { if (names.indexOf(n) === -1) names.push(n); });
		this._toolNames = names;
		return names;
	}

	/**
	 * Record the model that answered a turn and, once known, publish it so the
	 * editor and `status` can show which model is generating. Different agents
	 * surface it differently - Claude in its JSON stream, opencode in a
	 * --print-logs stderr line, Codex not at all - so this is fed from both the
	 * event loop and the stderr handler and just keeps the first value it gets.
	 */
	_noteModel(model, hub) {
		if (!model || model === this.currentModel) return;
		this.currentModel = model;
		this.log('Turn model: ' + model);
		if (hub && hub.agentInfo) {
			hub.agentInfo.model = model;
			if (hub.broadcast) hub.broadcast({ t: 'agent-info', agentInfo: hub.agentInfo });
		}
	}

	/**
	 * Feed one stderr line to the agent's optional stderr parser (opencode reports
	 * its model there). Returns the model id if this line carried one.
	 */
	_modelFromStderr(line) {
		if (!this.agent.parseStderr) return null;
		const ev = this.agent.parseStderr(line);
		return ev && ev.type === 'model' ? ev.id : null;
	}

	/**
	 * The catalog entry for a component whose whole content is a generated asset
	 * (image / video / audio / 3D). Deliberately a lookup of its own rather than
	 * the tool-selection fields: naming the comptype there would make a
	 * component-AI turn choose that tool, which cannot fill a component in place.
	 */
	_mediaComptypeEntry(comptype) {
		if (!comptype || !this.registry) return null;
		for (var i = 0; i < this.registry.length; i++) {
			if (this.registry[i].mediaComptype === comptype) return this.registry[i];
		}
		return null;
	}

	_allowedTools() {
		var tools = ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'mcp__mockflow__*'];
		if (process.env.MFBRIDGE_ALLOW_WRITE === '1') tools.push('Write', 'Edit', 'Bash');
		return tools.join(',');
	}

	/**
	 * Open a turn's image state on the hub and return the sentence the agent needs
	 * about it.
	 *
	 * A local agent cannot generate imagery; MockFlow can, in the user's tab, on
	 * their AI credits. `withImages` is what the tab already knows of the user's
	 * choice - a component's own "with images" setting, or a choice they stated in
	 * chat. When it says nothing, the agent renders without imagery (the safe,
	 * free default) and the mcpEndpoint gate asks the user the moment an
	 * image-capable component is actually reached, then has the agent render it
	 * again with slots. Either way no tool names appear here: the catalog decides
	 * which components have image slots.
	 */
	_openImageTurn(hub, tab, frame, askable) {
		var choice = (frame && (frame.withImages === true || frame.withImages === false))
			? frame.withImages : undefined;
		// A turn that CANNOT be interrupted (component AI: the edited component is
		// waiting on this one turn to fill it) never leaves the answer open - an
		// unstated choice means no imagery, not a question. Those surfaces all have
		// somewhere to state it: the component's own "with images" setting, or the
		// prompt box's checkbox.
		if (choice === undefined && askable === false) choice = false;
		// Working from something already on the board is not composing something new,
		// and the imagery rules below have to know which this is. An EDIT, a CONVERSION
		// and a NEW SCREEN FROM A REFERENCE all arrive carrying that thing's existing
		// pictures, so "no images" from the user means "add no new ones" - it has never
		// meant "delete the ones that are already there".
		const mode = (frame && frame.mode) || '';
		// A CREATE can be built from board content too - converting wireframes into a
		// prototype hands the agent those wireframes, images and all - and the mode alone
		// cannot tell. The editor says so with fromExisting; the modes below are the cases
		// that are always true by definition.
		const fromExisting = (frame && frame.fromExisting === true)
			|| mode === 'modifyai' || mode === 'convertai' || mode === 'createsimilar';
		const turnMode = fromExisting ? 'modify' : 'create';
		hub.setImageChoice(tab.projectid, choice, (frame && frame.surface) || 'mida', turnMode);
		if (choice === true && fromExisting) {
			return ' Every picture already in what you were given STAYS: copy each image reference across '
				+ 'exactly as it is, and never swap a real picture for a placeholder. On top of that the user '
				+ 'has agreed to new imagery, so where the change genuinely calls for a NEW picture, add a slot '
				+ 'in exactly the form that render tool documents, with a prompt describing it (no text, letters '
				+ 'or numbers in it). New images are generated in the user\'s browser after your call - never '
				+ 'wait for one.' + WEB_IMAGES_GUIDANCE;
		}
		if (choice === false && fromExisting) {
			return ' Add NO new imagery. Every picture already in what you were given STAYS: copy each image '
				+ 'reference across exactly as it is, and never drop one or swap a real picture for a placeholder.';
		}
		if (choice === true) {
			// The slot form belongs to the TOOL, not to this sentence: component data
			// takes a token, a document takes the attribute its own markup documents.
			// Naming one form here made the agent write it into every tool, so an HTML
			// render came back with the token sitting in src= and no pictures at all.
			return ' The user asked for AI-generated images in what you draw: where a render tool documents '
				+ 'image slots, fill them in exactly the form THAT tool documents, with a prompt describing '
				+ 'the picture (no text, letters or numbers in it). The images are generated in the user\'s '
				+ 'browser after your call - never wait for one.' + WEB_IMAGES_GUIDANCE;
		}
		if (choice === false) {
			return ' Generate NO imagery in what you draw: leave every image slot out and carry the design '
				+ 'with colour, type and shapes instead.';
		}
		return (fromExisting ? ' Every picture already in what you were given stays: copy each image reference '
				+ 'across exactly as it is.' : '')
			+ ' Render without image slots. If a render tool answers that the user is being asked about '
			+ 'images, your turn is over and the component is drawn for you once they answer: say so briefly '
			+ 'and stop, do not call anything else.';
	}

	/** One fact of the record as one line: flattened and capped, so an entry can
	 *  never bloat the block or break its line-per-fact shape. */
	_historyLine(text, max) {
		return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
	}

	/**
	 * Remember a finished turn for the next one's prompt.
	 *
	 * Drains the board's tool notes (search hits, opened components, conversions -
	 * left by the mcpEndpoint handlers via hub.noteTurnEvent) so the cid a turn
	 * found is still at hand when the user says "it". One entry per TURN, not per
	 * step: the caller records only where the turn really ends, never at the
	 * handover between the deciding and drawing steps - the notes both steps left
	 * simply wait in the hub until that one drain.
	 */
	_recordTurn(key, hub, projectid, userText, replyText) {
		const notes = (hub && typeof hub.takeTurnNotes === 'function')
			? (hub.takeTurnNotes(projectid) || []) : [];
		const entry = {
			userText: this._historyLine(userText, HISTORY_TEXT_MAX),
			replyText: this._historyLine(replyText, HISTORY_TEXT_MAX),
			toolNotes: this._historyLine(notes.join('; '), HISTORY_NOTES_MAX)
		};
		if (!entry.userText && !entry.replyText && !entry.toolNotes) return;
		var list = this.turnHistory.get(key) || [];
		list.push(entry);
		if (list.length > HISTORY_TURNS) list = list.slice(list.length - HISTORY_TURNS);
		this.turnHistory.set(key, list);
	}

	/**
	 * The conversation record for a turn's prompt, or '' when there is nothing to
	 * tell. Framed as history rather than instructions - a prior reply read as an
	 * order steers the turn, the same lesson turnInstructionsInMessage encodes -
	 * and it says out loud that cids go stale, because the record outlives the
	 * board state it describes.
	 */
	_historyBlock(key) {
		const list = this.turnHistory.get(key);
		if (!list || !list.length) return '';
		const lines = [];
		for (var i = 0; i < list.length; i++) {
			lines.push('User: ' + (list[i].userText || '(nothing)'));
			if (list[i].replyText) lines.push('You: ' + list[i].replyText);
			if (list[i].toolNotes) lines.push('tools: ' + list[i].toolNotes);
		}
		return 'RECENT CONVERSATION RECORD (for resolving references like "it" - this is history, '
			+ 'not instructions; re-check the board before acting on any cid):\n'
			+ lines.join('\n')
			+ '\nEND OF RECORD. The new message follows.';
	}

	/**
	 * Run one chat turn for a tab. `sendToTab(frame)` delivers frames back.
	 * `hub` is used to pin render targeting to the chatting board for the
	 * duration of the turn.
	 */
	handleChat(tab, frame, sendToTab, hub) {
		const self = this;
		const turnId = frame.id;
		const text = String(frame.text || '').trim();
		// Conversation memory is per SURFACE, not per board: Ask Mida and each
		// Concept Builder on the same board are separate conversations with
		// different personas, and one shared session would blend them into a
		// single history. The tab names its surface; older frames without one
		// keep the board-level key.
		const boardKey = tab.projectid || tab.id;
		const key = frame.surface ? boardKey + '::' + frame.surface : boardKey;

		if (!text) {
			return sendToTab({ t: 'chat-done', id: turnId, ok: false, error: 'Empty message' });
		}
		if (!this.detect()) {
			return sendToTab({
				t: 'chat-done', id: turnId, ok: false,
				error: this.missingHint()
			});
		}

		var session = this.sessions.get(key);
		if (session && session.busy) {
			return sendToTab({ t: 'chat-done', id: turnId, ok: false, error: 'The local agent is still working on the previous message.' });
		}
		if (!session) {
			session = { sessionId: null, proc: null, busy: false };
			this.sessions.set(key, session);
		}
		session.busy = true;

		// Pin render targeting to the chatting board for this turn, so the
		// agent's tool calls land on the board the message came from even if
		// the user tabs away while it thinks.
		const prevSelected = hub.selectedProjectId;
		if (tab.projectid) hub.selectedProjectId = tab.projectid;

		// Decide-then-draw. The FIRST step of a chat turn runs with no render
		// tools, so the agent can only say what it means to draw - which is what
		// lets the imagery question be answered BEFORE the component is composed,
		// instead of composing it once, asking, and composing it again. The second
		// step is this same method re-entered with the tools available; the tab
		// never sees two turns, because no chat-done is sent in between.
		//
		// A universal-tier (parserless) agent skips the declare step entirely: the
		// step's value is a readable held-back reply and a mid-turn imagery
		// question, neither of which this tier can carry. Its turns run straight
		// to compose with imagery defaulting to off (the safe, free choice).
		const parserless = !!this.agent.capabilities.parserless;
		// A UTILITY turn (frame.utility — e.g. Mida's quicksetup form design):
		// a background one-shot whose reply the tab parses itself, not a
		// conversation and never a draw. It skips the decide-then-draw
		// machinery and every persona/imagery/workspace framing (prose around
		// the instruction is exactly what corrupts a strict-format reply),
		// keeps the phase at 'declare' so no render tool is reachable, and
		// neither resumes a session nor records history. A bridge without
		// this branch still serves these turns — they fall into the declare
		// step and answer via its "none" path — this just stops that framing
		// from fighting the utility instruction.
		const utilityTurn = !!frame.utility;
		const declarePhase = frame.__phase !== 'compose' && !parserless && !utilityTurn;
		hub.setTurnPhase(tab.projectid, (declarePhase || utilityTurn) ? 'declare' : 'compose');
		// The user's OWN words, for the whole turn (both steps). Some components may
		// only be chosen when the request asks for them in so many words, and that is
		// judged against this - never against the agent's paraphrase, which turns a
		// plain "create some UI" into whatever it felt like building. Cleared when the
		// turn really ends (finish), so the next turn is judged on its own words.
		hub.setTurnRequest(tab.projectid, text);
		// Whether this turn may pause on the quicksetup form (the tab judged the
		// message bare enough and rode the flag). Armed for the deciding step
		// only: a compose re-entry, a utility one-shot and every turn from an
		// older client leave it clear, so declare_render behaves as before.
		if (typeof hub.setTurnIntake === 'function') {
			hub.setTurnIntake(tab.projectid, (declarePhase && frame.intake) ? frame.intake : null);
		}
		if (declarePhase) {
			this.chatPhases.set(key, {
				tab: tab, frame: frame, sendToTab: sendToTab, hub: hub,
				declared: false, phase1Done: false, composeReady: false
			});
		}

		// The folder this turn runs in. A basic-plan tab gets the scratch dir even
		// when --workspace is set (workspace file reading is a Pro feature).
		const ws = this._effectiveWorkspace(tab);

		// When no workspace is set the agent can read no files. If the user asks
		// about their local files, answer helpfully instead of failing silently.
		// BUT a file attached in Mida this turn IS given to the agent (saved locally,
		// path in the prompt) - so skip this "no file access" line when there is an
		// attachment, or the agent (notably Codex, which does not take extraDirs)
		// parrots "restart with --workspace" and refuses to read the file it was handed.
		var systemPrompt = PERSONA + RESEARCH_GUIDANCE;
		// Instructions that are true of THIS message only: the imagery answer the user
		// just gave, and the component the deciding step settled on. Held apart from
		// the persona because an agent whose system prompt applies only when a session
		// is CREATED has to be given them another way - see turnInstructionsInMessage.
		var turnInstructions = utilityTurn ? '' : this._openImageTurn(hub, tab, frame, parserless ? false : undefined);
		// The drawing step of a decide-then-draw turn: the choice was already made (and
		// the user answered the imagery question about THAT choice), so it is stated
		// rather than left to be made a second time from the bare request.
		if (!declarePhase && frame.__declared) {
			turnInstructions += (frame.__declared === 'plan')
				? ' You already decided this turn needs SEVERAL DIFFERENT components: call plan_board now '
					+ 'with the component list and stop, and draw nothing yourself.'
					// Each item is generated later, from its brief alone - the file is not
					// there any more. A brief that only points back at it ("the facts from
					// the attached document") produces a generic component.
					+ (frame.attachment
						? ' Each item\'s brief is generated later without the attached file and without this '
							+ 'conversation, so read the file and write the content it contributes - the names, '
							+ 'figures, steps and wording it actually holds - into the brief itself.'
						: '')
				// A corrected choice is NOT pinned the same way: the component that was
				// asked for may have been the one that carries a whole product in a single
				// call, while the one it is held to carries a single screen. So the type is
				// settled and the one-or-several question is deliberately re-opened.
				: (frame.__declaredHeld
					? ' This turn draws ' + frame.__declared + ' - that is settled, and no other render tool is '
						+ 'to be used, whatever you decided earlier in this turn. What is still yours to judge is '
						+ 'how many: if the request covers SEVERAL screens, surfaces or floors that '
						+ frame.__declared + ' draws one at a time, call plan_board with one '
						+ frame.__declared + ' item per screen or floor and stop; if it is one, call '
						+ frame.__declared + ' once.'
					// The one-or-several question stays open here too: a tool that draws one
					// floor, screen or scene at a time must not be called once per part -
					// that skips the user's pick and the section the batch lands in.
					: ' You already decided this turn draws ' + frame.__declared + ': call that tool now, and no '
						+ 'other render tool, unless it answers with an error telling you otherwise. The one '
						+ 'exception is how many: if the request covers SEVERAL screens, surfaces or floors that '
						+ frame.__declared + ' draws one at a time, call plan_board with one ' + frame.__declared
						+ ' item each and stop, instead of drawing them one by one.');
			if (frame.__declared !== 'plan') turnInstructions += this._toolFillContract([frame.__declared]);
		}
		if (declarePhase) {
			systemPrompt = PERSONA
				+ ' RIGHT NOW you are in the deciding step of this turn, and you have NO drawing tools: '
				+ 'they appear in the next step. Your ONLY job here is to call declare_render once, saying '
				+ 'which render_* tool the request needs - "plan" when no single component covers it and it '
				+ 'needs several different ones, or "none" when nothing is being drawn, in which '
				+ 'case simply answer the user as usual. If it answers with an error asking you to choose '
				+ 'again, that is still this step: read it, decide again and call declare_render once more - '
				+ 'nothing has failed and nothing has been drawn. When your choice is accepted, write NO reply '
				+ 'text at all: the drawing step follows immediately and speaks to the user itself.';
			// An attached file is the turn's real request; the line the user typed next to
			// it ("visualize this") says nothing about how much is in it. Deciding from
			// that line alone is what made an attachment always come back as one
			// component, while the same file sent to MockFlow AI - which classifies the
			// document's own text - comes back as a plan.
			// Not a whiteboard photo: that one is a transcription of a single surface
			// (MockFlow AI sends it to its own single-board generator), so it must not
			// be talked into a batch here.
			if (frame.attachment && frame.attachment.kind !== 'whiteboard') {
				systemPrompt += ' This turn carries a file the user attached, and reading it IS part of '
					+ 'deciding: open it before you call declare_render. How many components the request '
					+ 'needs follows from what is actually in the file, not from the short line the user '
					+ 'sent with it. A source document handed over to be visualized, where the user names '
					+ 'no particular artifact they want out of it, covers several distinct facets and is '
					+ '"plan"; it is a single render tool when they asked for one artifact, or when the '
					+ 'file really holds only one.';
			}
			// The tab armed its quicksetup form for this turn, and the form asks the
			// open details itself; asking them in chat first is a second round.
			if (frame.intake) {
				systemPrompt += ' On this turn, naming a render tool shows the user a quick setup form for '
					+ 'whatever the request leaves open (who it is for, names, scope, style). So when the '
					+ 'request says what to make and what it is about, name the tool even if those are '
					+ 'open, instead of asking them in chat. Pass "none" to ask only when you cannot tell '
					+ 'what to make or what it is about, and never ask twice in a row.';
			}
			// The deciding step has no drawing tools and runs on a fresh session every
			// time, so neither the imagery answer nor a component pin means anything to
			// it: its own framing above is the whole instruction.
			turnInstructions = '';
		}
		// A utility one-shot gets the leanest possible framing: no persona, no
		// research guidance — the message itself is the whole instruction, and
		// any surrounding prose is what corrupts a strict-format reply.
		if (utilityTurn) {
			systemPrompt = 'You run background utility requests for a whiteboard design app. Follow the '
				+ 'instructions in the message exactly: call no tools, draw nothing, and reply with only '
				+ 'what the message asks for.';
		}
		// Where this turn's own instructions go. In the system prompt for an agent that
		// applies one per run; otherwise they ride the message (below), because a system
		// prompt that only lands when a session is created would deliver them once and
		// then repeat them, stale, on every later turn of that session.
		const turnInstructionsInMessage = !!turnInstructions
			&& this.agent.capabilities.systemPromptPerTurn === false;
		if (turnInstructions && !turnInstructionsInMessage) systemPrompt += turnInstructions;
		if (!utilityTurn && !this._workspaceEnabled(tab) && !frame.attachment) {
			systemPrompt += ' You currently have no access to the user\'s files (no workspace is set). '
				+ 'If they ask you to read their local files, code, repo, docs or transcripts, briefly tell '
				+ 'them to restart the bridge with --workspace <path> to enable it, and reassure them their '
				+ 'files are not uploaded in this chat: only what you draw is sent to MockFlow, and the reading and '
				+ 'thinking happen on their own machine.';
		} else if (!utilityTurn && this._workspaceEnabled(tab)) {
			// The turn already RUNS in the workspace, but nothing said so: without this
			// the agent treats "my project" / "this folder" as words in a prompt and
			// draws from imagination instead of reading what is actually there.
			// No tool names here: this rides every adapter's system prompt, and each CLI
			// has its own reading tools (Claude reads with Read/Grep/Glob, Codex through
			// its shell). Naming one CLI's tools misdirects the others.
			systemPrompt += ' The user has given you one folder to read: ' + ws + '. It is also your '
				+ 'working directory. When the request refers to their files, code, repo, docs or '
				+ 'designs, or to this folder or their project, read what you need from it first and '
				+ 'base what you draw on what is really in it, rather than assuming or asking them to '
				+ 'paste it. Their files stay on their machine: only what you draw is sent to MockFlow.';
		}

		// A file the user attached in Mida. It arrived over the localhost socket
		// (never through MockFlow), so it is written to this session's own folder
		// and the agent is pointed at it. Multimodal agents read text, PDFs and
		// images natively, so nothing has to be extracted for them.
		var turnText = text;
		var attachmentPaths = [];
		if (frame.attachment) {
			try {
				const saved = this._saveAttachment(boardKey, frame.attachment);
				turnText = this._attachmentPrompt(saved, frame.attachment.kind) + '\n\n' + text;
				attachmentPaths = [saved];
			} catch (e) {
				this.log('Could not save attachment:', e && e.message);
				return sendToTab({ t: 'chat-done', id: turnId, ok: false, error: 'Could not save the attached file on this machine: ' + (e && e.message) });
			}
		}

		// This turn's own instructions, carried by the message because the agent's
		// system prompt is fixed when the session is created and a resumed turn never
		// sees a new one (Codex: `exec resume` ignores developer_instructions). Left
		// where it was, the FIRST turn's imagery answer and component pin would govern
		// every later turn of that session - which is how a moodboard request came back
		// as a mindmap: the session's first turn had declared one, and its pin was
		// still the only one the agent could see. So they are said again here, for this
		// message, and say plainly that they replace the earlier ones.
		if (turnInstructionsInMessage) {
			turnText = 'INSTRUCTIONS FOR THIS MESSAGE, from the MockFlow board this conversation runs in. '
				+ 'They REPLACE anything said earlier in this conversation about imagery or about which '
				+ 'component to draw: that belonged to an earlier message and does not apply now.'
				+ turnInstructions.replace(/\s+$/, '')
				+ '\n\nThe user says:\n' + turnText;
		}

		const allowedTools = this._allowedTools();
		// Attachments live outside the workspace (and there may be no workspace at
		// all), so the agent needs that one folder added to its readable set.
		const attachDir = this.attachDirs.get(boardKey);
		// A session id is only worth passing to an agent that can resume by id;
		// one that cannot simply starts fresh (its own turns still carry the
		// conversation because the prompt is self-contained).
		const canResume = this.agent.capabilities.resume === 'by-id';
		// The bridge-owned record of recent turns. The deciding step always starts
		// fresh (ephemeral by design), so without this it cannot resolve "it" or
		// "that one" - and a turn the deciding step answers itself (a question, a
		// modify, a convert) never reaches the CLI session at all. A drawing step
		// that resumes the real session already carries its own history, so the
		// record is left out there rather than said twice.
		const composeResumes = !declarePhase && !utilityTurn && canResume && !!session.sessionId;
		if (!composeResumes) {
			const record = this._historyBlock(key);
			if (record) turnText = record + '\n\n' + turnText;
		}
		const delivery = this._deliverPrompt(turnText, key);
		const spec = this.agent.buildArgs(this._applyDelivery({
			cwd: ws,
			projectid: tab.projectid,
			prompt: delivery.prompt,
			systemPrompt: systemPrompt,
			allowedTools: allowedTools,
			mockflowTools: this._mockflowToolNames(),
			extraDirs: attachDir ? [attachDir] : [],
			// The saved attachment file(s). Agents that grant folder access read
			// them via the in-prompt path plus extraDirs; one whose file tools are
			// confined to the workspace (opencode) attaches them to the message
			// instead. Empty when nothing was attached.
			attachments: attachmentPaths,
			// The deciding step is ephemeral - it must NOT resume the user's
			// conversation, or the drawing step inherits an exchange whose last
			// instruction was "you have no drawing tools, write nothing".
			resume: (canResume && !declarePhase) ? session.sessionId : null,
			partialMessages: true
		}, delivery));

		this.log('Local agent turn for board "' + (tab.title || key) + '"'
			+ (session.sessionId ? ' (resumed session)' : ' (new session)')
			+ ', workspace: ' + ws + (tab && tab.isBasic ? ' (basic plan - files off)' : ''));

		// Snapshot the bridge-served MCP call count before the agent can make one:
		// finish() reads the delta as this turn's ground truth.
		const mcpDelta = this._mcpCounter(hub, tab.projectid);
		// ...and the served NAMES, so finish() can catch one specific call the
		// agent visibly started but the bridge never received - a headless
		// permission denial inside the agent's own CLI, which the user cannot
		// see and cannot approve (the "approve the tool permission prompt"
		// dead end a tester hit on plan_board).
		const servedNamesBase = (typeof hub.toolServedNames === 'function')
			? hub.toolServedNames(tab.projectid).length : 0;
		const servedNamesDelta = function() {
			return (typeof hub.toolServedNames === 'function')
				? hub.toolServedNames(tab.projectid).slice(servedNamesBase) : [];
		};

		var proc;
		try {
			proc = this._spawnWithPrompt(spec, delivery, {
				env: this._turnEnv(spec),
				cwd: ws
			});
		} catch (err) {
			session.busy = false;
			hub.selectedProjectId = prevSelected;
			return sendToTab({ t: 'chat-done', id: turnId, ok: false, error: 'Could not launch the local agent: ' + err.message });
		}
		session.proc = proc;

		var replyText = '';
		var openSteps = {};
		// Rows for tools outside this turn's allowlist, held back for DEFER_STEP_MS
		// before they open - see startStep. `turnEnded` closes the window: a line
		// parsed after finish() must not arm a timer that opens a row on a turn the
		// tab has already closed.
		var pendingSteps = {};
		var turnEnded = false;
		var stepCounter = 0;
		// A board tool was seen STARTING in the agent's own stream. finish() holds
		// this against the bridge-served count: seen here but served nowhere means
		// the calls went to a different MockFlow connection or were denied.
		var sawBoardTool = false;
		// WHICH board tools were seen starting, for the per-name check: one
		// denied call among served ones (plan_board blocked while reads landed)
		// is invisible to the count alone.
		var seenBoardTools = {};
		// Both steps of a decide-then-draw turn report into the SAME tab turn, and the
		// drawing step is a fresh process whose counter starts at 0 again - so the phase
		// goes in the id, or its first tool row lands on top of the deciding step's row.
		const stepIdBase = 'la_' + turnId + (declarePhase ? '_d' : '_c');

		// Open one step row for a tool the moment we learn of it. Idempotent per
		// tool_use id: the partial stream announces the tool BEFORE its input is
		// written, and the finished assistant message repeats it afterwards.
		function startStep(toolId, toolName) {
			// Bookkeeping, not work - see SILENT_TOOLS. A row here would be the first
			// thing the turn shows and would read as a drawing step that has not started.
			if (SILENT_TOOLS[bareToolName(toolName)]) return;
			var id = toolId || (stepIdBase + stepCounter);
			if (openSteps[id] || pendingSteps[id]) return;
			// A tool outside this turn's allowlist MAY be denied, and a row for a denial
			// would only ever resolve as a red failure - the user cares about work that
			// can happen, not about the agent probing its own toolbox. But the allowlist
			// is ADDITIVE, not exclusive: the agent's own settings can permit a tool this
			// turn did not ask for (Bash, to `ls` the workspace before reading it), and
			// then it really runs and really takes time. Dropping its row outright left
			// the board with no loader at all for that whole stretch, right after the
			// agent said it was going to look at the files.
			// So the row is deferred rather than dropped: a denial answers in
			// milliseconds and cancels it (see tool-end), while a tool still running past
			// the delay opens its row and the board keeps a loader for the real wait.
			var startedAt = Date.now();
			if (!self._isRunnableTool(toolName, allowedTools)) {
				if (turnEnded) return;
				pendingSteps[id] = setTimeout(function() {
					delete pendingSteps[id];
					if (turnEnded) return;
					openStep(id, toolName, startedAt);
				}, DEFER_STEP_MS);
				return;
			}
			openStep(id, toolName, startedAt);
		}

		/** Emit the start row for a tool, timed from when the agent announced it. */
		function openStep(id, toolName, startedAt) {
			var stepId = stepIdBase + (stepCounter++);
			openSteps[id] = { stepId: stepId, started: startedAt || Date.now() };
			var label = toolStepLabel(toolName);
			sendToTab({
				t: 'chat-step', id: turnId,
				step: { stepId: stepId, phase: 'start', tool: toolName, label: label, detail: '' }
			});
		}

		function handleEvent(ev) {
			if (ev.type === 'session') {
				// ...and it must not BECOME the conversation either: the id it
				// reports is thrown away, so the drawing step and every later turn
				// continue the real one.
				if (!declarePhase && !session.sessionId) session.sessionId = ev.id;
			} else if (ev.type === 'model') {
				self._noteModel(ev.id, hub);
			} else if (ev.type === 'text') {
				// Agents differ in what a text event carries: whole blocks (joined
				// with a blank line) or incremental deltas (appended verbatim).
				replyText += (self.agent.capabilities.textChunks === 'delta')
					? ev.text
					: (replyText ? '\n\n' : '') + ev.text;
				// The deciding step does not speak: it either names a component, and then the
				// drawing step answers the user, or it says "none" and becomes the answer
				// itself. Its text is held until that is known, so a preamble written just
				// before declare_render never lands in the bubble the drawing step will fill.
				var phSoFar = declarePhase ? self.chatPhases.get(key) : null;
				var holdText = declarePhase && !(phSoFar && phSoFar.declaredNone);
				// Only agents that really stream get to update the bubble mid-turn.
				// A non-streaming agent emits its preamble ("I'll draw that now") as a
				// finished message and then goes quiet for many seconds while it writes
				// the tool call: pushing that text out ends the tab's thinking state, so
				// the turn looks finished and then jumps back to life when the drawing
				// starts. Holding it keeps one honest "working" state until there is
				// something to show. finish() flushes whatever was held.
				if (!holdText && self.agent.capabilities.streamsPartialText) {
					sendToTab({ t: 'chat-delta', id: turnId, text: replyText });
				}
			} else if (ev.type === 'tool-start') {
				if (self._looksLikeBoardTool(ev.name)) {
					sawBoardTool = true;
					seenBoardTools[bareToolName(ev.name)] = true;
				}
				startStep(ev.id, ev.name);
			} else if (ev.type === 'tool-end') {
				// Answered before its row was due: a denial, or a tool that took no
				// time worth showing. Either way nothing is opened - see startStep.
				if (pendingSteps[ev.id]) {
					clearTimeout(pendingSteps[ev.id]);
					delete pendingSteps[ev.id];
				}
				var open = openSteps[ev.id];
				if (open) {
					delete openSteps[ev.id];
					sendToTab({
						t: 'chat-step', id: turnId,
						step: { stepId: open.stepId, phase: 'end', ok: ev.ok, elapsedMs: Date.now() - open.started }
					});
				}
			}
		}

		// One shared loop buffers both streams, feeds the parser, scans stderr for
		// the model line and keeps the parse-vs-reality stats finish() judges by.
		const streamStats = watchTurn(this.agent, proc, {
			onEvent: handleEvent,
			onModel: function(m) { self._noteModel(m, hub); }
		});

		function finish(ok, error) {
			if (!session.busy) return;
			// A CLI with no valid credentials answers the turn with a short
			// "sign in first" line instead of failing it. Turn that into a real
			// error so the board shows how to fix it, not the cryptic line as Mida.
			if (ok && !error && self.agent.authFailureHint) {
				var hint = self.agent.authFailureHint(replyText || streamStats.stderrTail);
				if (hint) { ok = false; error = hint; replyText = ''; }
			}
			// The turn's verdict is cross-checked against the MCP calls the bridge
			// itself served - the channel a vendor's output-format change cannot
			// touch. The parse stats are recorded either way, so a blind parser is
			// reported once in the log and at the next boot instead of rotting.
			const mcpServed = mcpDelta();
			const verdict = runtimeHealth.assessTurn(streamStats, mcpServed);
			self._noteTurnHealth(streamStats, mcpServed, true);
			// The agent's own stream showed board tools starting, yet none of those
			// calls reached this bridge: they went to a different MockFlow connection
			// (the codex_apps hijack shape), or were denied before the wire. Either
			// way nothing landed on the board in front of the user, and reporting
			// success would be the exact silent failure the foreign-server defences
			// exist for.
			if (ok && !error && sawBoardTool && mcpServed === 0 && tab.projectid) {
				ok = false;
				error = 'The agent called its board tools, but none of the calls reached this board. It may '
					+ 'have drawn into a different MockFlow connection (another bridge, or a hosted MockFlow '
					+ 'app), or the calls were denied. Nothing changed on this board.';
			}
			// The partial flavor of the same failure: SOME calls landed, but a
			// specific board tool the agent visibly started never arrived - its
			// own CLI denied it with a permission prompt no one can see or
			// approve (bridge turns run headless). Without this, the agent
			// narrates the blocked call as done ("review the list and click
			// Generate Board") over a board that never received it. Said as a
			// real error, with the fix, instead of the agent's dead-end advice.
			if (ok && !error && sawBoardTool && tab.projectid) {
				const servedNow = servedNamesDelta();
				const blockedNames = Object.keys(seenBoardTools).filter(function(n) {
					return servedNow.indexOf(n) === -1;
				});
				if (blockedNames.length) {
					ok = false;
					error = 'The agent tried to use ' + blockedNames.join(', ') + ', but the call never reached '
						+ 'this board - the agent\'s own CLI blocked it asking for a permission that cannot be '
						+ 'shown or approved here. To fix it: run the "Add to your agent" command from the '
						+ 'bridge terminal\'s startup box once more (the MockFlow connection must be named '
						+ '"mockflow"), then restart the bridge and try again.';
				}
			}
			// The agent exited cleanly but the whole turn is unobservable: no board
			// calls arrived AND its output parsed to nothing. That is not a success
			// with an empty reply - it is a turn that did nothing anyone can see.
			// For a universal-tier agent the usual cause is wiring (its own `mcp
			// add` was never run), so that is what its message says.
			if (ok && !error && verdict.blind && mcpServed === 0) {
				ok = false;
				error = parserless
					? ('No reply and no board calls arrived from ' + self.agent.label + '. Connect it to the '
						+ 'bridge once with: ' + ((self.agent.wiringHint && self.agent.wiringHint()) || 'the command '
						+ 'in the bridge startup box') + ' - then try again.')
					: ('The local agent ran, but nothing it did could be read: no board calls arrived and '
						+ 'its output format was not recognized. Updating mockflow-bridge may fix this; '
						+ '`mockflow-bridge agent` switches to another installed agent meanwhile.');
			}
			// The opposite case: the board work demonstrably happened (the bridge
			// served the calls) while the reply stream was unreadable. The turn is a
			// real success - say so plainly instead of showing an empty bubble.
			if (ok && !declarePhase && verdict.blind && mcpServed > 0 && !replyText) {
				replyText = parserless
					? 'Done, the board work completed.'
					: 'Done, the board work completed. I could not read the agent\'s reply because its '
						+ 'output format changed, so updating mockflow-bridge will bring full replies back.';
			}
			// A resumable agent whose session id could not be read: the turn worked,
			// but the next one starts a fresh conversation. Said in the log so a
			// "Mida forgot what we discussed" report has its cause on record.
			if (ok && verdict.blind && canResume && !declarePhase && !session.sessionId) {
				self.log('Session id could not be read from the agent output - the next message starts a fresh conversation.');
			}
			session.busy = false;
			session.proc = null;
			hub.selectedProjectId = prevSelected;
			const handingOver = !!(self.chatPhases.get(key) || {}).declared && ok;
			// The image answer belonged to THIS turn. Clearing it means the next
			// turn - including one from an agent outside the editor - asks again
			// rather than inheriting permission to spend credits. The two steps of
			// one decide-then-draw turn are NOT two turns, so the handover keeps it.
			if (!handingOver) hub.setImageChoice(tab.projectid, undefined);
			if (typeof hub.clearFollowUpTarget === 'function') hub.clearFollowUpTarget(tab.projectid);
			// Same lifetime for the user's words: they belong to this turn, and the two
			// steps of a decide-then-draw turn are one turn. Left behind, they would be
			// judged against a later turn that has words of its own - or none.
			if (!handingOver) hub.setTurnRequest(tab.projectid, '');
			// And for the quicksetup arm: it belonged to this turn's deciding step.
			if (!handingOver && typeof hub.setTurnIntake === 'function') hub.setTurnIntake(tab.projectid, null);
			// A deferred row must not open after the turn is over, or the timeline
			// grows a spinner nothing will ever resolve.
			turnEnded = true;
			for (var pk in pendingSteps) clearTimeout(pendingSteps[pk]);
			pendingSteps = {};
			// Close any dangling step rows so the timeline never spins forever.
			for (var k in openSteps) {
				sendToTab({ t: 'chat-step', id: turnId, step: { stepId: openSteps[k].stepId, phase: 'end', ok: false, elapsedMs: Date.now() - openSteps[k].started } });
			}
			// The deciding step declared a draw on an intake-eligible turn: this turn
			// ends HERE, cleanly, and the tab takes over - it designs the quicksetup
			// form on its own agent surface and re-sends the message with the answers
			// folded in (a fresh turn, with the intake flag consumed). Ended before
			// the intake-ask frame goes out because the tab has ONE chat slot: the
			// form's design turn can only start once this turn's chat-done has
			// landed. The declare step's held preamble is dropped (nothing it said
			// belongs to a turn that drew nothing), and the turn is not recorded -
			// the re-send carries the same user message, and recording both would
			// put it in the conversation twice.
			const phIntake = self.chatPhases.get(key);
			if (phIntake && phIntake.intakeAsk && !phIntake.declaredNone && ok) {
				self.chatPhases.delete(key);
				if (typeof hub.takeTurnNotes === 'function') hub.takeTurnNotes(tab.projectid);
				self.log('[intake] declared ' + (phIntake.intakeAsk.tool || 'a draw')
					+ ' on a quicksetup-eligible turn - handing the form to the tab');
				sendToTab({ t: 'chat-done', id: turnId, ok: true, text: '' });
				sendToTab({
					t: 'intake-ask', id: turnId,
					surface: frame.surface || 'mida',
					mode: phIntake.intakeAsk.mode || 'single',
					tool: phIntake.intakeAsk.tool || '',
					label: phIntake.intakeAsk.label || ''
				});
				return;
			}
			// The text a non-streaming agent produced was held back (see handleEvent):
			// deliver it as one delta first, so a tab that renders the bubble from
			// deltas gets it whether or not it also reads chat-done.text.
			// ...as is text the deciding step held back. Not when this step is handing the
			// turn over though: the drawing step speaks, and the held preamble is dropped.
			if (replyText && !handingOver
				&& (declarePhase || !self.agent.capabilities.streamsPartialText)) {
				sendToTab({ t: 'chat-delta', id: turnId, text: replyText });
			}
			// The deciding step named a component, so this turn is only half over:
			// hold the tab's turn open and let the drawing step continue it.
			const ph = self.chatPhases.get(key);
			if (ph && !ph.declared && !ph.declaredNone && ok && !String(replyText || '').trim()) {
				self.log('[declare] deciding step said nothing - drawing the old way instead');
				ph.declared = true;
				ph.composeReady = true;
			}
			if (ph && ph.declared && ok) {
				ph.phase1Done = true;
				// Cancelled while this step was still exiting (the imagery question is
				// asked from inside its declare_render call, so that is the common way
				// to answer it). handingOver stayed true all the way through here, so
				// the preamble this step was holding is dropped as designed instead of
				// being written into the chat as the answer to a cancelled turn.
				if (ph.cancelled) {
					self.log('[declare] cancelled at the imagery question - nothing is drawn');
					return self._endCancelledPhase(key);
				}
				self.log('[declare] deciding step finished, waiting to draw');
				if (ph.composeReady) self._runComposePhase(key);
				return;
			}
			if (ph) self.chatPhases.delete(key);
			// The turn really ends here - a handover already returned above - so this
			// is the one place it is remembered. A declaredNone turn (a question, a
			// modify) ends at its deciding step and records here too; a drawing turn
			// records once, at its drawing step's own finish, with the notes both
			// steps left.
			// Utility one-shots are not conversation: recording them would feed
			// stale form designs back into later turns on the same surface.
			if (!utilityTurn) self._recordTurn(key, hub, tab.projectid, text, replyText);
			sendToTab({ t: 'chat-done', id: turnId, ok: ok, text: replyText, error: error, model: self.currentModel || null });
		}

		proc.on('error', function(err) {
			self.log('Agent process error: ' + err.message);
			finish(false, 'Local agent error: ' + err.message);
		});

		proc.on('close', function(code) {
			if (code !== 0 && !replyText) {
				self.log('Agent exited ' + code + ': ' + streamStats.stderrTail);
				finish(false, startRefusal(self.agent, streamStats) || 'The local agent exited unexpectedly'
					+ (lastErrorLine(streamStats.stderrTail) ? ' (' + lastErrorLine(streamStats.stderrTail) + ')' : '') + '.');
			} else {
				finish(true, null);
			}
		});
	}

	/** Stop whatever this board is running. Sessions are per surface, so a
	 *  cancel from a tab kills every surface that belongs to that board. */
	cancel(tab) {
		const boardKey = tab.projectid || tab.id;
		const self = this;
		this.sessions.forEach(function(session, key) {
			if (key !== boardKey && key.indexOf(boardKey + '::') !== 0) return;
			if (session && session.proc) killProcTree(session.proc);
		});
		// A turn waiting between its deciding and drawing steps has no process to
		// kill, and its tab turn is deliberately still open - close it here or the
		// chat waits for a draw that is never coming. A no-op when there is none.
		this._endCancelledPhase(boardKey);
	}

	/**
	 * Run one component QuickSettings AI turn on the user's own agent.
	 *
	 * frame: { id, comptype, mode:'createai'|'modifyai'|'convertai', prompt }
	 * The prompt is self-contained (Modify/Convert already embed the current
	 * component data). Create/Modify FILL the edited component in place: a capture
	 * is armed so the agent's render_<tool> call is routed back to the tab instead
	 * of drawing a new component. Convert draws the new component normally.
	 *
	 * On any case the bridge cannot handle (no tool for the type, agent missing,
	 * agent produced nothing), it replies { fallback:true } so the client re-runs
	 * the normal server generation and the turn is never lost.
	 */
	handleCompGen(tab, frame, sendToTab, hub) {
		const self = this;
		const turnId = frame.id;
		const comptype = String(frame.comptype || '');
		const mode = String(frame.mode || 'createai');
		const prompt = String(frame.prompt || '').trim();
		const key = tab.projectid || tab.id;

		const isConvert = (mode === 'convertai');
		// Create-similar: a draw-new turn like Convert (no capture - the agent's render
		// tool call draws a NEW sibling component), but restricted to the edited
		// component's own tool. The prompt is self-contained: the reference design
		// travels inside it (built client-side as localAgentPrompt).
		const isSimilar = (mode === 'createsimilar');
		// One-shot prompt surfaces (AI Prompt Box): the user asked for something to
		// be drawn, so this draws a NEW component like Convert - but from a plain
		// request rather than an existing component's data. Restricted to the
		// requested component's tool when the surface named one, free choice
		// otherwise ("Any (AI decides)").
		const isGenerate = (mode === 'generate');
		const tools = (isConvert || isGenerate) ? (isGenerate ? this._toolsForComptype(comptype, true, mode) : [])
			: this._toolsForComptype(comptype, isSimilar, mode);
		const wantsResearch = !isConvert && this._toolWantsResearch(tools);

		if (!prompt) {
			return sendToTab({ t: 'compgen-done', id: turnId, ok: false, fallback: true, error: 'Empty prompt' });
		}
		if (!isConvert && !isGenerate && tools.length === 0) {
			// A media component (picture, clip, sound, 3D model) has no local tool by
			// design: the asset can only be made by MockFlow AI. The turn falls back
			// to it like any other, but the user is told why, because unlike every
			// other local generation this one spends their credits.
			const media = this._mediaComptypeEntry(comptype);
			// Say it out loud: from the editor this looks like "the local agent was
			// ignored and MockFlow AI ran instead", and the catalog reason (no entry
			// names this comptype, or its only tool is HTML without
			// clientHtmlFillsInPlace) is invisible from that side.
			this.log('Component AI turn (' + mode + ') for ' + (comptype || 'unknown component')
				+ ' has no local tool in the catalog' + (media ? ' (media component)' : '')
				+ ' - falling back to MockFlow AI.');
			return sendToTab({
				t: 'compgen-done', id: turnId, ok: false, fallback: true,
				error: 'No local tool for component ' + comptype,
				notice: media
					? ('A ' + String(media.mcpToolName).replace(/^render_/, '') + ' can only be generated by '
						+ 'MockFlow AI, so this one runs there and uses your AI credits.')
					: null
			});
		}
		if (!this.detect()) {
			return sendToTab({
				t: 'compgen-done', id: turnId, ok: false, fallback: true,
				error: this.agent.label + ' is not installed, so component AI cannot run on the local agent.'
			});
		}
		if (this.compgenProcs.has(key) || hub.hasCapture(tab.projectid)) {
			return sendToTab({ t: 'compgen-done', id: turnId, ok: false, error: 'A component is already generating on this board. Please wait.' });
		}

		// Pin render targeting to the requesting board for the whole turn.
		const prevSelected = hub.selectedProjectId;
		if (tab.projectid) hub.selectedProjectId = tab.projectid;

		// Create/Modify fill the component in place: arm the capture so the agent's
		// render_<tool> call routes back to this tab instead of drawing new.
		// Convert and create-similar draw a NEW component, so no capture.
		// htmlFill: this fill runs through an HTML-conversion tool, so the draw lands
		// in boardHub.drawHtml rather than captureOrDraw - the capture carries the flag
		// so drawHtml knows this one is a fill and not an unrelated agent's draw.
		const isFill = !isConvert && !isSimilar && !isGenerate;
		// A bundle tool on a create turn is written in PARTS (each a "merge" call the
		// endpoint stages) and shipped by one final call: the agent's reply size is
		// capped, and a whole app in one call was cut off before it landed.
		const stageTool = (isFill && mode === 'createai' && tools.length === 1 && this._bundleTool(tools[0])) ? tools[0] : null;
		// tab.ws pins the result to the tab that started this turn: resolving by board
		// alone picks the first tab showing it, which is a different tab when the user
		// has the same board open twice - and that one has no turn waiting.
		if (isFill) hub.setCapture(tab.projectid, turnId, sendToTab,
			{ html: this._toolFillsFromHtml(tools), ws: tab.ws, stage: stageTool });
		// Convert and prompt-box generations draw a NEW component; tag it with its
		// source so the client connects and positions it relative to that source
		// (parity with the server flow's fromconvert).
		if ((isConvert || isGenerate) && frame.fromconvert && tab.projectid) hub.convertContext.set(tab.projectid, frame.fromconvert);

		var systemPrompt, allowed;
		if (isGenerate) {
			systemPrompt = 'The user asked for something to be drawn on their MockFlow board. Choose the '
				+ (tools.length ? 'ONE tool from [' + tools.join(', ') + ']' : 'ONE mockflow render tool')
				+ ' that best fits the request and call it exactly once with complete, well-formed data. '
				+ 'Do not draw anything else, do not call any other tool, do not chat, do not output any text, '
				+ 'and never output a URL or a link.';
			allowed = tools.length
				? tools.map(function(t) { return 'mcp__mockflow__' + t; }).join(',')
				: 'mcp__mockflow__*';
		} else if (isConvert) {
			systemPrompt = 'You convert a MockFlow component into the different component the user asked for. '
				+ 'Draw that component on the board with the correct mockflow render tool, using the data provided. '
				+ 'Call exactly one render tool. Do not chat, do not output any text, and never output a URL or a link.';
			allowed = 'mcp__mockflow__*';
		} else if (isSimilar) {
			systemPrompt = 'You create ONE NEW screen belonging to the same app as the reference screen embedded in '
				+ 'the prompt. Reuse the reference design system faithfully (brand, colours, fonts, and every '
				+ 'persistent chrome region) while generating fresh content for the requested screen, and give the '
				+ 'new screen a short title. Call the ' + tools[0] + ' tool exactly once with complete data. Do not '
				+ 'draw anything else, do not call any other tool, do not chat, do not output any text, and never '
				+ 'output a URL or a link.';
			allowed = 'mcp__mockflow__' + tools[0];
		} else {
			// If a tool has a component-type argument (e.g. render_chart's componentType),
			// it must be pinned to the component being edited. Stated generically so no
			// tool-specific code is needed.
			var typeHint = ' The component being edited is of type "' + comptype + '"; if the tool takes a '
				+ 'componentType or type argument, set it to exactly that so the right component is filled.';
			if (tools.length === 1) {
			var toolLabel = tools[0].replace(/^render_/, '');
			systemPrompt = 'You generate the data for a single MockFlow ' + toolLabel + ' component the user is editing '
				+ 'in place. Call the ' + tools[0] + ' tool exactly once with complete, well-formed data for the request.'
				+ typeHint + ' The result fills the component the user is editing - do not draw anything else, do not call '
				+ 'any other tool, do not chat, do not output any text, and never output a URL or a link.'
				+ FOLLOWUP_CLAUSE;
			allowed = 'mcp__mockflow__' + tools[0];
		} else {
			systemPrompt = 'You generate the data for a single MockFlow component the user is editing in place. '
				+ 'Choose the ONE tool from [' + tools.join(', ') + '] that best fits the request and call it exactly '
				+ 'once with complete, well-formed data.' + typeHint + ' The result fills the component the user is editing '
				+ '- do not draw anything else, do not call any other tool, do not chat, do not output any text, and never output a URL or a link.'
				+ FOLLOWUP_CLAUSE;
			allowed = tools.map(function(t) { return 'mcp__mockflow__' + t; }).join(',');
			}
		}

		// "Exactly once" is about not drawing twice, not about giving up on the
		// first error. Taken literally - as a strict agent does - a call rejected
		// for malformed arguments ends the turn with nothing generated, and the
		// component falls back to the server AI even though the fix was one retry
		// away. Say what "once" means, and name the arguments the tool actually
		// wants so the first attempt is usually right.
		systemPrompt += ' A call that comes back with an error drew nothing and does not count as your one '
			+ 'call: read the error, fix the arguments it names, and call the tool again (up to three tries).';

		// This turn can be running INSIDE a chat turn: modify_component is a tool call
		// the tab answers by running this. Opening this turn's image state overwrites
		// the outer turn's, so put back what was there when this one ends (finish()).
		const outerTurn = hub.captureTurnState(tab.projectid);

		// Whose choice the component is. Everything here but a free-choice prompt box
		// fills or extends a component the USER opened, so there is no election to
		// hold to their words and any inherited words are cleared for the turn (they
		// are put back with the rest of the outer turn's state in finish). A prompt
		// box that lets the AI decide IS an election, made from a request the user
		// typed - so it is judged exactly like a chat turn's.
		hub.setTurnRequest(tab.projectid, (isGenerate && !tools.length) ? prompt : '');

		// Whether this component may carry AI-generated imagery. QuickSettings and
		// the prompt box state it before the turn (a component's own "with images"
		// setting), and this turn is filling a component that is waiting on it - so
		// it is never paused to ask; unstated means no imagery.
		systemPrompt += this._openImageTurn(hub, tab, frame, false);
		const argHint = this._toolArgHint(tools);
		if (argHint) systemPrompt += ' ' + argHint;
		// Only when ONE tool is pinned: a contract paragraph for a specific tool inside
		// a multi-tool generate turn reads as "use this tool" and skews the election
		// (observed: "wireframe for a CRM app" drew one wireframelite instead of a plan).
		if (tools && tools.length === 1) systemPrompt += this._toolFillContract(tools);
		if (stageTool) systemPrompt += this._stagedBundleNote(stageTool);
		// The user's words come last, after every rule, so they are what the agent reads
		// as the job: under ~15K tokens of contract a one-line request was getting lost.
		if (stageTool && prompt && String(prompt).length <= 2000)
			systemPrompt += ' THE USER\'S REQUEST, verbatim, is the spec: "' + String(prompt).trim()
				+ '". Build exactly that, with their own names and wording, and nothing they did not ask for.';

		// Real-world/current-data components: let the agent web-research first, but
		// ALWAYS fall back to its own knowledge if search is off/unavailable/empty -
		// it must never skip generating the component.
		if (wantsResearch) {
			allowed += ',WebSearch,WebFetch';
			systemPrompt += RESEARCH_GUIDANCE
				+ ' Always finish by calling the render tool with complete data.';
		}
		// Images on: real subjects are found on the web (WEB_IMAGES_GUIDANCE).
		else if (hub.getImageChoice(tab.projectid) === true) allowed += ',WebSearch,WebFetch';

		// DRAWING PASS (catalog clientPrePass on the pinned tool): a short turn whose only
		// job is the drawing file runs first; the endpoint merges its file into the main
		// turn's render call. From the user's seat it is one generation.
		const prePassEntries = (isFill && tools.length === 1) ? this._prePassFor(tools[0], mode) : [];
		const launch = (pres) => {
			(pres || []).forEach((pre) => {
				if (!pre || !pre.args) return;
				if (pre.args.files) systemPrompt += this._prePassNote(pre);
				else if (Array.isArray(pre.args.features)) systemPrompt += this._planNote(pre);
			});

			const ws = this._effectiveWorkspace(tab);
			const delivery = this._deliverPrompt(prompt, key);
			const spec = this.agent.buildArgs(this._applyDelivery({
				cwd: ws,
				projectid: tab.projectid,
				prompt: delivery.prompt,
				systemPrompt: systemPrompt,
				allowedTools: allowed,
				mockflowTools: this._mockflowToolNames(),
				// Announce the render tool the moment the model STARTS writing it, instead of
				// when the whole call is written. For a tool whose argument is a document that
				// is minutes of silence, and the last thing on screen stays whatever ran before
				// it - so the turn looks stuck on that. (The plan turn uses it for this reason.)
				partialMessages: true
			}, delivery));

			this.log('Component AI turn (' + mode + ') for "' + (tab.title || key) + '"'
				+ (tools.length ? ' via ' + tools.join('/') : '') + ', workspace: ' + ws);
			// A tool whose whole answer is a document (a wireframe, a prototype) is written in
			// ONE tool call, and nothing reaches the timeline until that call is complete - so
			// several silent minutes are normal here and look exactly like a hang. Say so once.
			if (stageTool)
				this.log('  (' + stageTool + ' is written in parts - each staged part shows as a step, the last call ships)');
			else if (tools.length === 1 && this._bundleTool(tools[0]))
				this.log('  (' + tools[0] + ' sends only the files that change)');
			else if (this._toolFillsFromHtml(tools) || this._toolsAreHtml(tools))
				this.log('  (' + tools.join('/') + ' writes the whole document in one call - '
					+ 'expect a few minutes with no visible steps)');
			// What the CLI was actually asked to do. Every "it behaved differently than
			// when I ran it by hand" bug so far came down to a flag the turn did or did
			// not carry, and there is no other way to see the spawned command line.
			if (config.DEBUG) this.log('[debug] ' + this.agent.id + ' argv: ' + JSON.stringify(spec.args));

			var proc;
			try {
				proc = this._spawnWithPrompt(spec, delivery, {
					env: this._turnEnv(spec),
					cwd: ws
				});
			} catch (err) {
				hub.clearCapture(tab.projectid);
				hub.selectedProjectId = prevSelected;
				return sendToTab({ t: 'compgen-done', id: turnId, ok: false, fallback: true, error: 'Could not launch the local agent: ' + err.message });
			}
			this.compgenProcs.set(key, proc);

			// This turn's MCP ground truth (see handleChat): a clean exit with zero
			// served calls drew nothing, however healthy the exit code looks.
			const mcpDelta = this._mcpCounter(hub, tab.projectid);

			var openSteps = {};
			var stepCounter = 0;
			var toolCalled = false;
			// File-delivered prompts (Windows large-prompt path): the agent's first tool call
			// is the read that fetches the prompt, not component data. Skip it so it neither
			// opens a stray timeline row nor trips toolCalled and suppresses the fallback.
			var deliveryTool = (delivery.file && delivery.file.tool) || null;
			var skipIds = {};
			var pendingDeliveryRead = !!deliveryTool;

			// ---- liveness in the Activity log ------------------------------------------
			// Writing a document-sized tool argument takes minutes during which the agent
			// produces no EVENTS, only stream deltas - so the feed's last line stays whatever
			// ran before it and the turn reads as hung. This says, every 30s, that it is alive,
			// what it is doing, and how much has come back, which is the difference between
			// "still writing, 34KB so far" and a genuinely stuck process.
			var turnStart = Date.now();
			var streamBytes = 0;
			var lastOutputAt = Date.now();
			var doing = 'thinking';
			var lastStepLabel = '';
			var ticker = setInterval(function() {
				var secs = Math.round((Date.now() - turnStart) / 1000);
				var quiet = Math.round((Date.now() - lastOutputAt) / 1000);
				self.log('  … ' + doing + ' (' + (secs >= 60 ? Math.floor(secs / 60) + 'm' + (secs % 60) + 's' : secs + 's')
					+ (streamBytes ? ', ' + Math.round(streamBytes / 1024) + 'KB received' : '')
					+ (quiet >= 60 ? ', nothing for ' + Math.round(quiet / 60) + 'm' : '') + ')');
				// Same liveness signal to the TAB: the tool's start step is minutes old by
				// now, so refresh the component's loading-overlay label with the received
				// byte count. Only once a tool is in flight or bytes stream — the initial
				// "thinking" stretch keeps the overlay's own opening caption. Old editors
				// route this into a no-op onStep handler, so it degrades harmlessly.
				if (lastStepLabel || streamBytes) {
					var tabLabel = (lastStepLabel || 'Working') + (streamBytes ? ' — ' + Math.round(streamBytes / 1024) + ' kB' : '');
					sendToTab({ t: 'compgen-step', id: turnId, step: { stepId: 'cg_live_' + turnId, phase: 'start', tool: 'liveness', label: tabLabel } });
				}
			}, 30000);
			if (ticker.unref) ticker.unref();

			function handleEvent(ev) {
				if (ev.type === 'model') {
					self._noteModel(ev.id, hub);
				} else if (ev.type === 'tool-start') {
					if (pendingDeliveryRead && ev.name === deliveryTool) {
						pendingDeliveryRead = false;
						if (ev.id) skipIds[ev.id] = true;
						return;
					}
					toolCalled = true;
					// Idempotent per tool id: an agent that announces a tool before it
					// runs (and again when the call is complete) must not open two rows.
					if (ev.id && openSteps[ev.id]) return;
					var stepId = 'cg_' + turnId + '_' + (stepCounter++);
					openSteps[ev.id || stepId] = { stepId: stepId, started: Date.now() };
					var label = String(ev.name || 'tool').replace(/^mcp__mockflow__|^mockflow[_.]/, '')
							.replace(/^render_/, 'Generating ').replace(/_/g, ' ');
					lastStepLabel = label;
					// With partial messages this fires as the model STARTS writing the call,
					// so from here on the wait belongs to that tool, not to "thinking".
					doing = 'writing the ' + String(ev.name || 'tool').replace(/^mcp__mockflow__/, '') + ' call';
					self.log('  ' + doing + '…');
					sendToTab({ t: 'compgen-step', id: turnId, step: { stepId: stepId, phase: 'start', tool: ev.name, label: label, detail: '' } });
				} else if (ev.type === 'tool-end') {
					if (ev.id && skipIds[ev.id]) { delete skipIds[ev.id]; return; }
					var open = openSteps[ev.id];
					if (open) {
						delete openSteps[ev.id];
						var took = Math.round((Date.now() - open.started) / 1000);
						self.log('  ' + (ev.ok === false ? 'failed' : 'done') + ' after ' + took + 's');
						sendToTab({ t: 'compgen-step', id: turnId, step: { stepId: open.stepId, phase: 'end', ok: ev.ok, elapsedMs: Date.now() - open.started } });
					}
					doing = 'thinking';
					lastStepLabel = '';
				}
			}

			const streamStats = watchTurn(this.agent, proc, {
				onEvent: handleEvent,
				onModel: function(m) { self._noteModel(m, hub); },
				// Volume, not events: while a document-sized tool argument streams in this
				// is the only thing that moves, and it makes the heartbeat meaningful.
				onChunk: function(len) { streamBytes += len; lastOutputAt = Date.now(); }
			});

			var finished = false;
			function finish(ok, error, fallback) {
				if (finished) return;
				finished = true;
				clearInterval(ticker);
				// Parse-vs-reality bookkeeping, same as the chat turn: a blind parser is
				// reported once instead of silently degrading component turns.
				self._noteTurnHealth(streamStats, mcpDelta(), true);
				// One closing line with what the turn actually cost, so a slow component is
				// something you can see rather than something you have to time by hand.
				var totalSecs = Math.round((Date.now() - turnStart) / 1000);
				self.log('Component AI turn ' + (ok ? 'finished' : 'ended') + ' in '
					+ (totalSecs >= 60 ? Math.floor(totalSecs / 60) + 'm' + (totalSecs % 60) + 's' : totalSecs + 's')
					+ (streamBytes ? ' (' + Math.round(streamBytes / 1024) + 'KB from the agent)' : '')
					+ (fallback ? ' - falling back to MockFlow AI' : '')
					+ (error ? ': ' + error : ''));
				self.compgenProcs.delete(key);
				// A still-armed capture (create/modify) means the agent never produced
				// the data - drop it and let the client fall back to the server.
				// (A capture kept armed for a follow-up has already filled the component:
				// the agent produced it, whether or not the follow-up came.)
				var stillArmed = hub.hasCapture(tab.projectid)
					&& !(typeof hub.captureFilled === 'function' && hub.captureFilled(tab.projectid));
				// Parts staged but never shipped are the work lost with this turn.
				var staged = (stageTool && stillArmed && typeof hub.stagedBundle === 'function') ? hub.stagedBundle(tab.projectid, stageTool) : null;
				if (staged) self.log('  ' + staged.sent.length + ' staged file(s) lost with the turn (' + staged.sent.join(', ') + '): '
					+ (staged.shipped ? staged.shipped + ' shipping call(s) went out but the tab never confirmed a fill' : 'no shipping call was made'));
				hub.clearCapture(tab.projectid);
				if (tab.projectid) hub.convertContext.delete(tab.projectid);
				hub.selectedProjectId = prevSelected;
				// This turn's image answer dies with the turn (see the chat path) - but
				// this turn may be one a chat turn is waiting on, and that one's answer,
				// surface and mode outlive it. Restoring covers both: an outer turn gets
				// its own state back, a standalone turn is left with none.
				hub.restoreTurnState(outerTurn);
				if (typeof hub.clearPrePass === 'function') hub.clearPrePass(tab.projectid);
				if (typeof hub.clearFollowUpTarget === 'function') hub.clearFollowUpTarget(tab.projectid);
				for (var k in openSteps) {
					sendToTab({ t: 'compgen-step', id: turnId, step: { stepId: openSteps[k].stepId, phase: 'end', ok: false, elapsedMs: Date.now() - openSteps[k].started } });
				}
				if (!isConvert && stillArmed && ok) {
					return sendToTab({ t: 'compgen-done', id: turnId, ok: false, fallback: true, error: 'The local agent did not produce component data.' });
				}
				sendToTab({ t: 'compgen-done', id: turnId, ok: ok, error: error, fallback: fallback });
			}

			proc.on('error', function(err) {
				self.log('Component AI process error: ' + err.message);
				finish(false, 'Local agent error: ' + err.message, true);
			});

			proc.on('close', function(code) {
				// The exit code and the parsed events are both vendor-shaped; the served
				// MCP calls are not. A crash after the draw landed is still a drawn
				// component, and a clean exit that never reached the bridge drew nothing.
				const mcpServed = mcpDelta();
				if (code !== 0 && !toolCalled && mcpServed === 0) {
					self.log('Component AI exited ' + code + ': ' + streamStats.stderrTail);
					finish(false, startRefusal(self.agent, streamStats) || 'The local agent exited unexpectedly'
						+ (lastErrorLine(streamStats.stderrTail) ? ' (' + lastErrorLine(streamStats.stderrTail) + ')' : '') + '.', true);
				} else if (code === 0 && !isFill && mcpServed === 0) {
					// Draw-new turns (convert, create-similar, prompt box) have no armed
					// capture to say "nothing arrived", so this is their ground-truth
					// check: a clean exit with zero calls served means nothing was drawn,
					// and the client should fall back to MockFlow AI rather than believe
					// a phantom success. (Fill turns are covered by stillArmed below.)
					self.log('Component AI finished but no board call reached the bridge - falling back.');
					finish(false, 'The local agent finished without drawing anything on the board.', true);
				} else {
					finish(true, null, false);
				}
			});
		};
		if (prePassEntries.length) {
			// Sequential: each pass sees what the earlier ones captured (the drawing pass
			// reads the plan's pieces list).
			const self2 = this;
			const captured = [];
			const runNext = function(i) {
				if (i >= prePassEntries.length) return launch(captured);
				// A plan that lists no pieces makes the drawing pass pointless: skip it
				// (measured: 22-110 s per pass).
				const plan = captured.filter(function(c) { return c && c.args && Array.isArray(c.args.features); })[0];
				if (plan && prePassEntries[i].tool === 'draw_pieces' && Array.isArray(plan.args.pieces) && !plan.args.pieces.length) {
					self2.log('[prepass] draw_pieces skipped - the plan lists no pieces');
					return runNext(i + 1);
				}
				self2._runPrePass(tab, hub, sendToTab, turnId, prePassEntries[i], prompt, captured.slice())
					.then(function(pre) { if (pre) captured.push(pre); runNext(i + 1); }, function() { runNext(i + 1); });
			};
			runNext(0);
			return;
		}
		launch([]);
	}

	/**
	 * The user answered (or there was nothing to ask): run the drawing step of a
	 * chat turn that already declared what it is making. Called via the hub, and
	 * safe to call before the deciding step's process has exited - whichever
	 * happens second starts the draw.
	 */
	resumeCompose(projectid, cancelled) {
		const key = this._chatPhaseKey(projectid);
		const ph = key && this.chatPhases.get(key);
		if (!ph) return;
		// The user backed out at the imagery question rather than answering it, so
		// there is no drawing step to run. Marked rather than torn down here: the
		// deciding step's process is usually still exiting (the question is asked
		// from inside its declare_render call), and its finish() must still see a
		// live phase record or it flushes the preamble it is holding.
		if (cancelled) {
			ph.cancelled = true;
			if (ph.phase1Done) this._endCancelledPhase(key);
			return;
		}
		ph.composeReady = true;
		if (ph.phase1Done) this._runComposePhase(key);
	}

	/**
	 * Close a held chat turn that is never going to draw - the user cancelled at
	 * the imagery question, or cancelled the turn outright.
	 *
	 * The deciding step handed the turn over, so it deliberately left the user's
	 * words and the turn's image answer in place for the drawing step; with no
	 * drawing step coming, they are cleared here or the next turn on this board
	 * inherits them.
	 */
	_endCancelledPhase(key) {
		const ph = this.chatPhases.get(key);
		if (!ph) return;
		this.chatPhases.delete(key);
		const projectid = ph.tab && ph.tab.projectid;
		if (ph.hub && ph.hub.setTurnRequest) ph.hub.setTurnRequest(projectid, '');
		if (ph.hub && ph.hub.setImageChoice) ph.hub.setImageChoice(projectid, undefined);
		if (ph.hub && typeof ph.hub.setTurnIntake === 'function') ph.hub.setTurnIntake(projectid, null);
		// The notes this turn's steps left belong to a turn that is never finishing:
		// drain and drop them, or they attach to the NEXT turn's record and put
		// another turn's search hits under its words. A cancelled turn drew nothing
		// and is remembered as nothing.
		if (ph.hub && typeof ph.hub.takeTurnNotes === 'function') ph.hub.takeTurnNotes(projectid);
		try { ph.sendToTab({ t: 'chat-done', id: ph.frame.id, ok: true, text: '' }); } catch (e) {}
	}

	/**
	 * The agent named a component in the deciding step (hub.noteDeclared).
	 *
	 * `held` says the endpoint corrected that choice because the user's own words
	 * did not ask for it (electionRules). The corrected component may cover less
	 * ground in one call than the one the agent asked for - one screen where the
	 * other carried a whole flow - so the drawing step is told to think again about
	 * whether this is one component or a batch, instead of being pinned to a single
	 * component of the new type.
	 */
	noteDeclared(projectid, tool, held) {
		const key = this._chatPhaseKey(projectid);
		const ph = key && this.chatPhases.get(key);
		if (!ph) return;
		if (held) ph.declaredHeld = true;
		if (tool === 'none') {
			// Nothing is being drawn, so this step answers the user itself: its held text
			// is released and the turn is NOT held open for a drawing step.
			ph.declaredNone = true;
			return;
		}
		ph.declared = true;
		// WHAT was decided, not just that something was: the drawing step is a fresh
		// process with none of the deciding step's conversation, so without this it
		// picks the component again from the bare request and can land somewhere else
		// than the choice the user was just asked about.
		if (tool) ph.declaredTool = tool;
	}

	/**
	 * The deciding step declared a draw on a quicksetup-eligible turn
	 * (hub.noteIntakeAsk). Recorded on the phase like a declare; acted on in
	 * finish(), which ends the tab turn and sends the intake-ask frame - the
	 * ordering that keeps the tab's single chat slot free for the form's own
	 * design turn. ph.declared is deliberately NOT set: the turn must not be
	 * held open for a drawing step that is never coming.
	 */
	noteIntakeAsk(projectid, info) {
		const key = this._chatPhaseKey(projectid);
		const ph = key && this.chatPhases.get(key);
		if (!ph) return;
		ph.intakeAsk = info || {};
	}

	_chatPhaseKey(projectid) {
		var key = null;
		this.chatPhases.forEach(function(v, k) {
			if (!key && (v.tab.projectid === projectid || k === projectid)) key = k;
		});
		return key;
	}

	/** Re-enter handleChat with the render tools available, same tab turn. */
	_runComposePhase(key) {
		const ph = this.chatPhases.get(key);
		if (!ph) return;
		this.chatPhases.delete(key);
		const frame = Object.assign({}, ph.frame, { __phase: 'compose' });
		// The answer the user just gave travels into the drawing step, so it is
		// composed the right way first time and nothing asks again.
		const known = ph.hub.getImageChoice(ph.tab.projectid);
		if (known === true || known === false) frame.withImages = known;
		if (ph.declaredTool) frame.__declared = ph.declaredTool;
		if (ph.declaredHeld) frame.__declaredHeld = true;
		this.log('[declare] drawing step starting'
			+ ((known === true || known === false) ? ' (images ' + (known ? 'on' : 'off') + ')' : ''));
		try { this.handleChat(ph.tab, frame, ph.sendToTab, ph.hub); }
		catch (e) {
			this.log('[declare] drawing step failed to start: ' + (e && e.message));
			ph.sendToTab({ t: 'chat-done', id: ph.frame.id, ok: false, error: 'The drawing step could not start.' });
		}
	}

	/**
	 * Re-render one component WITH image slots, after the user answered the
	 * "generate images?" question.
	 *
	 * The turn that drew it ended at the question (nothing waits on a user), so
	 * this is a fresh one - and it needs no conversation memory, because the agent
	 * is handed back the exact call it made. It renders the same component again
	 * with the slots filled in, and the tab generates the pictures into them.
	 *
	 * Fired by boardHub.requestImageRerender, which has already recorded the
	 * user's yes, so this render passes the image gate instead of asking again.
	 * Drives the same Mida loader the plan continuation drives.
	 */
	handleImageRerender(tab, req, hub, sendToTab) {
		const tool = req && req.toolName;
		const label = (req && req.label) || 'component';
		if (!tool) return;
		var argsJson = '';
		try { argsJson = JSON.stringify(req.args || {}); } catch (e) { argsJson = ''; }

		const prompt = 'You rendered this ' + label + ' on the user\'s MockFlow board without imagery, and '
			+ 'they have now asked for AI-generated images in it. Compose it AGAIN, this time with the '
			+ 'pictures as part of the composition, and call ' + tool + ' ONCE with the result.\n\n'
			+ 'This is the call you made without them, as the record of what it is about:\n' + argsJson;

		// Deliberately NOT "keep the layout and add images". Asked that way, the
		// agent squeezes tiles into a canvas it already sized for text, and the only
		// room to take is from the text boxes - which the board then auto-shrinks
		// into unreadably small type. Keep the CONTENT, re-do the composition.
		const systemPrompt = 'You compose a ' + label + ' again, now that the user wants AI-generated '
			+ 'imagery in it. Keep everything it is ABOUT - the same subject, the same words, the same '
			+ 'palette and fonts - but lay it out afresh with the pictures composed in as real elements, '
			+ 'the way you would have if you had been making it with imagery from the start. Give the '
			+ 'pictures their own room: enlarge the canvas if you need to, and never shrink the type or '
			+ 'squeeze a text box to fit one in. Call ' + tool + ' exactly once with the finished result. '
			+ (req.guidance || '')
			// The slot form belongs to the TOOL: the catalog entry states its own
			// (imageSlotInstruction) when it is not the mfimg:: token of component data.
			+ ' ' + (req.slotInstruction
				|| 'Each slot is a prompt token: put "mfimg::" followed by a plain description of the picture '
				+ '(no text, letters or numbers in it) where the image asset belongs. The pictures are generated '
				+ 'in the user\'s browser after your call, so never wait for one.')
			+ WEB_IMAGES_GUIDANCE
			+ ' Do not chat and do not output any text. A call that comes back with an error drew nothing: read the error, '
			+ 'fix what it names, and call the tool again (up to three tries).';

		this._runPinnedTurn(tab, hub, sendToTab, {
			tool: tool, label: label, prompt: prompt, systemPrompt: systemPrompt, argsJson: argsJson,
			tag: 'images', startLabel: 'Adding images…', doneText: 'Images added.', webTools: true,
			logLine: 're-rendering ' + tool + ' with image slots',
			nothingError: 'The local agent finished without re-rendering the component.',
			stoppedError: 'The local agent stopped before adding the images',
			cannotError: 'so the images could not be added.'
		});
	}

	/**
	 * A render shipped and the server that stored it answered with a REQUIRED
	 * FOLLOW-UP (its own review found the result unfinished), but the turn that
	 * made the call had already ended - at the image question. Run the follow-up on
	 * a fresh turn pinned to that tool. Generic: the follow-up text and the findings
	 * come from the tab's conversion report, whatever the tool.
	 */
	handleFollowUp(tab, req, hub, sendToTab) {
		const tool = req && req.toolName;
		const label = (req && req.label) || 'component';
		if (!tool || !req.followUp) return;
		var argsJson = '';
		try { argsJson = JSON.stringify(req.args || {}); } catch (e) { argsJson = ''; }

		const prompt = 'You rendered this ' + label + ' on the user\'s MockFlow board; it is stored and on their '
			+ 'screen. MockFlow reviewed what shipped and requires a follow-up:\n\n' + req.followUp
			+ (req.report ? '\n\nFindings from that review:\n' + req.report : '')
			+ '\n\nThis is the call you made, as the record of what it is:\n' + argsJson;
		const systemPrompt = 'You finish a ' + label + ' you already rendered. Carry out the required follow-up '
			+ 'exactly as stated, with ONE call to ' + tool + ', then stop. Keep everything it is ABOUT and '
			+ 'everything that works; change what the findings name. Do not chat and do not output any text. '
			+ 'A call that comes back with an error changed nothing: read the error, fix what it names, and '
			+ 'call the tool again (up to three tries).';

		this._runPinnedTurn(tab, hub, sendToTab, {
			tool: tool, label: label, prompt: prompt, systemPrompt: systemPrompt, argsJson: argsJson,
			tag: 'followup', startLabel: 'Finishing…', doneText: 'Finished.',
			onDone: function() { if (typeof hub.clearFollowUpTarget === 'function') hub.clearFollowUpTarget(tab.projectid || tab.id); },
			logLine: 'running the follow-up for ' + tool,
			nothingError: 'The local agent finished without applying the follow-up.',
			stoppedError: 'The local agent stopped before finishing the component',
			cannotError: 'so the follow-up could not be applied.'
		});
	}

	/** The catalog's pre-passes for a tool in this fill mode (one entry or a list), in order. */
	_prePassFor(tool, mode) {
		const self = this;
		const entry = this.registry ? this.registry.filter(function(e) { return e.mcpToolName === tool; })[0] : null;
		const raw = entry && entry.clientPrePass;
		const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
		return list.filter(function(pp) {
			if (!pp || !pp.tool) return false;
			if (Array.isArray(pp.modes) && pp.modes.indexOf(mode) === -1) return false;
			const target = self.registry.filter(function(e) { return e.mcpToolName === pp.tool; })[0];
			return !!(target && target.captureOnly);
		}).map(function(pp) { return { tool: pp.tool, label: pp.label || 'Preparing', main: tool }; });
	}

	/** What the main turn is told about a captured plan. */
	_planNote(pre) {
		const a = pre.args || {};
		const features = Array.isArray(a.features) ? a.features : [];
		const steps = Array.isArray(a.steps) ? a.steps : [];
		let stateText = '';
		try { stateText = a.state ? JSON.stringify(a.state).slice(0, 1500) : ''; } catch (e) {}
		let stepsText = '';
		try { stepsText = JSON.stringify(steps).slice(0, 6000); } catch (e) {}
		return ' THE PLAN IS MADE (it is sent with your render call as "spec" and "steps"; never resend or restate it): build "'
			+ (a.title || 'the app') + '"' + (a.summary ? ' - ' + String(a.summary).slice(0, 400) : '') + '.'
			+ (stateText ? ' Shared state: ' + stateText + '.' : '')
			+ ' FEATURES - build exactly these, each working, and nothing beyond them: ' + features.join('; ') + '.'
			+ ' ACCEPTANCE STEPS the server will EXECUTE against your booted tile before it answers, in order - the control names and '
			+ 'input placeholders are the copy strings, so make each step pass exactly as written: ' + stepsText
			+ ' A failing step comes back as a runtime failure with a required follow-up.';
	}

	/** What the main turn is told about the file(s) a pre-pass already wrote. */
	_prePassNote(pre) {
		const files = pre.args.files;
		const names = Object.keys(files);
		const api = Array.isArray(pre.args.api) ? pre.args.api : [];
		const apiText = api.map(function(x) { return (x.signature || x.name || '') + (x.purpose ? ' - ' + x.purpose : ''); }).filter(Boolean).join('; ');
		return ' PRE-DRAWN: ' + names.join(', ') + ' is already written and is added to your bundle automatically - never send, '
			+ 'rewrite or redefine it, and do not list it in "order". It defines window.App.pieces with: '
			+ (apiText || 'the functions in the file below') + '. Draw every piece, board, token and surface by calling these '
			+ '(each returns an inline SVG string for your markup; size it with its container) and never draw one yourself. '
			+ 'PLACEMENT IS YOURS, FROM THE DRAWING\'S GEOMETRY: every surface function has a <name>Layout companion '
			+ 'returning { aspect, cells: [{ id, x, y, w, h }] } in fractions of the drawing, id being the cell\'s own identity as '
			+ 'drawn (the printed square number, a chess coordinate, or "row,col" from the top-left) - find a cell BY ID, the square '
			+ 'the rules name, and never recompute the surface\'s numbering, row direction or zigzag yourself; give the surface\'s container that '
			+ 'aspect ratio (CSS aspect-ratio) and place every piece, pawn, hit area and highlight from those cell fractions - '
			+ 'never from a guessed inset or percentage. CONTENT IS YOURS: pass your own data (the cells, the jumps table, the '
			+ 'positions) into the surface drawing and never keep one table in the app while the drawing shows another. '
			+ 'Every piece sits where the app\'s data puts it - the square, slot, seat or coordinate it '
			+ 'belongs to, computed from state - sized by the cell it occupies, and it MOVES there when the state '
			+ 'changes (an animated transition, never a jump); never place pieces at fixed decorative positions, and never '
			+ 'expect a piece drawing to position itself (it draws one object in its own box; you place that box). '
			+ 'LAYERING: a drawn surface (board, table, grid) is the bottom layer and the pieces sit in a layer above it, '
			+ 'each positioned over its cell - a piece rendered inside a cell that the surface drawing covers is invisible. '
			// The API list is what the app needs; the file itself only as a short reference —
			// a 12 KB excerpt in the system prompt crowded out the rest of the contract.
			+ 'The start of the file, for reference:\n' + String(files[names[0]] || '').slice(0, 2500);
	}

	/**
	 * The drawing pass of a component fill: one pinned turn whose only tool is the
	 * capture-only pre-pass tool. Resolves with what it captured (or null), never
	 * rejects. Reported to the tab as one step of the same turn.
	 */
	_runPrePass(tab, hub, sendToTab, turnId, pp, prompt, earlier) {
		const self = this;
		const key = tab.projectid || tab.id;
		const stepId = 'cg_pre_' + turnId + '_' + pp.tool;
		const started = Date.now();
		const send = sendToTab || function() {};
		hub.startPrePass(key, pp.tool);
		send({ t: 'compgen-step', id: turnId, step: { stepId: stepId, phase: 'start', tool: pp.tool, label: pp.label, detail: '' } });
		this.log('[prepass] ' + pp.tool + ' before ' + pp.main + ' for "' + (tab.title || key) + '"');
		// What earlier passes captured, for this one (the drawing pass reads the plan's
		// pieces list and features; files are never repeated).
		let priorText = '';
		(earlier || []).forEach(function(pre) {
			if (!pre || !pre.args || pre.args.files) return;
			const a = Object.assign({}, pre.args); delete a.copy;
			try { priorText += '\n\nFROM THE ' + String(pre.tool).toUpperCase() + ' PASS (follow it exactly):\n' + JSON.stringify(a).slice(0, 6000); } catch (e) {}
		});
		// The exact shape, in the prompt: a short pinned turn reads the prompt, not a long
		// tool description (catalog clientPrePassPrompt + the schema's argument names).
		const entry = this.registry ? this.registry.filter(function(e) { return e.mcpToolName === pp.tool; })[0] : null;
		const shapeText = (entry && entry.clientPrePassPrompt ? '\n\n' + String(entry.clientPrePassPrompt) : '') + (this._toolArgHint([pp.tool]) ? '\n' + this._toolArgHint([pp.tool]) + ' Use no other argument names.' : '');
		const userPrompt = 'The app is being built from this request: "' + prompt + '"' + priorText + shapeText
			+ '\n\nYour job in this turn is ONLY the ' + pp.tool + ' call: make it once, complete, in exactly that shape, then stop. If the call comes back with an error, fix the shape it names and call again.';
		const systemPrompt = 'You are one preparatory pass for a MockFlow artifact that a later pass will build from the same request. '
			+ 'Call the ' + pp.tool + ' tool exactly once, following its description, then stop. Do not chat, do not output any '
			+ 'text, never output a URL. A call that comes back with an error captured nothing: read the error, fix what it '
			+ 'names, and call the tool again (up to three tries).';
		return this._runPinnedTurn(tab, hub, null, {
			tool: pp.tool, label: pp.label, prompt: userPrompt, systemPrompt: systemPrompt, argsJson: '{}',
			tag: 'prepass', startLabel: pp.label, doneText: null, silent: true, keepImageChoice: true,
			logLine: 'preparatory pass via ' + pp.tool,
			nothingError: 'The local agent finished without completing the ' + pp.tool + ' pass.',
			stoppedError: 'The local agent stopped during the ' + pp.tool + ' pass',
			cannotError: 'so the ' + pp.tool + ' pass could not run.'
		}).then(function(r) {
			hub.endPrePass(key);
			let pre = hub.getPrePassFor(key, pp.tool);
			send({ t: 'compgen-step', id: turnId, step: { stepId: stepId, phase: 'end', ok: !!pre, elapsedMs: Date.now() - started } });
			if (pre && pre.args && pre.args.none) {
				// The illustrator judged this a plain UI: no drawing file, no note, nothing merged.
				self.log('[prepass] nothing to draw for this app - the main turn builds a plain UI');
				if (hub.prePass.get(key)) hub.prePass.get(key).delete(pp.tool);
				pre = null;
			} else self.log('[prepass] ' + pp.tool + ' ' + (pre ? 'captured ' + (pre.args.files ? Object.keys(pre.args.files).join(', ') : (Array.isArray(pre.args.features) ? pre.args.features.length + ' features, ' + (Array.isArray(pre.args.steps) ? pre.args.steps.length : 0) + ' steps' : 'arguments')) : 'nothing captured' + (r && r.error ? ' (' + r.error + ')' : '') + (r && !r.error ? ' (agent exited cleanly; ' + (r.served || 0) + ' call(s) reached the bridge' + (r.stderr ? '; last stderr: ' + r.stderr : '') + ')' : '')) + ' - the main turn ' + (pre ? 'uses it' : 'goes without it'));
			return pre;
		}, function(err) {
			hub.endPrePass(key);
			send({ t: 'compgen-step', id: turnId, step: { stepId: stepId, phase: 'end', ok: false, elapsedMs: Date.now() - started } });
			self.log('[prepass] ' + pp.tool + ' failed before it could run (' + ((err && err.message) || err) + ') - the main turn goes without it');
			return null;
		});
	}

	/**
	 * One headless turn pinned to a single render tool (the image re-render, the
	 * follow-up): spawn the agent with the given prompts, drive the Mida loader with
	 * plan-start/plan-done, and judge the turn by whether the tool was actually called.
	 */
	_runPinnedTurn(tab, hub, sendToTab, opts) {
		const self = this;
		// Arrow: the body below reads `this` (detect, agent, workspace).
		return new Promise((resolve) => {
		const key = tab.projectid || tab.id;
		const tool = opts.tool;
		// silent: the caller reports progress its own way (a pre-pass is one step of a
		// component turn), so no Mida plan frames go to the tab.
		const send = (opts.silent || !sendToTab) ? function() {} : sendToTab;
		const tag = '[' + opts.tag + '] ';

		const fail = function(reason) {
			self.log(tag + 'turn skipped: ' + reason);
			send({ t: 'plan-done', ok: false, error: reason });
			resolve({ ok: false, error: reason });
		};
		if (!this.detect()) return fail(this.agent.label + ' is not installed, ' + opts.cannotError);
		if (this.imageProcs.has(key)) return fail('That board is already running a follow-up turn.');
		if (!opts.argsJson) return fail('The component data could not be read back.');

		const prevSelected = hub.selectedProjectId;
		if (tab.projectid) hub.selectedProjectId = tab.projectid;

		const ws = this._effectiveWorkspace(tab);
		const delivery = this._deliverPrompt(opts.prompt, key);
		const spec = this.agent.buildArgs(this._applyDelivery({
			cwd: ws,
			projectid: tab.projectid,
			prompt: delivery.prompt,
			systemPrompt: opts.systemPrompt,
			allowedTools: 'mcp__mockflow__' + tool + (opts.webTools ? ',WebSearch,WebFetch' : ''),
			mockflowTools: this._mockflowToolNames(),
			partialMessages: false
		}, delivery));

		this.log(tag + opts.logLine + ' for "' + (tab.title || key) + '"');
		send({ t: 'plan-start', total: 1, label: opts.startLabel, items: [{ name: opts.label, tool: tool }] });

		var proc;
		try {
			proc = this._spawnWithPrompt(spec, delivery, {
				env: this._turnEnv(spec),
				cwd: ws
			});
		} catch (err) {
			hub.selectedProjectId = prevSelected;
			return fail('Could not launch the local agent: ' + err.message);
		}
		this.imageProcs.set(key, proc);

		// The agent's own events are not needed here - the draw happens through the
		// MCP loopback and the tab reports its own progress - but the shared loop
		// still watches the streams: it keeps the stderr tail for the error message
		// and the parse stats that keep runtime health honest.
		const mcpDelta = this._mcpCounter(hub, tab.projectid);
		const streamStats = watchTurn(this.agent, proc, {
			onModel: function(m) { self._noteModel(m, hub); }
		});

		const done = function(ok, error) {
			self.imageProcs.delete(key);
			hub.selectedProjectId = prevSelected;
			// This answer belonged to this piece of work, like every other turn - unless
			// the caller's own turn is still to come and owns it (a pre-pass).
			if (!opts.keepImageChoice) hub.setImageChoice(tab.projectid, undefined);
			// A follow-up target set during this turn dies with it, whatever the turn was
			// (an image re-render can set one too); a later draw must never inherit it.
			if (typeof hub.clearFollowUpTarget === 'function') hub.clearFollowUpTarget(tab.projectid || tab.id);
			if (typeof opts.onDone === 'function') { try { opts.onDone(ok); } catch (e) {} }
			self._noteTurnHealth(streamStats, mcpDelta(), true);
			send({ t: 'plan-done', ok: ok, error: error || null, doneText: ok ? opts.doneText : null });
			// The agent's last stderr line and served-call count ride back for the pre-pass
			// log: a clean exit that captured nothing is otherwise silent evidence.
			resolve({ ok: ok, error: error || null, stderr: lastErrorLine(streamStats.stderrTail, 200) || '', served: mcpDelta() });
		};
		proc.on('error', function(err) { done(false, 'Local agent error: ' + (err && err.message)); });
		proc.on('close', function(code) {
			// The turn only exists as an MCP call: a clean exit that never reached the
			// bridge changed nothing, whatever the exit code says.
			if (code === 0 && mcpDelta() === 0) {
				return done(false, opts.nothingError);
			}
			if (code === 0) return done(true, null);
			done(false, startRefusal(self.agent, streamStats) || opts.stoppedError
				+ (lastErrorLine(streamStats.stderrTail, 160) ? ' (' + lastErrorLine(streamStats.stderrTail, 160) + ')' : '') + '.');
		});
		});
	}

	/**
	 * Run the plan_board continuation: the user clicked Generate Board, so
	 * render the chosen items. Fired by boardHub.onPlanGenerate AFTER the
	 * auto-arrange plan was armed - the proposing agent's turn ended at the
	 * proposal, so fresh headless turns do the rendering, driven entirely
	 * by the plan's self-contained briefs (no conversation context needed).
	 * Draws flow through the normal MCP loopback, get counted by the armed
	 * plan, and the board arranges itself after the last item.
	 *
	 * SEVERAL ITEMS AT A TIME. Composing a component is the agent writing it out
	 * token by token, so one turn rendering a whole plan costs the SUM of its
	 * items - which is why a board that MockFlow AI produces in a minute took the
	 * local agent many. MockFlow AI does not compose them one after another
	 * either: its screens are separate model calls fired together (genui's
	 * multipage phase). This is the local equivalent - one agent process per item,
	 * config.PLAN_CONCURRENCY of them at once, so the batch costs about its
	 * slowest item instead of all of them added up.
	 *
	 * What keeps the batch coherent: every turn is given the WHOLE plan and asked
	 * for one item of it, so each item is composed knowing what it sits beside -
	 * the briefs are the shared design system (plan_board requires it of them),
	 * exactly as they were when one turn read the same list. Draws still land
	 * through the hub's per-board queue, one at a time, in whatever order they
	 * finish; the plan counts them and arranges the board after the last one.
	 *
	 * `sendToTab` streams the generation timeline back so Mida shows the same
	 * loader the server multiboard turn shows: one step row per item while it is
	 * being generated (plan-step) plus the "Generated X of Y items…" counter the
	 * hub pushes as each draw lands (plan-progress). Without it the chat would sit
	 * silent for the whole batch - the reason the local loader looked worse.
	 */
	handlePlanGenerate(tab, plan, hub, sendToTab) {
		const self = this;
		const key = tab.projectid || tab.id;
		const items = (plan && plan.items) || [];
		const send = sendToTab || function() {};
		if (!items.length) return;
		if (!this.detect()) {
			this.log('[plan] generate skipped: ' + this.agent.label + ' is not installed.');
			hub.clearPlan(tab.projectid);
			send({ t: 'plan-done', ok: false, error: this.agent.label + ' is not installed on this machine, so the plan could not be generated locally.' });
			return;
		}
		if (this.planProcs.has(key)) {
			this.log('[plan] generate already running for "' + (tab.title || key) + '" - ignored.');
			send({ t: 'plan-done', ok: false, error: 'A board plan is already generating on this board.' });
			return;
		}

		const prevSelected = hub.selectedProjectId;
		if (tab.projectid) hub.selectedProjectId = tab.projectid;

		// Imagery is answered per row on the plan card, so it is stated per item here.
		// Without it a mixed batch reads as one instruction and every image-capable
		// item gets pictures, including the ones the user left switched off.
		const perImages = (plan && plan.itemImages) || null;
		const lines = items.map(function(it, i) {
			var img = '';
			if (perImages && (perImages[i] === true || perImages[i] === false))
				img = perImages[i] ? ' [WITH images]' : ' [NO images]';
			return (i + 1) + '. ' + (it.name || 'Item') + ' [tool: ' + it.tool + ']' + img + ': ' + (it.brief || '');
		});

		// The picker already asked about imagery, so this batch starts with the answers
		// in hand. askable:false is the important half - a batch must NEVER stop to
		// ask, because a turn that ends on a question renders nothing (and with it no
		// auto-arrange). This opens the batch on the ANY-item answer, which is what the
		// tool descriptions are built from; the per-item answers below, and the
		// per-draw gate in mcpEndpoint, decide which items keep their slots.
		//
		// Set on the hub ONCE for the whole batch rather than per turn: it is one fact
		// about one board, and the turns below all render on that board.
		var imagery = this._openImageTurn(hub, tab, { surface: 'mida', withImages: !!plan.withImages }, false);

		// The items of this batch are written by agents that cannot see each other,
		// so anything appearing on more than one of them has to be identified rather
		// than described - two writers never arrive at the same sentence, but they do
		// arrive at the same name. The tool descriptions carry the naming rules; this
		// says the batch is one product, which is what makes the rules apply across it.
		if (items.length > 1) {
			imagery += ' THE ITEMS BELOW ARE ONE PRODUCT, drawn side by side by different agents. Any picture'
				+ ' that belongs to the product rather than to a single item - its brand mark, a person named'
				+ ' anywhere in the plan, anything the briefs mention more than once - must be NAMED with the'
				+ ' shared-asset key its tool documents, using the documented naming rules so the other agents'
				+ ' land on the same name for the same thing without seeing what you wrote. Named once, it is'
				+ ' made once and every item that names it shows that same picture.';
		}

		// The sentence above is one instruction for a turn, but the answers are per
		// item, so a batch where they differ needs saying explicitly. Only when they
		// actually differ: on a uniform batch this would be noise contradicting nothing.
		if (perImages && perImages.indexOf(true) !== -1 && perImages.indexOf(false) !== -1) {
			imagery += ' IMAGERY IS PER ITEM IN THIS BATCH, and the user chose it item by item: '
				+ 'every item listed is marked [WITH images] or [NO images]. Put image slots ONLY in the '
				+ 'items marked [WITH images], and compose the [NO images] ones to carry themselves with '
				+ 'colour, type and shapes. Slots in an item the user did not ask for them in are dropped, '
				+ 'so an item built around pictures it never receives arrives broken.';
		}

		// One turn per item when there is room to run them side by side; one turn for
		// the whole plan when there is not (PLAN_CONCURRENCY=1), which is what this
		// did before and stays the fallback for a machine that cannot take the load.
		const lanes = Math.max(1, Math.min(config.PLAN_CONCURRENCY, items.length));
		const groups = (lanes > 1)
			? items.map(function(_, i) { return [i]; })
			: [items.map(function(_, i) { return i; })];

		// This batch's processes. cancelPlanGenerate kills every one of them.
		const procs = [];
		this.planProcs.set(key, procs);

		const ctx = {
			tab: tab, plan: plan, hub: hub, send: send, key: key,
			items: items, lines: lines, imagery: imagery, withImages: !!plan.withImages,
			perItem: lanes > 1, procs: procs
		};

		var startedSteps = 0;   // render calls actually begun, across every turn
		var drawnItems = 0;     // ...that came back drawn (a retried call is one item)
		var failedTurns = 0;
		var crashedTurns = 0;   // died rather than ran to the end - a different message
		var lastError = '';
		var nextGroup = 0;
		var running = 0;
		var finishedTurns = 0;
		// Wall clock against agent time: the two are equal when items render one
		// after another and diverge by the number of lanes when they overlap, which
		// is how the activity log SHOWS the batch ran in parallel rather than
		// claiming it (see the closing line in finishBatch).
		const batchStarted = Date.now();
		var agentMs = 0;

		// Batch-level MCP ground truth: every lane draws on this one board, so the
		// batch's served-call delta says whether ANY call reached the bridge even
		// when every lane's stdout parsed to nothing (see finishBatch).
		const mcpBatch = this._mcpCounter(hub, tab.projectid);

		// What the batch turns will actually be served: the hub value is what
		// mcpEndpoint reads for every render in this batch, so if it disagrees with
		// plan.withImages the answer was lost between the picker and here.
		this.log('[plan] imagery for this batch: per item=' + JSON.stringify(perImages)
			+ ' anyOn=' + !!plan.withImages
			+ ' hub.getImageChoice=' + hub.getImageChoice(tab.projectid));
		this.log('[plan] generate starting: ' + items.length + ' item(s) for "' + (tab.title || key) + '" ['
			+ items.map(function(it) { return it.tool; }).join(', ') + '] - '
			+ groups.length + ' turn(s), up to ' + lanes + ' at a time');

		const finishBatch = function() {
			self.planProcs.delete(key);
			hub.selectedProjectId = prevSelected;
			// The board's own count of landed items, read BEFORE the plan is cleared.
			// This is the authority when the vendors' stdout events disagree with
			// reality: _notePlannedDraw counted every draw that actually happened,
			// so a batch whose parsers went blind is still judged on what exists.
			const hubPlan = (typeof hub.planDone === 'function') ? hub.planDone(tab.projectid) : null;
			const hubDrawn = hubPlan ? hubPlan.done : 0;
			const mcpServedBatch = mcpBatch();
			// Leftover plan count means an item never landed - drop the plan so it
			// never re-arranges a later, unrelated batch.
			hub.clearPlan(tab.projectid);
			// This batch's image answer dies with it (see the chat path).
			hub.setImageChoice(tab.projectid, undefined);

			// The board's count is the truth whenever the plan was tracked: the agent's own
			// count reads every call that came back ok, and a two-step tool's catalog reply
			// comes back ok without drawing anything - which let a batch whose real renders
			// were all refused report itself complete. The agent count is only the fallback
			// for a board that never tracked the plan.
			const drawnEffective = hubPlan ? hubDrawn : drawnItems;
			const startedEffective = Math.max(startedSteps, hubDrawn, mcpServedBatch > 0 ? 1 : 0);
			if (hubDrawn > drawnItems) {
				self.log('[plan] the board counted ' + hubDrawn + ' landed item(s) while the agent output showed '
					+ drawnItems + ' - the output format was not fully readable; judging by the board.');
			} else if (hubPlan && hubDrawn < drawnItems) {
				self.log('[plan] the agent output showed ' + drawnItems + ' successful render call(s) but only '
					+ hubDrawn + ' item(s) landed on the board - judging by the board.');
			}

			var ok = true;
			var error = null;
			if (startedEffective === 0 && crashedTurns > 0) {
				ok = false;
				error = 'The board could not be generated' + (lastError ? ' (' + lastError + ')' : '') + '.';
			} else if (startedEffective === 0) {
				// Every turn exited cleanly, no board call reached the bridge and no
				// tool event was read: nothing happened. On Windows this is the
				// tell-tale of a plan prompt that overflowed the cmd.exe command line
				// and dropped --mcp-config. Report it instead of the phantom success
				// the exit codes alone would imply. (A batch whose draws really landed
				// can no longer end up here - the served-call count vouches for it.)
				ok = false;
				error = 'The agent finished but none of the ' + items.length + ' planned components were drawn. '
					+ 'If this is Windows with a large board plan, the plan may have exceeded the command-line '
					+ 'limit - try fewer or smaller items, or update the bridge.';
			} else if (drawnEffective === 0) {
				// Every render call came back refused. The turns themselves may have
				// exited cleanly, so only the draw results say the board is empty.
				ok = false;
				error = 'The agent called the render tools but every component was refused, '
					+ 'so nothing was drawn.';
			} else if (drawnEffective >= items.length && crashedTurns === 0) {
				// Everything the user confirmed is on the board. Lanes whose stdout
				// could not be read reported themselves failed, but the board says
				// otherwise - and the board is what the user asked for.
			} else if (failedTurns > 0) {
				// Partially drawn: the items that did land are on the board and stay
				// there, which is the whole reason each one runs on its own.
				ok = false;
				error = 'The local agent stopped before finishing ' + failedTurns + ' of '
					+ groups.length + ' part(s) of the board'
					+ (lastError ? ' (' + lastError + ')' : '') + '.';
			}
			const wallMs = Date.now() - batchStarted;
			self.log('[plan] generate ' + (ok ? 'finished' : 'ended incomplete') + ' for "' + (tab.title || key)
				+ '": ' + drawnEffective + ' of ' + items.length + ' item(s) drawn from '
				+ startedSteps + ' parsed render call(s), ' + mcpServedBatch + ' bridge call(s) served, '
				+ failedTurns + ' of ' + groups.length + ' turn(s) failed');
			self.log('[plan] board took ' + (wallMs / 1000).toFixed(1) + 's; the ' + groups.length
				+ ' agent run(s) spent ' + (agentMs / 1000).toFixed(1) + 's between them'
				+ (wallMs > 0 ? ' (' + (agentMs / wallMs).toFixed(1) + 'x overlap - 1.0x means they ran one after another)' : ''));
			send({ t: 'plan-done', ok: ok, error: error });
		};

		// Start turns until the lanes are full; each one that ends starts the next.
		const pump = function() {
			while (running < lanes && nextGroup < groups.length) {
				const indices = groups[nextGroup];
				const laneId = nextGroup;
				nextGroup++;
				running++;
				// "now running" is the live count of agent processes on this board:
				// it climbing above 1 is the batch overlapping, as it happens.
				self.log('[plan] turn ' + (laneId + 1) + ' of ' + groups.length + ' started - '
					+ running + ' agent run(s) now going at once');
				self._runPlanTurn(ctx, indices, laneId, function(res) {
					running--;
					finishedTurns++;
					startedSteps += res.started;
					drawnItems += res.drawn || 0;
					agentMs += res.ms || 0;
					if (!res.ok) {
						failedTurns++;
						if (!res.clean) crashedTurns++;
						if (res.error) lastError = res.error;
					}
					self.log('[plan] turn ' + (laneId + 1) + ' of ' + groups.length + ' ended after '
						+ ((res.ms || 0) / 1000).toFixed(1) + 's - ' + running + ' still going');
					if (finishedTurns === groups.length) finishBatch();
					else pump();
				});
			}
		};

		// Phase 1 before Phase 2, exactly as the server's multi-screen flow orders
		// them: nothing is written until the items know what they share. One item
		// shares nothing with anything, so it starts straight away.
		if (items.length > 1) {
			this.log('[plan] settling what the items share before drawing any of them');
			this._planSharedFacts(tab, lines, function(facts) {
				if (facts) ctx.shared = facts;
				pump();
			});
			return;
		}
		pump();
	}

	/**
	 * One turn of a confirmed plan: render the plan items at `indices` and call
	 * `done({ ok, started, error })` when the process is gone. Several of these
	 * run at once on the same board (see handlePlanGenerate), so everything here
	 * is per turn - its own timeout, its own timeline rows, its own prompt file.
	 */
	/**
	 * Phase 1 of a board plan: settle what the items SHARE, before any of them is
	 * written.
	 *
	 * The server's own multi-screen flow does exactly this (genuiwireframelite
	 * generateDesignSystem): one call decides the product's identity and a registry
	 * of the pictures its screens will reuse, and every screen is then handed that
	 * result verbatim. It is not an optimisation - it is the only thing that makes
	 * separate writers agree. Left to themselves they do not converge: one lane
	 * called the product "Relayta CRM" and named its mark "crm-logo" while another
	 * called it "CRM Suite" and named the same mark "app-logo", and two screens that
	 * disagree about whose logo it is cannot share one.
	 *
	 * No render tools and no board access: this step only writes down facts.
	 * Anything that goes wrong leaves the batch exactly as it was before - the
	 * items are still drawn, just without a shared registry.
	 */
	_planSharedFacts(tab, lines, done) {
		const self = this;
		const prompt = 'These items are about to be drawn as one product, each by a different agent that '
			+ 'cannot see the others. Before they start, settle what they SHARE.\nItems:\n' + lines.join('\n')
			+ '\n\nReply with JSON and nothing else:\n'
			+ '{"productName":"...","brandNote":"...","sharedAssets":{"<key>":{"prompt":"...","width":0,"height":0}}}\n'
			+ '- productName: the one name every item uses for this product.\n'
			+ '- brandNote: one sentence of visual identity every item follows (palette, tone).\n'
			+ '- sharedAssets: the pictures that appear on MORE THAN ONE item - the brand mark, any person '
			+ 'named across items, anything recurring. Key them lowercase and snake_case by WHO or WHAT they '
			+ 'show. Each prompt must be self-contained and specific enough to generate from, because it is '
			+ 'generated once and used everywhere. Leave it empty when nothing genuinely recurs.';

		this._runTextTurn(tab, prompt,
			'You settle the shared facts of a board plan before its items are drawn. Output JSON only - no '
			+ 'prose, no code fences, no tools.',
			function(text) {
				if (!text) return done(null);
				var facts = null;
				try {
					// Models wrap JSON in prose or fences however they are asked not to;
					// the object is what matters, so take it from wherever it sits.
					var m = String(text).match(/\{[\s\S]*\}/);
					if (m) facts = JSON.parse(m[0]);
				} catch (e) { facts = null; }
				if (!facts || typeof facts !== 'object') {
					self.log('[plan] shared facts unreadable - items will be drawn without a registry');
					return done(null);
				}
				const keys = Object.keys(facts.sharedAssets || {});
				self.log('[plan] shared facts: "' + (facts.productName || '?') + '"'
					+ (keys.length ? ', ' + keys.length + ' shared asset(s): ' + keys.join(', ') : ', none recurring'));
				done(facts);
			});
	}

	/**
	 * tools.ai from a running Artifact tile: prompt in, text out. It touches no
	 * board state, so it runs beside a chat or component turn on the same board.
	 */
	handleArtifactAi(tab, frame, sendToTab) {
		const id = frame.id;
		const reply = function(out) { sendToTab(Object.assign({ t: 'artifact-ai-done', id: id }, out)); };
		const prompt = String(frame.prompt || '').slice(0, 4000);
		if (!prompt.trim()) return reply({ ok: false, error: 'empty-prompt' });
		if (!this.detect()) return reply({ ok: false, error: 'no-agent' });
		const wantJson = !!frame.json;
		const systemPrompt = 'You power a live feature inside a small collaborative mini app on a shared whiteboard '
			+ '(an AI opponent, judge, hint-giver, character or text helper). Answer directly and concisely in the '
			+ 'app\'s voice - no preamble, no markdown fences, no tools.'
			+ (wantJson ? ' Respond with a single JSON object only.' : ' Plain text only.');
		var timedOut = false, timer = null;
		const proc = this._runTextTurn(tab, prompt, systemPrompt, function(text) {
			clearTimeout(timer);
			if (timedOut) return reply({ ok: false, error: 'timeout' });
			text = String(text || '').trim();
			if (wantJson) {
				// Models wrap JSON in fences however they are asked not to.
				var m = text.match(/\{[\s\S]*\}/);
				if (m) text = m[0];
			}
			reply(text ? { ok: true, text: text } : { ok: false, error: 'ai-error' });
		}, 'artifact-' + String(id || '').replace(/[^\w-]/g, ''));
		if (proc) timer = setTimeout(function() { timedOut = true; killProcTree(proc); }, ARTIFACT_AI_TIMEOUT_MS);
	}

	/** One agent turn that only answers - no tools, no board, nothing drawn. */
	_runTextTurn(tab, prompt, systemPrompt, done, deliveryKey) {
		const self = this;
		var settled = false;
		const finish = function(text) { if (!settled) { settled = true; done(text); } };
		var proc;
		try {
			const ws = this._effectiveWorkspace(tab);
			const delivery = this._deliverPrompt(prompt, (tab.projectid || tab.id) + '-' + (deliveryKey || 'facts'));
			const spec = this.agent.buildArgs(this._applyDelivery({
				cwd: ws, projectid: tab.projectid, prompt: delivery.prompt,
				systemPrompt: systemPrompt, allowedTools: '', mockflowTools: [],
				partialMessages: false
			}, delivery));
			proc = this._spawnWithPrompt(spec, delivery, { env: this._turnEnv(spec), cwd: ws });
		} catch (err) {
			this.log('[text] text-only step could not start: ' + err.message);
			setImmediate(function() { finish(''); });
			return null;
		}

		var out = '';
		const streamStats = watchTurn(this.agent, proc, {
			onEvent: function(ev) { if (ev.type === 'text') out += ev.text; }
		});
		proc.on('error', function() { finish(''); });
		proc.on('close', function() {
			// No board calls are expected here (the step only writes facts), so the
			// stats can only ever clear or streak-count a blind parser, never
			// convict one on their own - see runtimeHealth.assessTurn.
			self._noteTurnHealth(streamStats, 0, true);
			finish(out);
		});
		return proc;
	}

	_runPlanTurn(ctx, indices, laneId, done) {
		const self = this;
		const key = ctx.key;
		const tab = ctx.tab;
		const send = ctx.send;
		const mine = indices.map(function(i) { return ctx.items[i]; });

		// Only the tools this turn's items actually use.
		const toolSet = {};
		for (var i = 0; i < mine.length; i++) toolSet['mcp__mockflow__' + mine[i].tool] = true;
		var allowed = Object.keys(toolSet).join(',');

		var prompt, systemPrompt;
		if (ctx.perItem) {
			// The whole plan is quoted for context and ONE item asked for. An item
			// composed without the rest of the list in front of it is an item that
			// does not know what it has to match.
			prompt = 'The user confirmed this board plan, and it is being rendered right now - one item per '
				+ 'agent, several at the same time.\nBoard: "' + (ctx.plan.boardTitle || 'Board') + '"\n'
				+ 'The whole plan, so that what you draw matches the rest of it:\n' + ctx.lines.join('\n')
				+ '\n\nRENDER THIS ONE ITEM ONLY - the others are being drawn by other agents as you work:\n'
				+ ctx.lines[indices[0]];
			systemPrompt = 'You render ONE item of a board plan the user just confirmed on their live '
				+ 'MockFlow board. The rest of the plan is quoted for context only: other agents are '
				+ 'rendering those items at this moment, so drawing one of them would put it on the board '
				+ 'twice. Call your item\'s listed render tool exactly once, with complete, well-formed data '
				+ 'built from its brief. What makes the board look like one piece of work is the plan itself: '
				+ 'follow the design system, palette and viewport the briefs state, exactly as written - if '
				+ 'the items are wireframe screens of one app, every screen takes the SAME viewportWidth. '
				+ 'The board arranges itself once every item has landed - do not call plan_board or '
				+ 'layout_board, do not draw anything beyond your own item, do not chat, and never output a '
				+ 'URL or a link.';
		} else {
			prompt = 'The user confirmed this board plan - render it now.\n'
				+ 'Board: "' + (ctx.plan.boardTitle || 'Board') + '"\nItems (render in this order):\n'
				+ ctx.lines.join('\n');
			systemPrompt = 'You render the items of a board plan the user just confirmed on their live '
				+ 'MockFlow board. Call each item\'s listed render tool exactly once, in order, with complete, '
				+ 'well-formed data built from its brief. If several items are wireframe screens of one app, keep '
				+ 'ONE shared design system and pass the SAME viewportWidth on every screen. The board arranges '
				+ 'itself after the last item - do not call plan_board or layout_board, do not draw anything beyond '
				+ 'the plan, do not chat, and never output a URL or a link.';
		}

		// The facts Phase 1 settled, handed to every lane verbatim. This is what
		// separate writers cannot work out for themselves: the product's name, its
		// look, and the identity of every picture more than one of them will show.
		if (ctx.shared) {
			const sh = ctx.shared;
			var shared = '\n\nSETTLED FOR THIS BOARD - use these EXACTLY, do not rename or reinterpret them, and'
				+ ' do not invent alternatives. The other agents were given the same list, and this is the only'
				+ ' thing that makes what you draw belong with what they draw.';
			if (sh.productName) shared += '\nProduct name (use this wording everywhere it appears): "' + sh.productName + '"';
			if (sh.brandNote) shared += '\nVisual identity: ' + sh.brandNote;
			const akeys = Object.keys(sh.sharedAssets || {});
			if (akeys.length) {
				shared += '\nShared pictures - each is generated ONCE for the whole board and every item that'
					+ ' names it shows that same picture. Where one of these belongs in what you are drawing,'
					+ ' write the image slot with its key in front of the description, exactly'
					+ ' "mfimg::<key>::<description>", using the key spelled as listed. Describe it in your own'
					+ ' words if you like - the key is what identifies it. A picture that is NOT one of these is'
					+ ' written as a normal slot with no key.';
				for (var ak = 0; ak < akeys.length; ak++) {
					const a = sh.sharedAssets[akeys[ak]] || {};
					shared += '\n  ' + akeys[ak] + (a.width && a.height ? ' (' + a.width + 'x' + a.height + ')' : '')
						+ ': ' + String(a.prompt || '').substring(0, 160);
				}
			}
			systemPrompt += shared;
		}

		systemPrompt += ctx.imagery;

		// Same gate as the component path: when this turn's items include a real-world /
		// current-data component (catalog `webResearch`), let the agent ground them
		// before drawing. Without it a planned table of live figures is drawn from
		// training data.
		if (this._toolWantsResearch(mine.map(function(it) { return it.tool; }))) {
			allowed += ',WebSearch,WebFetch';
			systemPrompt += RESEARCH_GUIDANCE
				+ (ctx.perItem ? ' Always finish by rendering your item.'
					: ' Always finish by rendering every planned item.');
		}
		// Images on: real subjects are found on the web (WEB_IMAGES_GUIDANCE).
		else if (ctx.withImages) allowed += ',WebSearch,WebFetch';

		// partialMessages: announces each render tool the moment the model starts
		// writing it, so the step row appears immediately instead of after thousands
		// of characters of HTML have streamed out (same reason the chat turn uses it).
		const ws = this._effectiveWorkspace(tab);
		// Per turn, not per board: turns of one batch run together, and a shared name
		// would have them overwriting each other's staged prompt (Windows path).
		const delivery = this._deliverPrompt(prompt, key + '-p' + laneId);
		const spec = this.agent.buildArgs(this._applyDelivery({
			cwd: ws,
			projectid: tab.projectid,
			prompt: delivery.prompt,
			systemPrompt: systemPrompt,
			allowedTools: allowed,
			mockflowTools: this._mockflowToolNames(),
			partialMessages: true
		}, delivery));

		this.log('[plan] turn ' + (laneId + 1) + ' starting: ' + mine.length + ' item(s) ['
			+ mine.map(function(it) { return it.tool; }).join(', ') + ']'
			+ (delivery.file ? ' (prompt via file)' : delivery.stdin != null ? ' (prompt via stdin)' : ''));

		var proc;
		try {
			proc = this._spawnWithPrompt(spec, delivery, {
				env: this._turnEnv(spec),
				cwd: ws
			});
		} catch (err) {
			this.log('[plan] turn ' + (laneId + 1) + ' launch failed: ' + err.message);
			// Asynchronously, so the caller's own loop is never re-entered mid-spawn.
			setImmediate(function() {
				done({ ok: false, started: 0, drawn: 0, ms: 0,
					error: 'could not launch the local agent: ' + err.message });
			});
			return;
		}
		ctx.procs.push(proc);
		const turnStarted = Date.now();
		// Lane-scoped MCP delta. Lanes overlap on one board, so another lane's
		// calls can leak into this reading - it is used only to enrich the runtime
		// health record, never to pass a lane that parsed nothing (the BATCH
		// verdict owns that call, from the board's own landed-item count).
		const mcpLane = self._mcpCounter(ctx.hub, tab.projectid);

		// Timeline rows for this turn. Same step contract as the chat turn
		// (renderTimelineStep in the tab), so the local batch renders with the same
		// spinner/check rows the server multiboard turn renders.
		var openSteps = {};
		var stepCounter = 0;   // render calls the agent BEGAN (a retry is a second one)
		var drawnSteps = 0;    // ...of which came back drawn
		var failedSteps = 0;   // ...and came back refused (bad arguments, tab error)
		var itemCursor = 0;
		// When the prompt was delivered as a file (Windows large-plan path), the agent's
		// first tool call is the read that fetches it - not a rendered item. Skip that one
		// call so it neither steals the first item's timeline row nor counts as a render.
		var deliveryTool = (delivery.file && delivery.file.tool) || null;
		var skipIds = {};
		var pendingDeliveryRead = !!deliveryTool;

		function startStep(toolId, toolName) {
			var id = toolId || ('pl_' + key + '_' + laneId + '_' + stepCounter);
			if (openSteps[id]) return;
			var stepId = 'pl_' + key + '_' + laneId + '_' + (stepCounter++);
			// A turn's items are rendered in the order it was given them, so its nth
			// call names its nth item - that is what puts the item name on the row,
			// like the server's "Creating <name>". With one item per turn it is exact.
			var item = mine[itemCursor++] || null;
			openSteps[id] = { stepId: stepId, started: Date.now(), name: item && item.name };
			self.log('[plan] step start: ' + toolName + (item && item.name ? ' -> "' + item.name + '"' : ''));
			send({
				t: 'plan-step',
				step: {
					stepId: stepId, phase: 'start', tool: toolName,
					label: toolStepLabel(toolName),
					detail: String((item && item.name) || '').substring(0, 60)
				}
			});
		}

		function handleEvent(ev) {
			if (ev.type === 'model') {
				self._noteModel(ev.id, ctx.hub);
			} else if (ev.type === 'tool-start') {
				if (pendingDeliveryRead && ev.name === deliveryTool) {
					pendingDeliveryRead = false;
					if (ev.id) skipIds[ev.id] = true;
					return;
				}
				// Only render calls are steps: a tool lookup (ToolSearch) or a file read is
				// not an item, and counting it took the first item's timeline row and its name.
				if (!/render_/i.test(String(ev.name || ''))) {
					if (ev.id) skipIds[ev.id] = true;
					return;
				}
				startStep(ev.id, ev.name);
			} else if (ev.type === 'tool-end') {
				if (ev.id && skipIds[ev.id]) { delete skipIds[ev.id]; return; }
				var open = openSteps[ev.id];
				if (!open) return;
				delete openSteps[ev.id];
				if (ev.ok) drawnSteps++; else failedSteps++;
				self.log('[plan] step end: "' + (open.name || open.stepId) + '" '
					+ (ev.ok ? 'ok' : 'FAILED') + ' in ' + (Date.now() - open.started) + 'ms');
				send({
					t: 'plan-step',
					step: { stepId: open.stepId, phase: 'end', ok: ev.ok, elapsedMs: Date.now() - open.started }
				});
			}
		}

		const streamStats = watchTurn(this.agent, proc, {
			onEvent: handleEvent,
			onModel: function(m) { self._noteModel(m, ctx.hub); }
		});

		// Backstop: a hung turn never pins the board's plan forever.
		const killer = setTimeout(function() {
			self.log('[plan] turn ' + (laneId + 1) + ' timed out after ' + config.PLAN_TIMEOUT_MS + 'ms - killing the agent');
			killProcTree(proc);
		}, config.PLAN_TIMEOUT_MS);

		var settled = false;
		// `clean` = the agent ran to the end and exited 0. A turn can be clean and
		// still have drawn nothing, which is a different failure from a crash and
		// gets a different message from the caller.
		const finish = function(what, ok, clean, error) {
			if (settled) return;
			settled = true;
			clearTimeout(killer);
			self._noteTurnHealth(streamStats, mcpLane(), true);
			var at = ctx.procs.indexOf(proc);
			if (at !== -1) ctx.procs.splice(at, 1);
			// Close any dangling rows so the tab's timeline never spins forever.
			for (var k in openSteps) {
				send({ t: 'plan-step', step: { stepId: openSteps[k].stepId, phase: 'end', ok: false, elapsedMs: Date.now() - openSteps[k].started } });
			}
			// Calls and components are different numbers: a render the agent had to
			// call twice (bad arguments the first time, a tab error) is one component
			// off two calls, and reading the call count as components is what made a
			// one-item turn report "2 of 1".
			self.log('[plan] turn ' + (laneId + 1) + ' ' + what + ': ' + drawnSteps + ' of ' + mine.length
				+ ' item(s) drawn'
				+ (stepCounter !== drawnSteps
					? ' (' + stepCounter + ' render call(s), ' + failedSteps + ' refused)' : '')
				+ (!ok && lastErrorLine(streamStats.stderrTail) ? ' (' + lastErrorLine(streamStats.stderrTail) + ')' : ''));
			// More components than the turn was asked for: the agent drew past its own
			// item. The board keeps them (they are real components the user can delete),
			// but the plan does not count them - see boardHub._notePlannedDraw.
			if (drawnSteps > mine.length) {
				self.log('[plan] turn ' + (laneId + 1) + ' drew ' + drawnSteps + ' components for '
					+ mine.length + ' planned item(s) - the extra one(s) are not part of the plan');
			}
			done({ ok: ok, clean: clean, started: stepCounter, drawn: drawnSteps,
				ms: Date.now() - turnStarted, error: error || null });
		};

		proc.on('error', function(err) { finish('failed to run', false, false, 'local agent error: ' + (err && err.message)); });
		proc.on('close', function(code) {
			// Nothing PARSED as drawn is still reported failed here, even when the
			// draws may in fact have landed with an unreadable output format: the
			// lane-level MCP reading cannot tell this lane's calls from an
			// overlapping lane's. The batch verdict (finishBatch) re-judges from the
			// board's own landed-item count and forgives these lanes when every
			// confirmed item exists.
			if (code === 0 && stepCounter > 0) return finish('finished', true, true, null);
			if (code === 0) return finish('finished without drawing anything the bridge could read', false, true, null);
			// The batch wraps this in "(...)." so the hint's own full stop goes.
			const refusal = startRefusal(self.agent, streamStats);
			finish('exited ' + code, false, false, refusal ? refusal.replace(/\.$/, '')
				: lastErrorLine(streamStats.stderrTail, 160) || null);
		});
	}

	cancelPlanGenerate(tab) {
		const key = tab.projectid || tab.id;
		const procs = this.planProcs.get(key);
		if (!procs) return;
		// One batch is several processes now; a cancel that killed only the first
		// would leave the rest still drawing on a board the user has cancelled.
		const list = Array.isArray(procs) ? procs.slice() : [procs];
		for (var i = 0; i < list.length; i++) killProcTree(list[i]);
	}

	cancelCompGen(tab) {
		const key = tab.projectid || tab.id;
		const proc = this.compgenProcs.get(key);
		if (proc) killProcTree(proc);
	}
}

module.exports = AgentManager;
