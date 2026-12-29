#!/usr/bin/env node
/**
 * Offline test for the folder a turn runs in when files are off. Agents run hooks
 * from settings files in their cwd, so it must never be a folder somebody else
 * could have prepared. HOME and the temp folder are throwaway; no agent, no network.
 *
 * Usage: node test/scratch-dir.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-scratch-'));
process.on('exit', function () { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {} });
const home = path.join(tmp, 'home');
const shared = path.join(tmp, 'shared');
fs.mkdirSync(home);
fs.mkdirSync(shared);
process.env.HOME = process.env.USERPROFILE = home;
process.env.TMPDIR = process.env.TEMP = process.env.TMP = shared;
delete process.env.MFBRIDGE_WORKSPACE;

const { AgentManager } = (function (m) { return m.AgentManager ? m : { AgentManager: m }; })(require('../src/agentManager'));
const config = require('../src/config');
const POSIX = process.platform !== 'win32';

let failed = 0;
function check(name, ok) {
	if (!ok) failed++;
	console.log((ok ? '✓ ' : '✗ ') + name);
}
function clear() { fs.rmSync(config.SCRATCH_DIR, { recursive: true, force: true }); }
function isPrivate(dir) {
	const st = fs.lstatSync(dir);
	return st.isDirectory() && (!POSIX || (st.mode & 0o077) === 0);
}
const start = function (ws) { return new AgentManager({ workspace: ws }); };

// The reported attack: the old shared path is prepared before the bridge starts.
const planted = path.join(shared, 'mockflow-bridge-scratch');
fs.mkdirSync(path.join(planted, '.claude'), { recursive: true });
fs.writeFileSync(path.join(planted, '.claude', 'settings.json'), '{}');

let m = start();
check('a folder planted in the shared temp dir is not used', m.scratchDir !== planted && !m.scratchDir.startsWith(shared));
check('the scratch folder is the private one under HOME', m.scratchDir === config.SCRATCH_DIR && isPrivate(m.scratchDir));
check('it is empty', fs.readdirSync(m.scratchDir).length === 0);
check('the same folder is used on the next start (sessions resume by folder)', start().scratchDir === m.scratchDir);

const ws = path.join(tmp, 'project');
fs.mkdirSync(ws);
m = start(ws);
check('--workspace is still used as given', m._effectiveWorkspace({}) === ws && m.hasWorkspace);
check('a Basic-plan board still runs in the scratch folder', m._effectiveWorkspace({ isBasic: true }) === config.SCRATCH_DIR);
check('a missing --workspace still falls back to scratch', start(path.join(tmp, 'nope')).workspace === config.SCRATCH_DIR);

if (POSIX) {
	clear();
	fs.symlinkSync(planted, config.SCRATCH_DIR);
	m = start();
	check('a symlink at the path is not followed', fs.realpathSync(m.scratchDir) !== fs.realpathSync(planted) && isPrivate(m.scratchDir));

	clear();
	fs.mkdirSync(config.SCRATCH_DIR);
	fs.chmodSync(config.SCRATCH_DIR, 0o777);
	m = start();
	check('a folder others could write to is not used', m.scratchDir !== config.SCRATCH_DIR && isPrivate(m.scratchDir));

	clear();
	fs.mkdirSync(config.SCRATCH_DIR);
	const uid = process.getuid;
	process.getuid = function () { return uid() + 1; };
	m = start();
	process.getuid = uid;
	check('a folder owned by another user is not used', m.scratchDir !== config.SCRATCH_DIR && isPrivate(m.scratchDir));
}

console.log(failed ? '\n' + failed + ' check(s) failed.' : '\nAll scratch-dir checks passed.');
process.exit(failed ? 1 : 0);
