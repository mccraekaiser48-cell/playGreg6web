// Local asset store: lets a visitor supply their own build artifacts from disk
// and keeps them in the Origin Private File System (OPFS) instead of the repo.
// `coi-serviceworker.js` serves these files back at the ./dist/<name> URLs the
// loader already requests, so no server and no rebuild is required.
//
// Nothing here touches the network and nothing is uploaded: files stay in this
// browser profile on this device, and any visitor can clear them again.

export const LOCAL_ASSET_DIR = '.playgta6-local';
export const LOCAL_ASSET_STORE_VERSION = 1;

const ACCEPTED_EXTENSIONS = ['.json', '.wasm', '.js', '.mjs', '.bin', '.pgpack', '.pack'];

function opfsRoot() {
  if (typeof navigator === 'undefined' || !navigator.storage) return null;
  if (typeof navigator.storage.getDirectory !== 'function') return null;
  return navigator.storage.getDirectory();
}

export function opfsSupported() {
  return typeof navigator !== 'undefined' && Boolean(navigator.storage) &&
    typeof navigator.storage.getDirectory === 'function';
}

export function isAcceptedAssetName(name) {
  const lower = String(name || '').toLowerCase();
  return ACCEPTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Plain filesystem picker; falls back to a hidden <input type="file"> for browsers without the API. */
export async function pickLocalFiles() {
  if (typeof window !== 'undefined' && typeof window.showOpenFilePicker === 'function') {
    try {
      const handles = await window.showOpenFilePicker({ multiple: true });
      const files = [];
      for (const handle of handles) {
        files.push(await handle.getFile());
      }
      return files;
    } catch (error) {
      // AbortError == the user cancelled; anything else falls through to the input picker.
      if (error && error.name === 'AbortError') return [];
    }
  }
  return pickWithInputElement();
}

function pickWithInputElement() {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') {
      resolve([]);
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = ACCEPTED_EXTENSIONS.join(',');
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    let settled = false;
    const finish = (files) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => finish(Array.from(input.files || [])));
    input.addEventListener('cancel', () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

async function assetDir({ create = false } = {}) {
  const root = await opfsRoot();
  if (!root) throw new Error('OPFS is unavailable in this browser');
  return root.getDirectoryHandle(LOCAL_ASSET_DIR, { create });
}

/**
 * Store picked files in OPFS.
 * @param {File[]} files
 * @returns {Promise<{saved: Array<{name: string, bytes: number}>, skipped: Array<{name: string, reason: string}>}>}
 */
export async function saveLocalAssets(files) {
  const saved = [];
  const skipped = [];
  if (!opfsSupported()) {
    throw new Error('OPFS is unavailable in this browser, so local files cannot be stored');
  }
  const dir = await assetDir({ create: true });
  for (const file of files || []) {
    const name = String(file && file.name ? file.name : '').trim();
    if (!name) continue;
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      skipped.push({ name, reason: 'unsafe file name' });
      continue;
    }
    if (!isAcceptedAssetName(name)) {
      skipped.push({ name, reason: 'unsupported extension' });
      continue;
    }
    try {
      const handle = await dir.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(file);
      await writable.close();
      saved.push({ name, bytes: file.size });
    } catch (error) {
      skipped.push({ name, reason: error && error.message ? error.message : String(error) });
    }
  }
  return { saved, skipped };
}

/** @returns {Promise<Array<{name: string, bytes: number}>>} */
export async function listLocalAssets() {
  if (!opfsSupported()) return [];
  let dir;
  try {
    dir = await assetDir({ create: false });
  } catch {
    return [];
  }
  const assets = [];
  for await (const [name, handle] of dir.entries()) {
    if (!handle || handle.kind !== 'file') continue;
    try {
      const file = await handle.getFile();
      assets.push({ name, bytes: file.size });
    } catch {
      assets.push({ name, bytes: 0 });
    }
  }
  assets.sort((a, b) => a.name.localeCompare(b.name));
  return assets;
}

export async function clearLocalAssets() {
  if (!opfsSupported()) return 0;
  const root = await opfsRoot();
  if (!root || typeof root.removeEntry !== 'function') return 0;
  try {
    await root.removeEntry(LOCAL_ASSET_DIR, { recursive: true });
    return 1;
  } catch {
    return 0;
  }
}

/** Absolute URL the loader/browser will see for a stored asset (served by the service worker). */
export function localAssetUrl(name) {
  const base = typeof document !== 'undefined' ? document.baseURI : '';
  return new URL(`./dist/${encodeURIComponent(name)}`, base).href;
}
