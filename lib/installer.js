'use strict';

// Resilient, streaming, interruptible installation pipeline for SA2 Mod Manager
// and GameBanana mods. Coordinates network streaming, safe extraction, staging,
// transactional commits/rollback, stale temp cleanup, and cancellation.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const {
  atomicWriteFile,
  assertNoSymlinkComponents,
  renameWithRetry,
  removeWithRetry,
  replaceDirectoryAtomically,
  createWorkDir,
  cleanupStaleWorkDirs,
  detectMagicType,
  pathExists
} = require('./fs-safe');
const {
  fetchJson,
  downloadToFile,
  isAbortError,
  createAbortError
} = require('./network');
const { extractArchive } = require('./archive');
const { ensureInitialModsIni, configureModsIni } = require('./mods-ini');

const DEFAULT_GITHUB_RELEASE_URL =
  'https://api.github.com/repos/X-Hax/SA-Mod-Manager/releases/latest';
const DEFAULT_GAMEBANANA_API_BASE = 'https://gamebanana.com/apiv8/Mod';

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw createAbortError(
      signal.reason instanceof Error ? signal.reason.message : 'Installation cancelled'
    );
  }
}

// Pick the best Windows SA Mod Manager release asset from GitHub API assets.
function selectModManagerAsset(assets) {
  if (!Array.isArray(assets) || assets.length === 0) return null;

  const supportedExts = ['.zip', '.exe', '.7z'];
  const excludedPatterns = [
    /\.sha\d*$/i,
    /\.sig$/i,
    /\.asc$/i,
    /\.txt$/i,
    /\.md$/i,
    /\.tar\.gz$/i,
    /\.tgz$/i,
    /\.appimage$/i,
    /\.deb$/i,
    /\.rpm$/i,
    /\.dmg$/i,
    /linux/i,
    /macos|darwin|osx/i,
    /symbols|pdb/i,
    /source/i
  ];

  const candidates = [];
  for (const asset of assets) {
    if (!asset || typeof asset.name !== 'string' || !asset.browser_download_url) continue;
    const lower = asset.name.toLowerCase();
    const ext = supportedExts.find((e) => lower.endsWith(e));
    if (!ext) continue;
    if (excludedPatterns.some((re) => re.test(lower))) continue;

    let score = 0;
    if (lower.includes('samodmanager') || lower.includes('sa2modmanager')) score += 50;
    if (lower.includes('win') || lower.includes('windows')) score += 30;
    if (lower.includes('x64') || lower.includes('win64') || lower.includes('amd64')) score += 25;
    if (lower.includes('x86') || lower.includes('win32')) score += 10;
    if (lower.includes('arm64')) score -= 20;
    if (ext === '.zip') score += 15;
    else if (ext === '.exe') score += 12;
    else if (ext === '.7z') score += 5;

    candidates.push({ asset, score });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].asset;
}

// Select the most appropriate downloadable archive entry from GameBanana `_aFiles`.
function selectGameBananaFile(files) {
  if (!Array.isArray(files) || files.length === 0) return null;

  const withUrls = files.filter((f) => f && typeof f._sDownloadUrl === 'string' && f._sDownloadUrl.trim());
  if (withUrls.length === 0) return null;

  const active = withUrls.filter((f) => !f._bIsArchived);
  const pool = active.length > 0 ? active : withUrls;

  const archivePreferred = pool.find((f) => {
    const name = String(f._sFile || '').toLowerCase();
    return name.endsWith('.7z') || name.endsWith('.zip');
  });

  const chosen = archivePreferred || pool[0];
  const expectedSize =
    typeof chosen._nFilesize === 'number' && chosen._nFilesize > 0 ? chosen._nFilesize : null;
  const expectedMd5 =
    typeof chosen._sMd5Checksum === 'string' && /^[a-f0-9]{32}$/i.test(chosen._sMd5Checksum.trim())
      ? chosen._sMd5Checksum.trim().toLowerCase()
      : null;

  return {
    url: chosen._sDownloadUrl.trim(),
    fileName: chosen._sFile || '',
    expectedSize,
    expectedMd5,
    raw: chosen
  };
}

