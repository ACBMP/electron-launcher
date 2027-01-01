'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {updateGame} = require('../lib/updater');
const {sha, tempDir, tree, makePatch, serve} = require('./helpers');

const APP = 'Assassin\'s Creed Brotherhood.app/Contents';
const shared = crypto.randomBytes(200_000);
const forge = tag => Buffer.concat([shared, Buffer.from(tag.repeat(1000)), shared.subarray(0, 50_000)]);
const RETAIL = forge('retail');
const V1 = forge('one--1');
const V2 = forge('two--2');
const PCK = crypto.randomBytes(30_000);

// A release as build_release_patches.py describes it.
function release({url}) {
	const entry = (location, data, access, bases = []) => ({
		name: path.posix.basename(location), file_location: location, hash: sha(data), size: data.length, access,
		patches: bases.map(base => ({from: sha(base), path: `patches/${sha(data).slice(0, 16)}/${sha(base).slice(0, 16)}.fpatch`,
			size: makePatch(base, data).length})),
	});
	return {version: '2', file_server: url, required: ['game.exe'],
		files: [entry('own files/my mod.ini', Buffer.from('a=1\n'), 'public'), entry('multi/Data.forge', V2, 'mp', [RETAIL, V1]),
			entry('sfx.pck', PCK, 'base')],
		base_files: [
			{name: 'game.exe', file_location: 'game.exe', hash: sha('exe'), size: 3, access: 'base'},
			{name: 'voice.pck', file_location: 'voice.pck', hash: sha('voice'), size: 5, access: 'base'},
		]};
}

function publicFiles() {
	return {
		'own files/my mod.ini': Buffer.from('a=1\n'),
		[`patches/${sha(V2).slice(0, 16)}/${sha(RETAIL).slice(0, 16)}.fpatch`]: makePatch(RETAIL, V2),
		[`patches/${sha(V2).slice(0, 16)}/${sha(V1).slice(0, 16)}.fpatch`]: makePatch(V1, V2),
	};
}

const full = {'full/multi/Data.forge': V2, 'full/sfx.pck': PCK, 'full/game.exe': 'exe', 'full/voice.pck': 'voice'};

// The API's rules (AN-API routes/patch.py): friends get everything, others only
// missing multiplayer files.
function api(url, privileged) {
	const asked = [];
	const access = {'multi/Data.forge': 'mp', 'sfx.pck': 'base', 'game.exe': 'base', 'voice.pck': 'base'};
	return {asked, async getLinks(files) {
		asked.push(...files);
		const urls = {};
		const denied = {};
		for (const {path: file, missing} of files) {
			if (privileged || (access[file] === 'mp' && missing)) {
				urls[file] = `${url}full/${file}`;
			} else {
				denied[file] = 'verify the game files';
			}
		}
		return {urls, denied};
	}};
}

async function setup(t, {game = {}, privileged = false, flaky, extra = {}} = {}) {
	const dir = tree(path.join(tempDir(t), 'game'), game);
	const server = await serve(t, {...publicFiles(), ...full, ...extra}, {flaky});
	const service = api(server.url, privileged);
	const manifest = release(server);
	const log = [];
	const run = options => updateGame(dir, manifest, {getLinks: service.getLinks, log: m => log.push(m), retryDelay: 1, ...options});
	const read = file => fs.readFileSync(path.join(dir, file));
	return {dir, server, service, manifest, run, read, log};
}

const leftovers = dir => fs.readdirSync(dir, {recursive: true}).filter(name => /\.(new|download)$/.test(name));

test('retail install: patches, never asks for full files', async t => {
	const s = await setup(t, {game: {'game.exe': 'exe', 'multi/Data.forge': RETAIL, 'sfx.pck': PCK}});
	const result = await s.run();
	assert.deepEqual(result.blocked, []);
	assert.deepEqual(s.read('multi/Data.forge'), V2);
	assert.equal(s.service.asked.length, 0);
	assert.ok(result.downloadedBytes < V2.length / 2);
	assert.equal(result.downloadedBytes, result.totalBytes);
	assert.ok(!fs.existsSync(path.join(s.dir, 'voice.pck')), 'an existing install keeps its own set of retail files');
	assert.deepEqual(leftovers(s.dir), []);
	assert.deepEqual((await s.run()).actions.map(a => a.action), ['keep', 'keep', 'keep']);
});

