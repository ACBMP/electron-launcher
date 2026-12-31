'use strict';

// The two versions of the game the launcher can install.
//
//   windows -- the retail PC game plus our patch. Started directly on Windows;
//              on Linux the player runs it through Wine or Proton themselves.
//   native  -- the Mac version of the game run by acbnative on Linux, no Wine.
//
// Each lives in its own folder and has its own manifest. `required` files come
// from a copy of the game the player owns: without them there's nothing to
// patch. A manifest can override the list with its own `required`.
const MAC_APP = 'Assassin\'s Creed Brotherhood.app';
const MAC_EXE = `${MAC_APP}/Contents/MacOS/acbmp_sf`;

const EDITIONS = {
	windows: {
		id: 'windows',
		label: 'Windows version',
		platform: 'windows',
		// What marks the multiplayer patch as present.
		marker: 'ACBMP.exe',
		// Any one of these makes a folder "the game folder".
		signs: ['AssassinsCreedBrotherhood.exe', 'ACBMP.exe', 'ACBSP.exe'],
		required: ['AssassinsCreedBrotherhood.exe', 'binkw32.dll', 'DataPC.forge'],
		newFolder: 'acb',
	},
	native: {
		id: 'native',
		label: 'Linux native version',
		platform: 'linux',
		marker: 'acbnative',
		signs: ['acbnative', MAC_EXE],
		required: [MAC_EXE],
		newFolder: 'acb-native',
	},
};

module.exports = {EDITIONS, MAC_APP, MAC_EXE};
