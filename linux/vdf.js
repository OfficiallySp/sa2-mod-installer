'use strict';

// Minimal, tolerant parser for Valve's text KeyValues format (VDF/ACF), as
// used by Steam's libraryfolders.vdf and appmanifest_*.acf files.
//
// - Keys and values may be quoted ("...") or bare tokens.
// - Supports the escape sequences Steam writes: \\ \" \n \t \r.
// - Skips // line comments and [$CONDITIONAL] tags.
// - Never throws on malformed input: it returns whatever it managed to parse,
//   because a half-written Steam file must not break game detection.

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseVdf(text) {
  const root = {};
  if (typeof text !== 'string' || text.length === 0) return root;

  // Strip a UTF-8 BOM if present.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const n = text.length;
  const stack = [root];
  let i = 0;
  let pendingKey = null;

  const isWs = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';

  while (i < n) {
    const c = text[i];

    if (isWs(c)) { i++; continue; }

    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }

    if (c === '[') {
      // Conditional such as [$WIN32] - ignored.
      const end = text.indexOf(']', i);
      i = end === -1 ? n : end + 1;
      continue;
    }

    const current = stack[stack.length - 1];

    if (c === '{') {
      i++;
      if (pendingKey === null) continue; // stray brace: ignore
      if (UNSAFE_KEYS.has(pendingKey)) {
        // Parse the block into a throwaway object so a crafted file cannot
        // reach Object.prototype.
        stack.push({});
        pendingKey = null;
        continue;
      }
      let obj = Object.prototype.hasOwnProperty.call(current, pendingKey) ? current[pendingKey] : undefined;
      if (!obj || typeof obj !== 'object') {
        obj = {};
        current[pendingKey] = obj;
      }
      stack.push(obj);
      pendingKey = null;
      continue;
    }

    if (c === '}') {
      i++;
      pendingKey = null;
      if (stack.length > 1) stack.pop();
      continue;
    }

    let token = '';
    if (c === '"') {
      i++;
      while (i < n && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < n) {
          const e = text[i + 1];
          if (e === 'n') token += '\n';
          else if (e === 't') token += '\t';
          else if (e === 'r') token += '\r';
          else token += e; // \\ and \" and anything else
          i += 2;
        } else {
          token += text[i++];
        }
      }
      i++; // closing quote (or past end)
    } else {
      while (i < n && !isWs(text[i]) && text[i] !== '{' && text[i] !== '}' && text[i] !== '"') {
        token += text[i++];
      }
    }

    if (pendingKey === null) {
      pendingKey = token;
    } else {
      if (!UNSAFE_KEYS.has(pendingKey)) current[pendingKey] = token;
      pendingKey = null;
    }
  }

  return root;
}

// Steam is inconsistent about key casing ("LibraryFolders" vs
// "libraryfolders", "installdir" vs "InstallDir"), so look keys up
// case-insensitively.
function getKeyCI(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  const lower = key.toLowerCase();
  for (const k of Object.keys(obj)) {
    if (k.toLowerCase() === lower) return obj[k];
  }
  return undefined;
}

module.exports = { parseVdf, getKeyCI };
