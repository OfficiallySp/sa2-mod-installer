'use strict';

// Cross-platform, corruption-resistant mods.ini parser, merger, and atomic writer.
// Preserves user settings in [Main], [ModManager], custom sections, and custom
// enabled mods; handles UTF-8 BOM, CRLF/LF line endings, and case-insensitive
// filename lookup on Linux; writes atomically with fsync and `.bak` backup.

const fsp = require('fs').promises;
const { atomicWriteFile, findExistingFileCI } = require('./fs-safe');

function sanitizeIniLineValue(value) {
  return String(value ?? '').replace(/[\r\n\0]+/g, ' ').trim();
}

function sanitizeSectionName(name) {
  return String(name ?? '').replace(/[\r\n\0[\]]+/g, '').trim();
}

function detectEol(text, fallback = '\n') {
  if (!text) return fallback;
  const crlfCount = (text.match(/\r\n/g) || []).length;
  const lfOnlyCount = (text.match(/(?<!\r)\n/g) || []).length;
  if (crlfCount === 0 && lfOnlyCount === 0) return fallback;
  return crlfCount >= lfOnlyCount ? '\r\n' : '\n';
}

// Parse an INI file into an ordered Map<sectionName, Map<key, value>>.
// Handles UTF-8 BOM, CRLF/LF, comments (`;` and `#`), and values containing `=`.
function parseIni(rawText) {
  const sections = new Map();
  if (!rawText || typeof rawText !== 'string') {
    return { sections, eol: '\n' };
  }

  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const eol = detectEol(text, '\n');
  const lines = text.split(/\r?\n/);

  let currentSection = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) {
      continue;
    }

    if (trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length >= 2) {
      const name = trimmed.slice(1, -1).trim();
      if (!name) continue;
      if (!sections.has(name)) {
        sections.set(name, new Map());
      }
      currentSection = sections.get(name);
      continue;
    }

    const eqIndex = trimmed.indexOf('=');
    if (eqIndex > 0 && currentSection) {
      const key = trimmed.slice(0, eqIndex).trim();
      const value = trimmed.slice(eqIndex + 1).trim();
      if (key) {
        currentSection.set(key, value);
      }
    }
  }

  return { sections, eol };
}

function getSectionCI(sections, targetName) {
  if (sections.has(targetName)) {
    return { name: targetName, entries: sections.get(targetName) };
  }
  const lower = targetName.toLowerCase();
  for (const [name, entries] of sections.entries()) {
    if (name.toLowerCase() === lower) {
      return { name, entries };
    }
  }
  return null;
}

function getKeyCI(entries, targetKey) {
  if (!entries) return null;
  if (entries.has(targetKey)) {
    return { key: targetKey, value: entries.get(targetKey) };
  }
  const lower = targetKey.toLowerCase();
  for (const [key, value] of entries.entries()) {
    if (key.toLowerCase() === lower) {
      return { key, value };
    }
  }
  return null;
}

function parseEnabledList(raw) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

