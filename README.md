# VTEX + COR29 + Skydropx + Addi + Google Sheets Sync

Paquete standalone con las funciones de sincronización de pedidos, guías, pagos de Addi, creación anti-duplicados de borradores en COR29 y notificación de factura única en VTEX, pensado para clonarse y ejecutarse desde otro agente de IA.

## 1. Instalación rápida

```bash
git clone https://github.com/JorgeVargasW/vtex-cor29-skydropx-sync.git
cd vtex-cor29-skydropx-sync
npm install
cp .env.example .env
```

Completa en `.env` las credenciales de:
- **VTEX (`undertop017`):** `VTEX_UNDERTOP017_APPKEY` y `VTEX_UNDERTOP017_APPTOKEN`
- **COR29 (`org-undertop`):** `COR29_UNDERTOP017_API_URL` y `COR29_UNDERTOP017_API_TOKEN`
- **Skydropx (`app.skydropx.com`):** `SKYDROPX_ACCOUNT_EMAIL`, `SKYDROPX_CLIENT_ID` y `SKYDROPX_CLIENT_SECRET`
- **Google Sheets CLI (`gsheets`):** tener el plugin/CLI `gsheets` autenticado con permisos de edición sobre la hoja.

Verifica la sintaxis de todos los módulos:

```bash
npm run check
```

## 2. Flujo de sincronización periódica (cada 2 horas)

El flujo completo sincroniza VTEX `undertop017` (pedidos + historial de correos de guía), Skydropx (guías, costos, estados y omisión de canceladas), COR29 (solo `BORRADOR`, verificación anti-duplicados) y la hoja `Gestion Pedidos` en Google Sheets (incluyendo la columna `H` `Pago de Addi`).

1. **Exportar la hoja viva a CSV:**
   ```bash
   gsheets readonly export <SPREADSHEET_ID> server/data/sync-cache/sheet-live.csv --format csv --sheet "Gestion Pedidos"
   ```
2. **Ejecutar la sincronización incremental:**
   ```bash
   npm run sync:orders
   ```
   Flags opcionales: `--dry-run`, `--no-drafts`, `--sheet-csv <ruta>`, `--batch-out <ruta>`, `--report-out <ruta>`.
3. **Revisar el reporte generado:** leer `server/data/sync-cache/sync-last-report.json`.
4. **Aplicar cambios en Google Sheets (si `batchOpsCount > 0`):**
   ```bash
   gsheets mutate batch <SPREADSHEET_ID> --file server/data/sync-cache/gsheets-batch.json
   ```
5. **Expandir la tabla estructurada (si `newRowsCount > 0`):**
   ```bash
   gsheets mutate update-table <SPREADSHEET_ID> "Gestion Pedidos" "<tableRange>"
   ```

### Plantilla de prompt para automatización en otro agente de IA (cron cada 2h)

```text
Ejecuta la sincronización programada de VTEX, Skydropx, COR29 y Google Sheets 'Gestion Pedidos':
1. gsheets readonly export <SPREADSHEET_ID> server/data/sync-cache/sheet-live.csv --format csv --sheet "Gestion Pedidos"
2. npm run sync:orders
3. Lee server/data/sync-cache/sync-last-report.json. Si hay error de auth en COR29 (cor29Ok=false), detén la creación de borradores y repórtalo.
4. Si batchOpsCount > 0, ejecuta: gsheets mutate batch <SPREADSHEET_ID> --file server/data/sync-cache/gsheets-batch.json
5. Si newRowsCount > 0, ejecuta: gsheets mutate update-table <SPREADSHEET_ID> "Gestion Pedidos" "<tableRange>"
6. Reporta un resumen conciso (pedidos nuevos, borradores creados, guías actualizadas y guías Skydropx sin coincidencia).
Reglas: NUNCA emitir facturas/notas crédito ante DIAN automáticamente; NUNCA usar comandos destructivos en Google Sheets (delete-sheet, delete-rows, clear).
```

## 3. Notificar "Enviar una sola factura" en VTEX

Script con **modo `DRY_RUN` por defecto** (`scripts/vtex-invoice-order.mjs`) y 5 candados obligatorios:
1. Exige que el pedido exista en `sheet-live.csv` con `Guia`, `Transportadora` y `Factura` en estado `Emitida FEXXX`.
2. Valida en vivo en COR29 que el folio esté en estado `ACEPTADA_DIAN` (o `ACEPTADA`) y coincida con el NIT del comprador.
3. Valida en vivo en VTEX que el pedido esté en `ready-for-handling` o `handling` y sin paquetes `Output` previos.
4. Construye el payload único con `type: "Output"` y `invoiceValue === order.value`.
5. Solo ejecuta los `POST` (`start-handling` si aplica + `/invoice`) cuando se pasa `--execute`.

```bash
# 1) Validar primero (Dry-run, no modifica VTEX):
npm run vtex:invoice -- --order MKT-XXXXXXXXXXXXXXXX-01

# 2) Ejecutar en VTEX cuando ya esté confirmado:
npm run vtex:invoice -- --order MKT-XXXXXXXXXXXXXXXX-01 --execute
```

## 4. Conciliar reportes de pago Addi (`.xlsx` o `.csv`)

Registra pagos y cancelaciones de Addi en `server/data/db.json` (para que la siguiente corrida de `sync:orders` actualice automáticamente la columna `Pago de Addi` en Google Sheets):

```bash
npm run reconcile:addi -- --file ./ruta/reporte-addi.xlsx
```

## 5. Reglas de seguridad y buenas prácticas

- **Cero emisiones automáticas ante la DIAN:** `sync:orders` y `reconcile:addi` solo crean borradores (`BORRADOR` con `autoIssue: false`). Nunca llaman `emitir_factura` ni `emitir_nota_credito`.
- **Cero duplicados:** se verifica en COR29 (`BORRADOR` y `ACEPTADA_DIAN`), paquetes de VTEX y folios ya registrados en Google Sheets antes de crear cualquier borrador o factura.
- **Preservación de formato en Google Sheets:**
  - Las guías que empiezan por `0` (ej. ENVIA `014...`) se escriben prefijadas con `'` (`'014...`) para no perder el cero inicial.
  - Los costos en la columna `E` diligenciados manualmente no se sobrescriben.
  - El parser CSV conserva filas vacías intermedias para no desplazar números de fila en `Gestion Pedidos`.
  - Nunca ejecutar `delete-sheet`, `delete-rows` ni `clear`.