// If an extracted archive contains a single top-level wrapper folder, unwrap it.
async function resolvePayloadRoot(extractedDir) {
  const entries = await fsp.readdir(extractedDir, { withFileTypes: true });
  const visible = entries.filter((e) => e.name !== '__MACOSX');
  if (visible.length === 1 && visible[0].isDirectory()) {
    return path.join(extractedDir, visible[0].name);
  }
  return extractedDir;
}

async function listFilesRecursively(rootDir) {
  const results = [];
  async function walk(current, relPrefix) {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const relPath = relPrefix ? path.join(relPrefix, entry.name) : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (entry.isFile()) {
        results.push({ fullPath, relPath });
      }
    }
  }
  await walk(rootDir, '');
  return results;
}

// Choose the main mod manager executable from an extracted file list.
function findPrimaryManagerExe(files) {
  const exes = files.filter((f) => f.relPath.toLowerCase().endsWith('.exe'));
  if (exes.length === 0) return null;

  // Prefer root-level SA2ModManager.exe / SAModManager.exe, then any root-level .exe.
  const exactPreferred = exes.find((f) => {
    const base = path.basename(f.relPath).toLowerCase();
    return !f.relPath.includes(path.sep) && (base === 'sa2modmanager.exe' || base === 'samodmanager.exe');
  });
  if (exactPreferred) return exactPreferred;

  const rootExe = exes.find((f) => !f.relPath.includes(path.sep));
  if (rootExe) return rootExe;

  return exes[0];
}

// Commit a set of staged files into `destDir` with full rollback if any move fails.
async function commitStagedFilesWithRollback(fileMappings, destDir, workDir, signal) {
  const backupRoot = path.join(workDir, 'rollback');
  await fsp.mkdir(backupRoot, { recursive: true });

  const backedUp = []; // { targetPath, backupPath }
  const createdNew = []; // targetPath
  const createdDirs = []; // dirPath (not previously existing)

  const ensureDirTracked = async (dirPath) => {
    const rel = path.relative(destDir, dirPath);
    if (!rel || rel.startsWith('..')) return;
    const parts = rel.split(path.sep);
    let cur = destDir;
    for (const part of parts) {
      cur = path.join(cur, part);
      if (!(await pathExists(cur))) {
        await fsp.mkdir(cur, { recursive: true });
        createdDirs.push(cur);
      }
    }
  };

  try {
    for (let i = 0; i < fileMappings.length; i++) {
      throwIfAborted(signal);
      const { srcPath, relDest } = fileMappings[i];
      const targetPath = path.join(destDir, relDest);
      await assertNoSymlinkComponents(destDir, targetPath);
      await ensureDirTracked(path.dirname(targetPath));

      const existed = await pathExists(targetPath);
      if (existed) {
        const backupPath = path.join(backupRoot, `orig-${i}-${path.basename(targetPath)}`);
        await fsp.copyFile(targetPath, backupPath);
        backedUp.push({ targetPath, backupPath });
      } else {
        createdNew.push(targetPath);
      }

      // Move staged file into place atomically (same filesystem via workDir inside gamePath).
      try {
        await renameWithRetry(srcPath, targetPath);
      } catch (renameErr) {
        if (renameErr.code === 'EXDEV') {
          const data = await fsp.readFile(srcPath);
          await atomicWriteFile(targetPath, data, { backup: false, fsync: true });
        } else {
          throw renameErr;
        }
      }
    }
  } catch (err) {
    // Roll back overwritten files and remove newly created files on failure/abort.
    for (const { targetPath, backupPath } of backedUp.reverse()) {
      await renameWithRetry(backupPath, targetPath).catch(async () => {
        await fsp.copyFile(backupPath, targetPath).catch(() => {});
      });
    }
    for (const newPath of createdNew.reverse()) {
      await removeWithRetry(newPath).catch(() => {});
    }
    for (const newDir of createdDirs.reverse()) {
      await fsp.rmdir(newDir).catch(() => {});
    }
    throw err;
  }
}

