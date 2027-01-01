'use strict';

// Running the native Linux version: what the host system needs, and starting it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFile, spawn} = require('node:child_process');
const {linuxSteamRoots} = require('./detect');

// The game has to load right above address 0x10000. That's where the reserved
// range ends on practically every distribution; only a raised limit gets in the way.
const MIN_ADDR = 65536;
const MIN_ADDR_FILE = '/proc/sys/vm/mmap_min_addr';
const SYSCTL_CONF = '/etc/sysctl.d/90-acb-native.conf';

function run(file, args, options = {}) {
	return new Promise(resolve => {
		execFile(file, args, {timeout: 10_000, ...options}, (error, stdout, stderr) => {
			resolve({error, stdout: stdout || '', stderr: stderr || ''});
		});
	});
}

function parseOsRelease(text) {
	const values = {};
	for (const line of text.split('\n')) {
		const match = line.match(/^([A-Z_]+)=(.*)$/);
		if (match) {
			values[match[1]] = match[2].replace(/^["']|["']$/g, '');
		}
	}
	return values;
}

function distroFamily(osRelease) {
	const ids = `${osRelease.ID || ''} ${osRelease.ID_LIKE || ''}`.split(/\s+/);
	if (ids[0] === 'steamos') {
		return 'steamos';
	}
	return ['arch', 'debian', 'ubuntu', 'fedora', 'suse', 'opensuse'].find(id => ids.includes(id)) || 'other';
}

// The packages that bring each 32-bit piece, and how to install them.
const PACKAGES = {
	arch: {install: 'sudo pacman -S --needed', libc: 'lib32-glibc lib32-gcc-libs', sdl: 'lib32-sdl3', gl: 'lib32-mesa'},
	debian: {install: 'sudo dpkg --add-architecture i386 && sudo apt update && sudo apt install',
		libc: 'libc6:i386 libgcc-s1:i386', sdl: 'libsdl3-0:i386', gl: 'libgl1:i386 libgl1-mesa-dri:i386'},
	fedora: {install: 'sudo dnf install', libc: 'glibc.i686 libgcc.i686', sdl: 'SDL3.i686',
		gl: 'mesa-libGL.i686 mesa-dri-drivers.i686'},
	suse: {install: 'sudo zypper install', libc: 'glibc-32bit libgcc_s1-32bit', sdl: 'libSDL3-0-32bit',
		gl: 'Mesa-libGL1-32bit Mesa-dri-32bit'},
};
PACKAGES.ubuntu = PACKAGES.debian;
PACKAGES.opensuse = PACKAGES.suse;

function installCommand(family, pieces) {
	const packages = PACKAGES[family];
	return packages ? `${packages.install} ${pieces.map(piece => packages[piece]).join(' ')}` : null;
}

function librariesProblem(family, pieces) {
	const names = {libc: 'the 32-bit system libraries', sdl: '32-bit SDL3', gl: '32-bit OpenGL drivers'};
	const list = pieces.map(piece => names[piece]).join(' and ');
	if (family === 'steamos') {
		return {id: 'libraries', title: 'Something is missing on this system',
			detail: `The game needs ${list}. Steam brings these along: start Steam in desktop mode once, then try again.`};
	}
	return {id: 'libraries', title: 'Some packages are missing',
		detail: `The game is a 32-bit program and needs ${list}.`
			+ (installCommand(family, pieces) ? ' Run this in a terminal, then check again:'
				: ' Install them with your package manager, then check again.')
			+ (family === 'arch' ? ' (The multilib repository must be enabled. NVIDIA cards need lib32-nvidia-utils instead of lib32-mesa.)' : ''),
		command: installCommand(family, pieces)};
}

// What the dynamic linker says about a program, without running it.
function parseLinkerTrace(output) {
	const missing = [...output.matchAll(/^\s*(\S+) => not found/gm)].map(match => match[1]);
	const glibc = [...output.matchAll(/version `GLIBC_([\d.]+)' not found/g)].map(match => match[1])
		.sort((a, b) => Number(b.split('.')[1]) - Number(a.split('.')[1]));
	return {missing: [...new Set(missing)], glibc: glibc[0] || null};
}

// An AppImage's launcher script points library and data paths at the image,
// which is no use to a 32-bit program and gone once the launcher quits.
function cleanEnv(env = process.env) {
	const clean = {...env};
	const appDir = env.APPDIR;
	if (appDir) {
		for (const [name, value] of Object.entries(clean)) {
			if (name.endsWith('PATH') || name.endsWith('DIRS')) {
				const kept = value.split(':').filter(part => part && !part.startsWith(appDir));
				if (kept.length > 0) {
					clean[name] = kept.join(':');
				} else {
					delete clean[name];
				}
			} else if (value.startsWith(appDir)) {
				delete clean[name];
			}
		}
	}
	for (const name of ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD', 'CHROME_DESKTOP', 'ELECTRON_RUN_AS_NODE']) {
		delete clean[name];
	}
	return clean;
}

// Few distributions package 32-bit SDL3 yet. Releases bring one in lib32/, and
// every Steam client has one. Link just that library into a folder of our own:
// Steam's folder also holds old copies of system libraries that must not shadow
// the real ones.
function borrowSdl(gameDir, libDir, home = os.homedir()) {
	const lib = [path.join(gameDir, 'lib32'), ...linuxSteamRoots(home).map(root => path.join(root, 'ubuntu12_32'))]
		.map(dir => path.join(dir, 'libSDL3.so.0')).find(file => fs.existsSync(file));
	if (!lib) {
		return false;
	}
	fs.mkdirSync(libDir, {recursive: true});
	const link = path.join(libDir, 'libSDL3.so.0');
	fs.rmSync(link, {force: true});
	fs.symlinkSync(lib, link);
	return true;
}

function withLibDir(env, libDir) {
	return {...env, LD_LIBRARY_PATH: [libDir, env.LD_LIBRARY_PATH].filter(Boolean).join(':')};
}

function readText(file) {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch {
		return '';
	}
}

/**
 * Checks this system can run the game in `gameDir`.
 * Returns {env, problems: [{id, title, detail, command?, fixable?}]}; `env` is
 * the environment to start it with.
 */
async function checkHost(gameDir, {libDir, home = os.homedir(), minAddrFile = MIN_ADDR_FILE,
	osRelease = parseOsRelease(readText('/etc/os-release'))} = {}) {
	const problems = [];
	const family = distroFamily(osRelease);
	let env = cleanEnv();

	if (!['x64', 'ia32'].includes(process.arch)) {
		return {env, problems: [{id: 'arch', title: 'This computer can\'t run the native version',
			detail: 'It needs an Intel or AMD processor.'}]};
	}

	const minAddr = Number.parseInt(readText(minAddrFile), 10);
	if (minAddr > MIN_ADDR) {
		problems.push({id: 'mmap', fixable: true, title: 'One system setting has to change',
			detail: 'The game has to load at a low memory address that your system reserves. '
				+ `Allowing it (vm.mmap_min_addr=${MIN_ADDR}) slightly weakens a protection against kernel bugs, `
				+ `for all programs. It needs your password once and is saved in ${SYSCTL_CONF}; delete that file to undo it.`
				+ (family === 'steamos' ? ' On a Steam Deck, first set a password with "passwd" in Konsole if you never did.' : ''),
			command: `echo vm.mmap_min_addr=${MIN_ADDR} | sudo tee ${SYSCTL_CONF} && sudo sysctl -p ${SYSCTL_CONF}`});
	}

	const exe = path.join(gameDir, 'acbnative');
	if (!fs.existsSync(exe)) {
		return {env, problems};
	}
	fs.chmodSync(exe, 0o755);

	const trace = async () => {
		const {error, stdout, stderr} = await run(exe, [], {env: {...env, LD_TRACE_LOADED_OBJECTS: '1'}});
		// The file exists, so ENOENT is about its interpreter: no 32-bit libc.
		return error?.code === 'ENOENT' ? null : parseLinkerTrace(stdout + stderr);
	};

	const pieces = [];
	let linked = await trace();
	if (linked?.missing.includes('libSDL3.so.0') && libDir && borrowSdl(gameDir, libDir, home)) {
		env = withLibDir(env, libDir);
		linked = await trace();
	}
	if (!linked) {
		pieces.push('libc', 'sdl');
	} else {
		if (linked.missing.some(lib => !lib.startsWith('libSDL3'))) {
			pieces.push('libc');
		}
		if (linked.missing.some(lib => lib.startsWith('libSDL3'))) {
			pieces.push('sdl');
		}
	}

	const cache = await run(fs.existsSync('/sbin/ldconfig') ? '/sbin/ldconfig' : 'ldconfig', ['-p']);
	if (!cache.error && !/libGL\.so\.1 \(libc6[^)]*\)/.test(cache.stdout.replaceAll(/^.*x86-64.*$/gm, ''))) {
		pieces.push('gl');
	}
	if (pieces.length > 0) {
		problems.push(librariesProblem(family, pieces));
	}
	if (linked?.glibc) {
		problems.push({id: 'glibc', title: 'This Linux version is too old for the native build',
			detail: `It needs glibc ${linked.glibc} or newer. Update your system, or use the Windows version through Proton.`});
	}
	return {env, problems};
}

// Asks for the password with the desktop's own dialog.
async function fixMinAddr() {
	const script = `mkdir -p /etc/sysctl.d && echo vm.mmap_min_addr=${MIN_ADDR} > ${SYSCTL_CONF} && sysctl -p ${SYSCTL_CONF}`;
	const {error, stderr} = await run('pkexec', ['sh', '-c', script], {timeout: 180_000, env: cleanEnv()});
	if (!error) {
		return {success: true};
	}
	if (error.code === 126) {
		return {success: false, error: 'Cancelled'};
	}
	return {success: false, error: error.code === 'ENOENT' || error.code === 127
		? 'No password dialog available. Run the command in a terminal instead.'
		: stderr.trim() || error.message};
}

function tail(file, lines) {
	return readText(file).trimEnd().split('\n').slice(-lines).join('\n');
}

function startNative(gameDir, {env, logFile}) {
	const exe = path.join(gameDir, 'acbnative');
	fs.mkdirSync(path.dirname(logFile), {recursive: true});
	const log = fs.openSync(logFile, 'w');
	try {
		return spawn(exe, [], {cwd: gameDir, env, detached: true, stdio: ['ignore', log, log]});
	} finally {
		fs.closeSync(log); // the game has its own copy
	}
}

module.exports = {checkHost, fixMinAddr, startNative, cleanEnv, parseOsRelease, parseLinkerTrace,
	distroFamily, installCommand, borrowSdl, tail};
