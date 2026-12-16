const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const sevenBin = require('7zip-bin');
const { exec } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(exec);
const installer = require('./lib/installer');
const { fetchJson } = require('./lib/network');
const installCoordinator = installer.createInstallCoordinator();
let activeInstall = null;

// Linux / Steam Deck support (Steam library detection, Proton prefix and
// Protontricks integration) lives in ./linux. It is not loaded on Windows.
const isLinux = process.platform === 'linux';
const linuxSupport = isLinux ? require('./linux') : null;

// Helper function to get the correct path to 7za executable
// Handles both development and packaged builds (with asar unpacking)
function get7zaPath() {
  const sevenZipPath = resolve7zaPath();
  if (isLinux) {
    // The packaged binary may have lost its executable bit and an AppImage is
    // mounted read-only, so fall back to an executable copy in userData.
    return linuxSupport.ensureExecutable(sevenZipPath, {
      fallbackDir: path.join(app.getPath('userData'), 'bin')
    });
  }
  return sevenZipPath;
}

function resolve7zaPath() {
  let sevenZipPath = sevenBin.path7za;
  
  // Check if we're running from a packaged app
  if (app.isPackaged && process.resourcesPath) {
    // In packaged builds, check if path points to app.asar
    if (sevenZipPath.includes('app.asar')) {
      // Replace app.asar with app.asar.unpacked
      const unpackedPath = sevenZipPath.replace('app.asar', 'app.asar.unpacked');
      
      // Check if unpacked version exists
      if (fsSync.existsSync(unpackedPath)) {
        return unpackedPath;
      }
      
      // Alternative: construct path from resources directory
      // Extract the relative path from app.asar
      const asarIndex = sevenZipPath.indexOf('app.asar');
      if (asarIndex !== -1) {
        const pathAfterAsar = sevenZipPath.substring(asarIndex + 'app.asar'.length);
        const unpackedFullPath = path.join(process.resourcesPath, 'app.asar.unpacked', pathAfterAsar);
        if (fsSync.existsSync(unpackedFullPath)) {
          return unpackedFullPath;
        }
      }
    }
  }
  
  return sevenZipPath;
}

// Load package.json to get version
const packageJson = require('./package.json');

let mainWindow;

// Logging helper - only log in development or when explicitly enabled
const isDevelopment = process.env.NODE_ENV === 'development' || !app.isPackaged;
const logger = {
  log: (...args) => {
    if (isDevelopment) console.log(...args);
  },
  error: (...args) => {
    // Always log errors
    console.error(...args);
  },
  warn: (...args) => {
    if (isDevelopment) console.warn(...args);
  }
};

// Configuration
const CONFIG = {
  gameExecutables: ['sonic2app.exe', 'Sonic Adventure 2.exe'],
  defaultModsPath: 'mods',
  registryPaths: [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  ]
};