// Download, verify, stage, and atomically install SA2 Mod Manager into `gamePath`.
async function downloadModManager(gamePath, options = {}) {
  const {
    releaseUrl = DEFAULT_GITHUB_RELEASE_URL,
    get7zaPath,
    onProgress,
    signal,
    networkOptions = {},
    logger = console
  } = options;

  throwIfAborted(signal);
  logger.log('Downloading SA2 Mod Manager from GitHub...');

  let release;
  try {
    const res = await fetchJson(releaseUrl, {
      headers: {
        Accept: 'application/vnd.github.v3+json'
      },
      signal,
      ...networkOptions
    });
    release = res.data;
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (error.statusCode === 403) {
      throw new Error('GitHub API rate limit exceeded. Please try again later.');
    }
    if (error.statusCode === 404) {
      throw new Error('SA Mod Manager repository not found. Please check the repository URL.');
    }
    throw new Error(`Failed to download SA2 Mod Manager: ${error.message}`);
  }

  if (!release || !Array.isArray(release.assets)) {
    throw new Error('Failed to download SA2 Mod Manager: Invalid release metadata from GitHub.');
  }

  logger.log(`Found SA Mod Manager ${release.tag_name || '(unknown version)'}`);

  const windowsAsset = selectModManagerAsset(release.assets);
  if (!windowsAsset) {
    throw new Error('Could not find Windows executable or archive in GitHub releases');
  }

  const expectedSize =
    typeof windowsAsset.size === 'number' && windowsAsset.size > 0 ? windowsAsset.size : null;
  logger.log(
    `Downloading ${windowsAsset.name} (${expectedSize ? `${Math.round(expectedSize / 1024 / 1024)} MB` : 'unknown size'})`
  );

  const workDir = await createWorkDir(gamePath);
  try {
    const downloadPath = path.join(workDir, 'modmanager.download');
    const digest = /^sha256:([a-f0-9]{64})$/i.exec(windowsAsset.digest || '');
    const dlResult = await downloadToFile(windowsAsset.browser_download_url, downloadPath, {
      expectedSize,
      expectedSha256: digest ? digest[1] : null,
      onProgress,
      signal,
      ...networkOptions
    });

    throwIfAborted(signal);
    const lowerName = windowsAsset.name.toLowerCase();
    const magic = await detectMagicType(downloadPath);

    if (magic.type === 'html') {
      throw new Error(
        'GitHub download returned an HTML page instead of the SA2 Mod Manager release file.'
      );
    }

    if (lowerName.endsWith('.exe') || magic.type === 'pe') {
      if (magic.type !== 'pe') {
        throw new Error(
          `Downloaded SA2 Mod Manager executable is invalid (magic: ${magic.magicHex || 'empty'})`
        );
      }
      await commitStagedFilesWithRollback(
        [{ srcPath: downloadPath, relDest: 'SA2ModManager.exe' }],
        gamePath,
        workDir,
        signal
      );
      logger.log('SA2 Mod Manager executable installed');
    } else if (
      lowerName.endsWith('.zip') ||
      lowerName.endsWith('.7z') ||
      magic.type === 'zip' ||
      magic.type === '7z'
    ) {
      logger.log('Extracting SA2 Mod Manager archive...');
      const extractedDir = path.join(workDir, 'extracted');
      await extractArchive(downloadPath, extractedDir, {
        get7zaPath,
        contentType: dlResult.headers['content-type'] || '',
        signal
      });

      const payloadRoot = await resolvePayloadRoot(extractedDir);
      const files = await listFilesRecursively(payloadRoot);
      if (files.length === 0) {
        throw new Error('SA2 Mod Manager archive extracted no files.');
      }

      const primaryExe = findPrimaryManagerExe(files);
      if (!primaryExe || (await detectMagicType(primaryExe.fullPath)).type !== 'pe') {
        throw new Error('The SA Mod Manager archive is missing a valid Windows executable.');
      }
      const mappings = [];
      for (const file of files) {
        if (file.fullPath === primaryExe.fullPath) {
          mappings.push({ srcPath: file.fullPath, relDest: 'SA2ModManager.exe' });
        } else {
          mappings.push({ srcPath: file.fullPath, relDest: file.relPath });
        }
      }

      await commitStagedFilesWithRollback(mappings, gamePath, workDir, signal);
      logger.log(`Installed ${mappings.length} SA2 Mod Manager file(s)`);
    } else {
      throw new Error(`Unsupported mod manager file format: ${lowerName}`);
    }

    // Create initial mods.ini if none exists yet (without clobbering existing config).
    await ensureInitialModsIni(gamePath);
    logger.log('SA2 Mod Manager installation completed successfully');

    return {
      tag: release.tag_name || null,
      assetName: windowsAsset.name,
      bytes: dlResult.bytes,
      resumed: dlResult.resumed
    };
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (error.message && error.message.startsWith('Failed to download SA2 Mod Manager:')) {
      throw error;
    }
    throw new Error(`Failed to download SA2 Mod Manager: ${error.message}`);
  } finally {
    await removeWithRetry(workDir).catch(() => {});
  }
}

