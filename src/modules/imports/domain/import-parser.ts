import { parse as parseCsvSync } from "csv-parse/sync";
import { zipSync } from "fflate";
import readXlsxFile from "read-excel-file/node";
import { MAX_IMPORT_FILE_BYTES } from "../../../infra/storage/s3-storage.service";

export const MAX_IMPORT_ROWS = 5000;
export const MAX_XLSX_ENTRIES = 100;
export const MAX_XLSX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
export const MAX_XLSX_COMPRESSION_RATIO = 100;

export type ImportEntityType = "students" | "staff" | "subjects";
export type ImportFormat = "csv" | "xlsx";
export type ImportDateFormat = "DD/MM/YYYY" | "YYYY-MM-DD" | "AUTO";

export interface ImportRowError {
  rowNumber: number;
  field: string;
  code: string;
  message: string;
}

export interface ParsedImportTable {
  headers: string[];
  rows: Array<{ rowNumber: number; values: unknown[] }>;
}

const FORMULA_TRIGGER_RE = /^\s*[=+\-@\t\r]/;

export function sanitizeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? "" : String(value);
  const safe = FORMULA_TRIGGER_RE.test(str) ? `'${str}` : str;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildErrorReportCsv(errors: ImportRowError[]): Buffer {
  const lines = ["row_number,field,code,message"];
  for (const err of errors) {
    lines.push(
      [
        sanitizeCsvCell(err.rowNumber),
        sanitizeCsvCell(err.field),
        sanitizeCsvCell(err.code),
        sanitizeCsvCell(err.message),
      ].join(","),
    );
  }
  return Buffer.from(`\uFEFF${lines.join("\r\n")}\r\n`, "utf8");
}

/**
 * Inspects a ZIP archive's Central Directory directly on the Buffer
 * before any XML entry is decompressed or parsed.
 */
export function inspectXlsxZipDirectory(buffer: Buffer): {
  entryCount: number;
  totalUncompressedBytes: number;
} {
  if (buffer.byteLength < 22) {
    throw new Error("Invalid XLSX archive: file is too small.");
  }
  if (buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new Error("Invalid XLSX archive: missing ZIP local file signature.");
  }

  // Locate End of Central Directory record (0x06054b50) in last 65KB
  const minOffset = Math.max(0, buffer.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = buffer.byteLength - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid XLSX archive: missing ZIP End of Central Directory.");
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0 || totalEntries > MAX_XLSX_ENTRIES) {
    throw new Error(
      `XLSX archive entry count (${totalEntries}) exceeds limit (${MAX_XLSX_ENTRIES}).`,
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Invalid XLSX archive: corrupt ZIP Central Directory bounds.");
  }

  let offset = cdOffset;
  let totalUncompressed = 0;
  let inspected = 0;

  while (offset + 46 <= cdOffset + cdSize && inspected < totalEntries) {
    const sig = buffer.readUInt32LE(offset);
    if (sig !== 0x02014b50) {
      throw new Error("Invalid XLSX archive: corrupt Central Directory header.");
    }

    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const fileNameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);

    const nameStart = offset + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > buffer.byteLength) {
      throw new Error("Invalid XLSX archive: entry name out of bounds.");
    }

    const entryName = buffer.toString("utf8", nameStart, nameEnd);
    const normalizedName = entryName.replace(/\\/g, "/");

    if (normalizedName.includes("..") || normalizedName.startsWith("/")) {
      throw new Error("Invalid XLSX archive: unsafe entry path detected.");
    }
    if (
      /vbaProject\.bin$/i.test(normalizedName) ||
      normalizedName.toLowerCase().includes("macros/")
    ) {
      throw new Error("Macro-enabled Excel workbooks are not permitted.");
    }

    if (uncompressedSize > MAX_XLSX_UNCOMPRESSED_BYTES) {
      throw new Error("XLSX entry exceeds maximum uncompressed size limit.");
    }
    if (compressedSize > 0 && uncompressedSize / compressedSize > MAX_XLSX_COMPRESSION_RATIO) {
      throw new Error("XLSX archive rejected: suspicious compression ratio (zip bomb guard).");
    }
    if (compressedSize === 0 && uncompressedSize > 1024) {
      throw new Error("XLSX archive rejected: suspicious zero-compressed entry.");
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_XLSX_UNCOMPRESSED_BYTES) {
      throw new Error("XLSX archive exceeds maximum total uncompressed XML size (50 MB).");
    }

    offset = nameEnd + extraLen + commentLen;
    inspected += 1;
  }

  return {
    entryCount: inspected,
    totalUncompressedBytes: totalUncompressed,
  };
}