test('previous release: patches', async t => {
	const s = await setup(t, {game: {'game.exe': 'exe', 'multi/Data.forge': V1, 'sfx.pck': PCK}});
	await s.run();
	assert.deepEqual(s.read('multi/Data.forge'), V2);
});

test('missing multiplayer file: full download for everyone', async t => {
	const s = await setup(t, {game: {'game.exe': 'exe', 'sfx.pck': PCK}});
	assert.deepEqual((await s.run()).blocked, []);
	assert.deepEqual(s.read('multi/Data.forge'), V2);
});

test('modified file: blocked and left alone, or replaced for a friend', async t => {
	const game = {'game.exe': 'exe', 'multi/Data.forge': 'modded', 'sfx.pck': PCK};
	const s = await setup(t, {game});
	const {blocked} = await s.run();
	assert.deepEqual(blocked, [{file: 'multi/Data.forge', reason: 'verify the game files'}]);
	assert.equal(String(s.read('multi/Data.forge')), 'modded');

	const friend = await setup(t, {game, privileged: true});
	assert.deepEqual((await friend.run()).blocked, []);
	assert.deepEqual(friend.read('multi/Data.forge'), V2);
});

test('empty folder: refused without a copy of the game, complete for a friend', async t => {
	const s = await setup(t);
	await assert.rejects(s.run(), {code: 'NO_GAME'});
	assert.ok(!fs.existsSync(s.dir) || fs.readdirSync(s.dir).length === 0);

	const friend = await setup(t, {privileged: true});
	await friend.run();
	assert.deepEqual(friend.read('multi/Data.forge'), V2);
	assert.equal(String(friend.read('voice.pck')), 'voice');
	assert.equal(friend.server.requests.at(-1).name, 'full/game.exe', 'required files come last');
});

test('builds from an untouched copy elsewhere, without changing it', async t => {
	const s = await setup(t);
	const source = tree(tempDir(t), {'game.exe': 'exe', 'voice.pck': 'voice', 'multi/Data.forge': RETAIL, 'sfx.pck': PCK});
	const result = await s.run({source});
	assert.deepEqual(result.blocked, []);
	assert.equal(s.service.asked.length, 0);
	assert.deepEqual(s.read('multi/Data.forge'), V2);
	assert.equal(String(s.read('voice.pck')), 'voice');
	assert.deepEqual(fs.readFileSync(path.join(source, 'multi/Data.forge')), RETAIL);
});

test('repair restores retail files that went missing', async t => {
	const s = await setup(t, {game: {'game.exe': 'exe', 'multi/Data.forge': V2, 'sfx.pck': PCK}, privileged: true});
	await s.run();
	assert.ok(!fs.existsSync(path.join(s.dir, 'voice.pck')));
	await s.run({repair: true});
	assert.equal(String(s.read('voice.pck')), 'voice');
});

test('dropped connection: resumes where it stopped', async t => {
	const s = await setup(t, {game: {'game.exe': 'exe', 'sfx.pck': PCK}, flaky: ['full/multi/Data.forge']});
	const result = await s.run();
	assert.deepEqual(s.read('multi/Data.forge'), V2);
	const tries = s.server.requests.filter(r => r.name === 'full/multi/Data.forge');
	assert.equal(tries.length, 2);
	assert.match(tries[1].range, /^bytes=[1-9]\d*-$/);
	assert.equal(result.downloadedBytes, result.totalBytes, 'the resumed part isn\'t counted twice');
});

