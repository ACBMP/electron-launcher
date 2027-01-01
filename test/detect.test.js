'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const detect = require('../lib/detect');
const {tempDir, tree} = require('./helpers');

const NAME = 'Assassin\'s Creed Brotherhood';
const RETAIL = {'AssassinsCreedBrotherhood.exe': '', 'binkw32.dll': '', 'DataPC.forge': '', 'multi/DataPC.forge': ''};
const at = (dir, files) => Object.fromEntries(Object.entries(files).map(([name, data]) => [`${dir}/${name}`, data]));
const MAC = `${NAME}.app/Contents/MacOS/acbmp_sf`;

test('reads both libraryfolders.vdf formats', () => {
	assert.deepEqual(detect.parseLibraryFolders('"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"\n'
		+ '\t\t"apps"\n\t\t{\n\t\t\t"48190"\t\t"9100000000"\n\t\t}\n\t}\n}').filter(p => /\D/.test(p)), ['C:\\Program Files (x86)\\Steam']);
	assert.deepEqual(detect.parseLibraryFolders('"LibraryFolders"\n{\n\t"1"\t\t"D:\\\\Games\\\\Steam"\n}'), ['D:\\Games\\Steam']);
});

test('reads paths from reg query output', () => {
	assert.deepEqual(detect.parseRegPaths('\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Ubisoft\\Launcher\\Installs\\54\r\n'
		+ '    InstallDir    REG_SZ    D:/Ubisoft/games/Assassin\'s Creed Brotherhood/\r\n    Language    REG_SZ    en-US\r\n'),
	['D:/Ubisoft/games/Assassin\'s Creed Brotherhood/']);
});

test('Linux: Steam libraries, SD card, Flatpak and Wine, complete ones first', async t => {
	const home = tempDir(t);
	const mounts = [tempDir(t)];
	const second = tempDir(t);
	const card = path.join(mounts[0], 'deck/CARD');
	tree(home, {
		'.local/share/Steam/steamapps/libraryfolders.vdf': `"libraryfolders"\n{\n"0"\n{\n"path"\t"${home}/.local/share/Steam"\n}\n"1"\n{\n"path"\t"${second}"\n}\n}`,
		...at(`.local/share/Steam/steamapps/common/${NAME}`, {'ACBMP.exe': ''}),
		...at(`.wine/drive_c/Program Files (x86)/Ubisoft/Ubisoft Game Launcher/games/${NAME}`, RETAIL),
	});
	tree(second, {'steamapps/appmanifest_48190.acf': '"AppState"\n{\n"installdir"\t"ACB custom"\n}', ...at('steamapps/common/ACB custom', RETAIL)});
	tree(card, at(`steamapps/common/${NAME}`, RETAIL));

	const found = await detect.detectInstalls('windows', {home, mounts, platform: 'linux'});
	assert.deepEqual(found.map(f => [f.path, f.source, f.complete]), [
		[path.join(second, 'steamapps/common/ACB custom'), 'Steam', true],
		[path.join(card, 'steamapps/common', NAME), 'Steam (SD card or external drive)', true],
		[path.join(home, '.wine/drive_c/Program Files (x86)/Ubisoft/Ubisoft Game Launcher/games', NAME), 'Ubisoft Connect (Wine)', true],
		[path.join(home, '.local/share/Steam/steamapps/common', NAME), 'Steam', false],
	]);
});

test('finds the Mac depot Steam\'s console downloaded', t => {
	const home = tempDir(t);
	assert.equal(detect.detectNativeSource({home}), null);
	const depot = '.local/share/Steam/ubuntu12_32/steamapps/content/app_48190/depot_48193';
	tree(home, {[`${depot}/${MAC}`]: ''});
	assert.equal(detect.detectNativeSource({home}), path.join(home, depot));
});

test('a folder near the game leads to the game', t => {
	const root = tempDir(t);
	const game = path.join(root, 'steamapps/common', NAME);
	tree(game, RETAIL);
	for (const picked of [game, path.join(game, 'multi'), path.join(root, 'steamapps/common'), root]) {
		const choice = detect.resolveChoice(picked, 'windows');
		assert.equal(choice.path, game, picked);
		assert.equal(choice.state, 'ok');
		assert.equal(Boolean(choice.note), picked !== game);
	}
});

test('explains wrong folders and never installs loose into a used one', t => {
	const root = tree(tempDir(t), {'acr/ACRMP.exe': '', 'downloads/photo.jpg': '', [`mac/${MAC}`]: '', 'pc/ACBMP.exe': ''});
	assert.match(detect.resolveChoice(path.join(root, 'acr'), 'windows').note, /Revelations/);
	assert.equal(detect.resolveChoice(path.join(root, 'acr'), 'windows').path, null);
	assert.equal(detect.resolveChoice(path.join(root, 'mac'), 'windows').path, null);
	assert.equal(detect.resolveChoice(path.join(root, 'pc'), 'native').path, null);
	assert.equal(detect.resolveChoice(path.join(root, 'downloads'), 'native').path, path.join(root, 'downloads/acb-native'));
	assert.equal(detect.resolveChoice(path.join(root, 'new'), 'native').path, path.join(root, 'new'));
	const partial = detect.resolveChoice(path.join(root, 'pc'), 'windows');
	assert.equal(partial.state, 'partial');
	assert.ok(partial.missing.includes('binkw32.dll'));
});

test('legacy installPath: leftover patch files in acb don\'t hide the game', t => {
	const leftover = {'ACBMP.exe': '', 'patch.asi': '', 'multi/DataPC.forge': ''};
	const beside = tree(tempDir(t), {...RETAIL, ...at('acb', leftover)});
	assert.equal(detect.legacyGameDir(beside), beside);

	const plain = tree(tempDir(t), RETAIL);
	assert.equal(detect.legacyGameDir(plain), plain);

	// The layouts that already meant the subfolder still do.
	const parent = tree(tempDir(t), at('acb', RETAIL));
	assert.equal(detect.legacyGameDir(parent), path.join(parent, 'acb'));
	const both = tree(tempDir(t), {...RETAIL, ...at('acb', RETAIL)});
	assert.equal(detect.legacyGameDir(both), path.join(both, 'acb'));
	const empty = tempDir(t);
	assert.equal(detect.legacyGameDir(empty), path.join(empty, 'acb'));
});
