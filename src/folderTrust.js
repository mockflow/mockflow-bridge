/**
 * Which workspace folders the user trusts.
 *
 * A project's own Claude Code settings can run commands as soon as Claude starts.
 * Claude Code asks about that in a terminal, but not when a program starts it, so
 * the bridge asks instead. Until the answer is yes, those settings are left out.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const ui = require('./ui');

const PROJECT_FILES = ['.claude', '.mcp.json', 'CLAUDE.md'];

// The real folder, so a link cannot be pointed somewhere else after the answer
function real(dir) {
	try { return dir ? fs.realpathSync(dir) : null; } catch (e) { return null; }
}

function load() {
	try {
		const list = JSON.parse(fs.readFileSync(config.TRUSTED_FOLDERS_FILE, 'utf8'));
		return Array.isArray(list) ? list : [];
	} catch (e) { return []; }
}

function isTrusted(dir) {
	const folder = real(dir);
	return !!folder && load().indexOf(folder) !== -1;
}

function trust(dir) {
	const folder = real(dir);
	if (!folder || isTrusted(folder)) return;
	fs.mkdirSync(config.HOME_DIR, { recursive: true });
	fs.writeFileSync(config.TRUSTED_FOLDERS_FILE, JSON.stringify(load().concat(folder), null, '\t'), { mode: 0o600 });
}

/** True when the folder, or one above it, has its own Claude Code setup. */
function hasProjectSetup(dir) {
	const home = real(os.homedir());
	let folder = real(dir);
	// ~/.claude is the user's own setup, not a project's
	while (folder && folder !== home) {
		const here = folder;
		if (PROJECT_FILES.some(function(f) { return fs.existsSync(path.join(here, f)); })) return true;
		const up = path.dirname(folder);
		if (up === folder) break;
		folder = up;
	}
	return false;
}

function ask(dir) {
	const paint = ui.err;
	console.error('');
	console.error(paint.bold('Do you trust this folder?') + '  ' + ui.shortenPath(real(dir) || dir));
	console.error('  It has its own Claude Code setup, which can run commands on this computer');
	console.error('  without asking. Say yes only if you know who made it.');
	console.error(paint.dim('  If you say no, Claude can still read the folder, but its settings, skills'));
	console.error(paint.dim('  and commands are not used.'));
	return new Promise(function(resolve) {
		const rl = require('readline').createInterface({ input: process.stdin, output: process.stderr });
		let answer = '';
		// Input that ends without an answer counts as no
		rl.on('close', function() { resolve(/^y(es)?$/i.test(answer.trim())); });
		rl.question('  Trust it? [y/N]: ', function(a) { answer = String(a); rl.close(); });
	});
}

/** Asked at startup. `canAsk` is false when nobody may be there to answer. */
async function check(dir, canAsk, log) {
	if (isTrusted(dir) || !hasProjectSetup(dir)) return;
	if (canAsk && await ask(dir)) {
		try { trust(dir); }
		catch (e) { log('Could not remember that this folder is trusted: ' + (e && e.message)); }
		return;
	}
	log('The Claude Code settings, skills and commands in ' + ui.shortenPath(dir) + ' are not used, because the folder is not trusted.'
		+ (canAsk ? '' : ' Start the bridge in a terminal to trust it.'));
}

module.exports = { isTrusted: isTrusted, trust: trust, hasProjectSetup: hasProjectSetup, check: check };
