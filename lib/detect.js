'use strict';

// Finding the game: Steam libraries (all drives, SD cards, Flatpak), Ubisoft
// Connect, Wine prefixes and Steam's depot downloads, and working out what a
// folder the player picked really is.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {EDITIONS, MAC_EXE} = require('./editions');

const STEAM_APP = '48190';
const MAC_DEPOT = '48193';
const GAME_NAMES = ['Assassin\'s Creed Brotherhood', 'Assassins Creed Brotherhood'];

// Other games in the series look alike in a folder dialog.
const OTHER_GAMES = {
	'AssassinsCreed_Dx9.exe': 'Assassin\'s Creed',
	'AssassinsCreedIIGame.exe': 'Assassin\'s Creed II',
	'ACRSP.exe': 'Assassin\'s Creed Revelations',
	'ACRMP.exe': 'Assassin\'s Creed Revelations',
	'AC3SP.exe': 'Assassin\'s Creed III',
	'AC3MP.exe': 'Assassin\'s Creed III',
};

function has(dir, file) {
	return fs.existsSync(path.join(dir, file));
}

function subdirs(dir) {
	try {
		return fs.readdirSync(dir, {withFileTypes: true})
			.filter(entry => entry.isDirectory() || entry.isSymbolicLink())
			.map(entry => path.join(dir, entry.name));
	} catch {
		return []; // missing or unreadable
	}
}

function realpath(p) {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

function missingRequired(dir, edition) {
	return EDITIONS[edition].required.filter(file => !has(dir, file));
}

function isGameDir(dir, edition) {
	return EDITIONS[edition].signs.some(file => has(dir, file));
}

// --- Steam -------------------------------------------------------------------

// Every library folder listed in a Steam install, the install itself included.
function parseLibraryFolders(vdf) {
	const found = [];
	// Current format: "path" "D:\\SteamLibrary". Before 2021: "1" "D:\\SteamLibrary".
	for (const match of vdf.matchAll(/^\s*"(?:path|\d+)"\s+"([^"]+)"/gm)) {
		found.push(match[1].replaceAll('\\\\', '\\'));
	}
	return found;
}

function steamLibraries(root) {
	const libraries = [root];
	for (const file of ['steamapps/libraryfolders.vdf', 'config/libraryfolders.vdf']) {
		try {
			libraries.push(...parseLibraryFolders(fs.readFileSync(path.join(root, file), 'utf8')));
		} catch {
			// This Steam version keeps the list in the other place.
		}
	}
	return libraries;
}

function steamGameDir(library) {
	const apps = path.join(library, 'steamapps');
	const names = [...GAME_NAMES];
	try {
		const acf = fs.readFileSync(path.join(apps, `appmanifest_${STEAM_APP}.acf`), 'utf8');
		const installdir = acf.match(/"installdir"\s+"([^"]+)"/)?.[1];
		if (installdir) {
			names.unshift(installdir);
		}
	} catch {
		// Not installed through this library; the folder can still be there.
	}
	return names.map(name => path.join(apps, 'common', name)).find(dir => fs.existsSync(dir));
}

function linuxSteamRoots(home) {
	return [
		'.local/share/Steam',
		'.steam/steam',
		'.steam/root',
		'.var/app/com.valvesoftware.Steam/.local/share/Steam',
		'.var/app/com.valvesoftware.Steam/data/Steam',
		'snap/steam/common/.local/share/Steam',
	].map(dir => path.join(home, dir));
}

// SD cards and USB drives, whether or not Steam currently knows them. The
// Steam Deck mounts at /run/media/<label> or /run/media/deck/<label>.
function removableLibraries(mounts) {
	const roots = mounts.flatMap(dir => subdirs(dir)).flatMap(dir => [dir, ...subdirs(dir)]);
	return roots.flatMap(dir => [dir, path.join(dir, 'SteamLibrary')])
		.filter(dir => has(dir, 'steamapps'));
}

// Where Steam's console command `download_depot 48190 48193` puts the Mac
// version. It's relative to the client's binaries, which differ per platform.
function depotDirs(steamRoot) {
	const tail = `steamapps/content/app_${STEAM_APP}/depot_${MAC_DEPOT}`;
	return ['ubuntu12_32', 'linux32', 'linux64', ''].map(sub => path.join(steamRoot, sub, tail));
}

// --- Wine prefixes (Ubisoft Connect on Linux) ----------------------------------