// Mod list with GameBanana IDs (to be configured)
const MODS_LIST = [
  {
    id: 'sa2_mod_loader',
    name: 'SA2 Mod Loader',
    description: 'Essential mod loader for Sonic Adventure 2 and SADX. Required for all other mods.',
    required: true,
    gameBananaId: null, // Not from GameBanana - handled separately
    downloadUrl: 'https://github.com/X-Hax/SA-Mod-Manager/releases/latest', // Official source
    preview: 'assets/previews/modloader.png',
    author: 'X-Hax'
  },
  {
    id: 'sasdl',
    name: 'SASDL',
    description: 'Common prerequisite for input based mods.',
    required: true,
    gameBananaId: 615843,
    preview: 'assets/previews/sasdl.png',
    author: 'Shaddatic'
  },
  {
    id: 'render',
    name: 'Render Fix',
    description: 'Fixes various rendering issues from the PC/GC versions.',
    required: false,
    gameBananaId: 452445,
    preview: 'assets/previews/renderfix.gif',
    author: 'Shaddatic'
  },
  {
    id: 'cutscene',
    name: 'Cutscene Revamp',
    description: 'Replaces most cutscenes with better quality ones that match the original game while fixing other issues. <strong>See a sample:</strong> <a href="assets/cutsceneicat/index.html" target="_blank" style="color:#fff;background:#0078d7;padding:2px 8px;border-radius:3px;text-decoration:none;font-weight:bold;">Click to open preview</a>.',
    required: false,
    gameBananaId: 48872,
    preview: 'assets/previews/cutscene.gif',
    author: 'SPEEPSHighway & End User'
  },
  {
    id: 'hdgui',
    name: 'HD GUI',
    description: 'Replaces the GUI with a high resolution one.',
    required: false,
    gameBananaId: 33171,
    preview: 'assets/previews/hdgui.gif',
    author: 'SPEEPSHighway'
  },
  {
    id: 'enhancedchaoworld',
    name: 'Chao World Extended',
    description: 'Improves the Chao World with new features and content.',
    required: false,
    gameBananaId: 48840,
    preview: 'assets/previews/chaoext.gif',
    author: 'DarkyBenji & CWE Team'
  },
  {
    id: 'chaoworldextended',
    name: 'Enhanced Chao World',
    description: 'Enhances the Chao World with more features and content. (compatible with Chao World Extended)',
    required: false,
    gameBananaId: 48915,
    preview: 'assets/previews/ehchao.gif',
    author: 'Shaddatic'
  },
  {
    id: 'character',
    name: 'Character Select Plus',
    description: 'Play as any character in any stage.',
    required: false,
    gameBananaId: 33170,
    preview: 'assets/previews/character.gif',
    author: 'Justin113D, MainMemory & SORA'
  },
  {
    id: 'volume',
    name: 'Volume Control',
    description: 'Adjusts the volume mixing of the game.',
    required: false,
    gameBananaId: 381193,
    preview: 'assets/previews/volume.png',
    author: 'Shaddatic'
  },
  {
    id: 'input',
    name: 'Input Fix',
    description: 'Fixes the input system of the game. adds support for many more controllers.',
    required: false,
    gameBananaId: 515637,
    preview: 'assets/previews/input.gif',
    author: 'Shaddatic'
  },
];

function createWindow() {
  // Linux / Steam Deck: fit small or scaled screens (Deck: 1280x800, often
  // with display scaling) and allow resizing; the content area scrolls.
  let linuxSizing = {};
  if (isLinux) {
    const { width: areaW, height: areaH } = require('electron').screen.getPrimaryDisplay().workAreaSize;
    linuxSizing = {
      width: Math.min(760, areaW),
      height: Math.min(720, areaH),
      minWidth: Math.min(560, areaW),
      minHeight: Math.min(480, areaH),
      resizable: true
    };
  }
  mainWindow = new BrowserWindow({
    width: 680,
    height: 680,
    resizable: false,
    ...linuxSizing,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    // .ico window icons are Windows-only; Linux needs a PNG.
    icon: path.join(__dirname, 'assets', isLinux ? 'icon.png' : 'icon.ico'),
    autoHideMenuBar: true
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url === require('node:url').pathToFileURL(path.join(__dirname, 'assets/cutsceneicat/index.html')).href) {
      return { action: 'allow', overrideBrowserWindowOptions: {
        webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true }
      } };
    }
    if (url === 'https://youtu.be/4hvMyxoLN2s') shell.openExternal(url).catch(logger.error);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.loadFile('index.html');
  
  if (process.env.NODE_ENV === 'development') {
    mainWindow.webContents.openDevTools();
  }

  mainWindow.on('closed', () => {
    installCoordinator.cancel('Installer window closed');
    mainWindow = null;
  });
}

let quitPending = false;
app.on('before-quit', (event) => {
  if (!activeInstall) return;
  event.preventDefault();
  if (quitPending) return;
  quitPending = true;
  installCoordinator.cancel('Application quitting');
  // Give the installer time to restore staged files and close streams.
  activeInstall.finally(() => app.quit());
});

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// IPC Handlers

