const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('api', {
	login: (u, p) => ipcRenderer.invoke('login', u, p),
	discordLogin: () => ipcRenderer.invoke('discord-login'),
	// Consent now happens in the system browser, where a closed tab is
	// invisible to us — the user needs a way to say they gave up.
	cancelDiscordLogin: () => ipcRenderer.invoke('cancel-discord-login'),
	validateSession: () => ipcRenderer.invoke('session-validate'),
	logout: () => ipcRenderer.invoke('logout'),

	// Registration. The signed ticket proving Discord ownership stays in the
	// main process between these two calls; the renderer never handles it.
	registerStart: () => ipcRenderer.invoke('register-start'),
	registerSubmit: profile => ipcRenderer.invoke('register-submit', profile),
	registerOptions: () => ipcRenderer.invoke('register-options'),
	checkName: name => ipcRenderer.invoke('check-name', name),
	openRegisterPage: () => ipcRenderer.invoke('open-register-page'),
	pendingRegistration: () => ipcRenderer.invoke('pending-registration'),
	openLoginPage: () => ipcRenderer.invoke('open-login-page'),

	// Launcher updates.
	getAppVersion: () => ipcRenderer.invoke('get-app-version'),
	checkLauncherUpdate: () => ipcRenderer.invoke('check-launcher-update'),
	checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
	installUpdate: () => ipcRenderer.invoke('install-update'),
	onUpdateStatus: callback =>
		ipcRenderer.on('update-status', (event, data) => callback(data)),

    openExternal: (url) => ipcRenderer.invoke("open-external", url),
	platform: process.platform,
	patchCheck: () => ipcRenderer.invoke('patch-check'),

	// Options read from the game's own .ini files, each with its current value.
	getGameSettings: () => ipcRenderer.invoke('get-game-settings'),
	setGameSettings: values => ipcRenderer.invoke('set-game-settings', values),
	launchGame: username => ipcRenderer.invoke('launch-game', username),
	getConfig: () => ipcRenderer.invoke('get-config'),
	setConfig: cfg => ipcRenderer.invoke('set-config', cfg),

	// Which version of the game, and which folder it's in.
	installState: () => ipcRenderer.invoke('install-state'),
	setEdition: edition => ipcRenderer.invoke('set-edition', edition),
	pickInstallDir: () => ipcRenderer.invoke('pick-install-dir'),
	useInstallDir: dir => ipcRenderer.invoke('use-install-dir', dir),
	pickNativeSource: () => ipcRenderer.invoke('pick-native-source'),
	openSteamConsole: () => ipcRenderer.invoke('open-steam-console'),
	fixHost: () => ipcRenderer.invoke('fix-host'),

	openPlayPage: () => ipcRenderer.invoke('open-play-page'),
	openSettingsPage: () => ipcRenderer.invoke('open-settings-page'),
	openStatsPage: () => ipcRenderer.invoke('open-stats-page'),
	openNewsPage: () => ipcRenderer.invoke('open-news-page'),
	getStats: (username) => ipcRenderer.invoke('get-stats', username),
	getBoard: (mode) => ipcRenderer.invoke('get-board', mode),
	getMedalHTML,
	getBadgeText,
    getBoards: () => ipcRenderer.invoke("get-boards"),
    installGame: (options) => ipcRenderer.invoke("install-game", options),
    onInstallProgress: (callback) => ipcRenderer.on("install-progress", (event, data) => callback(data)),
    onInstallFinished: (callback) => ipcRenderer.on("install-finished", () => callback()),
    onInstallLog: (callback) => ipcRenderer.on("install-log", (event, message, type) => callback(message, type)),
});

function getMedalHTML(badge) {
    const rank = badge.rank;

    switch (rank) {
        case "1st": return "&#129351;";
        case "2nd": return "&#129352;";
        case "3rd": return "&#129353;";
        case "Trophy": return "&#127942;";
        case "Rookie": return "&#128304;";
        case "Special": return "&#127941;";
        case "All-Star": return "&#11088;";
        case "Custom":
            return badge.medal?.HTML || "🏅";
        default:
            return "🏅";
    }
}

function getBadgeText(badge) {
    if (["Trophy", "All-Star", "Custom", "Special"].includes(badge.rank)) {
        return badge.name || "Unnamed Badge";
    }

    if (badge.rank === "Rookie") {
        return `Season ${badge.season} Rookie of the Season`;
    }

    return `Season ${badge.season} ${badge.mode} ${badge.rank} Place`;
}