test('damaged downloads never reach the game folder, errors hide the address', async t => {
	const game = {'game.exe': 'exe', 'sfx.pck': PCK};
	const bad = await setup(t, {game, extra: {'full/multi/Data.forge': 'garbage'}});
	await assert.rejects(bad.run(), /damaged/);
	assert.ok(!fs.existsSync(path.join(bad.dir, 'multi/Data.forge')));

	const gone = await setup(t, {game, extra: {'full/multi/Data.forge': undefined}});
	await assert.rejects(gone.run(), error => /404/.test(error.message) && !/127\.0\.0\.1|full\//.test(error.message));
	assert.ok(!gone.log.some(line => /127\.0\.0\.1|full\//.test(line)));

	const patch = `patches/${sha(V2).slice(0, 16)}/${sha(RETAIL).slice(0, 16)}.fpatch`;
	const broken = Buffer.from(makePatch(RETAIL, V2));
	broken[broken.length - 40] ^= 0xff;
	const s = await setup(t, {game: {...game, 'multi/Data.forge': RETAIL}, extra: {[patch]: broken}});
	await assert.rejects(s.run(), /Could not patch/);
	assert.deepEqual(s.read('multi/Data.forge'), RETAIL);
	assert.deepEqual(leftovers(s.dir), []);
});

test('manifest from before the access field: everything straight from the file server', async t => {
	const s = await setup(t, {game: {'game.exe': 'exe'}, extra: {[`${APP}/x.forge`]: V2}});
	const old = {version: '1', file_server: s.server.url,
		files: [{name: 'x.forge', file_location: `${APP}/x.forge`, hash: sha(V2), size: V2.length}]};
	await updateGame(s.dir, old, {required: ['game.exe'], getLinks: () => assert.fail('must not ask'), retryDelay: 1});
	assert.deepEqual(s.read(`${APP}/x.forge`), V2);
});

test('turns off another mod\'s loader, only if it is that file', async t => {
	const s = await setup(t, {game: {'game.exe': 'exe', 'multi/Data.forge': V2, 'sfx.pck': PCK, 'Other.asi': 'x', 'Mine.asi': 'y'}});
	s.manifest.remove = [{file_location: 'Other.asi', hash: sha('x')}, {file_location: 'Mine.asi', hash: sha('z')}];
	await s.run();
	assert.ok(fs.existsSync(path.join(s.dir, 'Other.asi.disabled')));
	assert.ok(fs.existsSync(path.join(s.dir, 'Mine.asi')));
});

test('refuses paths outside the game folder', async t => {
	const s = await setup(t, {game: {'game.exe': 'exe'}});
	s.manifest.files[0].file_location = '../evil.ini';
	await assert.rejects(s.run(), /invalid path/);
});

test('settings files keep the player\'s values and gain new ones, other ini files are replaced', async t => {
	const next = {
		'patch.ini': '[Graphics]\nUnlockFPS=true\n; Keeps running in the background.\nPause=false\n\n[New]\nEnabled=true\n',
		'claudia.ini': '[Credentials]\nUsername=\n',
		'ac_relay.ini': '[Relay]\nEnabled=true\n',
		'artifact_assault.ini': '[Maps]\nA=2\n',
	};
	const mine = '[Graphics]\nUnlockFPS=false\nMine=1\n';
	const s = await setup(t, {extra: next, game: {'game.exe': 'exe', 'multi/Data.forge': V2, 'sfx.pck': PCK,
		'patch.ini': mine, 'claudia.ini': '[Credentials]\nUsername=Me\n', 'artifact_assault.ini': '[Maps]\nA=1\n'}});
	s.manifest.files.push(...Object.entries(next).map(([name, text]) => (
		{name, file_location: name, hash: sha(text), size: text.length, access: 'public'})));
	const merged = '[Graphics]\nUnlockFPS=false\nMine=1\n; Keeps running in the background.\nPause=false\n\n[New]\nEnabled=true\n';
	for (let run = 0; run < 2; run++) {
		await s.run();
		assert.equal(String(s.read('patch.ini')), merged);
		assert.equal(String(s.read('claudia.ini')), '[Credentials]\nUsername=Me\n');
		assert.equal(String(s.read('ac_relay.ini')), next['ac_relay.ini'], 'a missing file is installed whole');
		assert.equal(String(s.read('artifact_assault.ini')), next['artifact_assault.ini']);
		assert.deepEqual(leftovers(s.dir), []);
	}
});

test('the native version\'s settings files are kept too', async t => {
	const release = '[Input]\nAC4Controls=false\nNew=1\n';
	const s = await setup(t, {extra: {'mods/acb2-ui.ini': release, 'mods/acb2-aa.ini': release},
		game: {'game.exe': 'exe', 'multi/Data.forge': V2, 'sfx.pck': PCK,
			'mods/acb2-ui.ini': '[Input]\nAC4Controls=true\n', 'mods/acb2-aa.ini': '[Maps]\nA=1\n'}});
	s.manifest.files.push(...['mods/acb2-ui.ini', 'mods/acb2-aa.ini'].map(name => (
		{name, file_location: name, hash: sha(release), size: release.length, access: 'public'})));
	await s.run();
	assert.equal(String(s.read('mods/acb2-ui.ini')), '[Input]\nAC4Controls=true\nNew=1\n');
	assert.equal(String(s.read('mods/acb2-aa.ini')), release, 'game data follows the release');
});