function winePrefixes(home, steamRoots) {
	return [
		path.join(home, '.wine'),
		...subdirs(path.join(home, 'Games')),
		...subdirs(path.join(home, 'Games/Heroic/Prefixes')),
		...subdirs(path.join(home, 'Games/Heroic/Prefixes/default')),
		...subdirs(path.join(home, '.local/share/bottles/bottles')),
		...subdirs(path.join(home, '.var/app/com.usebottles.bottles/data/bottles/bottles')),
		...steamRoots.flatMap(root => subdirs(path.join(root, 'steamapps/compatdata'))),
	].flatMap(dir => [dir, path.join(dir, 'pfx')]).filter(dir => has(dir, 'drive_c'));
}

function ubisoftGames(programFiles) {
	return ['Ubisoft/Ubisoft Game Launcher/games', 'Ubisoft']
		.flatMap(dir => GAME_NAMES.map(name => path.join(programFiles, dir, name)));
}

// --- Windows registry ----------------------------------------------------------

function regQuery(args) {
	return new Promise(resolve => {
		execFile('reg', ['query', ...args], {windowsHide: true, timeout: 5000}, (error, stdout) => {
			resolve(error ? '' : stdout);
		});
	});
}

function parseRegPaths(output) {
	const found = [];
	for (const line of output.split(/\r?\n/)) {
		const value = line.match(/\sREG_(?:EXPAND_)?SZ\s+(.*)$/)?.[1].trim().replace(/^"|"$/g, '');
		if (value && /^[a-z]:[\\/]/i.test(value)) {
			found.push(value);
		}
	}
	return found;
}

async function windowsCandidates() {
	const software = ['HKLM\\SOFTWARE\\WOW6432Node', 'HKLM\\SOFTWARE'];
	const [steamPaths, uninstall, ubisoft] = await Promise.all([
		Promise.all([
			regQuery(['HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath']),
			...software.map(root => regQuery([`${root}\\Valve\\Steam`, '/v', 'InstallPath'])),
		]),
		Promise.all(software.map(root => regQuery([
			`${root}\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Steam App ${STEAM_APP}`, '/v', 'InstallLocation',
		]))),
		// Ubisoft Connect lists every game under Launcher\Installs\<id>; the
		// disc version has its own key. Anything that isn't Brotherhood is
		// dropped by the folder check below.
		Promise.all(software.map(root => regQuery([`${root}\\Ubisoft`, '/s']))),
	]);

	const drives = [];
	for (let code = 'C'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code++) {
		const drive = `${String.fromCharCode(code)}:\\`;
		if (fs.existsSync(drive)) {
			drives.push(drive);
		}
	}

	const roots = [
		...steamPaths.flatMap(parseRegPaths),
		...drives.flatMap(drive => ['Program Files (x86)\\Steam', 'Program Files\\Steam', 'Steam', 'SteamLibrary',
			'Games\\Steam', 'Games\\SteamLibrary'].map(dir => path.join(drive, dir))),
	];

	return [
		...uninstall.flatMap(parseRegPaths).map(dir => ({dir, source: 'Steam'})),
		...roots.flatMap(steamLibraries).map(library => ({dir: steamGameDir(library), source: 'Steam'})),
		...ubisoft.flatMap(parseRegPaths).map(dir => ({dir, source: 'Ubisoft Connect'})),
		...drives.flatMap(drive => ['Program Files (x86)', 'Program Files', 'Games', '.']
			.flatMap(dir => [
				...ubisoftGames(path.join(drive, dir)),
				...GAME_NAMES.map(name => path.join(drive, dir, name)),
			])).map(dir => ({dir, source: 'Ubisoft Connect'})),
	];
}

function linuxCandidates(home, mounts) {
	const roots = linuxSteamRoots(home);
	const removable = removableLibraries(mounts);
	const isRemovable = dir => mounts.some(mount => realpath(dir).startsWith(realpath(mount) + path.sep));
	return [
		...[...roots.flatMap(steamLibraries), ...removable].map(library => ({
			dir: steamGameDir(library),
			source: isRemovable(library) ? 'Steam (SD card or external drive)' : 'Steam',
		})),
		...winePrefixes(home, roots).flatMap(prefix =>
			['Program Files (x86)', 'Program Files'].flatMap(dir => ubisoftGames(path.join(prefix, 'drive_c', dir))))
			.map(dir => ({dir, source: 'Ubisoft Connect (Wine)'})),
	];
}

// --- Public functions ------------------------------------------------------------

function defaultNativeDir(home = os.homedir()) {
	return path.join(home, 'Games', EDITIONS.native.newFolder);
}

