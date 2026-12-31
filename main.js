let mainWindow;
const {app, dialog, BrowserWindow, ipcMain, shell} = require('electron');
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {EDITIONS} = require('./lib/editions');
const detect = require('./lib/detect');
const native = require('./lib/native');
const {updateGame, checkRequired, InstallError} = require('./lib/updater');

const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');

// Overridable from source checkouts only, to run against a local API.
const API_BASE = (!app.isPackaged && process.env.ACB_API_BASE) || 'https://api.assassins.network';

function readConfig() {
	return fs.existsSync(CONFIG_PATH)
		? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
		: {};
}

function writeConfig(config) {
	fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

// Read config
ipcMain.handle('get-config', async () => readConfig());

// Save config
ipcMain.handle('set-config', async (event, newConfig) => {
	// Pages send back the whole config they read when they opened. Folders and
	// versions change behind their back (an install running in the background),
	// so those only change through their own calls below.
	const {installs, edition, nativeSource, ...rest} = newConfig;
	const merged = {...readConfig(), ...rest};
	writeConfig(merged);
	return merged;
});

function createWindow() {
	mainWindow = new BrowserWindow({
		width: 1600,
		height: 900,
		// assets/ is bundled into the app; build/ (buildResources) is not, so the
		// runtime window icon must come from assets/.
		icon: path.join(__dirname, 'assets', 'icon.png'),
		webPreferences: {
			preload: __dirname + '/preload.js',
			// Security: these belong inside webPreferences — set outside it they
			// were silently ignored. Keep the renderer isolated from Node.
			contextIsolation: true,
			nodeIntegration: false,
		},
	});

	// Absolute, like every other loadFile here: a relative path resolves
	// against the working directory, which isn't the app directory when the
	// launcher is started from anywhere but its own folder.
	mainWindow.loadFile(path.join(__dirname, 'login.html'));
}

// Auto-update via electron-updater + GitHub Releases. Only runs in a packaged
// build — dev (`npm start`) has no update feed and shouldn't check. The feed is
// configured by electron-builder from package.json `build.publish`.
//
// The API's /launcher/latest is the *policy* layer on top of this (see
// 'check-launcher-update'): electron-updater moves the bits, while the API says
// what's current and what's too old to keep playing.
let autoUpdater = null;

function loadAutoUpdater() {
	if (autoUpdater || !app.isPackaged) {
		return autoUpdater;
	}

	try {
		({autoUpdater} = require('electron-updater'));
	} catch {
		return null; // dependency not present; skip silently
	}

	return autoUpdater;
}

// Relay updater progress to whichever page is open so the UI can show it,
// instead of the download happening invisibly.
function sendToRenderer(channel, payload) {
	if (mainWindow && !mainWindow.isDestroyed()) {
		mainWindow.webContents.send(channel, payload);
	}
}

function initAutoUpdater() {
	const updater = loadAutoUpdater();
	if (!updater) {
		return;
	}

	updater.autoDownload = true;
	updater.on('error', err => {
		console.error('Auto-update error:', err ? (err.stack || err).toString() : 'unknown');
		sendToRenderer('update-status', {state: 'error', error: String(err?.message || err)});
	});
	updater.on('update-available', info => {
		sendToRenderer('update-status', {state: 'available', version: info?.version});
	});
	updater.on('update-not-available', () => {
		sendToRenderer('update-status', {state: 'current'});
	});
	updater.on('download-progress', p => {
		sendToRenderer('update-status', {state: 'downloading', percent: Math.round(p?.percent || 0)});
	});
	updater.on('update-downloaded', info => {
		sendToRenderer('update-status', {state: 'ready', version: info?.version});
	});

	updater.checkForUpdates().catch(err => {
		console.error('Auto-update check failed:', err);
	});
}

ipcMain.handle('get-app-version', () => app.getVersion());

// Ask the API what the current/minimum launcher versions are. `updateRequired`
// means this build is older than the minimum the server still supports and must
// not be allowed to play.
ipcMain.handle('check-launcher-update', async () => {
	const version = app.getVersion();

	try {
		const res = await fetch(
			`${API_BASE}/launcher/latest?version=${encodeURIComponent(version)}`,
		);

		if (!res.ok) {
			return {currentVersion: version, unavailable: true};
		}

		const data = await res.json();
		return {...data, currentVersion: version};
	} catch {
		// Never block play because the version check itself failed.
		return {currentVersion: version, unavailable: true};
	}
});

ipcMain.handle('check-for-updates', async () => {
	const updater = loadAutoUpdater();

	if (!updater) {
		return {success: false, error: 'Updates are only available in an installed build'};
	}

	try {
		await updater.checkForUpdates();
		return {success: true};
	} catch (error) {
		return {success: false, error: error.message};
	}
});

ipcMain.handle('install-update', () => {
	const updater = loadAutoUpdater();

	if (!updater) {
		return {success: false};
	}

	// Restarts into the installer; nothing after this runs.
	setImmediate(() => updater.quitAndInstall());
	return {success: true};
});

app.whenReady().then(() => {
	createWindow();
	initAutoUpdater();
});

ipcMain.handle('ping', async () => 'pong');

// Username + password login. Kept as an alternative to Discord OAuth; note that
// no players currently have passwords set (see docs/AUTH_API.md).
ipcMain.handle('login', async (_, username, password) => {
	try {
		const res = await fetch(`${API_BASE}/auth/login`, {
			method: 'POST',
			headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({username, password}),
		});

		const data = await res.json().catch(() => ({}));

		if (!res.ok || !data.token) {
			return {success: false, error: data.error || 'Invalid credentials'};
		}

		const config = readConfig();
		config.username = data.username ?? username;
		config.token = data.token;
		writeConfig(config);

		return {success: true, username: config.username};
	} catch {
		return {success: false, error: 'Could not reach the auth server'};
	}
});

// Discord OAuth2 (Authorization Code) flow.
//
// The Discord client secret must never live in the launcher, so the actual
// token exchange happens server-side. The launcher only:
//   1. asks the API for an authorize URL (+ the redirect URI to watch for),
//   2. sends the user to Discord's consent screen,
//   3. captures the returned `code` from the redirect, and
//   4. hands the code to the API, which exchanges it.
//
// Step 2 uses the *system browser*, not an Electron window. An Electron window
// has its own cookie jar, so it never sees that the user is already signed in
// to Discord and makes them retype their password and 2FA on every login. The
// redirect is caught on a loopback listener, which is the pattern RFC 8252
// recommends for native apps (and avoids registering a custom URL scheme).
//
// Discord matches redirect URIs exactly, so LOOPBACK_PORT has to be registered
// on the Discord application as well. If the port can't be bound, or the API
// doesn't accept a loopback redirect, we fall back to the old in-app window
// rather than leaving the user unable to log in at all.
//
// Shared by sign-in and sign-up: both need to prove control of a Discord
// account, and only the API call afterwards differs.
const LOOPBACK_PORT = 8975;
const LOOPBACK_REDIRECT = `http://127.0.0.1:${LOOPBACK_PORT}/callback`;

// Long enough to find the browser window, log in and clear 2FA; short enough
// that an abandoned attempt doesn't pin the port forever.
const OAUTH_TIMEOUT = 5 * 60 * 1000;

const LOOPBACK_PAGE =
	'<!doctype html><title>Assassins\' Network</title>' +
	"<body style='font-family:sans-serif;background:#131313;color:#e5e2e1;" +
	"display:flex;align-items:center;justify-content:center;height:100vh;margin:0'>" +
	'<p>Sign-in complete. You can close this tab and return to the launcher.</p>' +
	'</body>';

// Lets the renderer abandon a login the user walked away from, since a browser
// tab closing is invisible to us.
let cancelOAuth = null;

// Serves exactly one redirect on the loopback interface. Resolves with null if
// the port is unavailable, so the caller can fall back.
function listenForRedirect() {
	return new Promise(resolve => {
		let deliver = null;
		const received = new Promise(inner => {
			deliver = inner;
		});

		const server = http.createServer((req, res) => {
			const target = new URL(req.url, LOOPBACK_REDIRECT);

			// Only the redirect itself counts. Without this a stray request —
			// the browser asking for /favicon.ico after rendering our page, say
			// — would resolve the login with no code at all.
			if (target.pathname !== '/callback') {
				res.writeHead(404);
				res.end();
				return;
			}

			res.writeHead(200, {'Content-Type': 'text/html'});
			res.end(LOOPBACK_PAGE);

			deliver({
				code: target.searchParams.get('code'),
				state: target.searchParams.get('state'),
				error: target.searchParams.get('error'),
			});
		});

		server.once('error', () => resolve(null));

		server.listen(LOOPBACK_PORT, '127.0.0.1', () => {
			resolve({
				received,
				close: () => server.close(),
			});
		});
	});
}

// The original flow: Discord's consent screen inside a modal window. Kept as a
// fallback for when the loopback listener can't be set up.
function consentWindow(url, redirectUri) {
	return new Promise(resolve => {
		const authWindow = new BrowserWindow({
			width: 500,
			height: 800,
			parent: mainWindow,
			modal: true,
			autoHideMenuBar: true,
			title: 'Sign in with Discord',
			webPreferences: {
				nodeIntegration: false,
				contextIsolation: true,
			},
		});
		authWindow.setMenu(null);

		let settled = false;
		const finish = value => {
			if (settled) {
				return;
			}

			settled = true;
			resolve(value);
			if (!authWindow.isDestroyed()) {
				authWindow.close();
			}
		};

		const onNavigate = (event, targetUrl) => {
			if (!targetUrl.startsWith(redirectUri)) {
				return;
			}

			// Don't actually load the redirect target; we only want its query.
			event.preventDefault();

			const params = new URL(targetUrl).searchParams;
			const error = params.get('error');
			if (error) {
				finish({error});
				return;
			}

			finish({code: params.get('code'), state: params.get('state')});
		};

		authWindow.webContents.on('will-redirect', onNavigate);
		authWindow.webContents.on('will-navigate', onNavigate);
		authWindow.on('closed', () => finish({error: 'cancelled'}));

		authWindow.loadURL(url);
	});
}

async function requestAuthorizeUrl(redirectUri) {
	const query = redirectUri ? `?redirect_uri=${encodeURIComponent(redirectUri)}` : '';

	const res = await fetch(`${API_BASE}/auth/discord/authorize${query}`);
	return res.json();
}

async function runDiscordOAuth() {
	const listener = await listenForRedirect();

	let authorize;
	try {
		authorize = await requestAuthorizeUrl(listener ? LOOPBACK_REDIRECT : null);
	} catch {
		listener?.close();
		return {error: 'Could not reach the auth server'};
	}

	const {url, redirectUri} = authorize;
	if (!url || !redirectUri) {
		listener?.close();
		return {error: authorize.error || 'Malformed authorize response'};
	}

	// The API refused the loopback URI (older deployment, or it isn't in its
	// allowlist) and handed back the hosted one instead. Nothing would ever
	// arrive on our listener, so use the in-app window for this attempt.
	if (!listener || redirectUri !== LOOPBACK_REDIRECT) {
		listener?.close();
		return consentWindow(url, redirectUri);
	}

	const timeout = new Promise(resolve => {
		const timer = setTimeout(
			() => resolve({error: 'Timed out waiting for Discord'}),
			OAUTH_TIMEOUT,
		);

		// Don't hold the process open just to wait for a login nobody is doing.
		timer.unref?.();
	});

	const cancelled = new Promise(resolve => {
		cancelOAuth = () => resolve({error: 'cancelled'});
	});

	try {
		// Inside the try: if the browser can't be opened at all, the finally
		// still releases the port instead of holding it until the app quits.
		await shell.openExternal(url);

		const result = await Promise.race([listener.received, timeout, cancelled]);

		// Bring the launcher back in front of the browser the user was just in.
		if (mainWindow && !mainWindow.isDestroyed()) {
			mainWindow.show();
			mainWindow.focus();
		}

		return result;
	} catch {
		// Every caller expects {error}; a rejection here would surface to the
		// renderer as a broken IPC call with nothing to show the user.
		return {error: 'Could not open your browser'};
	} finally {
		cancelOAuth = null;
		listener.close();
	}
}

ipcMain.handle('cancel-discord-login', () => {
	cancelOAuth?.();
	return {success: true};
});

function isOk(status) {
	return status >= 200 && status < 300;
}

// Hand the OAuth code to our API (which holds the client secret) and let it
// resolve the Discord identity to a player. Returns the parsed body plus the
// HTTP status so callers can tell "no account yet" from a real failure.
async function exchangeDiscordCode({code, state}) {
	const res = await fetch(`${API_BASE}/auth/discord/callback`, {
		method: 'POST',
		headers: {'Content-Type': 'application/json'},
		body: JSON.stringify({code, state}),
	});

	return {status: res.status, data: await res.json().catch(() => ({}))};
}

// A signed ticket from the API proving we just verified a Discord identity that
// has no player yet. Held in the main process — never handed to the renderer —
// and spent by 'register-submit'.
let pendingRegistration = null;

function persistSession(data) {
	const config = readConfig();
	config.username = data.username;
	config.token = data.token;
	config.discordId = data.discordId;
	writeConfig(config);
}

ipcMain.handle('discord-login', async () => {
	const result = await runDiscordOAuth();

	if (result.error) {
		return {success: false, error: result.error};
	}

	if (!result.code) {
		return {success: false, error: 'No authorization code returned'};
	}

	try {
		const {status, data} = await exchangeDiscordCode(result);

		// The Discord account is valid but has no player. Stash the ticket and
		// tell the renderer to send the user into sign-up rather than showing
		// an error they can't act on.
		if (status === 404 && data.needsRegistration) {
			pendingRegistration = {
				ticket: data.registration?.ticket,
				suggestedName: data.registration?.suggestedName,
			};

			return {
				success: false,
				needsRegistration: true,
				suggestedName: pendingRegistration.suggestedName,
			};
		}

		if (!isOk(status) || !data.token) {
			return {success: false, error: data.error || 'Authentication failed'};
		}

		persistSession(data);

		return {success: true, username: data.username};
	} catch {
		return {success: false, error: 'Could not complete Discord sign-in'};
	}
});

// Step 1 of sign-up: verify a Discord identity and confirm it has no account.
ipcMain.handle('register-start', async () => {
	const result = await runDiscordOAuth();

	if (result.error) {
		return {success: false, error: result.error};
	}

	if (!result.code) {
		return {success: false, error: 'No authorization code returned'};
	}

	try {
		const {status, data} = await exchangeDiscordCode(result);

		if (status === 404 && data.needsRegistration) {
			pendingRegistration = {
				ticket: data.registration?.ticket,
				suggestedName: data.registration?.suggestedName,
			};

			return {success: true, suggestedName: pendingRegistration.suggestedName};
		}

		// Already has an account — sign them in instead of making them register.
		if (isOk(status) && data.token) {
			persistSession(data);
			return {success: false, alreadyRegistered: true, username: data.username};
		}

		return {success: false, error: data.error || 'Could not verify your Discord account'};
	} catch {
		return {success: false, error: 'Could not reach the auth server'};
	}
});

// Step 2 of sign-up: trade the stashed ticket + profile (+ invite code) for an
// account and a session.
ipcMain.handle('register-submit', async (_, profile) => {
	if (!pendingRegistration?.ticket) {
		return {success: false, error: 'Link your Discord account first'};
	}

	try {
		const res = await fetch(`${API_BASE}/auth/register`, {
			method: 'POST',
			headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({...profile, ticket: pendingRegistration.ticket}),
		});

		const data = await res.json().catch(() => ({}));

		if (!res.ok || !data.token) {
			return {success: false, error: data.error || 'Registration failed'};
		}

		persistSession(data);
		pendingRegistration = null;

		return {success: true, username: data.username};
	} catch {
		return {success: false, error: 'Could not reach the auth server'};
	}
});

// Field constraints (platform list, name rules) come from the server so the
// form doesn't hardcode rules that can change.
ipcMain.handle('register-options', async () => {
	try {
		const res = await fetch(`${API_BASE}/auth/register/options`);
		return await res.json();
	} catch {
		return {platforms: ['PC', 'PS3', 'PS4', 'Xbox'], maxIgns: 5};
	}
});

ipcMain.handle('check-name', async (_, name) => {
	try {
		const res = await fetch(
			`${API_BASE}/auth/register/availability?name=${encodeURIComponent(name)}`,
		);
		return await res.json();
	} catch {
		return {available: null};
	}
});

// Validate a stored session token (used for silent auto-login on launch).
ipcMain.handle('session-validate', async () => {
	const config = readConfig();
	if (!config.token) {
		return {success: false};
	}

	try {
		const res = await fetch(`${API_BASE}/auth/session`, {
			headers: {Authorization: `Bearer ${config.token}`},
		});
		return {success: res.ok};
	} catch {
		return {success: false};
	}
});

// Clear the local session and (best-effort) revoke it server-side.
ipcMain.handle('logout', async () => {
	const config = readConfig();

	if (config.token) {
		try {
			await fetch(`${API_BASE}/auth/logout`, {
				method: 'POST',
				headers: {Authorization: `Bearer ${config.token}`},
			});
		} catch {
			// Ignore network errors; we still clear the local session below.
		}
	}

	delete config.token;
	delete config.rememberMe;
	writeConfig(config);
	return {success: true};
});

ipcMain.handle('open-register-page', () => {
	mainWindow.loadFile(path.join(__dirname, 'register.html'));
});

// Lets the register page skip the Discord step when OAuth already happened —
// e.g. a sign-in attempt that found no account. Asked over IPC rather than
// passed as a query param so the ticket's existence stays the single source of
// truth: a renderer can't claim to be linked, and a stale link can't outlive
// the ticket. Only the display name crosses the bridge.
ipcMain.handle('pending-registration', () => ({
	linked: Boolean(pendingRegistration?.ticket),
	suggestedName: pendingRegistration?.suggestedName || '',
}));

ipcMain.handle('open-login-page', () => {
	mainWindow.loadFile(path.join(__dirname, 'login.html'));
});

// --- Versions and folders ----------------------------------------------------
//
// config.installs[edition] = {path, installedVersion}, where `path` is the game
// folder itself. Launchers up to 1.0.3 stored a single `installPath`, which was
// either that folder or the parent of an `acb` folder.

// Set while an install runs; there's only ever one.
let installing = false;

function legacyGameDir(installPath) {
	const nested = path.join(installPath, 'acb');
	return !fs.existsSync(nested) && detect.isGameDir(installPath, 'windows') ? installPath : nested;
}

function currentEdition(config) {
	if (process.platform !== 'linux') {
		return 'windows';
	}
	if (EDITIONS[config.edition]) {
		return config.edition;
	}
	// Someone who already set up the Windows version keeps it until they switch.
	return config.installPath ? 'windows' : 'native';
}

function storedInstall(config, edition) {
	const stored = config.installs?.[edition];
	if (stored?.path) {
		return stored;
	}
	if (edition === 'windows' && config.installPath) {
		return {path: legacyGameDir(config.installPath), installedVersion: config.games?.acb?.installedVersion ?? null};
	}
	return null;
}

function saveInstall(edition, changes) {
	const config = readConfig();
	config.installs = {...config.installs, [edition]: {...storedInstall(config, edition), ...changes}};
	writeConfig(config);
}

// The game folder in use: the stored one, else the best one found on this
// computer. Null when there's nothing to suggest.
async function activeInstall() {
	const config = readConfig();
	const edition = currentEdition(config);
	const stored = storedInstall(config, edition);
	if (stored) {
		return {edition, ...stored};
	}
	const [found] = await detect.detectInstalls(edition);
	if (found) {
		return {edition, path: found.path, installedVersion: null, automatic: true};
	}
	return {edition, path: edition === 'native' ? detect.defaultNativeDir() : null, installedVersion: null, automatic: true};
}

function nativeSource() {
	return detect.detectNativeSource({extra: [readConfig().nativeSource]});
}

// The patch manifest changes only when a patch is released, but every page
// navigation is a full document load that re-runs the status checks. Cache the
// network round-trip briefly so moving between Play and Settings doesn't
// re-fetch something that can't have changed in the meantime.
const MANIFEST_TTL = 60_000;
const manifestCache = new Map();

// An API from before the native version ignores `platform` and answers with the
// Windows release. Until it's updated, read the Linux one off the file server.
const LINUX_MANIFEST = 'https://fox.seedhost.eu/uwu/ACB/linux/latest.json';

async function fetchManifest(url) {
	const res = await fetch(url, {cache: 'no-store', signal: AbortSignal.timeout(20_000)});
	const data = await res.json().catch(() => null);
	if (!res.ok || !Array.isArray(data?.files) || !data.file_server) {
		throw new Error('The patch server didn\'t answer correctly. Try again later.');
	}
	return data;
}

async function patchManifest(edition, {force = false} = {}) {
	const cached = manifestCache.get(edition);

	if (!force && cached && Date.now() - cached.at < MANIFEST_TTL) {
		return cached.data;
	}

	const {platform, marker} = EDITIONS[edition];
	const isRight = manifest => manifest.files.some(file => file.file_location === marker);
	let data = await fetchManifest(`${API_BASE}/patch/acb/latest?platform=${platform}`);
	if (!isRight(data) && edition === 'native') {
		data = await fetchManifest(LINUX_MANIFEST);
	}
	if (!isRight(data)) {
		throw new Error(`The patch server has no release for the ${EDITIONS[edition].label}.`);
	}
	manifestCache.set(edition, {at: Date.now(), data});
	return data;
}

// Links for files that aren't public. The API decides by the account's
// privilege; the launcher only passes on what it says.
async function requestLinks(edition, files) {
	const {token} = readConfig();
	const refuse = reason => ({urls: {}, denied: Object.fromEntries(files.map(file => [file.path, reason]))});
	if (!token) {
		return refuse('sign in first');
	}
	let res;
	try {
		res = await fetch(`${API_BASE}/patch/acb/download`, {
			method: 'POST',
			headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
			body: JSON.stringify({platform: EDITIONS[edition].platform, files}),
			signal: AbortSignal.timeout(20_000),
		});
	} catch {
		throw new InstallError('Could not reach the download server. Check your connection and try again.');
	}
	const data = await res.json().catch(() => ({}));
	if (res.status === 404) {
		return refuse('full downloads are not available');
	}
	if (!res.ok) {
		throw new InstallError(data.error || `The download server answered ${res.status}. Try again later.`);
	}
	return {urls: data.urls || {}, denied: data.denied || {}};
}

ipcMain.handle('patch-check', async () => {
	const install = await activeInstall();
	const installed = Boolean(install.path) && fs.existsSync(path.join(install.path, EDITIONS[install.edition].marker));

	let version = null;
	try {
		({version} = await patchManifest(install.edition));
	} catch (error) {
		// The patch server being down is no reason to keep someone from
		// starting a game they have.
		return {edition: install.edition, installed, upToDate: installed && Boolean(install.installedVersion),
			version: install.installedVersion || '?', error: error.message};
	}

	return {
		edition: install.edition,
		installed,
		upToDate: installed && install.installedVersion === version,
		version,
	};
});

// --- Choosing a folder ---------------------------------------------------------

// Everything the settings page shows about the game folder.
ipcMain.handle('install-state', async () => {
	const install = await activeInstall();
	const {edition} = install;
	const manifest = await patchManifest(edition).catch(() => null);
	const required = manifest?.required || EDITIONS[edition].required;
	const source = edition === 'native' ? nativeSource() : null;
	const state = {
		platform: process.platform,
		edition,
		path: install.path,
		automatic: Boolean(install.automatic),
		folder: install.path ? {...detect.inspectDir(install.path, edition), exists: fs.existsSync(install.path)}
			: {state: 'none', missing: []},
		detected: await detect.detectInstalls(edition),
		source,
		fullDownload: false,
		version: manifest?.version || null,
		installedVersion: install.installedVersion || null,
		installed: Boolean(install.path) && fs.existsSync(path.join(install.path, EDITIONS[edition].marker)),
		installing,
		host: edition === 'native' ? (await hostCheck(install.path)).problems : [],
	};
	if (manifest && install.path && state.folder.state !== 'ok') {
		// Only accounts the server trusts can build a game folder from nothing.
		const {missing} = await checkRequired(manifest, required, install.path, source,
			files => requestLinks(edition, files)).catch(() => ({missing: required}));
		state.fullDownload = missing.length === 0;
	}
	return state;
});

ipcMain.handle('set-edition', (_, edition) => {
	if (process.platform === 'linux' && EDITIONS[edition] && !installing) {
		writeConfig({...readConfig(), edition});
	}
});

function useFolder(picked) {
	if (installing) {
		return {path: null, state: 'other', note: 'Wait for the installation to finish first.'};
	}
	const edition = currentEdition(readConfig());
	const choice = detect.resolveChoice(picked, edition);
	if (choice.path) {
		const previous = storedInstall(readConfig(), edition);
		saveInstall(edition, {path: choice.path,
			installedVersion: previous?.path === choice.path ? previous.installedVersion : null});
	}
	return choice;
}

ipcMain.handle('use-install-dir', (_, dir) => useFolder(dir));

async function pickFolder(title, start) {
	let defaultPath = start || undefined;
	while (defaultPath && !fs.existsSync(defaultPath) && path.dirname(defaultPath) !== defaultPath) {
		defaultPath = path.dirname(defaultPath);
	}
	const result = await dialog.showOpenDialog(mainWindow, {
		title,
		defaultPath,
		properties: ['openDirectory', 'createDirectory', 'showHiddenFiles'],
	});
	return result.canceled ? null : result.filePaths[0] || null;
}

ipcMain.handle('pick-install-dir', async () => {
	const picked = await pickFolder('Choose the Assassin\'s Creed Brotherhood folder', (await activeInstall()).path);
	return picked && useFolder(picked);
});

// The untouched Mac version the native one is built from, for people who
// downloaded it somewhere we don't look.
ipcMain.handle('pick-native-source', async () => {
	const picked = await pickFolder('Choose the downloaded Mac version of the game', app.getPath('home'));
	if (!picked) {
		return null;
	}
	const choice = detect.resolveChoice(picked, 'native');
	if (!choice.path || !detect.detectNativeSource({home: '/nonexistent', extra: [choice.path]})) {
		return {success: false, error: 'The Mac version of the game isn\'t in that folder. '
			+ 'It contains "Assassin\'s Creed Brotherhood.app".'};
	}
	writeConfig({...readConfig(), nativeSource: choice.path});
	return {success: true};
});

ipcMain.handle('open-steam-console', () => shell.openExternal('steam://open/console'));

function hostCheck(dir) {
	return native.checkHost(dir || '/nonexistent', {libDir: path.join(app.getPath('userData'), 'lib32')});
}

ipcMain.handle('fix-host', () => native.fixMinAddr());

// --- INI files -------------------------------------------------------------
//
// The game's .ini files are hand-editable and hold sections and keys the
// launcher knows nothing about, so we rewrite individual entries in place
// rather than parsing to an object and serialising it back out. Comments,
// ordering, spacing and unknown keys all survive untouched.
//
// A leading ';' or '#' can't match ENTRY_RE, so commented-out entries are left
// alone instead of being silently uncommented.
const INI_SECTION = /^\s*\[([^\]]+)]\s*$/;
const INI_ENTRY = /^(\s*)([A-Za-z0-9_.-]+)(\s*=\s*)(.*)$/;