// Detect SA2 installation
ipcMain.handle('detect-game', async () => {
  try {
    if (isLinux) {
      // Native, Flatpak and Snap Steam, all libraries in libraryfolders.vdf
      // (secondary drives, SD cards) plus SA2's Proton prefix.
      const result = await linuxSupport.detectGame({ gameExecutables: CONFIG.gameExecutables });
      if (result.found) result.hasManager = Boolean(await linuxSupport.findManagerExe(result.path));
      return result;
    }

    // Check Steam installation
    const steamPath = await findSteamGame();
    if (steamPath) {
      return { found: true, path: steamPath, method: 'steam' };
    }

    // Check registry for other installations
    const registryPath = await findGameInRegistry();
    if (registryPath) {
      return { found: true, path: registryPath, method: 'registry' };
    }

    // Manual browse fallback will be handled by renderer
    return { found: false, path: null, method: null };
  } catch (error) {
    console.error('Error detecting game:', error);
    return { found: false, path: null, method: null, error: error.message };
  }
});

// Browse for game folder
ipcMain.handle('browse-game-folder', async () => {
  const dialogOptions = {
    properties: ['openDirectory'],
    title: 'Select Sonic Adventure 2 Installation Folder'
  };
  if (isLinux) {
    dialogOptions.properties.push('showHiddenFiles'); // ~/.local/share/Steam is hidden
    dialogOptions.defaultPath = app.getPath('home');
  }
  const result = await dialog.showOpenDialog(mainWindow, dialogOptions);

  if (!result.canceled && result.filePaths.length > 0) {
    let gamePath = result.filePaths[0];
    if (isLinux) {
      // Accept a Steam library / steamapps / common folder and find SA2 inside it.
      gamePath = (await linuxSupport.resolveGameDirFromSelection(gamePath, { gameExecutables: CONFIG.gameExecutables })) || gamePath;
    }
    const isValid = await validateGamePath(gamePath);
    if (isValid) {
      return { found: true, path: gamePath, hasManager: isLinux && Boolean(await linuxSupport.findManagerExe(gamePath)) };
    } else {
      return { found: false, error: 'Invalid game folder. Could not find game executable.' };
    }
  }
  return { found: false };
});

// Validate game installation path
ipcMain.handle('validate-game-path', async (event, gamePath) => {
  if (!gamePath || typeof gamePath !== 'string') {
    return false;
  }
  return await validateGamePath(gamePath);
});

// Get mods list
ipcMain.handle('get-mods-list', async () => {
  return MODS_LIST;
});

// Download and install mods
ipcMain.handle('install-mods', async (event, { gamePath, selectedMods } = {}) => {
  try {
    // Input validation
    if (!gamePath || typeof gamePath !== 'string') {
      throw new Error('Invalid game path provided');
    }
    if (!Array.isArray(selectedMods)) {
      throw new Error('Invalid mods selection provided');
    }
    if (!await validateGamePath(gamePath)) {
      throw new Error('Invalid game installation path');
    }

    if (isLinux && await linuxSupport.steam.isProcessRunning(CONFIG.gameExecutables)) {
      throw new Error('Close Sonic Adventure 2 before installing mods.');
    }
    const sender = event.sender;
    if (sender.isDestroyed()) return { success: false, cancelled: true };
    if (activeInstall) throw new Error('An installation is already in progress.');
    activeInstall = installCoordinator.start({
      gamePath,
      selectedMods,
      modsList: MODS_LIST,
      defaultModsPath: CONFIG.defaultModsPath,
      get7zaPath,
      logger,
      onProgress: (payload) => {
        if (!sender.isDestroyed()) {
          sender.send('install-progress', payload);
        }
      }
    });

    try {
      return await activeInstall;
    } finally {
      activeInstall = null;
    }
  } catch (error) {
    console.error('Installation error:', error);
    return { success: false, error: error.message };
  }
});

// Helper Functions

