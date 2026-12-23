# 3PL Loader (Automation Loader)

Turns the 3PL template export + the recipients' phone numbers into one
`.xlsx` with **one sheet, `LOADER JNE`**: the **Loader JNE layout**, i.e.
exactly the 34 columns, in order, of the Data Warrior sheets "Sukaraja" /
"Loader Rajapolah  Ciawi" (see [below](#result-3pl--data-warrior-jne-layout)),
followed by one extra column, **KETERANGAN ISSUE**, at the edge (why a resi is red;
empty for valid rows — see [Issue notes](#issue-notes-keterangan-issue--column-keterangan-issue)).
The same file is produced by file mode, API jobs and history re-downloads.

The rules below first build intermediate rows (the "TAMPILAN FINAL" shape:
Resi, Berat, Berat Asli … CUST ID). That shape is **not exported**; it is
only the input of `server/loader/jne.js`.

UI: **Data Center → 3PL Loader** (`/ops/kodepos-loader`).

## Two modes (phone number source)

| Mode | Files | Phone numbers from |
|---|---|---|
| **Upload rechecked file** | 3PL template + rechecked Excel | The Excel exported by Number Rechecking (matched by Resi) |
| **Recheck automatically (API)** | 3PL template only | SiCepat `awbDetail`, one lookup per unique Resi, run as a server job |

API mode uses the **existing rechecker token system**: the Bearer Token,
X-Permission-Token and User ID entered in *Number Rechecking → Settings*
(browser `localStorage`). The browser sends them with the start/resume
request (`Authorization`, `x-permission-token`, body `sicepatUserId`). The
server keeps them **only in the job's memory** and wipes them when the
lookups stop. **They are never written to the DB, the audit trail or logs.**
There is no SiCepat account/credential table.

When the token expires mid-job (SiCepat 401/403) the job is **paused**:
the AWBs that already finished are kept. Update the token in Rechecker
Settings, then click *Resume with current token*. Only the remaining AWBs are
looked up again.

Flow: **pre-check** (server, no API call) → job (`running`) → `processing`
(building the file) → `done` (the file downloads automatically). The other
end states are `paused`, `cancelled`, `failed`, and `interrupted` (the server
restarted mid-job). Each user can have one active job at a time.

The pre-check reports:

- **Errors** (cannot start): missing required columns, no data rows.
- **Warnings** (start needs "Continue anyway"): duplicate Resi (looked up once),
  rows without Resi, kecamatan missing or ambiguous after the Kota_Tujuan →
  wilayah mapping, unknown COD values.
- **Notices** (information only, never blocking): empty cells, empty columns
  and blank rows (see [Empty data](#empty-data-warnings)), and the rows whose
  KOTA PENERIMA will fall back to Kota_Tujuan.

The client is `server/recheck/sicepatClient.js`, shared with
`/api/recheck/awb-detail`. The queue is `server/recheck/queue.js`:
concurrency 1–3, a delay between lookups, and retries on 429/5xx/network
errors with backoff (1 s, or 5 s for 429, doubling up to 30 s). A 404 is not
retried.

| Env | Default | |
|---|---|---|
| `LOADER_RECHECK_CONCURRENCY` | 2 | parallel lookups (clamped 1–3) |
| `LOADER_RECHECK_DELAY_MS` | 400 | pause per worker between lookups |
| `LOADER_RECHECK_MAX_RETRIES` | 3 | retries for 429/5xx/network |
| `LOADER_MAX_AWB_PER_JOB` | 3000 | larger templates must be split |
| `SICEPAT_BASE_URL` | `https://podapi.sicepat.com/` | point at a mock for tests |
| `LOADER_SENDER_PHONE` | `6282121221355` | Result 3PL `NO HANDPHONE PENGIRIM` (digits) |
| `LOADER_JNE_SERVICE` | `REG` | Result 3PL `SERVICE` |
| `SCAN_SOUNDS_DIR` | `sounds/cabang` | Scan resi 3PL: folder with the recorded cabang voices (keep it outside the code in production) |
| `SCAN_TTS_AUTO` | `1` | Make the voice of a cabang added / renamed in Master Data automatically (Python + edge-tts on the server) |
| `SCAN_TTS_VOICE` | `id-ID-ArdiNeural` | Voice for the cabang names (`id-ID-GadisNeural` = female) |

## Permissions

| Key | Allows |
|---|---|
| `loader.view` | the page, **read-only** reference views (kodepos lookup, Kota_Tujuan → wilayah, gerai/HUB), pre-check, own job history |
| `loader.run` | process / download (file mode) |
| `loader.recheck` | API mode (start / resume / cancel jobs), together with `loader.run` |
| `loader.manage_settings` | see every user's jobs in the loader history |
| `scan_resi.view` | **Scan resi 3PL** page: wilayah/cabang pickers, recap (processed / not processed) — module *Scan Resi 3PL* in Access Management |
| `scan_resi.scan` | scan / paste resi, finish / reopen the operation |
| `scan_resi.export` | export the scanned resi as Excel (TEMPLATE 3PL format) |
| `scan_resi.delete` | delete scanned resi that are **already processed** from the scan list |
| `scan_resi.delete_unprocessed` | delete scanned resi that are **not processed yet** (wrong scan) from the scan list (migration 029) |
| `scan_resi.history` | **Riwayat scan resi**: scans of past dates for the operational recap (migration 030; not for leader hub by default) |
| `scan_resi.history_delete_all` | *Hapus semua* in Riwayat scan resi: every resi of the filter, all pages, both kinds (migration 031; no role by default) |
| `master_data.view` / `.manage` / `.audit` | read / change / audit the reference data — see [MASTER-DATA.md](MASTER-DATA.md) |

**The 3PL Loader never changes reference data.** All create / edit / delete /
import happens in **Master Data** (migration 013 removed
`loader.manage_reference` and carried its grants over to `master_data.*`).
The loader reads the tables from the DB on every run, so a Master Data change
is used by the next run without a restart.

`super_admin` has all of them. Number Rechecking now also enforces its own
keys in the UI. `number_rechecking.run` gates the Start button and the
token settings page, and `number_rechecking.export` gates *Download Excel*.

## Kota_Tujuan → wilayah mapping

Table `loader_kota_wilayah`. When a kecamatan name exists in several
wilayah, a row's `Kota_Tujuan` decides which one is used. For example,
Purwadadi exists in TASIK and SUBANG, and *Kota Banjar* → TASIK. Lookup order:

1. The wilayah selected on the page (its kodepos code, `master_wilayah.kodepos_wilayah`).
2. The mapping.
3. Inference from the Kota_Tujuan text.

Migration 011 seeds Subang, Garut, Sukabumi, Tasikmalaya, Ciamis, Banjar
and Pangandaran (`source = seed`). Rows are added, changed, removed or
imported in **Master Data → Kota_Tujuan → Wilayah** (audited there). Kota
names are matched case-, space- and punctuation-insensitively.

## Result 3PL — Data Warrior JNE layout

Built by `server/loader/jne.js` from the transformed rows (all rules below
already applied). `JNE_HEADERS` holds exactly 34 columns; the module refuses
to load otherwise, and `tests/test-loader.js` pins the list and its order
against the sample's header rows. The sheet uses the same styling: Titillium Web 9, all
borders, number formats, and a bold header filled `F7C7AC` as in the Data
Warrior sheets.

| Column | Value |
|---|---|
| TGL DROP | processing date (Excel date, `dd/mm/yyyy`) |
| STATUS | empty (the operator's status/update column) |
| CATEGORY / COD | `COD` / `Y` or `NON COD` / `N` (COD normalization below) |
| NO RESI SICEPAT, ORDER ID / REFERENCE NUMBER | Resi (number, leading zeros kept by the format) |
| **RESI JNE** | **header kept, always empty**; the operator fills it after the JNE upload |
| NAMA / ALAMAT / KECAMATAN / KODE POS / NO HANDPHONE PENERIMA | Penerima, Alamat (on one line), Kecamatan Tujuan, KODEPOS, normalized phone |
| **KOTA PENERIMA** | the hub's label, see below (fallback: Kota_Tujuan, reported) |
| JUMLAH PACKING | always 1 (template Koli is ignored) |
| BERAT/KG | Berat per the weight switch (Berat Asli is used for the conversion, not exported) |
| DESKRIPSI BARANG, HARGA BARANG | Nama Barang, Nilai Barang (Rules 9/12/14) |
| HARGA COD | Nilai COD on COD rows, `0` on Non-COD rows |
| SERVICE | `REG` (`LOADER_JNE_SERVICE`) |
| **NAMA PENGIRIM** | `<NAMA PENGIRIM base of the wilayah> <kota picked in the form>`, spaces collapsed — e.g. `SICEPAT TASIKMALAYA Sukaraja` (base empty → `SICEPAT <WILAYAH>`) |
| **KOTA PENGIRIM** | the selected kota's KOTA PENGIRIM when set (migration 015; **Tasikmalaya**: Mangkubumi / Singaparna / Sukaraja → `Tasikmalaya`, Ciamis → `Ciamis`). Otherwise: empty for Tasikmalaya (Banjar, Pangandaran …; case-insensitive, also code `TASIK`), and the wilayah name for every other wilayah (`Subang`, `Sukabumi`, `Garut`) |
| **NO HANDPHONE PENGIRIM** | **`6282121221355`** (`LOADER_SENDER_PHONE`), numeric |
| CUSTOMER ID | the wilayah's Cust ID by COD status — `Y` → COD id, `N` → Non-COD id (numeric) |
| SS, PROVINSI, KONTAK, KETERANGAN, PACKING KAYU, ASURANSI, other sender address columns | empty (headers kept) |

Header names follow the Data Warrior sheets, except three that were renamed
at the operator's request: TANGGAL → **TGL DROP**, UPDATE → **STATUS**, and
RESI SICEPAT → **NO RESI SICEPAT**.

**Sheet look** (`JNE_SHEET_STYLE` in `jne.js`, applied by `excel.js`), as in
the "Loader Rajapolah  Ciawi" sheet:

- Headers are bold Titillium Web 9 with all borders, filled peach (`F7C7AC`).
- **RESI JNE** is filled **soft blue** (`BDD7EE`), because it is the column
  the operator fills.
- **SS** is a narrow (3) separator with no fill and invisible header text.
- **Frozen panes** after RESI JNE (`xSplit 5`, `ySplit 1`, top-left `F2`):
  row 1 and columns A–E stay visible while scrolling right to NAMA
  PENGIRIM and beyond.
- An **AutoFilter** covers `A1:AH<last row>`.

**COD normalization.** `COD`, `Y`, `YA`, `YES`, `TRUE`, `1` → `Y`.
`NON-COD`, `NON COD`, `NONCOD`, `N`, `NO`, `TIDAK`, `FALSE`, `0` → `N`. Case,
spaces, `-` and `_` are ignored. Any other value (e.g. `REG`) is never guessed:
it stays as is and is reported. Prices use the same category (Rules 11–14).

**Alamat Penerima.** `\r\n`, `\n` and `\r` each become one space, runs of
spaces collapse, and the value is trimmed. The count appears in the result.

### Gerai / HUB → KOTA PENERIMA (`DATAHUB.xlsx`, migration 012)

Table `loader_hub_kota`: one row per hub of `DATAHUB.xlsx` (Sheet1: DEST
CODE, CITY, HUB, ANALYTIC CODE, HUB TYPE) plus the labels `kota_penerima` and
`nama_pengirim`.

A template row finds its hub by **`Kode Gerai Terakhir`**, which is DATAHUB's
ANALYTIC CODE (e.g. `A1203010`). If that doesn't match, it tries
**`Nama Gerai Terakhir`**, which is the HUB name (matching ignores case,
spaces and punctuation).

- Hub has a label → `KOTA PENERIMA` = label (e.g. *Sukabumi Sagaranten LM* →
  `Kab. Sukabumi Sgr`, *Sukabumi Jampang Kulon LM* → `Kab. Sukabumi Jp`).
- Otherwise → **fallback `Kota_Tujuan`**, reported per hub with the Excel rows
  and one of these reasons:
  - `no_label`: the hub is known but has no label yet.
  - `unknown_hub`: the gerai is not in DATAHUB.
  - `no_gerai`: the template has no gerai columns, e.g. an already-trimmed
    loader file.

Migration 012 seeds the 53 DATAHUB hubs and the two labels above. Every
other label is set in **Master Data → Gerai / HUB → KOTA PENERIMA** (filter
"Only hubs without a label"; requires `master_data.manage`; audited). Leave
a label empty to use Kota_Tujuan. Re-import DATAHUB there or with
`npm run loader:hubs -- DATAHUB.xlsx`. This refreshes the master columns and
**never overwrites labels**. The loader page shows the hubs read-only.

## Resi double (duplicate resi)

Checked on the template **before** the transform and export
(`server/loader/duplicates.js`). Resi are compared as digits with leading
zeros ignored, so hidden characters never hide a duplicate: spaces, NBSP,
zero-width characters, a leading apostrophe, `.0`, or number vs text.
Every occurrence is listed with its **Excel row**.

| Where | Behaviour |
|---|---|
| File mode | `/process` answers **409 `RESI_ISSUES`** (double and/or invalid characters) with `details.duplicateResi = { groups, rows, items: [{ resi, count, rows }] }`. The page shows a red panel (resi, count, Excel rows); **Process anyway** resends with `acknowledgeWarnings: true` |
| API mode | the pre-check warning `DUPLICATE_RESI` lists the same items (with rows) in the red panel; confirming starts the job (each resi is looked up once) |
| Export | every row is kept; duplicate rows are painted **red**: fill `FFC7CE`, dark red text `9C0006`, red borders, bold NO RESI SICEPAT / ORDER ID. NO RESI SICEPAT and ORDER ID are written as clean digits (hidden characters removed) |
| Result | `report.duplicateResi` (+ `highlighted` rows) is shown as a red panel. The rechecked file's own duplicates (first non-empty number wins) appear in `report.rechecked.duplicateResi`. Job history stores counts only |

### Issue notes ("keterangan issue") — column KETERANGAN ISSUE

Every red resi carries its reason in an extra column at the edge of the
Loader JNE file: **column 35, right after CUSTOMER ID** (`KETERANGAN ISSUE`, or
`ISSUE NOTE` in English; red header; included in the AutoFilter). The 34 JNE
columns in front are unchanged. Valid, unique rows look normal and keep the
note empty, so the column can be filtered. The texts follow the language picked
in the app (`loader.resiIssue.*`, mirrored by `TEXT` in `server/loader/resiIssues.js`).

Rule: the resi is `trim()`med (outer spaces, tabs, line breaks, NBSP), then must
match `/^\d+$/`. The resi is written to the file trimmed, otherwise as typed.

| Issue | Note (ID / EN) |
|---|---|
| Resi double | `Resi double (baris 26, 49)` / `Duplicate resi (rows 26, 49)` — every twin row (compared on the digits) |
| Invalid characters (`!`, `?`, `/`, letters, a space inside, invisible characters) | `Karakter tidak valid: !, ? (hanya boleh angka)` / `Invalid characters: !, ? (digits only)`; a space is named `spasi` / `space`, invisible characters by code point (`U+200B`) |
| Both | the reasons joined with ` \| ` |
| Valid, unique | empty |

The template pre-check covers both issue types. `INVALID_RESI` is a warning,
and the file-mode 409 is `RESI_ISSUES` with `details.resiIssues.rows = [{ row, resi, issues }]`.
The red panel on the page shows Row · Resi · Issue note in the same words.

## Row fixes and styling (Loader JNE file)

| Point | Behaviour |
|---|---|
| Berat 0 / empty | becomes **1** (switch on or off), counted as `report.weight.zeroToOne`. It is the only case where Berat goes up, and the value never comes from Berat Asli, so the "Berat Asli > Berat" guard still holds. Non-numeric Berat is still reported, not replaced |
| Invalid / missing recipient phone | the row **stays** in the file, is painted red and gets `No HP penerima tidak valid` / `No HP penerima kosong` (EN: *Invalid recipient phone number* / *Recipient phone number missing*) in KETERANGAN ISSUE, joined with the resi notes by ` \| `. The result page also lists them (`warnPhoneInvalid`); `report.phoneIssueRows` counts them |
| Missing / invalid recipient kodepos | handled **exactly like the phone**: the row stays, is painted red (same style: fill, dark red text, red borders, bold resi) and gets `Kodepos penerima kosong` (nothing found in the template, the kecamatan reference or the address — also an ambiguous kecamatan) or `Kodepos penerima tidak valid` (the template value is not 5 digits — kept as typed — or 5 digits not in the kodepos reference; not checked when no reference is loaded). EN: *Recipient kodepos missing* / *Invalid recipient kodepos*. Joined with the other notes by ` \| ` (resi, phone, kodepos). The result page lists them (`warnKodeposInvalid`); `report.kodeposIssueRows` counts them, `report.kodepos.invalid` holds `{ resi, value, issue }`; the audit summary has `kodepos_invalid` |
| DESKRIPSI BARANG blank (null, empty, spaces) | **PAKET** (`report.deskripsiDefaulted`) |
| Alignment | data cells of **TGL DROP**, **CATEGORY**, **KOTA PENGIRIM** and **NAMA PENGIRIM** are centred (`JNE_SHEET_STYLE.centerColumns`) |
| TGL DROP | an Excel **Date** (UTC midnight of the day), `numFmt` `dd/mm/yyyy`, centred |
| KODE POS PENERIMA | 1) the template's own kodepos column (`Kode Pos` / `Kodepos` / `Kode Pos Tujuan` / `Kodepos Penerima`, 5 digits); 2) the kecamatan reference (with the wilayah scope), also for spellings like *Cihideung, Kota Tasikmalaya* or *Kawalu Kota Tasikmalaya*; 3) a 5-digit kodepos in **Alamat Penerima**, used only when it settles an ambiguous kecamatan or exists in the reference. Counts: `report.kodepos.fromTemplate` / `fromAddress` |

## Empty data warnings

Checked on every template data row; these warnings never block and never
change the output:

- **Empty cells.** Listed with the **Excel row number**, Resi and the column
  names, plus a count per column. Empty means null, undefined, or blank
  text. Checked columns: Resi, Berat, Berat Asli, Penerima, Kota_Tujuan,
  Kecamatan Tujuan, Alamat Penerima, Nama Barang, COD, Biaya, and Nilai COD
  (COD rows only). No HP Penerima and Nilai Barang are covered by their own
  rules.
- **Empty columns.** Output columns that are empty on every row.
- **Blank rows.** Fully empty rows between data rows. They are skipped and
  listed by row number.

They are in `report.empty` (result) and `precheck.notices.empty` (pre-check),
and the UI shows them in the warnings list.

## Job history

Table `loader_jobs`: mode, status, file name, wilayah, cust ids, counts
(rows / AWB total / processed / success / failed), error code and message,
and a counts-only summary. It also stores the download id and its expiry.
The summary also holds empty-cell counts and the KOTA PENERIMA fallback
hubs. **No phone numbers, no tokens, no row data.** The generated file itself
stays in server memory for 15 minutes only.

## Setup

```bash
mysql -u <user> -p <db> < database/migrations/010_kebutuhan_loader.sql
mysql -u <user> -p <db> < database/migrations/011_loader_jobs_kota_wilayah.sql
mysql -u <user> -p <db> < database/migrations/012_loader_hub_kota.sql   # DATAHUB hubs + 2 labels
mysql -u <user> -p <db> < database/migrations/013_master_data.sql      # Master Data permissions
mysql -u <user> -p <db> < database/migrations/014_master_wilayah.sql   # wilayah / Cust ID / kota (+ seed)
mysql -u <user> -p <db> < database/migrations/015_kota_pengirim.sql    # KOTA PENGIRIM per kota (+ Tasikmalaya seed)
# reference data — any ONE of:
npm run loader:import -- "KEBUTUHAN LOADER.xlsx"                # upsert into DB
mysql -u <user> -p <db> < database/seeds/003_kebutuhan_loader.sql # pre-generated
# …or Master Data → Kodepos Reference → Import Excel.
```

Re-running any of them is safe (`UNIQUE (wilayah, kecamatan, kodepos)`; the
011 seed uses `INSERT IGNORE`). To regenerate the seed after the master changes:
`npm run loader:import -- "KEBUTUHAN LOADER.xlsx" --sql database/seeds/003_kebutuhan_loader.sql`.
Rollback: `013_rollback.sql`, `012_rollback.sql`, `011_rollback.sql`,
then `010_rollback.sql`.

- Without 011, file mode still works: history is skipped with a warning, and
  the mapping is treated as empty.
- Without 012, every KOTA PENERIMA uses the Kota_Tujuan fallback (reported).

On XAMPP: `C:\xampp\mysql\bin\mysql.exe -u root <db> < database\migrations\012_loader_hub_kota.sql`.

## Inputs

| Input | Notes |
|---|---|
| 3PL template (.xlsx/.xls) | First sheet whose header row has Resi, Berat, Berat Asli (+ the columns below) |
| Rechecked Excel (file mode) | Any sheet with **Resi** and **No HP Penerima** |
| **Wilayah** (required) | From **Master Data → Wilayah** (migration 014). Also scopes the kodepos lookup when a kecamatan exists in several wilayah |
| **Kota** (required) | Only the kota of the selected wilayah (**Master Data → Kota per wilayah**); a wilayah with one kota selects it automatically |
| Cust ID Non-COD (N) / COD (Y) | **Read-only**: filled from **Master Data → Cust ID per wilayah**. The request carries only `wilayahId` + `kotaId`; the server reads the Cust IDs from the DB (client values are ignored). A wilayah without Cust IDs is refused (`CUST_ID_MISSING`) |

Required template columns: Resi, Berat, Berat Asli, No HP Penerima,
Kecamatan Tujuan, Nilai Barang, COD, Biaya, Nilai COD, Status Terakhir.
(`CUST ID` is the **output** name of Status Terakhir — the input must still
have `Status Terakhir`.)

## Rules (in order) — `server/loader/transform.js`

1. Remove the 25 unused columns (case-insensitive, trimmed).
2. **Berat Asli moves directly right of Berat**; Asal_kecamatan is dropped.
3. Sort rows by the **final** Berat ascending (stable) — the converted value
   when the switch is on, the template value when it is off. (Runs after
   Rule 4, so the order matches the Berat written to the file.)
4. **Switchable** — *Convert Berat from Berat Asli* (body
   `convertWeightFromActual`, default **on**; the page remembers the choice
   per browser). On: if Berat ≥ 2 and Berat Asli ≤ Berat, Berat = Berat Asli
   rounded to kilos — decimal ≥ 0.3 up, < 0.3 down, minimum 1
   (0.75→1, 9.1→9, 2.3→3); **never changed when Berat Asli > Berat** (e.g. Berat 5 / Berat Asli 6.3
   stays 5). Berat only ever goes down: the result is capped at the original
   Berat, so rounding up never adds weight.
   Off: Berat stays exactly as in the template (a non-numeric Berat is
   reported). The report has `weight.conversion`; the audit and the job
   history record `convert_weight` / `weightConversion`.
5. Berat Asli is **kept** (right of Berat, original value) for manual checking.
6. Insert **KODEPOS left of Kecamatan Tujuan**, from `kebutuhan_loader`
   (name match ignores case/spaces/punctuation/"Kec."). Same name with several
   kodepos → narrowed by wilayah (see the mapping above); still ambiguous →
   left empty and reported.
7. No HP Penerima ← rechecked file (file mode) or SiCepat (API mode), matched
   by Resi (leading zeros ignored).
8. Normalize to `628…` with the **shared** rule `server/recheck/phone.js`
   (its TS twin `src/lib/phone.ts` is used by the Number Rechecking queue, and
   `tests/fixtures/phone-cases.json` keeps both in sync): strip non-digits,
   `0062…`/`620…`/`0…`/`8…` fixed; valid = 628 + 7–11 digits; other values are
   kept as digits and reported.
9. Nilai Barang 0/empty → 500000.
10. Status Terakhir ← cust id (COD → `cust_id_cod`, Non-COD → `cust_id_non_cod`);
    the column is renamed **`CUST ID`** and holds numbers (numeric cells, format `0`).
    Rows with an unknown COD value keep their original text there (and are reported).
11. Non-COD → `N`. 12. Non-COD Nilai Barang = Biaya × Berat + Nilai Barang.
13. COD → `Y`. 14. COD Nilai Barang = Nilai COD − Berat × 2800.
    (Berat = the value written to the file: converted when the switch is on,
    the template value when off.)
15. Remove Koli and Biaya.
16. Output via ExcelJS: Titillium Web 9 (header bold, centered), thin borders
    on every cell, numbers stored as numbers (no formulas); Resi as number
    with format `000000000000`, phone/KODEPOS as numbers with format `0`.

Unknown COD values are not converted (row reported). Every exception is listed
in the result summary — nothing is guessed silently. In API mode, Resi without
a valid number from SiCepat are listed with the reason: not found, no valid
number, or SiCepat error.

## API

All paths are under `/api/loader`. Reference endpoints here are **GET only**;
changes go through `/api/master-data` (MASTER-DATA.md). `{name, data}` = file with base64 data
(≤ 10 MB each).

| Method | Path | Permission / notes |
|---|---|---|
| POST | `/process` | `loader.run` — `{ template, rechecked, wilayahId, kotaId, convertWeightFromActual? }` → `{ report (incl. `sender`), download, jobId }`; 400 `WILAYAH_REQUIRED` / `KOTA_REQUIRED` / `KOTA_MISMATCH` / `WILAYAH_UNKNOWN` / `CUST_ID_MISSING` |
| GET | `/download/:id` | `loader.run` — `.xlsx` attachment; owner only, 15 min |
| POST | `/precheck` | `loader.run` — `{ template, wilayahId }` → `{ precheck }` incl. `notices` (no API call) |
| POST | `/jobs` | `loader.run` + `loader.recheck`; token headers required. Body: `{ template, wilayahId, kotaId, convertWeightFromActual?, sicepatUserId?, acknowledgeWarnings? }`. Responses: `202 { job }`; `400 PRECHECK_FAILED`; `409 PRECHECK_WARNINGS` (resend with `acknowledgeWarnings: true`); `409 JOB_ALREADY_RUNNING`; `400 SICEPAT_CREDENTIALS_MISSING` |
| GET | `/jobs` | `loader.view` — own jobs; `?scope=all` with `loader.manage_settings` |
| GET | `/jobs/:id` | `loader.view` — progress, report and download when done (owner, or `manage_settings`) |
| POST | `/jobs/:id/resume` | `loader.recheck` — paused jobs only; uses the token headers of this request |
| POST | `/jobs/:id/cancel` | `loader.recheck` — running jobs |
| GET | `/settings/kota-wilayah` | `loader.view` — `{ mappings, wilayah }` |
| GET | `/wilayah-options` | `loader.view` — `{ wilayah: [{ id, name, kodeposWilayah, namaPengirimBase, custIdNonCod, custIdCod, isTasikmalaya, kota: [{ id, kota, aliases }] }] }` (form + read-only card) |
| GET | `/settings/hubs` | `loader.view` — `{ hubs }` (503 without migration 012) |
| GET | `/reference/summary`, `/reference?wilayah=&search=` | `loader.view` |

Audit actions:

- File mode: `loader.processed`, `loader.process_failed`.
- Jobs: `loader.job_started`, `loader.job_completed`, `loader.job_paused`,
  `loader.job_resumed`, `loader.job_cancelled`, `loader.job_failed`.
- Reference data changes: `master_data.create|update|delete|import` (see
  MASTER-DATA.md). Older rows may still show the former
  `loader.kota_mapping_*`, `loader.hub_mapping_updated`, `loader.hubs_imported`
  and `loader.reference_imported` actions.

Audit entries hold counts only. No customer data and no tokens.

## Scan resi 3PL (migration 027)

Sidebar → **Scan resi 3PL** (`/ops/kodepos-loader/scan`, also linked from the
3PL Loader page). Ops scan the parcels that physically arrive; the page then
shows which of them have **already been run through Loader Kodepos** and which
have not.

1. **Wilayah → Cabang (step 1, large and bold).** Wilayah = `master_wilayah`,
   Cabang = its `master_wilayah_kota` rows (e.g. Tasikmalaya → Ciamis). The
   cabang list only shows the chosen wilayah's cabang; changing the wilayah
   clears the cabang (a wilayah with one cabang selects it). The **scan card
   and the recap stay hidden** until wilayah **and** cabang are chosen (a
   message says what is missing) — and the API refuses every scan / status
   request without them (400 `WILAYAH_REQUIRED`, `CABANG_REQUIRED`,
   `CABANG_MISMATCH`, `WILAYAH_UNKNOWN`, `DATE_INVALID`).
   **Date:** read-only, always today in Asia/Jakarta (moves on by itself after
   midnight). `POST /scan` ignores any client date and files the scan under
   the server's today.
   **Leader Hub** (migration 028): the wilayah is fixed by the account and
   shown locked; only the cabang is chosen (see
   [ACCESS-MANAGEMENT.md](ACCESS-MANAGEMENT.md) → Role `leader_hub`). Every
   route below checks the account's scope (403 `SCOPE_*`).
2. **Scan.** Barcode scanner (types the resi + Enter) or keyboard; *Paste many
   resi* takes a whole list. Each resi is saved at once for that wilayah +
   cabang + date with time and user, and answered per resi: saved — **not
   processed yet** (or "already processed in Loader Kodepos (time)" when its
   template was processed earlier), already scanned (time + who), or invalid
   (not saved). **A resi is exactly 12 digits** (`^\d{12}$`, after trimming
   spaces): letters / symbols ("digits only") or another length ("read n
   digits") are rejected in the browser before anything is sent, and the
   server (`isValidResi` in `server/loader/scan.js`) answers `invalid` for
   them too. Loader templates keep the lenient rule (`isTemplateResi`) for
   marking processed. The browser sends scans
   in a queue, in order, so fast scanning loses nothing; a failed send is shown
   in red ("NOT saved — scan again"). The server is race-free: a resi is saved
   once per day + cabang even if two operators scan it at the same moment
   (unique key; a repeat raises `scan_count`).
   **Sounds** (`src/lib/scanSound.ts`): every saved scan **says the cabang
   name** — mandatory. First choice is the **recorded voice** of that cabang
   (scanning at Kartini plays `sounds/cabang/kartini.mp3`; file name = cabang
   name, case / spaces / "Kab." ignored; how to add one:
   [sounds/cabang/README.md](../sounds/cabang/README.md); `npm run
   sounds:check` lists the cabang still without one; `npm run sounds:generate`
   makes them with the natural Indonesian neural voice id-ID-ArdiNeural via
   edge-tts — only cabang names are sent, the mp3 files play offline). A cabang
   added or renamed in Master Data gets its voice automatically in the
   background, and the machine-made voice of the old name is removed
   (`server/loader/scanSoundsTts.js`; files listed in `.generated.json`, a
   person's recording is never touched; `SCAN_TTS_AUTO=0` turns it off). The list comes from
   `GET /api/loader-scan/sounds`, read from the folder on every request — no
   rebuild or restart. Recordings are decoded with Web Audio and played at one
   loudness (`loudnessGain`: RMS of the spoken part → -14 dBFS, peak-limited)
   through a 120 Hz high-pass, a +4 dB presence lift at 3 kHz and a
   compressor, so they sound equally clear and firm. No recording / it cannot
   load → the name is still spoken, by the most natural Indonesian device
   voice (`pickVoice`: "Natural" / "Online" / "Google" voices first, rate
   0.9). Only a device that can neither play audio nor speak gets a chime. A
   rejected resi or a failed send plays a loud **"tet tot"** (two square-wave
   tones, high → low). One sound per answer; a new sound stops the previous
   one, so fast scanning never piles up; blocked autoplay / missing APIs fall
   through to the next step, never an error. The *Suara aktif / mati* button
   mutes it (localStorage `oneops.loaderScan.muted`, shared by every tab);
   under the cabang the page says whether this cabang has a recording. An
   already-scanned resi is recorded again, so it says the cabang name too
   (the amber row tells it apart).
3. **Processed = Loader Kodepos.** A scan never marks a resi processed. When
   Loader Kodepos produces a loader file — file mode (`POST /api/loader/process`)
   or a finished API-mode job — every resi of that template is written to
   `loader_processed_resi` (time, user, mode, job, template name, wilayah /
   kota, and the template row **without** `No HP Pengirim` / `No HP Penerima`).
   Matching is by resi only, across all days and cabang; processing the same
   resi again overwrites the mark. Marking is best-effort: it never fails the
   Loader run. The page refreshes when the operator returns to the tab and
   every 30 s.
4. **Recap.** Scanned / Processed / Not processed, with the filters **Semua**,
   **Sudah Diproses**, **Belum Diproses** and a resi search. The table shows
   scan time, who scanned, and when / by whom / which template processed it.
5. **Finish operation.** Locks scanning for that cabang + date, shows a banner
   "x processed, y NOT processed" and switches to *Belum Diproses*.
   *Reopen* unlocks it.
6. **Delete processed resi** (`scan_resi.delete`): a trash button on every
   *Sudah diproses* row, and *Hapus yang sudah diproses (n)* for all of them in
   this cabang + date — both with a confirmation. This key never deletes a
   resi that is **not processed** (the server skips it). Only the
   scan row goes; the Loader Kodepos mark (`loader_processed_resi`) stays, so
   scanning that resi again shows it as processed right away.
   **Delete not processed resi** (`scan_resi.delete_unprocessed`, migration
   029) works the same way for wrong scans: a trash button on every *Belum
   diproses* row and *Hapus yang belum diproses (n)* for all of them, both
   with a confirmation; an already processed resi is never removed by it.
   The two keys are independent: a role can have either, both or none.
7. **Export Excel** (current filter): sheet `Sheet1`, the 41 TEMPLATE 3PL
   columns in order (`server/loader/scan.js` → `TEMPLATE_HEADERS`; no file is
   read at runtime). Resi from the scan; the other columns from the row stored
   when Loader Kodepos processed it (so a not-processed resi only has `Resi`);
   the phone columns and anything unknown stay empty.
8. **Riwayat scan resi** (`scan_resi.history`, migration 030) —
   `/ops/kodepos-loader/scan/history`, menu *Riwayat scan resi* and a button on
   the scan page. Every scanned resi of a **date range** (past days included,
   at most 92 days; quick ranges *Hari ini*, *Kemarin*, *7 / 30 hari
   terakhir*), filters **wilayah**, **cabang**, **status** (*Semua*, *Sudah
   diproses*, *Belum diproses*, *Scan ulang* = scanned more than once) and a
   **resi search**. Each row: resi, operational date, scan time, wilayah ›
   cabang (*Selesai* when finished), status, operator, Loader Kodepos
   processing. Summary for the filter: scanned, processed, not processed,
   scanned again, number of operations (cabang × date). **Export Excel**
   (needs `scan_resi.export` too) = the whole filtered list in the TEMPLATE
   3PL format. The list refreshes every 30 s while today is in the range, and
   right away when the scan page in another tab saves a scan
   (`src/lib/scanSync.ts`, localStorage event).
   **Delete** works here too, with the same keys as the scan page: a trash
   button per row (with confirmation) on *Sudah diproses* rows for
   `scan_resi.delete` and on *Belum diproses* rows for
   `scan_resi.delete_unprocessed`, plus checkboxes and *Hapus terpilih (n)*
   for the ticked rows of the page — rows of different dates / cabang in one
   action. The page sends one existing per-batch delete request per batch +
   kind (`planHistoryDelete` in `src/lib/loaderScan.ts`), so the server rules,
   the leader hub scope (403 outside it) and the audit rows
   (`loader.scan_items_deleted` / `loader.scan_unprocessed_deleted`) are the
   same; a row whose state changed in the meantime is skipped and reported.
   **Hapus semua (n)** removes every resi of the current filter — dates,
   wilayah, cabang, status tab and search, **all pages**, not only the ticked
   rows — after one confirmation (`POST /history/delete`, at most 50 000
   rows). It has its own key, `scan_resi.history_delete_all` (migration 031,
   no role by default), next to `scan_resi.history`; it removes processed and
   not processed resi alike (the per-kind delete keys are not needed), the
   leader hub scope applies, the Loader Kodepos mark stays, and one
   `loader.scan_history_deleted` audit row records the filter and counts.
   Roles: migration 030 grants it to every role that already has
   `scan_resi.view` **except `leader_hub`** (a leader hub scans today and
   does not get the history menu). If a Super Admin grants it to a leader hub
   anyway, the list stays limited to the account's wilayah (+ cabang); a
   filter outside it returns nothing. Invalid scans (not 12 digits) are
   refused before they are stored, so they never appear in the history.

API (`server/routes/loaderScan.js`, mount `/api/loader-scan`, `scan_resi.view`):

| Method | Path | Extra permission |
|---|---|---|
| GET | `/options` — wilayah → cabang (narrowed to the leader hub scope), `scope`, `today` | |
| GET | `/batch?wilayahId&kotaId&date` — that day + counts (`batch: null` when nothing yet) | |
| POST | `/scan` `{ wilayahId, kotaId, resi: string \| string[] }` (max 500, always today) → `results[]` | `scan_resi.scan` |
| POST | `/batches/:id/close` / `/reopen` (closed → scans 409 `BATCH_CLOSED`) | `scan_resi.scan` |
| GET | `/batches/:id/items?status=all\|processed\|unprocessed&q&page&pageSize` | |
| GET | `/batches/:id/export?status=…` → .xlsx | `scan_resi.export` |
| POST | `/batches/:id/delete-processed` `{ itemIds?: number[] }` (none = all processed) → `{ deleted, skipped, batch }` | `scan_resi.delete` |
| POST | `/batches/:id/delete-unprocessed` `{ itemIds?: number[] }` (none = all not processed) → `{ deleted, skipped, batch }` | `scan_resi.delete_unprocessed` |
| GET | `/history?dateFrom&dateTo&wilayahId&kotaId&status=all\|processed\|unprocessed\|rescanned&q&page&pageSize` → `{ summary, total, items[] }` (dates default to today; range ≤ 92 days → else 400 `DATE_RANGE` / `DATE_RANGE_TOO_LONG`; narrowed to the leader hub scope) | `scan_resi.history` |
| GET | `/history/export?…` → .xlsx TEMPLATE 3PL (≤ 50 000 rows, else 400 `TOO_MANY_ROWS`) | `scan_resi.history` + `scan_resi.export` |
| POST | `/history/delete` `{ dateFrom, dateTo, wilayahId?, kotaId?, status?, q? }` → `{ deleted, processed, unprocessed, skipped, batches }` — "Hapus semua" of the filter (≤ 50 000 rows, else 400 `TOO_MANY_ROWS`; narrowed to the leader hub scope) | `scan_resi.history` + `scan_resi.history_delete_all` |

Audit Trail (module 3PL Loader): `loader.scan_recorded` (one row per request,
counts + up to 20 resi), `loader.scan_closed`, `loader.scan_reopened`,
`loader.scan_exported`, `loader.scan_items_deleted` (count + up to 20 resi),
`loader.scan_unprocessed_deleted` (same, for not processed resi),
`loader.scan_history_exported` (date range, wilayah / cabang, status, rows),
`loader.scan_history_deleted` ("Hapus semua" of the history: filter, counts
per kind, skipped, up to 20 resi),
`loader.scan_denied` (outside the leader hub
scope); `loader.process` and `loader.job_completed` carry
`scan_resi_processed` (how many of the template's resi had been scanned).

Tables: `loader_scan_batches` (one per wilayah + cabang + date),
`loader_scan_items` (scans), `loader_processed_resi` (Loader Kodepos marks).
Rollback: `027_rollback.sql`.

Tests: `tests/test-loader-scan.js` (in `npm test`), `tests/live-loader-scan.test.js`
(local DB, includes a real `/api/loader/process` run), `tests/live-scan-history.test.js`
(local DB: past dates, filters, scope, export, permissions), `tests/e2e-loader-scan.mjs`
(browser). The loader live tests remove the processed marks they create.

## Tests

- `npm test` → `tests/test-loader.js` and `tests/test-phone.js` (no DB;
  `test-loader.js` uses the `./tmp` samples when present):
  - `test-loader.js`: transform, weight switch, Result 3PL layout, COD
    normalization, address, sender phone, KOTA PENERIMA mapping + fallback,
    empty-data warnings, pre-check, the queue with a fake client, and
    DATAHUB ↔ migration 012.
  - `test-phone.js`: the server and TS phone rules agree.
- `node tests/check-loader-export.js [--api http://localhost:3001]` prints row 1
  of the exported `.xlsx`. Without `--api` it runs the current code; with
  `--api` it uses a running server's Download endpoint. Exit code 1 means the
  output is not the 34-column Loader JNE layout. With `--api`, that usually
  means the server runs old code: `npm run dev` does not reload the backend,
  so restart it after pulling changes.
- `node tests/live-loader.test.js` (running server + DB: file mode, Result 3PL,
  hub settings API)
- `node tests/live-loader-api.test.js` (API mode against a mock SiCepat on
  :39190 — start the backend with `SICEPAT_BASE_URL=http://localhost:39190/
  LOADER_RECHECK_DELAY_MS=0`)
- `node tests/e2e-loader.mjs` (Node ≥ 22, Chrome, built app; the API-mode case
  uses a mock on :39191 → backend `SICEPAT_BASE_URL=http://localhost:39191/`)