function normalizeCell(val: unknown): unknown {
  if (typeof val === "string") {
    return val.normalize("NFC").trim();
  }
  return val;
}

export async function parseImportBuffer(
  buffer: Buffer,
  format: ImportFormat,
): Promise<ParsedImportTable> {
  if (buffer.byteLength === 0) {
    throw new Error("Import file is empty.");
  }
  if (buffer.byteLength > MAX_IMPORT_FILE_BYTES) {
    throw new Error(`Import file exceeds ${MAX_IMPORT_FILE_BYTES} bytes limit.`);
  }

  let rawRows: unknown[][];

  if (format === "csv") {
    let text = buffer.toString("utf8");
    if (text.startsWith("\uFEFF")) {
      text = text.slice(1);
    }
    text = text.normalize("NFC");
    rawRows = parseCsvSync(text, {
      columns: false,
      skip_empty_lines: true,
      relax_column_count: true,
      bom: true,
      comment: "#",
    }) as unknown[][];
  } else {
    inspectXlsxZipDirectory(buffer);
    const sheets = await readXlsxFile(buffer);
    rawRows = (sheets[0]?.data ?? []) as unknown[][];
  }

  const nonEmptyRows = rawRows.filter((row) =>
    row.some((cell) => cell !== null && cell !== undefined && String(cell).trim() !== ""),
  );

  const headerRow = nonEmptyRows[0];
  if (!headerRow) {
    throw new Error("Import file has no header row.");
  }

  const headers = headerRow.map((cell) => String(normalizeCell(cell) ?? ""));
  const dataRows = nonEmptyRows.slice(1);

  if (dataRows.length > MAX_IMPORT_ROWS) {
    throw new Error(
      `Import contains ${dataRows.length} rows, exceeding maximum of ${MAX_IMPORT_ROWS} rows per file.`,
    );
  }

  return {
    headers,
    rows: dataRows.map((row, idx) => ({
      rowNumber: idx + 2,
      values: row.map(normalizeCell),
    })),
  };
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function formatUtcDate(dt: Date): string {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function parseImportDate(
  raw: unknown,
  dateFormat: ImportDateFormat,
): { ok: true; isoDate: string } | { ok: false; message: string } {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const y = raw.getUTCFullYear();
    const m = raw.getUTCMonth() + 1;
    const d = raw.getUTCDate();
    if (!isValidCalendarDate(y, m, d)) {
      return { ok: false, message: "Date cell is out of valid calendar range." };
    }
    return { ok: true, isoDate: formatUtcDate(raw) };
  }

  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw < 2958466) {
    // Excel 1900 serial date (adjust for Excel's 1900 leap year bug)
    const utcDays = Math.floor(raw - (raw >= 60 ? 25569 : 25568));
    const dt = new Date(utcDays * 86400 * 1000);
    if (!Number.isNaN(dt.getTime())) {
      return { ok: true, isoDate: formatUtcDate(dt) };
    }
  }

  const str = typeof raw === "string" ? raw.trim() : "";
  if (!str) {
    return { ok: false, message: "Date is required." };
  }

  if (dateFormat === "AUTO") {
    const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
    if (!isoMatch) {
      return {
        ok: false,
        message: "Ambiguous date format; choose DD/MM/YYYY or YYYY-MM-DD.",
      };
    }
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return { ok: false, message: "Date is not a valid calendar date." };
    }
    return {
      ok: true,
      isoDate: `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`,
    };
  }

  if (dateFormat === "YYYY-MM-DD") {
    const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
    if (!isoMatch) {
      return {
        ok: false,
        message: "Invalid or ambiguous date; expected YYYY-MM-DD.",
      };
    }
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return { ok: false, message: "Date is not a valid calendar date." };
    }
    return {
      ok: true,
      isoDate: `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`,
    };
  }

  // DD/MM/YYYY selected
  const dmyMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(str);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    const year = Number(dmyMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return { ok: false, message: "Date is not a valid DD/MM/YYYY calendar date." };
    }
    return {
      ok: true,
      isoDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    };
  }

  // Unambiguous ISO YYYY-MM-DD is also safe to accept when explicitly 4-digit year first
  const isoFallback = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (isoFallback) {
    const year = Number(isoFallback[1]);
    const month = Number(isoFallback[2]);
    const day = Number(isoFallback[3]);
    if (isValidCalendarDate(year, month, day)) {
      return {
        ok: true,
        isoDate: `${isoFallback[1]}-${isoFallback[2]}-${isoFallback[3]}`,
      };
    }
  }

  return {
    ok: false,
    message: "Invalid date format; expected DD/MM/YYYY or YYYY-MM-DD.",
  };
}

