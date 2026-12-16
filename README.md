# SA2 Mod Installer

Install [SA Mod Manager](https://github.com/X-Hax/SA-Mod-Manager) and a selection of GameBanana mods for the Steam version of Sonic Adventure 2. The installer runs on Windows and x86-64 Linux, including Steam Deck in Desktop Mode. On Linux the Windows manager runs through Protontricks in the same Proton prefix as the game.

**Linux test build.** The installer and the archive extraction path have been exercised in a Linux VM. A full run of the manager and modded game on Steam Deck still needs hardware testing. Back up your game folder and any custom mods first. Reinstalling a selected mod replaces its folder.

<details>

<summary>Included Mods</summary>

- [SASDL by Shaddatic](https://gamebanana.com/mods/615843)
- [Renderfix by Shaddatic](https://gamebanana.com/mods/452445)
- [Cutscene Revamp by SPEEPSHighway & End User](https://gamebanana.com/mods/48872)
- [HD GUI by SPEEPSHighway](https://gamebanana.com/mods/33171)
- [Chao World Extended by DarkyBenji & CWE Team](https://gamebanana.com/mods/48840)
- [Enhanced Chao World by Shaddatic](https://gamebanana.com/mods/48915)
- [Character Select Plus by Justin113D, MainMemory & SORA](https://gamebanana.com/mods/33170)
- [Volume Control by Shaddatic](https://gamebanana.com/mods/381193)
- [Input Fix by Shaddatic](https://gamebanana.com/mods/515637)

</details>

## Linux and Steam Deck

1. Switch the Deck to **Desktop Mode**. In Steam, install Sonic Adventure 2, start it once through Proton and close it. This creates the Windows environment for Steam app **213610**.
2. Install [Protontricks](https://github.com/Matoking/protontricks) from Discover. A native installation also works when `protontricks`, `protontricks-launch` and a recent `winetricks` are on your path.
3. Save the x86-64 AppImage to a local folder. In Dolphin, right-click the file, choose **Properties → Permissions**, enable **Is executable**, then double-click it. Run the installer as your normal Linux user. Steam compatibility mode is only needed for the game and its Windows manager.
4. Check the detected library. The installer checks native, Flatpak and Snap Steam paths, secondary libraries and removable media. Use **Browse** to select a different library or the folder containing `sonic2app.exe`. Keep the SD card mounted throughout installation.
5. Review the mod previews. SA Mod Loader and SASDL are required. Click **Install** on the last mod, then **Next** when the downloads finish.
6. Review the Proton setup panel. If prompted, check the exact Steam folders and access modes before selecting **Allow access**. The installer applies a per-user Flatpak override only for the displayed folders. You can remove those entries individually in Flatseal.
7. If the desktop runtime is missing, choose **Install .NET + VC++**. Keep the window open through the prompts. The installer checks for the x64 runtime files in SA2's prefix after Protontricks exits. If you already have the prerequisites, choose **Open SA Mod Manager**.
8. In SA Mod Manager, choose Sonic Adventure 2, add its game folder if necessary and install the loader if prompted. Check the mods you want to enable and save. Close the manager, then start SA2 from Steam and check that the selected mods work.

To reopen the manager, run the installer again and choose **Manage existing installation** on the detection screen. That path skips all downloads.

### Terminal and troubleshooting

From the directory containing the AppImage, run the following commands for this version.

```sh
chmod +x ./SA2-Mod-Installer-1.0.2-linux-x86_64.AppImage
./SA2-Mod-Installer-1.0.2-linux-x86_64.AppImage
```

- **AppImage cannot mount or FUSE is missing.** Extract the Linux `.tar.gz` with your file manager and run `sa2-mod-installer` inside the extracted folder. Keep the supporting files next to it.
- **Steam library missing.** Mount the drive, verify the game launches in Steam and browse to the actual game folder. If Steam is installed in an unusual location, set `STEAM_DIR` to the directory containing `steamapps`.
- **Prefix missing.** Launch SA2 from Steam, close it and select **Refresh**. Do not select another game's prefix.
- **Protontricks or Winetricks outdated.** Update Protontricks in Discover or update the native Winetricks package. The installer checks whether your version supports the required commands. If both installations exist it prefers Flatpak. Set `SA2_PROTONTRICKS=native` to prefer the native installation.
- **Manager fails to start.** Check the setup panel and expand **Show the commands** for the paths in your installation. [SA Mod Manager currently requires the x64 .NET 10 Desktop Runtime and the loader requires the 32-bit Visual C++ runtime](https://github.com/X-Hax/SA-Mod-Manager#system-requirements). An x86-only .NET installation is insufficient. Install prerequisites in the game's prefix, then refresh.
- **Insufficient permissions or space.** Check that you can write to the Steam library and have room for both the download and its extracted files. The installer will not grant the Flatpak access to an entire home or system directory.

## Windows

Use the Windows installer from the [releases page](https://github.com/OfficiallySp/sa2-mod-installer/releases). Choose the game directory, select your mods and follow the wizard. The installer opens SA Mod Manager directly on Windows if requested.

## Recovery and updates

Downloads stream to temporary files. During an install, interrupted transfers can resume if the server supports ranges. The installer checks supplied file sizes and checksums, stages each archive before replacing a mod and backs up an existing `mods.ini` beside the file as `mods.ini.bak`. Cancel stops the current installation. Mods already installed in earlier steps remain on disk. Run the installer again to retry failed downloads.

## Build and test

Use a current Node.js 22 or 24 release and npm. Run these commands in the project directory.

```sh
npm ci
npm test
npm start
```

For Linux x86-64 packages, run `npm run build-linux -- --publish never`. For the Windows NSIS package, run `npm run build-win -- --publish never` on Windows. Outputs go to `dist/`. The build checks the application archive for missing runtime files and accidental development files. The Linux build sets the bundled 7-Zip executable permission before packaging.

The offline tests use temporary Steam libraries, fake Protontricks commands, generated archives and local HTTP servers. They require no Steam account, game files or live downloads. Run the Linux-specific integration tests on a POSIX system.
