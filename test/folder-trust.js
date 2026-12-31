#!/usr/bin/env node
/**
 * Offline test for loading a project's own Claude Code settings only from a folder
 * the user trusts. HOME is throwaway; no agent, no network.
 *
 * Usage: node test/folder-trust.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mf-trust-')));
process.on('exit', function () { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {} });
process.env.HOME = process.env.USERPROFILE = path.join(tmp, 'home');
const repo = path.join(tmp, 'home', 'repo');
const plain = path.join(tmp, 'home', 'plain');
fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
fs.mkdirSync(path.join(repo, 'src'));
fs.mkdirSync(plain);
fs.mkdirSync(path.join(tmp, 'home', '.claude'));

const trust = require('../src/folderTrust');
const claude = require('../src/agents/claude');
const config = require('../src/config');

let failed = 0;
function check(name, ok) {
	if (!ok) failed++;
	console.log((ok ? '✓ ' : '✗ ') + name);
}
function limited(args) {
	const i = args.indexOf('--setting-sources');
	return i !== -1 && args[i + 1] === 'user';
}
const turn = function (cwd) { return limited(claude.buildArgs({ prompt: 'x', projectid: 'b', cwd: cwd }).args); };
const session = function (cwd) { return limited(claude.buildSessionArgs({ projectid: 'b', sid: 's', cwd: cwd }).args); };

(async function () {
	check('a folder with its own setup is noticed, from a subfolder too', trust.hasProjectSetup(repo) && trust.hasProjectSetup(path.join(repo, 'src')));
	check('the user\'s own ~/.claude does not count', !trust.hasProjectSetup(plain));
	check('an untrusted folder\'s settings stay out of a turn and a session', turn(repo) && session(repo));
	check('and so do those of a launch that names no folder', turn(undefined) && session(undefined));

	const said = [];
	await trust.check(repo, false, function (l) { said.push(l); });
	check('with nobody to ask it stays untrusted, and says so', !trust.isTrusted(repo) && /not trusted/.test(said.join()));
	await trust.check(plain, false, function (l) { said.push(l); });
	check('a folder without a setup says nothing', said.length === 1);

	trust.trust(repo);
	check('a trusted folder loads its settings', !turn(repo) && !session(repo));
	check('but only that folder', turn(plain) && turn(path.join(repo, 'src')));
	if (process.platform !== 'win32') {
		const link = path.join(tmp, 'link');
		fs.symlinkSync(repo, link);
		check('a link to it counts as the same folder', !turn(link));
		fs.unlinkSync(link);
		fs.symlinkSync(plain, link);
		check('until it points somewhere else', turn(link));
		check('the list is private to the user', (fs.statSync(config.TRUSTED_FOLDERS_FILE).mode & 0o077) === 0);
	}
	fs.writeFileSync(config.TRUSTED_FOLDERS_FILE, 'broken');
	check('a damaged list trusts nothing', turn(repo));

	console.log(failed ? '\n' + failed + ' check(s) failed.' : '\nAll folder trust checks passed.');
	process.exit(failed ? 1 : 0);
})();