export function normalizeClassSectionKey(className: string, sectionName: string): string {
  const cleanClass = className.normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");
  const cleanSection = sectionName.normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");
  return `${cleanClass}::${cleanSection}`;
}

export function normalizePhoneNumber(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  let str = String(raw).normalize("NFC").trim();
  if (!str) return null;
  // Strip spaces, dashes, parentheses
  str = str.replace(/[\s\-()]/g, "");
  // Handle 10-digit Indian mobile numbers cleanly
  if (/^[6-9]\d{9}$/.test(str)) {
    return `+91${str}`;
  }
  if (/^91[6-9]\d{9}$/.test(str)) {
    return `+${str}`;
  }
  if (/^\+\d{8,15}$/.test(str)) {
    return str;
  }
  return null;
}

export function maskPersonName(firstName: string, lastName: string): string {
  const maskPart = (p: string) => {
    const t = p.trim();
    if (!t) return "***";
    const chars = Array.from(t);
    return `${chars[0]}***`;
  };
  return `${maskPart(firstName)} ${maskPart(lastName)}`.trim();
}

export const IMPORT_TEMPLATE_COLUMNS: Record<ImportEntityType, string[]> = {
  students: [
    "admission_number",
    "first_name",
    "last_name",
    "date_of_birth",
    "gender",
    "class_name",
    "section_name",
    "roll_number",
    "status",
    "guardian_name",
    "guardian_phone",
    "guardian_relationship",
    "guardian_email",
    "guardian_address",
    "guardian2_name",
    "guardian2_phone",
    "guardian2_relationship",
    "guardian2_email",
  ],
  staff: [
    "first_name",
    "last_name",
    "designation",
    "department",
    "employee_code",
    "employment_type",
    "joining_date",
    "qualifications",
  ],
  subjects: ["code", "name", "is_elective"],
};

const TEMPLATE_SAMPLE_ROWS: Record<ImportEntityType, string[]> = {
  students: [
    "",
    "Aarav",
    "Sharma",
    "15/08/2014",
    "male",
    "VIII",
    "A",
    "1",
    "active",
    "Rajesh Sharma",
    "9876543210",
    "father",
    "rajesh.sharma@example.com",
    "12 MG Road, Jaipur",
    "Sunita Sharma",
    "9876543211",
    "mother",
    "",
  ],
  staff: [
    "Meera",
    "Nair",
    "Senior Teacher",
    "Mathematics",
    "EMP-101",
    "full_time",
    "01/04/2024",
    "M.Sc Mathematics; B.Ed",
  ],
  subjects: ["MATH-08", "Mathematics", "false"],
};

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function colLetter(index: number): string {
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function buildSimpleXlsxBuffer(rows: string[][]): Buffer {
  const rowsXml = rows
    .map((row, rIdx) => {
      const rNum = rIdx + 1;
      const cells = row
        .map((val, cIdx) => {
          const ref = `${colLetter(cIdx)}${rNum}`;
          return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(val)}</t></is></c>`;
        })
        .join("");
      return `<row r="${rNum}">${cells}</row>`;
    })
    .join("");

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Template" sheetId="1" r:id="rId1"/></sheets></workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`;

  const zipped = zipSync({
    "[Content_Types].xml": Buffer.from(contentTypesXml, "utf8"),
    "_rels/.rels": Buffer.from(rootRelsXml, "utf8"),
    "xl/workbook.xml": Buffer.from(workbookXml, "utf8"),
    "xl/_rels/workbook.xml.rels": Buffer.from(workbookRelsXml, "utf8"),
    "xl/worksheets/sheet1.xml": Buffer.from(sheetXml, "utf8"),
  });
  return Buffer.from(zipped);
}

export async function generateTemplateBuffer(
  entity: ImportEntityType,
  format: ImportFormat,
): Promise<Buffer> {
  const headers = IMPORT_TEMPLATE_COLUMNS[entity];
  const sample = TEMPLATE_SAMPLE_ROWS[entity];

  if (format === "csv") {
    const headerLine = headers.map(sanitizeCsvCell).join(",");
    const sampleLine = sample.map(sanitizeCsvCell).join(",");
    const noteLine =
      entity === "staff"
        ? "# Note: Staff import creates staff profiles only. No user accounts or login emails are sent."
        : entity === "students"
          ? "# Note: Leave admission_number blank to auto-generate. Guardian portal access is off by default."
          : "# Note: Subjects are matched by unique code within the school.";
    return Buffer.from(`\uFEFF${noteLine}\r\n${headerLine}\r\n${sampleLine}\r\n`, "utf8");
  }

  return buildSimpleXlsxBuffer([headers, sample]);
}