async function findSteamGame() {
  if (isLinux) {
    const result = await linuxSupport.detectGame({ gameExecutables: CONFIG.gameExecutables });
    return result.found ? result.path : null;
  }
  try {
    // Common Steam installation paths
    const steamPaths = [
      'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Sonic Adventure 2',
      'C:\\Program Files\\Steam\\steamapps\\common\\Sonic Adventure 2',
      'D:\\Steam\\steamapps\\common\\Sonic Adventure 2',
      'D:\\SteamLibrary\\steamapps\\common\\Sonic Adventure 2'
    ];

    for (const steamPath of steamPaths) {
      if (await validateGamePath(steamPath)) {
        return steamPath;
      }
    }

    // Try to find Steam path from registry using Windows commands
    try {
      const { stdout } = await execAsync('reg query "HKCU\\Software\\Valve\\Steam" /v SteamPath 2>nul');
      const match = stdout.match(/SteamPath\s+REG_SZ\s+(.+)/);
      if (match) {
        const steamPath = match[1].trim().replace(/\//g, '\\');
        const gamePath = path.join(steamPath, 'steamapps', 'common', 'Sonic Adventure 2');
        if (await validateGamePath(gamePath)) {
          return gamePath;
        }
      }
    } catch (regError) {
      console.log('Steam registry check failed:', regError.message);
    }
  } catch (error) {
    console.error('Error finding Steam game:', error);
  }
  return null;
}

async function findGameInRegistry() {
  // The Windows registry only exists on Windows.
  if (process.platform !== 'win32') return null;
  // Search Windows registry for SA2 installation using Windows commands
  try {
    const registryPaths = [
      'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
    ];

    for (const regPath of registryPaths) {
      try {
        // Get all uninstall entries
        const { stdout } = await execAsync(`reg query "${regPath}" 2>nul`);
        const subKeys = stdout.match(/HKEY_LOCAL_MACHINE\\[^\r\n]+/g) || [];
        
        for (const subKey of subKeys) {
          if (subKey.toLowerCase().includes('sonic') && subKey.toLowerCase().includes('adventure')) {
            try {
              // Query the specific key for InstallLocation
              const { stdout: valueStdout } = await execAsync(`reg query "${subKey}" /v InstallLocation 2>nul`);
              const match = valueStdout.match(/InstallLocation\s+REG_SZ\s+(.+)/);
              if (match) {
                const gamePath = match[1].trim();
                if (await validateGamePath(gamePath)) {
                  return gamePath;
                }
              }
            } catch (subError) {
              // Continue searching other keys
            }
          }
        }
      } catch (pathError) {
        // Continue with next registry path
      }
    }
  } catch (error) {
    console.error('Error searching registry:', error);
  }
  return null;
}

async function validateGamePath(gamePath) {
  if (!gamePath) return false;

  if (isLinux) {
    // Linux filesystems are case-sensitive; match the executable name loosely.
    return linuxSupport.isValidGameDir(gamePath, CONFIG.gameExecutables);
  }
  
  try {
    const files = await fs.readdir(gamePath);
    return CONFIG.gameExecutables.some(exe => files.includes(exe));
  } catch (error) {
    return false;
  }
}

// Test GameBanana API connection (for debugging)
ipcMain.handle('test-api', async (event, modId) => {
  try {
    if (!modId || (typeof modId !== 'number' && typeof modId !== 'string')) {
      throw new Error('Invalid mod ID provided');
    }
    const apiUrl = `https://gamebanana.com/apiv8/Mod/${encodeURIComponent(String(modId))}?_csvProperties=_aFiles,_sName,_idRow`;
    const response = await fetchJson(apiUrl, {
      connectTimeoutMs: 10000,
      stallTimeoutMs: 10000,
      maxRetries: 1
    });

    logger.log(`API test successful for mod ${modId}`);
    logger.log('Response keys:', Object.keys(response.data || {}));

    if (response.data && response.data._aFiles) {
      logger.log(`Found ${response.data._aFiles.length} file(s)`);
      logger.log('First file:', response.data._aFiles[0]);
    }

    return { success: true, data: response.data };
  } catch (error) {
    console.error(`API test failed for mod ${modId}:`, error.message);
    if (error.statusCode) {
      console.error('Response status:', error.statusCode);
    }
    return { success: false, error: error.message, response: error.responseSnippet || null };
  }
});

// Open external links
ipcMain.handle('open-external', async (event, url) => {
  if (!url || typeof url !== 'string') {
    throw new Error('Invalid URL provided');
  }
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.hostname !== 'gamebanana.com') {
    throw new Error('Only GameBanana links can be opened here.');
  }
  await shell.openExternal(url);
});

