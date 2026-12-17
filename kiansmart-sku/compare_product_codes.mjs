import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const downloads = join(homedir(), "Downloads");
const runtime = join(homedir(), ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies");
const runFile = promisify(execFile);

function resolveSpreadsheetLibrary() {
  const projectRequire = createRequire(import.meta.url);
  const bundledRequire = createRequire(join(runtime, "node", "package.json"));
  for (const resolver of [projectRequire, bundledRequire]) {
    try {
      return pathToFileURL(resolver.resolve("@oai/artifact-tool")).href;
    } catch (error) {
      if (error.code !== "MODULE_NOT_FOUND") throw error;
    }
  }
  throw new Error("Could not find @oai/artifact-tool in the project or the Codex spreadsheet runtime.");
}

// Use the same reader as the SKU review scripts. These exports can store an
// empty cell as a shared string, which the workbook writer's importer misreads.
const readWorkbookColumns = `
import json
import sys
from openpyxl import load_workbook

def as_text(value):
    return "" if value is None else str(value).strip()

def read_products(path, code_header):
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        cells = workbook.worksheets[0].iter_rows(min_col=3, max_col=5, values_only=True)
        title, _, code = next(cells, (None, None, None))
        if as_text(title) != "نام" or as_text(code) != code_header:
            raise ValueError(f'Unexpected columns C and E in {path}. Expected "نام" and "{code_header}".')
        products = []
        for title, _, code in cells:
            name = as_text(title)
            if name:
                products.append({"title": name, "code": as_text(code)})
        return products
    finally:
        workbook.close()

try:
    print(json.dumps([read_products(sys.argv[1], "بارکد"), read_products(sys.argv[2], "کد کالا")]))
except (OSError, ValueError) as error:
    sys.exit(str(error))
`;

async function readInputs(source, catalog) {
  const bundledPython = join(runtime, "python", "python.exe");
  const python = await access(bundledPython).then(() => bundledPython, () => "python");
  try {
    const { stdout } = await runFile(python, ["-B", "-c", readWorkbookColumns, source, catalog], {
      encoding: "utf8",
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message);
  }
}

async function exportUnmatched(file, rows, { Workbook, SpreadsheetFile }) {
  const workbook = Workbook.create();
  const sheet = workbook.worksheets.add("محصولات بدون تطابق");
  const endRow = rows.length + 1;
  sheet.showGridLines = false;
  sheet.freezePanes.freezeRows(1);
  sheet.getRange(`A1:B${endRow}`).values = [
    ["عنوان محصول", "کد کالا"],
    ...rows.map(row => [row.title, row.code || null]),
  ];

  if (rows.length) {
    const table = sheet.tables.add(`A1:B${endRow}`, true, "UnmatchedProducts");
    table.style = "TableStyleLight9";
    table.showFilterButton = true;
    const titles = sheet.getRange(`A2:A${endRow}`);
    titles.format.wrapText = true;
    titles.format.horizontalAlignment = "right";
    const codes = sheet.getRange(`B2:B${endRow}`);
    codes.setNumberFormat("@");
    codes.format.horizontalAlignment = "center";
    sheet.getRange(`A2:B${endRow}`).format.rowHeightPx = 36;
  }
  sheet.getRange(`A1:B${endRow}`).format.verticalAlignment = "center";
  sheet.getRange(`A1:B${endRow}`).format.font = { name: "Arial", size: 11, color: "#182B3C" };
  sheet.getRange(`A1:A${endRow}`).format.columnWidthPx = 625;
  sheet.getRange(`B1:B${endRow}`).format.columnWidthPx = 145;
  const header = sheet.getRange("A1:B1");
  header.format.fill = "#254461";
  header.format.font = { name: "Arial", size: 11, bold: true, color: "#FFFFFF" };
  header.format.horizontalAlignment = "center";
  header.format.rowHeightPx = 32;

  const output = await SpreadsheetFile.exportXlsx(workbook);
  const stagingDirectory = await mkdtemp(join(tmpdir(), "kiansmart-sku-"));
  const stagedFile = join(stagingDirectory, "unmatched.xlsx");
  try {
    await output.save(stagedFile);
    await mkdir(dirname(file), { recursive: true });
    await copyFile(stagedFile, file, constants.COPYFILE_EXCL);
  } finally {
    await rm(stagedFile, { force: true });
    await rm(`${stagedFile}.inspect.ndjson`, { force: true });
    await rmdir(stagingDirectory);
  }
}

async function main(args) {
  if (args.length > 3) {
    throw new Error("Usage: node compare_product_codes.mjs [products.xlsx] [catalog.xlsx] [output.xlsx]");
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const [
    source = join(downloads, "products (1).xlsx"),
    catalog = join(downloads, "کالا تهران جانبی.xlsx"),
    output = join(scriptDirectory, "outputs", `unmatched_products_${stamp}.xlsx`),
  ] = args;
  if (extname(output).toLowerCase() !== ".xlsx") {
    throw new Error("The output path must end in .xlsx.");
  }
  const file = resolve(output);
  const spreadsheet = await import(resolveSpreadsheetLibrary());
  const [products, catalogRows] = await readInputs(resolve(source), resolve(catalog));
  const catalogCodes = new Set(catalogRows.map(row => row.code).filter(Boolean));
  const matchedCodes = new Set();
  const unmatched = [];
  let matches = 0;
  for (const product of products) {
    if (catalogCodes.has(product.code)) {
      matches++;
      matchedCodes.add(product.code);
    } else {
      unmatched.push(product);
    }
  }

  await exportUnmatched(file, unmatched, spreadsheet);
  const missingCodes = unmatched.filter(row => row.code === "").length;
  console.log(`Matched rows: ${matches} / ${products.length} (${matchedCodes.size} distinct matched codes)`);
  console.log(`Unmatched rows: ${unmatched.length} (${missingCodes} with an empty column E)`);
  console.log(`Workbook: ${file}`);
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.code === "EEXIST" ? "The output workbook already exists. Choose a new path." : error.message);
  process.exitCode = 1;
});