// Merge `selectedMods` into existing `mods.ini` text while preserving:
// - Existing [ModManager] and [Main] settings (e.g., Theme, UpdateCheck, etc.)
// - Any user-installed custom mods already enabled in EnabledMods
// - Existing custom keys inside selected mod sections
// - All other sections present in the file
function mergeModsIni(existingText, selectedMods, modsList, options = {}) {
  const defaultEol = options.eol || (options.platform === 'win32' ? '\r\n' : '\n');
  const parsed = parseIni(existingText);
  const eol = existingText ? parsed.eol : defaultEol;

  const modsById = new Map();
  for (const mod of modsList || []) {
    if (mod && mod.id) modsById.set(mod.id, mod);
  }

  // Deduplicate selected mods against known modsList.
  const selectedKnownIds = [];
  const selectedSet = new Set();
  for (const rawId of selectedMods || []) {
    if (typeof rawId !== 'string') continue;
    if (!modsById.has(rawId) || selectedSet.has(rawId)) continue;
    selectedSet.add(rawId);
    selectedKnownIds.push(rawId);
  }

  // Gather existing enabled mods from [ModManager] (and fallback [Main]) so
  // user-installed custom mods (not managed by MODS_LIST) are preserved.
  const existingManager = getSectionCI(parsed.sections, 'ModManager');
  const existingMain = getSectionCI(parsed.sections, 'Main');

  const priorEnabled = [];
  const priorSeen = new Set();
  for (const sec of [existingManager, existingMain]) {
    const found = sec ? getKeyCI(sec.entries, 'EnabledMods') : null;
    if (!found) continue;
    for (const id of parseEnabledList(found.value)) {
      if (!priorSeen.has(id)) {
        priorSeen.add(id);
        priorEnabled.push(id);
      }
    }
  }

  // Final enabled list: selected managed mods + previously enabled custom mods.
  const finalEnabled = [...selectedKnownIds];
  const finalEnabledSet = new Set(finalEnabled);
  for (const id of priorEnabled) {
    if (!modsById.has(id) && !finalEnabledSet.has(id)) {
      finalEnabledSet.add(id);
      finalEnabled.push(id);
    }
  }

  // Build ordered output sections.
  const outSections = new Map();

  // 1. [ModManager] - always first, preserving existing keys (e.g., Theme=Dark).
  const modManagerEntries = new Map();
  modManagerEntries.set('EnabledMods', finalEnabled.join(','));
  if (existingManager) {
    for (const [k, v] of existingManager.entries.entries()) {
      if (k.toLowerCase() !== 'enabledmods') {
        modManagerEntries.set(k, v);
      }
    }
  }
  outSections.set('ModManager', modManagerEntries);

  // 2. [Main] - preserve existing [Main] settings (e.g., UpdateCheck=1), dropping
  //    stale/duplicate EnabledMods if it came from our initial template.
  if (existingMain) {
    const mainEntries = new Map();
    for (const [k, v] of existingMain.entries.entries()) {
      if (k.toLowerCase() === 'enabledmods') continue;
      mainEntries.set(k, v);
    }
    if (mainEntries.size > 0) {
      outSections.set('Main', mainEntries);
    }
  }

  // Track which existing sections have already been emitted.
  const consumedSections = new Set();
  if (existingManager) consumedSections.add(existingManager.name);
  if (existingMain) consumedSections.add(existingMain.name);

  // 3. Selected mod sections - set Name & Enabled=1 while preserving existing keys.
  for (const modId of selectedKnownIds) {
    const mod = modsById.get(modId);
    const entries = new Map();
    entries.set('Name', sanitizeIniLineValue(mod.name));
    entries.set('Enabled', '1');

    const existingSec = getSectionCI(parsed.sections, modId);
    if (existingSec) {
      consumedSections.add(existingSec.name);
      for (const [k, v] of existingSec.entries.entries()) {
        const lower = k.toLowerCase();
        if (lower !== 'name' && lower !== 'enabled') {
          entries.set(k, v);
        }
      }
    }
    outSections.set(modId, entries);
  }

  // 4. Preserve all other existing sections (unselected mods, user sections, etc.).
  for (const [secName, secEntries] of parsed.sections.entries()) {
    if (consumedSections.has(secName)) continue;
    const copy = new Map();
    for (const [k, v] of secEntries.entries()) {
      copy.set(k, v);
    }
    outSections.set(secName, copy);
  }

  // Serialize cleanly.
  const blocks = [];
  for (const [secName, entries] of outSections.entries()) {
    const safeSec = sanitizeSectionName(secName);
    if (!safeSec) continue;
    const lines = [`[${safeSec}]`];
    for (const [k, v] of entries.entries()) {
      const safeKey = sanitizeIniLineValue(k).replace(/=/g, '');
      if (!safeKey) continue;
      lines.push(`${safeKey}=${sanitizeIniLineValue(v)}`);
    }
    blocks.push(lines.join(eol));
  }

  return blocks.join(eol + eol) + eol;
}

// Create an initial mods.ini if none exists yet (case-insensitive check on Linux).
async function ensureInitialModsIni(gamePath, options = {}) {
  const eol = options.eol || (options.platform === 'win32' ? '\r\n' : '\n');
  const configPath = await findExistingFileCI(gamePath, 'mods.ini');
  try {
    await fsp.access(configPath);
    return { path: configPath, created: false };
  } catch {
    // Does not exist yet; create atomically.
  }

  const initialContent = [
    '; SA2 Mods Configuration',
    '[ModManager]',
    'EnabledMods=',
    'Theme=Dark',
    '',
    '[Main]',
    'UpdateCheck=1',
    ''
  ].join(eol);

  await atomicWriteFile(configPath, initialContent, {
    encoding: 'utf8',
    backup: false,
    fsync: true
  });
  return { path: configPath, created: true };
}

// Read, merge, back up, and atomically write mods.ini inside `gamePath`.
async function configureModsIni(gamePath, selectedMods, modsList, options = {}) {
  const configPath = await findExistingFileCI(gamePath, 'mods.ini');

  let existingConfig = '';
  let hadExisting = false;
  try {
    existingConfig = await fsp.readFile(configPath, 'utf8');
    hadExisting = true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error(`Unable to read existing mods.ini at ${configPath}: ${err.message}`);
    }
  }

  const merged = mergeModsIni(existingConfig, selectedMods, modsList, {
    platform: options.platform || process.platform,
    eol: options.eol
  });

  await atomicWriteFile(configPath, merged, {
    encoding: 'utf8',
    backup: hadExisting,
    fsync: true
  });

  return { path: configPath, backedUp: hadExisting };
}

module.exports = {
  parseIni,
  mergeModsIni,
  ensureInitialModsIni,
  configureModsIni
};
