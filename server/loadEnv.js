import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function parseEnvLine(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line || line.startsWith('#')) return null;

  const normalized = line.startsWith('export ') ? line.slice(7).trim() : line;
  const eqIdx = normalized.indexOf('=');
  if (eqIdx <= 0) return null;

  const key = normalized.slice(0, eqIdx).trim();
  if (!key) return null;

  let value = normalized.slice(eqIdx + 1).trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  } else {
    const hashIdx = value.indexOf(' #');
    if (hashIdx !== -1) {
      value = value.slice(0, hashIdx).trim();
    }
  }

  return { key, value };
}

export function loadEnvFile(customPath) {
  const candidates = customPath
    ? [customPath]
    : [
        path.join(ROOT_DIR, '.env'),
        ...(process.env.APP_ENV === 'production' ? [path.join(ROOT_DIR, '.env.production')] : []),
      ];

  for (const filePath of candidates) {
    if (!filePath || !fs.existsSync(filePath)) continue;
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      for (const rawLine of content.split(/\r?\n/)) {
        const parsed = parseEnvLine(rawLine);
        if (!parsed) continue;
        if (process.env[parsed.key] === undefined) {
          process.env[parsed.key] = parsed.value;
        }
      }
      break;
    } catch {
      // Silencio seguro si no se puede leer .env
    }
  }
}

loadEnvFile();
