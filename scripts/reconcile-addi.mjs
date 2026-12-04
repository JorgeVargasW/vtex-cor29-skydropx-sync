import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as XLSX from 'xlsx';
import '../server/loadEnv.js';
import { ensureOrganizationsAndBackfill } from '../server/organizations.js';
import { reconcileAddiSettlement } from '../server/cor29.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function getArg(argv, flag, fallback = '') {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith('--')) return argv[idx + 1];
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : fallback;
}

function xlsxToAddiCsvText(filePath) {
  XLSX.set_fs(fs);
  const wb = XLSX.readFile(filePath);
  const sheetNames = ['Resumen Total', 'Transacciones + cancelaciones'].filter((n) => wb.Sheets[n]);
  const targetSheets = sheetNames.length ? sheetNames : wb.SheetNames;
  return targetSheets
    .map((name) => XLSX.utils.sheet_to_csv(wb.Sheets[name]))
    .join('\n');
}

async function main() {
  ensureOrganizationsAndBackfill();
  const argv = process.argv.slice(2);
  const rawFile = getArg(argv, '--file', '');
  const orgId = getArg(argv, '--org', 'org-undertop');

  if (!rawFile) {
    throw new Error('Uso requerido: node scripts/reconcile-addi.mjs --file <ruta.xlsx|.csv> [--org org-undertop]');
  }

  const filePath = path.resolve(ROOT_DIR, rawFile);
  if (!fs.existsSync(filePath)) {
    throw new Error(`No existe el archivo de reporte Addi: ${filePath}`);
  }

  const ext = path.extname(filePath).toLowerCase();
  const csvText = ext === '.xlsx' || ext === '.xls'
    ? xlsxToAddiCsvText(filePath)
    : fs.readFileSync(filePath, 'utf8');

  const result = await reconcileAddiSettlement({
    csvText,
    organizationId: orgId,
  });

  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error('[reconcile-addi ERROR]', err?.stack || err?.message || err);
  process.exit(1);
});
