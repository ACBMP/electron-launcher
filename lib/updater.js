'use strict';

// Installs and updates a game folder from a release manifest.
//
// For every file of the release, in this order of preference:
//   keep   -- the player's copy already is the release's
//   copy   -- an untouched copy exists elsewhere on this computer (`source`)
//   patch  -- a small patch turns the player's copy into the release's
//   full   -- download the whole file
//
// The player's settings files are the exception: an existing one is never
// replaced, it only gains the settings that are new in the release.
//
// Who may download a retail game file in full is the server's decision, never
// ours: files marked `mp` or `base` in the manifest have no address there, and
// are asked for at the API with the player's session. Files marked `public`
// (our own, or not in the retail game) come straight from the file server, as
// does everything in manifests from before the `access` field existed.
//
// `base_files` is the rest of the retail game. It's only used to build a game
// folder from nothing; an existing install keeps its own files whatever
// edition or language they are.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {Transform, Readable} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {applyPatch} = require('./applypatch');
const {mergeIni} = require('./ini');

const ATTEMPTS = 4;
const STALL_MS = 60_000;

// Files that hold the player's own settings. Other .ini files, such as
// artifact_assault.ini (mods/acb2-aa.ini), are game data and follow the release.
const USER_SETTINGS = new Set(['claudia.ini', 'ac_relay.ini', 'patch.ini',
	// The native version's: patch.ini split up by plugin.
	'mods/ac-relay.ini', 'mods/acb2-gameplay.ini', 'mods/acb2-netcode.ini', 'mods/acb2-ui.ini', 'mods/jobwake.ini']);

// Shown to the player as-is; anything else is a bug or a network failure.
class InstallError extends Error {}

async function hashFile(file) {
	const hash = crypto.createHash('sha256');
	try {
		for await (const chunk of fs.createReadStream(file, {highWaterMark: 1 << 20})) {
			hash.update(chunk);
		}
	} catch (error) {
		if (error.code === 'ENOENT') {
			return null;
		}
		throw error;
	}
	return hash.digest('hex');
}

function sizeOf(file) {
	try {
		return fs.statSync(file).size;
	} catch {
		return null;
	}
}

// The manifest comes from our server, but a path in it must still never reach
// outside the game folder.
function inside(root, location) {
	const target = path.resolve(root, location);
	if (!target.startsWith(path.resolve(root) + path.sep)) {
		throw new InstallError(`The release lists an invalid path: ${location}`);
	}
	return target;
}