// Download, verify, stage, and atomically install a single GameBanana mod.
async function downloadModFromGameBanana(mod, modsPath, options = {}) {
  const {
    apiBaseUrl = DEFAULT_GAMEBANANA_API_BASE,
    get7zaPath,
    onProgress,
    signal,
    networkOptions = {},
    archiveOptions = {},
    logger = console
  } = options;

  if (!mod || !mod.gameBananaId) {
    logger.log(`No GameBanana ID for ${mod ? mod.name : 'unknown mod'}, skipping download`);
    return { skipped: true };
  }

  throwIfAborted(signal);

  const apiUrl = `${apiBaseUrl}/${encodeURIComponent(String(mod.gameBananaId))}?_csvProperties=_aFiles,_sName,_idRow`;
  logger.log(`Attempting to download ${mod.name} from: ${apiUrl}`);

  let modInfoData;
  try {
    const res = await fetchJson(apiUrl, {
      signal,
      ...networkOptions
    });
    modInfoData = res.data;
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (error.statusCode === 400) {
      throw new Error(
        `Invalid mod ID ${mod.gameBananaId} for ${mod.name}. Please check the GameBanana mod ID.`
      );
    }
    if (error.statusCode === 404) {
      throw new Error(`Mod ${mod.name} (ID: ${mod.gameBananaId}) not found on GameBanana.`);
    }
    if (error.statusCode === 429) {
      throw new Error('Rate limited by GameBanana. Please try again later.');
    }
    throw new Error(`Failed to download ${mod.name}: ${error.message}`);
  }

  const fileInfo = selectGameBananaFile(modInfoData && modInfoData._aFiles);
  if (!fileInfo) {
    logger.warn(`No download files found for ${mod.name}`);
    throw new Error(`No download files available for ${mod.name}`);
  }

  logger.log(`Download URL found for ${mod.name}: ${fileInfo.url}`);

  // Keep temp staging inside modsPath so the final directory swap is same-filesystem atomic.
  const workDir = await createWorkDir(modsPath);
  try {
    const downloadPath = path.join(workDir, 'mod.archive');
    const dlResult = await downloadToFile(fileInfo.url, downloadPath, {
      expectedSize: fileInfo.expectedSize,
      expectedMd5: fileInfo.expectedMd5,
      onProgress,
      signal,
      ...networkOptions
    });

    throwIfAborted(signal);
    logger.log(`Downloaded ${dlResult.bytes} bytes for ${mod.name}`);

    const stagingDir = path.join(workDir, 'extracted');
    logger.log(`Extracting ${mod.name}...`);
    const extractResult = await extractArchive(downloadPath, stagingDir, {
      get7zaPath,
      contentType: dlResult.headers['content-type'] || '',
      signal,
      ...archiveOptions
    });

    const extractedEntries = await fsp.readdir(stagingDir);
    if (extractedEntries.length === 0) {
      throw new Error(`Archive for ${mod.name} extracted no files.`);
    }

    throwIfAborted(signal);

    // Atomically swap staged directory into mods/<mod.id> (preserving any
    // previously working mod version if the swap fails).
    const modFolder = path.join(modsPath, mod.id);
    // SASDL and other GameBanana downloads already contain a mod folder.
    // Install its contents directly so SA Mod Manager sees mods/<id>/mod.ini.
    // Preserve a single data directory when it isn't a mod wrapper.
    const inner = await resolvePayloadRoot(stagingDir);
    const wrapped = inner !== stagingDir && (await fsp.readdir(inner, { withFileTypes: true }))
      .some((entry) => entry.isFile() && entry.name.toLowerCase() === 'mod.ini');
    await replaceDirectoryAtomically(wrapped ? inner : stagingDir, modFolder);

    logger.log(`Successfully installed ${mod.name}`);
    return {
      skipped: false,
      modId: mod.id,
      bytes: dlResult.bytes,
      format: extractResult.format,
      resumed: dlResult.resumed
    };
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (error.message && error.message.startsWith(`Failed to download ${mod.name}:`)) {
      throw error;
    }
    throw new Error(`Failed to download ${mod.name}: ${error.message}`);
  } finally {
    await removeWithRetry(workDir).catch(() => {});
  }
}

