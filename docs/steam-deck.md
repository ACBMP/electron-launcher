# Assassin's Creed Brotherhood multiplayer on the Steam Deck

This sets up the native Linux version, so no Proton is needed. It works the same on other
SteamOS devices.

You need:

- Assassin's Creed Brotherhood in your Steam library. A copy on Ubisoft Connect doesn't
  include the files the native version is made from.
- An [Assassins' Network](https://assassins.network) account. You can create one in the launcher.
- About 16 GB of free space. 10 GB of it is only needed during the installation.

## 1. Switch to Desktop Mode

Press the **Steam** button, then **Power** > **Switch to Desktop**. Press **Steam + X** whenever
you need the keyboard.

## 2. Download the game files

Steam doesn't offer these files on Linux by itself, so you ask for them once:

1. Open Steam in Desktop Mode.
2. Open Konsole and run `steam steam://open/console`. Steam shows a **Console** tab.
3. Type `download_depot 48190 48193` there and press Enter.
4. Wait until the console says that the depot download is complete. It shows no progress until
   then. You can watch the download on Steam's Downloads page or the network activity.

You don't need to install the game itself in Steam.

## 3. Install the multiplayer

1. Download `acb-launcher-<version>.AppImage` from the
   [releases page](https://github.com/ACBMP/electron-launcher/releases).
2. Move it somewhere it can stay, for example your home folder.
3. Right-click it > **Properties** > **Permissions**, and tick **Is executable**.
4. Double-click it and sign in.
5. Open **Settings**. Keep **Linux native** selected. The launcher should say that it found the
   Mac files. If it doesn't, choose the folder that the Steam console printed.
6. Click **Install**.

Start the game once with **Play** to check that it works. After that you can delete the
downloaded files: the folder `depot_48193` that the Steam console printed.

## 4. Play in Gaming Mode

1. In Desktop Mode, right-click the AppImage > **Add to Steam**. If that entry is missing, use
   Steam's **Games** > **Add a Non-Steam Game to My Library**.
2. Return to Gaming Mode. The launcher is in your library under **Non-Steam**.
3. Open its controller settings and choose the layout **Gamepad with Mouse Trackpad**.
4. Start it and tap **Play**. The launcher also installs updates, so always start the game
   through it.

In the game, set the resolution to 1280x800 under **Options** > **Graphics**.

## If something doesn't work

| Problem | What to do |
|---|---|
| The console says the depot is not available | Check that you're signed in to the account that owns the game. |
| "The game will be installed here once the Mac files are available" | The download isn't finished, or it's in another folder. Choose that folder in Settings. |
| "Something is missing on this system" | Start Steam in Desktop Mode once, then open Settings again. |
| The game closes right after starting | The launcher shows the end of the log. Send us the whole file: `~/.config/acb-launcher/logs/acbnative.log`. |
| The buttons do nothing in the game | Choose a gamepad layout in the controller settings, then restart the game. |

## Using the Windows version instead

This works with a Steam copy and with one from Ubisoft Connect.

1. Install the game. For Steam, turn on Steam Play for all titles in Steam's settings first.
2. In the launcher's Settings, choose **Windows**, check the folder and click **Install**. Then
   click **Prepare** on the Play page.
3. In Steam, use **Add a Non-Steam Game** and choose `ACBMP.exe` in the game folder.
4. In its properties, force the newest Proton version, and set the launch options to
   `WINEDLLOVERRIDES="dinput8=n,b" %command%`. Without them the multiplayer patch doesn't load.

Open the launcher again when there's an update, and click **Prepare** if you change your name.

## Help

Ask on [Discord](https://discord.gg/Th5rm6qz5u).
