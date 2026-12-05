import { pool } from '../db.js';

let spinColumn = null;
export async function hasSpinColumn() {
  if (spinColumn === true) return true;
  try {
    const r = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'products' AND column_name = 'spin_images' LIMIT 1`);
    spinColumn = r.rows.length > 0;
  } catch { spinColumn = false; }
  return spinColumn;
}

export const MIN_SPIN_FRAMES = 8;
export const MAX_SPIN_FRAMES = 72;

// A spin set is 8-72 https image URLs, in rotation order. Returns the cleaned array, null (to clear), or undefined (invalid).
export function cleanSpinImages(value) {
  if (value === null || value === '') return null;
  if (!Array.isArray(value)) return undefined;
  const urls = value.map((u) => String(u || '').trim()).filter(Boolean);
  if (urls.length === 0) return null;
  if (urls.length < MIN_SPIN_FRAMES || urls.length > MAX_SPIN_FRAMES) return undefined;
  for (const u of urls) {
    try { if (new URL(u).protocol !== 'https:') return undefined; } catch { return undefined; }
  }
  return urls;
}

let modelColumn = null;
export async function hasModelColumn() {
  if (modelColumn === true) return true;
  try {
    const r = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'products' AND column_name = 'model_url' LIMIT 1`);
    modelColumn = r.rows.length > 0;
  } catch { modelColumn = false; }
  return modelColumn;
}

// A 3D model is one https link to a .glb or .gltf file. Returns the link, null (to clear), or undefined (invalid).
export function cleanModelUrl(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const raw = String(value).trim();
  if (raw.length > 500) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return undefined;
    if (!/\.(glb|gltf)$/i.test(u.pathname)) return undefined;
    return u.toString();
  } catch { return undefined; }
}