// Safe progress emitter that never throws if the renderer window closed.
function createSafeProgressEmitter(onProgress) {
  return (payload) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress(payload);
    } catch {
      // Ignore destroyed webContents / listener errors.
    }
  };
}

// Run a complete installation with weighted progress, stale-temp cleanup,
// cancellation support, and safe mods.ini configuration.
async function runInstallation(params) {
  const {
    gamePath,
    selectedMods,
    modsList,
    defaultModsPath = 'mods',
    get7zaPath,
    onProgress,
    signal,
    releaseUrl,
    apiBaseUrl,
    networkOptions,
    archiveOptions,
    logger = console
  } = params;

  const emit = createSafeProgressEmitter(onProgress);
  throwIfAborted(signal);

  const modsPath = path.join(gamePath, defaultModsPath);
  await fsp.mkdir(modsPath, { recursive: true });

  // Best-effort cleanup of stale temp directories from previous hard crashes.
  await cleanupStaleWorkDirs(gamePath).catch(() => {});
  await cleanupStaleWorkDirs(modsPath).catch(() => {});

  // Deduplicate selected mods and resolve against modsList.
  const uniqueModIds = [];
  const seen = new Set();
  for (const id of selectedMods) {
    if (typeof id !== 'string' || seen.has(id)) continue;
    seen.add(id);
    uniqueModIds.push(id);
  }

  const resolvedMods = uniqueModIds
    .map((id) => modsList.find((m) => m.id === id))
    .filter(Boolean);

  // Total weighted steps: 1 for SA2 Mod Manager + 1 for each selected mod + configuration.
  const totalUnits = 1 + resolvedMods.length;
  const toOverallPercent = (completedUnits, currentUnitFraction = 0) => {
    const raw = ((completedUnits + Math.max(0, Math.min(1, currentUnitFraction))) / totalUnits) * 95;
    return Math.max(0, Math.min(95, Math.round(raw)));
  };

  // Step 1: Mod Manager
  emit({
    status: 'downloading',
    message: 'Downloading SA2 Mod Manager...',
    progress: 0
  });

  await downloadModManager(gamePath, {
    releaseUrl,
    get7zaPath,
    signal,
    networkOptions,
    logger,
    onProgress: (p) => {
      const frac = p.percent !== null ? p.percent / 100 : 0;
      emit({
        status: 'downloading',
        message:
          p.percent !== null
            ? `Downloading SA2 Mod Manager... (${p.percent}%)`
            : 'Downloading SA2 Mod Manager...',
        progress: toOverallPercent(0, frac)
      });
    }
  });

  // Step 2: Selected mods
  let completedUnits = 1;
  for (const mod of resolvedMods) {
    throwIfAborted(signal);

    emit({
      status: 'downloading',
      message: `Downloading ${mod.name}...`,
      progress: toOverallPercent(completedUnits, 0)
    });

    if (mod.id === 'sa2_mod_loader') {
      logger.log(`Skipping separate download for ${mod.name} - included with mod manager`);
    } else if (mod.gameBananaId) {
      await downloadModFromGameBanana(mod, modsPath, {
        apiBaseUrl,
        get7zaPath,
        signal,
        networkOptions,
        archiveOptions,
        logger,
        onProgress: (p) => {
          const frac = p.percent !== null ? p.percent / 100 : 0;
          emit({
            status: 'downloading',
            message:
              p.percent !== null
                ? `Downloading ${mod.name}... (${p.percent}%)`
                : `Downloading ${mod.name}...`,
            progress: toOverallPercent(completedUnits, frac * 0.85)
          });
        }
      });
    } else {
      logger.log(`No download method configured for ${mod.name}, skipping`);
    }

    completedUnits++;
    emit({
      status: 'installing',
      message: `Installed ${mod.name}`,
      progress: toOverallPercent(completedUnits, 0)
    });
  }

  // Step 3: Configure mods.ini atomically
  throwIfAborted(signal);
  emit({
    status: 'configuring',
    message: 'Configuring mods...',
    progress: 98
  });

  await configureModsIni(gamePath, uniqueModIds, modsList);

  emit({
    status: 'configuring',
    message: 'Configuration saved.',
    progress: 100
  });

  return { success: true, installedMods: resolvedMods.map((m) => m.id) };
}