// Installs on this computer, best first: [{path, source, complete, missing}].
async function detectInstalls(edition, {home = os.homedir(), mounts = ['/run/media', '/media', '/mnt'],
	platform = process.platform} = {}) {
	let candidates;
	if (edition === 'native') {
		candidates = [
			{dir: defaultNativeDir(home), source: 'Installed here before'},
			{dir: path.join(home, '.local/share/acb-native/game'), source: 'Installed here before'},
		];
	} else {
		candidates = platform === 'win32' ? await windowsCandidates() : linuxCandidates(home, mounts);
	}

	const seen = new Set();
	const installs = [];
	for (const {dir, source} of candidates) {
		if (!dir || !isGameDir(dir, edition)) {
			continue;
		}
		const real = realpath(dir);
		const key = platform === 'win32' ? real.toLowerCase() : real;
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		const missing = missingRequired(dir, edition);
		installs.push({path: path.normalize(dir), source, complete: missing.length === 0, missing});
	}
	// Stable: keeps Steam before Ubisoft Connect within each half.
	return installs.sort((a, b) => Number(b.complete) - Number(a.complete));
}

// The untouched Mac version the native build is made from, if Steam (or
// DepotDownloader) already fetched it.
function detectNativeSource({home = os.homedir(), extra = []} = {}) {
	return [...extra, ...linuxSteamRoots(home).flatMap(depotDirs)]
		.find(dir => dir && has(dir, MAC_EXE)) || null;
}

function findBelow(dir, edition, depth, budget) {
	let level = [dir];
	for (let d = 0; d <= depth; d++) {
		const next = [];
		for (const candidate of level) {
			if (budget-- <= 0) {
				return null;
			}
			if (isGameDir(candidate, edition)) {
				return candidate;
			}
			next.push(...subdirs(candidate));
		}
		level = next;
	}
	return null;
}

function findAbove(dir, edition) {
	let at = path.dirname(dir);
	for (let i = 0; i < 6 && at !== path.dirname(at); i++, at = path.dirname(at)) {
		if (isGameDir(at, edition)) {
			return at;
		}
	}
	return null;
}

function isEmpty(dir) {
	try {
		return fs.readdirSync(dir).length === 0;
	} catch (error) {
		return error.code === 'ENOENT';
	}
}

// What a folder is, in terms the settings page can show:
//   ok      -- the game, ready to patch
//   partial -- the game, but files every edition ships are missing
//   empty   -- nothing there (a full download could go in)
//   other   -- something else
function inspectDir(dir, edition) {
	if (isGameDir(dir, edition)) {
		const missing = missingRequired(dir, edition);
		return missing.length === 0
			? {state: 'ok', missing}
			: {state: 'partial', missing};
	}
	return {state: isEmpty(dir) ? 'empty' : 'other', missing: missingRequired(dir, edition)};
}

// Turn whatever folder the player picked into the folder to install into.
// People pick the library, `multi`, or the drive; look around before giving up.
function resolveChoice(picked, edition) {
	const other = edition === 'native' ? 'windows' : 'native';
	const found = isGameDir(picked, edition) ? picked
		: findAbove(picked, edition) || findBelow(picked, edition, 3, 4000);

	if (found) {
		const info = inspectDir(found, edition);
		const moved = path.resolve(found) !== path.resolve(picked);
		return {path: found, ...info, note: moved ? 'Found the game in this folder, so it was selected for you.' : ''};
	}

	const wrongGame = Object.entries(OTHER_GAMES).find(([exe]) => has(picked, exe))?.[1];
	if (wrongGame) {
		return {path: null, state: 'other', missing: [],
			note: `That folder is ${wrongGame}. Choose the Assassin's Creed Brotherhood folder.`};
	}
	if (isGameDir(picked, other)) {
		return {path: null, state: 'other', missing: [],
			note: `That folder holds the ${EDITIONS[other].label.toLowerCase()}. `
				+ `The ${EDITIONS[edition].label.toLowerCase()} needs a folder of its own.`};
	}

	// Never spill thousands of files into someone's Downloads folder.
	const target = isEmpty(picked) ? picked : path.join(picked, EDITIONS[edition].newFolder);
	return {path: target, ...inspectDir(target, edition), note: 'The game isn\'t in this folder yet.'};
}

// The game folder behind a launcher 1.0.3 `installPath`: that folder itself or
// its `acb` subfolder. A complete game wins over an `acb` folder that only
// holds leftover patch files.
function legacyGameDir(installPath) {
	const nested = path.join(installPath, 'acb');
	const complete = dir => missingRequired(dir, 'windows').length === 0;
	if (complete(installPath) && !complete(nested)) {
		return installPath;
	}
	return !fs.existsSync(nested) && isGameDir(installPath, 'windows') ? installPath : nested;
}

module.exports = {detectInstalls, detectNativeSource, resolveChoice, inspectDir, defaultNativeDir,
	missingRequired, isGameDir, legacyGameDir, parseLibraryFolders, parseRegPaths, linuxSteamRoots};
