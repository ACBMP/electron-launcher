# Assassins' Network Launcher

The launcher for [Assassins' Network](https://assassins.network), the community
multiplayer revival for Assassin's Creed Brotherhood. It signs you in with
Discord, installs and updates the multiplayer patch, and starts the game.

## Download

Get the latest build from the
[Releases page](https://github.com/ACBMP/electron-launcher/releases/latest):

- **Windows:** `acb-launcher-<version>.exe` (installer)
- **Linux:** `acb-launcher-<version>.AppImage`

### Windows SmartScreen warning

The installer isn't code-signed, so the first time you run it Windows may show
"Windows protected your PC". Click **More info**, then **Run anyway**. This
only happens on the first install: the launcher updates itself after that.

The launcher is open source and built from this repository by
[GitHub Actions](.github/workflows/release.yml), so you can check exactly what
goes into each release.

## Usage

You need your own copy of Assassin's Creed Brotherhood, from Steam or Ubisoft
Connect.

1. Sign in with Discord, or create an account if you don't have one yet.
2. Open **Settings**. The launcher looks for the game in your Steam libraries
   (SD cards included), Ubisoft Connect and Wine prefixes. If it picked the wrong
   one, choose another from the list or click **Change**; the page tells you
   whether a folder is right.
3. Click **Install**. The launcher turns your files into the multiplayer version
   with small patches and downloads only what the retail game doesn't have.
4. Pick the name to play as and click **Play**.

If a file is modified or from a version the launcher doesn't know, it says so and
leaves the file alone. Restore the originals (Steam: Properties, Installed Files,
Verify integrity), then install again.

### Linux

```sh
chmod +x acb-launcher-*.AppImage
./acb-launcher-*.AppImage
```

Settings offers two versions of the game. Each has its own folder, and you can
switch at any time.

**Linux native** starts straight from the launcher, without Wine. It's built from
the Mac files of the game, which come with the Steam version. Steam doesn't
install them on Linux by itself, so fetch them once with the Steam console:

1. Open `steam://open/console` (Settings has a button for it).
2. Enter `download_depot 48190 48193` and wait for it to finish (about 10 GB).
3. Go back to Settings. The launcher finds the files and installs from them. You
   can delete the downloaded depot afterwards.

The game is a 32-bit program and needs 32-bit OpenGL drivers. The launcher
checks that and shows what to do.

On a Steam Deck, follow the [Steam Deck guide](docs/steam-deck.md). Install
scripts for Lutris are in [lutris](lutris).

**Windows** runs under Wine or Proton, which you set up and start yourself. The
button on the Play page reads **Prepare**: it writes your login and settings into
the game's config files. Then start `ACBMP.exe` from the game folder through Wine,
Proton or your launcher of choice. Click **Prepare** again if you sign in with a
different account or switch names.

## Development

Requires Node.js 22.15 or newer.

```sh
npm ci
npm run build:css   # rebuild vendor/tailwind.css after changing classes
npm test
npm start
```

`ACB_API_BASE=http://127.0.0.1:18751 npm start` runs against a local API.

- `lib/detect.js` finds installs and judges folders
- `lib/updater.js` and `lib/applypatch.js` install, patch and verify files
- `lib/native.js` checks the system for the native version and starts it

`npm run dist` builds installers for the current platform into `dist/`.

### Releasing

1. Bump `version` in `package.json` and commit.
2. Tag and push: `git tag v1.0.1 && git push origin v1.0.1`.
3. CI builds the installers into a draft release. Review it and click
   **Publish**. Installed launchers then pick up the update.

## Community

- Website: <https://assassins.network>
- Discord: <https://discord.gg/Th5rm6qz5u>

## License

[MIT](LICENSE). The bundled fonts keep their own licenses: Inter and JetBrains
Mono are under the SIL Open Font License 1.1, and Material Symbols under
Apache 2.0 (see `vendor/fonts/`).

Assassin's Creed is a trademark of Ubisoft. This project is not affiliated with
or endorsed by Ubisoft.