// Coordinator ensuring only one installation runs at a time and supporting
// clean cancellation when the window closes or the app quits.
function createInstallCoordinator() {
  let activeController = null;

  return {
    isRunning() {
      return activeController !== null;
    },

    cancel(reason = 'Installation cancelled') {
      if (activeController && !activeController.signal.aborted) {
        activeController.abort(new Error(reason));
        return true;
      }
      return false;
    },

    async start(params) {
      if (activeController) {
        return {
          success: false,
          code: 'INSTALL_IN_PROGRESS',
          error: 'An installation is already in progress.'
        };
      }

      const controller = new AbortController();
      activeController = controller;

      // Forward external signal if caller provided one.
      let onExternalAbort = null;
      if (params.signal) {
        if (params.signal.aborted) {
          controller.abort(params.signal.reason);
        } else {
          onExternalAbort = () => controller.abort(params.signal.reason);
          params.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      try {
        return await runInstallation({
          ...params,
          signal: controller.signal
        });
      } catch (err) {
        if (isAbortError(err)) {
          return {
            success: false,
            cancelled: true,
            error: err.message || 'Installation cancelled'
          };
        }
        return {
          success: false,
          error: err.message
        };
      } finally {
        if (params.signal && onExternalAbort) {
          params.signal.removeEventListener('abort', onExternalAbort);
        }
        if (activeController === controller) {
          activeController = null;
        }
      }
    }
  };
}

module.exports = {
  DEFAULT_GITHUB_RELEASE_URL,
  DEFAULT_GAMEBANANA_API_BASE,
  selectModManagerAsset,
  selectGameBananaFile,
  resolvePayloadRoot,
  findPrimaryManagerExe,
  downloadModManager,
  downloadModFromGameBanana,
  runInstallation,
  createInstallCoordinator
};
