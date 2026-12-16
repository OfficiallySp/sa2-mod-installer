const { contextBridge, ipcRenderer } = require('electron');

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('api', {
  detectGame: () => ipcRenderer.invoke('detect-game'),
  browseGameFolder: () => ipcRenderer.invoke('browse-game-folder'),
  validateGamePath: (path) => ipcRenderer.invoke('validate-game-path', path),
  getModsList: () => ipcRenderer.invoke('get-mods-list'),
  installMods: (data) => ipcRenderer.invoke('install-mods', data),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  testApi: (modId) => ipcRenderer.invoke('test-api', modId),
  getVersion: () => ipcRenderer.invoke('get-version'),

  // Platform information (Windows vs Linux / Steam Deck)
  platform: process.platform,
  getPlatformInfo: () => ipcRenderer.invoke('get-platform-info'),
  launchModManager: (data) => ipcRenderer.invoke('launch-mod-manager', data),

  // Linux / Steam Deck: Proton prefix + Protontricks setup for SA Mod Manager
  linux: {
    getStatus: (gamePath) => ipcRenderer.invoke('linux-get-status', gamePath),
    installPrerequisites: (gamePath) => ipcRenderer.invoke('linux-install-prerequisites', gamePath),
    grantFlatpakAccess: (gamePath, grants) => ipcRenderer.invoke('linux-grant-flatpak-access', gamePath, grants),
    onTaskOutput: (callback) => {
      ipcRenderer.on('linux-task-output', (event, data) => callback(data));
    }
  },
  
  // Listen for progress updates
  onInstallProgress: (callback) => {
    ipcRenderer.on('install-progress', (event, data) => callback(data));
  },
  
  // Remove listeners
  removeAllListeners: (channel) => {
    ipcRenderer.removeAllListeners(channel);
  }
});