function publicUrl(manifest, location) {
	const base = manifest.file_server.replace(/\/*$/, '/');
	return base + location.split('/').map(encodeURIComponent).join('/');
}

function isPublic(file) {
	return !file.access || file.access === 'public';
}

// --- Downloading ---------------------------------------------------------------

// Resumes a partial file left by a dropped connection or a closed launcher.
// Error messages leave the address out: a full-file link isn't for sharing, and
// these messages end up in screenshots.
async function fetchTo(url, dest, name, onBytes) {
	const have = sizeOf(dest) || 0;
	const controller = new AbortController();
	let timer;
	const alive = () => {
		clearTimeout(timer);
		timer = setTimeout(() => controller.abort(), STALL_MS);
	};

	alive();
	try {
		const res = await fetch(url, {
			headers: have > 0 ? {Range: `bytes=${have}-`} : {},
			signal: controller.signal,
		});
		if (res.status === 416) {
			return; // nothing left to fetch; the hash check decides
		}
		if (!res.ok) {
			throw Object.assign(new Error(`the server answered ${res.status}`), {status: res.status});
		}

		const resumed = res.status === 206;
		if (resumed) {
			onBytes(have);
		}
		const counter = new Transform({
			transform(chunk, _, done) {
				alive();
				onBytes(chunk.length);
				done(null, chunk);
			},
		});
		await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(dest, {flags: resumed ? 'a' : 'w'}));
	} catch (error) {
		const reason = controller.signal.aborted ? 'the connection stalled'
			: error.status ? error.message : (error.cause?.code || error.code || 'connection lost');
		throw Object.assign(new Error(`${name}: ${reason}`), {status: error.status, code: error.code});
	} finally {
		clearTimeout(timer);
	}
}

async function download({url, dest, name, hash, size, onBytes, log, retryDelay = 2000}) {
	fs.mkdirSync(path.dirname(dest), {recursive: true});
	for (let attempt = 1; ; attempt++) {
		let counted = 0;
		try {
			await fetchTo(url, dest, name, n => {
				counted += n;
				onBytes(n);
			});
			if (hash ? await hashFile(dest) === hash : sizeOf(dest) === size) {
				return;
			}
			fs.rmSync(dest, {force: true});
			throw new Error(`${name}: the downloaded file is damaged`);
		} catch (error) {
			onBytes(-counted);
			const permanent = [401, 403, 404, 410].includes(error.status) || error.code === 'ENOSPC';
			if (permanent || attempt >= ATTEMPTS) {
				throw new InstallError(`Download failed. ${error.message}`);
			}
			log(`${error.message}. Trying again (${attempt}/${ATTEMPTS - 1})...`, 'error');
			await new Promise(resolve => {
				setTimeout(resolve, retryDelay * attempt);
			});
		}
	}
}

// Partial downloads carry the hash of what they'll become, so an interrupted
// one is resumed, but never into a different release's file.
function partialPath(dest, hash) {
	return `${dest}.${hash.slice(0, 12)}.download`;
}

function dropStalePartials(dest, hash) {
	const keep = path.basename(partialPath(dest, hash));
	const stale = new RegExp(`^${path.basename(dest).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.[0-9a-f]{12}\\.download$`);
	let names = [];
	try {
		names = fs.readdirSync(path.dirname(dest));
	} catch {
		// Folder doesn't exist yet.
	}
	for (const name of names) {
		if (name !== keep && stale.test(name)) {
			fs.rmSync(path.join(path.dirname(dest), name), {force: true});
		}
	}
}

// --- Planning --------------------------------------------------------------------

async function planFile(file, dest, source, hashOf) {
	const local = await hashOf(dest);
	if (local === file.hash) {
		return {action: 'keep', bytes: 0};
	}
	if (local !== null && USER_SETTINGS.has(file.file_location)) {
		return {action: 'full', merge: true, missing: false, bytes: file.size};
	}

	const sourcePath = source && path.join(source, file.file_location);
	const pristine = sourcePath ? await hashOf(sourcePath) : null;
	if (pristine === file.hash) {
		return {action: 'copy', from: sourcePath, bytes: 0};
	}

	const patches = file.patches || [];
	for (const [hash, from] of [[local, dest], [pristine, sourcePath]]) {
		const patch = hash && patches.find(entry => entry.from === hash);
		if (patch) {
			return {action: 'patch', from, patch, bytes: patch.size};
		}
	}
	return {action: 'full', missing: local === null, bytes: file.size};
}

// Files needed to build a game folder from nothing. The required files go last:
// until they're there the folder still counts as unfinished, so an interrupted
// install picks up here again.
function planBaseFiles(manifest, required, gameDir, source) {
	const steps = [];
	for (const file of manifest.base_files || []) {
		const dest = inside(gameDir, file.file_location);
		if (sizeOf(dest) !== null) {
			continue;
		}
		const from = source && path.join(source, file.file_location);
		steps.push(from && sizeOf(from) === file.size
			? {file, dest, base: true, action: 'copy', from, bytes: 0}
			: {file, dest, base: true, action: 'full', missing: true, bytes: file.size});
	}
	const late = step => Number(required.includes(step.file.file_location));
	return steps.sort((a, b) => late(a) - late(b));
}

// What must be in the game folder and isn't, and whether it can be had.
async function checkRequired(manifest, required, gameDir, source, getLinks) {
	const lacking = required.filter(file => sizeOf(path.join(gameDir, file)) === null);
	const elsewhere = lacking.filter(file => source && sizeOf(path.join(source, file)) !== null);
	const needed = lacking.filter(file => !elsewhere.includes(file));
	if (needed.length === 0) {
		return {lacking, missing: []};
	}

	const known = new Map([...(manifest.base_files || []), ...manifest.files].map(file => [file.file_location, file]));
	const ask = needed.filter(file => known.has(file));
	if (ask.length < needed.length) {
		return {lacking, missing: needed};
	}
	const {urls} = await getLinks(ask.map(file => ({path: file, missing: true})));
	return {lacking, missing: needed.filter(file => !urls[file])};
}

async function checkDiskSpace(gameDir, steps) {
	let growth = 0;
	let largest = 0;
	for (const {file, dest, action, from, bytes} of steps) {
		if (action === 'copy' && sizeOf(from) !== null) {
			growth += file.size;
		} else {
			growth += file.size - (sizeOf(dest) || 0);
			largest = Math.max(largest, file.size + (action === 'patch' ? bytes : 0));
		}
	}

	let at = gameDir;
	while (!fs.existsSync(at) && path.dirname(at) !== at) {
		at = path.dirname(at);
	}
	let free;
	try {
		const stat = await fs.promises.statfs(at);
		free = stat.bavail * stat.bsize;
	} catch {
		return; // not every filesystem can tell
	}
	const need = Math.max(0, growth) + largest;
	if (free < need) {
		const gb = n => (n / 1e9).toFixed(1);
		throw new InstallError(`Not enough disk space: about ${gb(need)} GB needed, ${gb(free)} GB free.`);
	}
}

// --- Running -----------------------------------------------------------------------

// Both setups load through the same kind of proxy DLL, so another community's
// injector left in the folder would run alongside ours. Renamed, not deleted.
async function disableForeign(manifest, gameDir, log) {
	for (const entry of manifest.remove || []) {
		const target = inside(gameDir, entry.file_location);
		if (await hashFile(target) === entry.hash) {
			fs.renameSync(target, `${target}.disabled`);
			log(`Turned off ${entry.file_location}, which belongs to another mod.`, 'secondary');
		}
	}
}

function replace(from, dest) {
	try {
		fs.renameSync(from, dest);
	} catch (error) {
		if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
			throw new InstallError(`${path.basename(dest)} is in use or write-protected. Close the game and try again.`);
		}
		throw error;
	}
}

/**
 * options:
 *   required   files that prove there's a game to patch (manifest.required wins)
 *   source     folder with an untouched copy of the game to build from, or null
 *   repair     also restore retail files that went missing from a finished install
 *   getLinks   async files:[{path, missing}] -> {urls: {path: url}, denied: {path: reason}}
 *   log        (message, type)
 *   progress   ({percent, status, downloadedBytes, totalBytes, speed})
 */
async function updateGame(gameDir, manifest, options) {
	const {source = null, repair = false, getLinks, retryDelay} = options;
	const log = options.log || (() => {});
	const progress = options.progress || (() => {});
	const required = manifest.required || options.required || [];

	const {lacking, missing} = await checkRequired(manifest, required, gameDir, source, getLinks);
	if (missing.length > 0) {
		throw Object.assign(new InstallError('No copy of Assassin\'s Creed Brotherhood found to install into '
			+ `(${missing.map(file => path.posix.basename(file)).join(', ')} missing).`), {code: 'NO_GAME'});
	}

	await disableForeign(manifest, gameDir, log);

	const hashes = new Map();
	const hashOf = async file => {
		if (!hashes.has(file)) {
			hashes.set(file, await hashFile(file));
		}
		return hashes.get(file);
	};

	const steps = [];
	for (const [index, file] of manifest.files.entries()) {
		progress({percent: 0, status: `Checking ${file.name} (${index + 1}/${manifest.files.length})`,
			downloadedBytes: 0, totalBytes: 0, speed: 0});
		const dest = inside(gameDir, file.file_location);
		steps.push({file, dest, ...await planFile(file, dest, source, hashOf)});
	}
	if (lacking.length > 0 || repair) {
		steps.push(...planBaseFiles(manifest, required, gameDir, source));
	}

	const gated = steps.filter(step => step.action === 'full' && !isPublic(step.file));
	const {urls = {}, denied = {}} = gated.length > 0
		? await getLinks(gated.map(step => ({path: step.file.file_location, missing: step.missing})))
		: {};
	const blocked = [];
	for (const step of steps) {
		if (step.action !== 'full') {
			continue;
		}
		const location = step.file.file_location;
		step.url = isPublic(step.file) ? publicUrl(manifest, location) : urls[location];
		if (!step.url) {
			step.action = 'blocked';
			// A missing language pack isn't worth failing over; the files the
			// game can't do without were checked above.
			if (!step.base) {
				blocked.push({file: location, reason: denied[location] || 'refused by the server'});
			}
		}
	}

	const work = steps.filter(step => !['keep', 'blocked'].includes(step.action));
	await checkDiskSpace(gameDir, work);

	const count = action => work.filter(step => step.action === action).length;
	log(`${steps.length - work.length - blocked.length} files up to date, ${count('patch')} to patch, `
		+ `${count('full')} to download, ${count('copy')} to copy.`, 'primary');

	const totalBytes = work.reduce((sum, step) => sum + step.bytes, 0);
	let downloadedBytes = 0;
	let speed = 0;
	let windowBytes = 0;
	let windowStart = Date.now();
	let lastReport = 0;
	const report = (status, force = false) => {
		const now = Date.now();
		if (now - windowStart >= 1000) {
			speed = Math.max(0, windowBytes / ((now - windowStart) / 1000));
			windowBytes = 0;
			windowStart = now;
		}
		if (force || now - lastReport >= 100) {
			lastReport = now;
			progress({percent: totalBytes ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0,
				status, downloadedBytes, totalBytes, speed});
		}
	};

	for (const step of work) {
		const {file, dest, action} = step;
		const status = {copy: 'Copying', patch: 'Patching', full: 'Downloading'}[action] + ` ${file.name}`;
		const onBytes = n => {
			downloadedBytes += n;
			windowBytes += n;
			report(status);
		};
		report(status, true);
		log(`${status}...`, 'secondary');
		fs.mkdirSync(path.dirname(dest), {recursive: true});
		const fresh = `${dest}.new`;

		if (action === 'copy') {
			// Shares the disk blocks where the filesystem can (Btrfs, XFS).
			await fs.promises.copyFile(step.from, fresh, fs.constants.COPYFILE_FICLONE);
			await fs.promises.chmod(fresh, 0o644);
			replace(fresh, dest);
		} else if (action === 'patch') {
			const partial = partialPath(dest, crypto.createHash('sha256').update(step.patch.path).digest('hex'));
			await download({url: publicUrl(manifest, step.patch.path), dest: partial, name: file.name,
				size: step.patch.size, onBytes, log, retryDelay});
			try {
				await applyPatch(step.from, partial, fresh);
			} catch (error) {
				throw new InstallError(`Could not patch ${file.name}: ${error.message}. Try again.`);
			} finally {
				fs.rmSync(partial, {force: true});
			}
			replace(fresh, dest);
		} else {
			dropStalePartials(dest, file.hash);
			const partial = partialPath(dest, file.hash);
			await download({url: step.url, dest: partial, name: file.name, hash: file.hash, onBytes, log, retryDelay});
			if (step.merge) {
				const {text, added} = mergeIni(fs.readFileSync(dest, 'utf8'), fs.readFileSync(partial, 'utf8'));
				if (added.length > 0) {
					fs.writeFileSync(fresh, text);
					replace(fresh, dest);
				}
				fs.rmSync(partial, {force: true});
				log(added.length > 0 ? `${file.name}: kept your settings, added ${added.join(', ')}.`
					: `${file.name}: kept your settings, nothing new to add.`, 'secondary');
			} else {
				replace(partial, dest);
			}
		}
	}

	return {blocked, downloadedBytes, totalBytes,
		actions: steps.map(({file, action}) => ({file: file.file_location, action}))};
}

module.exports = {updateGame, checkRequired, hashFile, InstallError};