// Get app version
ipcMain.handle('get-version', async () => {
  return packageJson.version;
});

// ---------------------------------------------------------------------------
// Platform-specific mod manager launch and Linux / Steam Deck setup
// ---------------------------------------------------------------------------

// Open SA Mod Manager. On Windows it is opened directly; on Linux it is run
// inside Sonic Adventure 2's own Proton prefix (Steam app 213610) through
// protontricks-launch. Resolves to { ok, message?, ... } and never throws.
async function launchModManager(gamePath, options = {}) {
  if (isLinux) {
    return linuxSupport.launchModManager(gamePath, {
      gameExecutables: CONFIG.gameExecutables,
      logDir: app.getPath('logs'),
      force: Boolean(options.force)
    });
  }

  const modManagerPath = path.join(gamePath, 'SA2ModManager.exe');
  try {
    await fs.access(modManagerPath);
  } catch {
    return { ok: false, code: 'manager-missing', message: `SA2 Mod Manager not found at ${modManagerPath}` };
  }
  const openError = await shell.openPath(modManagerPath);
  return openError ? { ok: false, code: 'open-failed', message: openError } : { ok: true };
}

function requireGamePathArg(gamePath) {
  if (!gamePath || typeof gamePath !== 'string') {
    throw new Error('Invalid game path provided');
  }
}

ipcMain.handle('get-platform-info', async () => ({
  platform: process.platform,
  arch: process.arch,
  isLinux
}));

ipcMain.handle('launch-mod-manager', async (event, { gamePath, force } = {}) => {
  requireGamePathArg(gamePath);
  if (!await validateGamePath(gamePath)) {
    return { ok: false, code: 'invalid-game-path', message: 'Invalid game installation path' };
  }
  return launchModManager(gamePath, { force });
});

ipcMain.handle('linux-get-status', async (event, gamePath) => {
  if (!isLinux) return null;
  requireGamePathArg(gamePath);
  if (!await validateGamePath(gamePath)) {
    return { ok: false, code: 'invalid-game-path', message: 'Invalid game installation path' };
  }
  return linuxSupport.getStatus(gamePath, { gameExecutables: CONFIG.gameExecutables });
});

ipcMain.handle('linux-install-prerequisites', async (event, gamePath) => {
  if (!isLinux) return { ok: false, code: 'unsupported', message: 'Only needed on Linux' };
  requireGamePathArg(gamePath);
  if (!await validateGamePath(gamePath)) {
    return { ok: false, code: 'invalid-game-path', message: 'Invalid game installation path' };
  }
  const sender = event.sender;
  return linuxSupport.installPrerequisites(gamePath, {
    gameExecutables: CONFIG.gameExecutables,
    onLine: (line) => {
      if (!sender.isDestroyed()) sender.send('linux-task-output', { task: 'prerequisites', line });
    }
  });
});

ipcMain.handle('linux-grant-flatpak-access', async (event, gamePath, approvedGrants) => {
  if (!isLinux) return { ok: false, code: 'unsupported', message: 'Only needed on Linux' };
  requireGamePathArg(gamePath);
  // Only ever grant access for a real SA2 folder: the paths granted are
  // derived from it (its Steam library, prefix and Proton).
  if (!await validateGamePath(gamePath)) {
    return { ok: false, code: 'invalid-game-path', message: 'Invalid game installation path' };
  }
  return linuxSupport.grantFlatpakAccess(gamePath, { gameExecutables: CONFIG.gameExecutables, approvedGrants });
});