// Every entry in file order, with the comment lines directly above it joined
// into one string — the settings page shows that as the option's help.
function readIniEntries(text) {
	const entries = [];
	let section = '';
	let comments = [];

	for (const line of text.split(/\r?\n/)) {
		const heading = line.match(INI_SECTION);

		if (heading) {
			section = heading[1];
			comments = [];
			continue;
		}

		const comment = line.match(/^\s*[;#]\s?(.*)$/);

		if (comment) {
			// A commented-out entry (";Foo=1") is a disabled option, not a
			// description of the next one. Prose like "false = off" has
			// spaces, which a bare entry doesn't.
			if (!/^[A-Za-z0-9_.-]+=\S*$/.test(comment[1])) {
				comments.push(comment[1].trim());
			}

			continue;
		}

		const entry = line.match(INI_ENTRY);

		if (entry) {
			entries.push({section, name: entry[2], raw: entry[4].trim(), comment: comments.join(' ')});
		}

		comments = [];
	}

	return entries;
}

// `updates` is keyed "Section.Key" with the casing to use if the key has to be
// created. Returns the new file text.
function writeIni(text, updates) {
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const lines = text.split(/\r?\n/);

	const pending = new Map();
	for (const [key, value] of Object.entries(updates)) {
		const dot = key.lastIndexOf('.');
		pending.set(key.toLowerCase(), {
			section: key.slice(0, dot),
			name: key.slice(dot + 1),
			value: String(value),
		});
	}

	// Pass 1: rewrite entries that already exist, keeping their spelling and
	// alignment.
	let section = '';
	const rewritten = lines.map(line => {
		const heading = line.match(INI_SECTION);

		if (heading) {
			section = heading[1];
			return line;
		}

		const entry = line.match(INI_ENTRY);

		if (!entry) {
			return line;
		}

		const key = `${section}.${entry[2]}`.toLowerCase();
		const update = pending.get(key);

		if (!update) {
			return line;
		}

		pending.delete(key);
		return `${entry[1]}${entry[2]}${entry[3]}${update.value}`;
	});

	if (pending.size === 0) {
		return rewritten.join(eol);
	}

	// Pass 2: anything left didn't exist yet. Insert it at the end of its
	// section rather than appending a second [Section] header at the bottom —
	// both parse, but only one still looks like the file the game ships.
	const sectionEnd = new Map();
	section = '';
	rewritten.forEach((line, index) => {
		const heading = line.match(INI_SECTION);

		if (heading) {
			section = heading[1].toLowerCase();
			sectionEnd.set(section, index + 1);
			return;
		}

		if (line.trim()) {
			sectionEnd.set(section, index + 1);
		}
	});

	const missing = new Map();
	for (const {section: name, name: key, value} of pending.values()) {
		const list = missing.get(name) || [];
		list.push(`${key}=${value}`);
		missing.set(name, list);
	}

	const inserts = [];
	for (const [name, entries] of missing) {
		const at = sectionEnd.get(name.toLowerCase());

		if (at === undefined) {
			// Blank line before the new heading, unless the file already ends
			// in one.
			const spacer = rewritten.at(-1)?.trim() ? [''] : [];
			inserts.push({at: rewritten.length, lines: [...spacer, `[${name}]`, ...entries]});
		} else {
			inserts.push({at, lines: entries});
		}
	}

	// Descending, so an earlier insertion can't shift a later index.
	inserts.sort((a, b) => b.at - a.at);
	for (const {at, lines: added} of inserts) {
		rewritten.splice(at, 0, ...added);
	}

	return rewritten.join(eol);
}

// --- Game settings ---------------------------------------------------------
//
// The settings page offers whatever options the game's own .ini files contain,
// so a patch that adds, renames or drops a key changes the page without a
// launcher release. Each option's type is inferred from its current value, and
// a `;` comment directly above a key becomes its help text.
//
// Every file lives in the game folder and is the patch's to deliver; we only
// ever edit what's already there and never author one.
//
// `hide` drops sections that aren't player-facing choices; `only` limits a file
// to the listed Section.Key entries.
const SETTING_FILES = {
	windows: [
		{file: 'patch.ini', hide: ['Logging', 'Diagnostics', 'SpawnPositionOverride']},
		{file: 'ac_relay.ini'},
		// claudia.ini also carries the credentials and redirect host the launcher
		// manages itself, so only this one fix is offered.
		{file: 'claudia.ini', only: ['Fixes.FixXInputDetection']},
	],
	// The native version splits patch.ini up by plugin. Same option names, so
	// the copy below applies to both; plumbing and match rules stay hidden.
	native: [
		{file: 'mods/acb2-ui.ini', copyFrom: 'patch.ini', hide: ['Logging', 'Diagnostics', 'MenuBridge',
			'OnlineUserSpace', 'Language', 'Ranked', 'Spectator']},
		{file: 'mods/acb2-gameplay.ini', copyFrom: 'patch.ini',
			only: ['AimLockPriority.Enabled', 'AimLockPriority.FollowApertureSight']},
		{file: 'mods/ac-relay.ini'},
		{file: 'mods/jobwake.ini'},
	],
};

// Optional hand-written copy, for keys whose file has no comments to draw on.
// Purely cosmetic: an option appears whether or not it's listed here, and an
// entry for a key the file no longer has is simply never used. `min`/`max`
// turn a number field into a slider.
const SETTING_COPY = {
	'patch.ini:Graphics.Enabled': {label: 'Graphics tweaks', help: 'Master switch for the patch’s rendering changes.'},
	'patch.ini:Graphics.UnlockFPS': {label: 'Unlock frame rate', help: 'Removes the default 60 FPS cap.'},
	'patch.ini:Graphics.ForceBestLod': {label: 'Full render distance', help: 'Forces the highest level of detail at any distance.'},
	'patch.ini:Input.AC4Controls': {label: 'AC4-style controls', help: 'Uses the Black Flag control scheme.'},
	'patch.ini:Input.FixCameraDamping': {label: 'Fix camera damping', help: 'Enables the damping values below.'},
	'patch.ini:Input.CameraDampingGamepad': {label: 'Camera damping (gamepad)', min: 0, max: 100, step: 0.5},
	'patch.ini:Input.CameraDampingKbm': {label: 'Camera damping (mouse)', min: 0, max: 100, step: 0.5},
	'claudia.ini:Fixes.FixXInputDetection': {group: 'Input', label: 'XInput controller fix', help: 'Lets the game see modern XInput controllers.'},
};

// "UnlockFPS" -> "Unlock FPS", "AimLockPriority" -> "Aim Lock Priority", while
// "IPv6" stays whole.
function humanize(name) {
	return name
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/([A-Z]+)([A-Z][a-z]{2,})/g, '$1 $2');
}

function inferType(raw) {
	if (/^(true|false)$/i.test(raw)) {
		return 'bool';
	}

	return /^-?\d+(\.\d+)?$/.test(raw) ? 'number' : 'text';
}

function coerceSetting(type, raw) {
	if (type === 'bool') {
		return raw.toLowerCase() === 'true';
	}

	return type === 'number' ? Number.parseFloat(raw) : raw;
}

// Written back in the same shape the file used, so an edited file still looks
// like the one the patch shipped: 25.000000 stays six decimals, 80 stays an
// integer.
function formatSetting(option, value) {
	if (option.type === 'bool') {
		return value ? 'true' : 'false';
	}

	if (option.type === 'number') {
		const decimals = option.raw.split('.')[1]?.length ?? 0;
		return Number(value).toFixed(decimals);
	}

	return String(value);
}

// The options one file offers, as the settings page should present them.
function fileOptions(spec, text) {
	const options = [];

	for (const entry of readIniEntries(text)) {
		const id = `${entry.section}.${entry.name}`;

		if (spec.hide?.includes(entry.section) || (spec.only && !spec.only.includes(id))) {
			continue;
		}

		const key = `${spec.file}:${id}`;
		const copy = SETTING_COPY[`${spec.copyFrom || spec.file}:${id}`] || {};
		const type = inferType(entry.raw);

		options.push({
			key,
			file: spec.file,
			id,
			raw: entry.raw,
			type,
			group: copy.group || humanize(entry.section),
			label: copy.label || humanize(entry.name),
			help: copy.help || entry.comment,
			min: copy.min,
			max: copy.max,
			step: copy.step ?? (entry.raw.includes('.') ? 'any' : 1),
			secret: /password|secret|token/i.test(entry.name),
		});
	}

	return options;
}

// The installed copy of a settings file, or — before the game is installed —
// the pristine one from the patch's file server, so the page can show the
// defaults up front. Null when neither exists.
async function readSettingFile(install, file) {
	if (install.path) {
		try {
			return await fs.promises.readFile(path.join(install.path, file), 'utf8');
		} catch {
			// Not installed yet; try the file server below.
		}
	}

	try {
		const manifest = await patchManifest(install.edition);

		if (!manifest.files.some(entry => entry.file_location === file)) {
			return null;
		}

		const res = await fetch(`${manifest.file_server.replace(/\/*$/, '/')}${file}`, {signal: AbortSignal.timeout(10_000)});
		return res.ok ? await res.text() : null;
	} catch {
		return null;
	}
}

// Every option on offer, each carrying its current value: the player's stored
// choice if they made one, otherwise what the file says.
//
// The stored choice wins over the file because the files belong to the patch:
// install-game hash-checks them and re-downloads any that differ, so a
// preference that lived only on disk would silently revert on the next update.
async function gameOptions() {
	const install = await activeInstall();
	const stored = readConfig().gameSettings || {};
	const options = [];

	for (const spec of SETTING_FILES[install.edition]) {
		const text = await readSettingFile(install, spec.file);

		if (text === null) {
			continue;
		}

		for (const option of fileOptions(spec, text)) {
			options.push({...option, value: stored[option.key] ?? coerceSetting(option.type, option.raw)});
		}
	}

	return options;
}

// Push the stored choices into the game's .ini files. Called both when the
// user changes something and again at launch and after installs, so a patch
// that replaced a file can't leave the game running with settings the UI says
// are on.
//
// Only keys the file still has are written: a choice for an option the patch
// has since dropped stays in config.json but isn't resurrected in the file.
function applyGameSettings({edition, path: dir}) {
	if (!dir) {
		return;
	}

	const stored = readConfig().gameSettings || {};

	for (const spec of SETTING_FILES[edition]) {
		const target = path.join(dir, spec.file);
		let text;

		try {
			text = fs.readFileSync(target, 'utf8');
		} catch {
			// Not installed, or this patch version doesn't ship the file. The
			// choices stay in config.json and get applied once it turns up.
			continue;
		}

		const updates = {};

		for (const option of fileOptions(spec, text)) {
			if (stored[option.key] !== undefined) {
				updates[option.id] = formatSetting(option, stored[option.key]);
			}
		}

		if (Object.keys(updates).length > 0) {
			fs.writeFileSync(target, writeIni(text, updates));
		}
	}
}

ipcMain.handle('get-game-settings', () => gameOptions());

ipcMain.handle('set-game-settings', async (_, values) => {
	const config = readConfig();
	config.gameSettings = {...config.gameSettings, ...values};
	writeConfig(config);

	try {
		applyGameSettings(await activeInstall());
		return {success: true};
	} catch (error) {
		// The choice is saved either way; only writing it out failed.
		return {success: false, error: error.message};
	}
});

const GAME_PASSWORD_LENGTH = 32;

// Writes the launching player's credentials into the game's claudia.ini. The
// game authenticates to the server with these, so the password field carries
// the player's session token (their api_key), not a literal password.
async function updateCredentials(dir, username, token) {
	const fPath = path.join(dir, 'claudia.ini');
	const iniText = await fs.promises.readFile(fPath, 'utf8');

	await fs.promises.writeFile(
		fPath,
		writeIni(iniText, {
			// claudia passes this to the game as /onlineUser:<name>, and the
			// game's parser ends a value at the first space. A no-break space
			// gets through, and acb2 turns it back into a real space.
			'Credentials.Username': username.trim().replaceAll(' ', '\u00a0'),
			// The game copies this into a 60-byte buffer and kills itself
			// (0xC0000417) on anything longer, so it only gets the first
			// GAME_PASSWORD_LENGTH characters; the API checks the same prefix.
			'Credentials.Password': token.slice(0, GAME_PASSWORD_LENGTH),
			'Network.RedirectHost': 'acb.assassins.network',
			// The launcher has already signed the player in, so claudia's own
			// login dialog would only ask for the same credentials again.
			'UI.SkipConfigDialog': 'true',
		}),
	);
}

const LAUNCH_GRACE_MS = 5000;

// Start the game and make sure it stays up. `start` returns the child process.
function watchLaunch(start, describeExit) {
	// spawn() reports some failures (ENOENT, EACCES, ...) as an 'error' event,
	// which unhandled takes down the whole main process. Every other code —
	// EPERM, or an exe blocked by antivirus, both common on Windows — is thrown
	// synchronously instead, so both paths need handling.
	return new Promise(resolve => {
		const failed = error => {
			resolve({success: false, error: `Could not start the game: ${error.message}`});
		};

		let child;
		try {
			child = start();
		} catch (error) {
			failed(error);
			return;
		}

		child.once('error', failed);

		// A process that starts and then dies at once (a crash on load, a
		// missing DLL) looks like success to 'spawn'. Watch it briefly and
		// report a failing exit; one that's still running is the game.
		child.once('spawn', () => {
			const timer = setTimeout(() => {
				child.removeAllListeners('exit');
				child.unref();
				resolve({success: true});
			}, LAUNCH_GRACE_MS);

			child.once('exit', (code, signal) => {
				clearTimeout(timer);
				console.log(`The game exited early: code=${code} signal=${signal}`);

				// Exit 0 can be a legitimate hand-off, e.g. DRM relaunching
				// the game through its own client.
				resolve(code === 0 ? {success: true} : {success: false, error: describeExit(code, signal)});
			});
		});
	});
}

function launchWindows(dir) {
	const exe = path.join(dir, 'ACBMP.exe');
	return watchLaunch(() => spawn(exe, [], {cwd: dir, detached: true, stdio: 'ignore'}), (code, signal) => {
		// Windows crash codes are NTSTATUS values; hex is what people
		// can search for (0xC0000135 = missing DLL, and so on).
		const shown = code === null ? signal : `0x${(code >>> 0).toString(16).toUpperCase()}`;
		return `The game closed right after starting (exit code ${shown}).`;
	});
}

async function launchNative(dir) {
	const {env, problems} = await hostCheck(dir);
	if (problems.length > 0) {
		// The settings page shows what to do about each of these.
		return {success: false, setup: true, error: problems.map(problem => problem.title).join('. ')};
	}
	const logFile = path.join(app.getPath('userData'), 'logs', 'acbnative.log');
	return watchLaunch(() => native.startNative(dir, {env, logFile}),
		(code, signal) => `The game closed right after starting (${signal || `exit code ${code}`}).\n\n`
			+ `${native.tail(logFile, 6)}\n\nFull log: ${logFile}`);
}

ipcMain.handle('launch-game', async (_, username) => {
	const {token} = readConfig();
	if (!token) {
		return {success: false, error: 'Not signed in'};
	}
	if (installing) {
		return {success: false, error: 'Wait for the installation to finish first.'};
	}

	const install = await activeInstall();
	const {edition, path: dir} = install;
	const missing = dir ? detect.missingRequired(dir, edition) : EDITIONS[edition].required;
	if (missing.length > 0) {
		return {success: false, error: `The game isn't complete in ${dir || 'any folder'} (missing ${missing.join(', ')}). `
			+ 'Check the game folder in Settings.'};
	}

	try {
		applyGameSettings(install);
		await updateCredentials(dir, username, token);
	} catch (error) {
		return {success: false, error: `Could not write the game config: ${error.message}`};
	}

	if (edition === 'native') {
		return launchNative(dir);
	}
	if (process.platform === 'win32') {
		return launchWindows(dir);
	}
	// The Windows version on Linux runs under Wine/Proton, which the player
	// sets up and starts themselves — we can't know which runner or prefix they
	// use. The .ini files above are all the game needs from us, so stop here.
	return {success: true, manual: true};
});

ipcMain.handle('open-play-page', () => {
	mainWindow.loadFile(path.join(__dirname, 'play.html'));
});

ipcMain.handle('open-settings-page', () => {
	mainWindow.loadFile(path.join(__dirname, 'settings.html'));
});

ipcMain.handle('open-stats-page', () => {
	mainWindow.loadFile(path.join(__dirname, 'stats.html'));
});

ipcMain.handle('open-news-page', () => {
	mainWindow.loadFile(path.join(__dirname, 'news.html'));
});

ipcMain.handle('get-stats', async (_, username) => {
	try {
		const res = await fetch(`https://api.assassins.network/players/player/${username}`);
		return await res.json();
	} catch {
		return {success: false};
	}
});

ipcMain.handle('get-board', async (_, mode) => {
	try {
		const res = await fetch(`https://api.assassins.network/boards/ranking/${mode}`);
		return await res.json();
	} catch {
		return {success: false};
	}
});

ipcMain.handle('get-boards', async () => {
	const res = await fetch('https://api.assassins.network/boards/');
	return await res.json();
});

ipcMain.handle('install-game', async (event, {repair = false} = {}) => {
	if (installing) {
		return {success: false, error: 'An installation is already running.'};
	}

	// The window may have been closed or moved to another page meanwhile.
	const send = (channel, ...args) => {
		if (!event.sender.isDestroyed()) {
			event.sender.send(channel, ...args);
		}
	};
	const log = (message, type = 'secondary') => send('install-log', message, type);
	const progress = data => send('install-progress', data);
	const idle = {downloadedBytes: 0, totalBytes: 0, speed: 0};

	installing = true;
	try {
		progress({...idle, percent: 0, status: 'Fetching patch information...'});
		const install = await activeInstall();
		const {edition, path: dir} = install;
		if (!dir) {
			throw new InstallError('Choose the game folder first.');
		}
		// Force a refresh: a cached manifest is fine for a status badge, but an
		// install has to download what's current right now.
		const manifest = await patchManifest(edition, {force: true});
		log(`Installing ${EDITIONS[edition].label} ${manifest.version} into ${dir}`, 'primary');
		// Remember the folder now, so an interrupted install resumes in it.
		// It isn't up to date again until everything below went through.
		saveInstall(edition, {path: dir, installedVersion: null});

		const result = await updateGame(dir, manifest, {
			required: EDITIONS[edition].required,
			source: edition === 'native' ? nativeSource() : null,
			repair,
			getLinks: files => requestLinks(edition, files),
			log,
			progress,
		});

		// The download just replaced any settings file that differed from
		// the manifest with its pristine copy. Write the player's choices
		// back over them before telling them it's ready.
		applyGameSettings(install);

		const {downloadedBytes, totalBytes, blocked} = result;
		if (blocked.length > 0) {
			for (const {file, reason} of blocked) {
				log(`${file}: ${reason}`, 'error');
			}
			throw new InstallError(`${blocked.length} game file${blocked.length > 1 ? 's are' : ' is'} modified or from an unknown `
				+ 'version, so there\'s no patch for it. Restore the original files (in Steam: Properties, Installed Files, '
				+ 'Verify integrity; in Ubisoft Connect: Verify files), then install again.');
		}

		saveInstall(edition, {path: dir, installedVersion: manifest.version});
		progress({percent: 100, status: 'Installation complete!', downloadedBytes, totalBytes, speed: 0});
		log('Success. You can now launch the game.', 'primary');
		return {success: true};
	} catch (error) {
		console.error('Installation failed:', error);
		log(error.message, 'error');
		progress({...idle, percent: 0, status: 'Installation failed'});
		return {success: false, error: error.message, noGame: error.code === 'NO_GAME'};
	} finally {
		installing = false;
		// For a settings page opened after the install was started.
		send('install-finished');
	}
});

ipcMain.handle('open-external', async (_, url) => {
	await shell.openExternal(url);
});
