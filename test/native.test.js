'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const native = require('../lib/native');
const {tempDir, tree} = require('./helpers');

test('knows distributions by ID and ID_LIKE', () => {
	const family = text => native.distroFamily(native.parseOsRelease(text));
	assert.equal(family('ID=arch'), 'arch');
	assert.equal(family('ID=steamos\nID_LIKE=arch'), 'steamos');
	assert.equal(family('ID=pop\nID_LIKE="ubuntu debian"'), 'debian');
	assert.equal(family('ID=opensuse-tumbleweed\nID_LIKE="opensuse suse"'), 'suse');
	assert.equal(family('ID=nixos'), 'other');
	assert.equal(native.installCommand('arch', ['sdl']), 'sudo pacman -S --needed lib32-sdl3');
	assert.equal(native.installCommand('other', ['sdl']), null);
});

test('reads the dynamic linker\'s complaints', () => {
	assert.deepEqual(native.parseLinkerTrace('./acbnative: /lib32/libm.so.6: version `GLIBC_2.38\' not found (required by ./acbnative)\n'
		+ './acbnative: /lib32/libm.so.6: version `GLIBC_2.43\' not found (required by ./acbnative)\n'
		+ '\tlibSDL3.so.0 => not found\n\tlibm.so.6 => /lib32/libm.so.6 (0xf7)\n'), {missing: ['libSDL3.so.0'], glibc: '2.43'});
});

test('the game doesn\'t inherit the AppImage\'s environment', () => {
	assert.deepEqual(native.cleanEnv({APPDIR: '/tmp/.mount_x', APPIMAGE: '/a', PATH: '/tmp/.mount_x/usr/bin:/usr/bin', DISPLAY: ':0',
		LD_LIBRARY_PATH: '/tmp/.mount_x/usr/lib', XDG_DATA_DIRS: '/tmp/.mount_x/usr/share:/usr/share'}),
	{PATH: '/usr/bin', DISPLAY: ':0', XDG_DATA_DIRS: '/usr/share'});
});

test('uses the release\'s SDL3, else Steam\'s, and nothing else from there', t => {
	const home = tree(tempDir(t), {'.local/share/Steam/ubuntu12_32/libSDL3.so.0': 'steam', '.local/share/Steam/ubuntu12_32/libc.so.6': 'old',
		'game/lib32/libSDL3.so.0': 'release'});
	const libDir = path.join(home, 'links');
	const linked = () => fs.readFileSync(path.join(libDir, 'libSDL3.so.0'), 'utf8');
	assert.equal(native.borrowSdl(path.join(home, 'game'), libDir, home), true);
	assert.equal(linked(), 'release');
	assert.equal(native.borrowSdl(path.join(home, 'other'), libDir, home), true);
	assert.equal(linked(), 'steam');
	assert.deepEqual(fs.readdirSync(libDir), ['libSDL3.so.0']);
	assert.equal(native.borrowSdl(path.join(home, 'other'), libDir, path.join(home, 'nobody')), false);
});

test('reports a reserved low address', {skip: process.platform !== 'linux'}, async t => {
	const dir = tree(tempDir(t), {min: '131072\n', ok: '65536\n'});
	const check = file => native.checkHost(path.join(dir, 'nogame'), {minAddrFile: path.join(dir, file)});
	assert.deepEqual((await check('min')).problems.map(p => p.id), ['mmap']);
	assert.deepEqual((await check('ok')).problems, []);
});
