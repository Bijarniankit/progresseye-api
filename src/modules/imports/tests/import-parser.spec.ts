import { zipSync } from "fflate";
import {
  buildErrorReportCsv,
  buildSimpleXlsxBuffer,
  generateTemplateBuffer,
  MAX_IMPORT_ROWS,
  parseImportBuffer,
  parseImportDate,
  sanitizeCsvCell,
} from "../domain/import-parser";

function buildCraftedZipWithCentralDir(params: {
  entryName: string;
  compressedSize: number;
  uncompressedSize: number;
}): Buffer {
  const nameBuf = Buffer.from(params.entryName, "utf8");
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt32LE(params.compressedSize, 18);
  localHeader.writeUInt32LE(params.uncompressedSize, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);

  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt32LE(params.compressedSize, 20);
  cdHeader.writeUInt32LE(params.uncompressedSize, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  nameBuf.copy(cdHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(localHeader.length, 16);

  return Buffer.concat([localHeader, cdHeader, eocd]);
}

describe("ImportParser & File Safety (Phase 15c)", () => {
  it("rejects a crafted XLSX zip bomb via Central Directory before reading XML", async () => {
    const bomb = buildCraftedZipWithCentralDir({
      entryName: "xl/worksheets/sheet1.xml",
      compressedSize: 100,
      uncompressedSize: 40_000_000, // 400,000:1 ratio
    });
    await expect(parseImportBuffer(bomb, "xlsx")).rejects.toThrow(/zip bomb/i);
  });

  it("rejects an .xlsm macro-enabled workbook (vbaProject.bin) renamed to .xlsx", async () => {
    const macroZip = Buffer.from(
      zipSync({
        "xl/vbaProject.bin": Buffer.from("macro-bytes"),
        "[Content_Types].xml": Buffer.from("<Types/>"),
      }),
    );
    await expect(parseImportBuffer(macroZip, "xlsx")).rejects.toThrow(/Macro-enabled/i);
  });

  it("parses CSV with UTF-8 BOM and preserves Devanagari names in NFC", async () => {
    const nfdName = "आरव".normalize("NFD");
    const csv = `\uFEFFfirst_name,last_name\r\n${nfdName},शर्मा\r\n`;
    const parsed = await parseImportBuffer(Buffer.from(csv, "utf8"), "csv");
    expect(parsed.headers).toEqual(["first_name", "last_name"]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]?.values[0]).toBe("आरव".normalize("NFC"));
    expect(parsed.rows[0]?.values[1]).toBe("शर्मा".normalize("NFC"));
  });

  it("neutralizes formula injection characters (=, +, -, @) in error reports while keeping input cells intact", async () => {
    const csv = `code,name,is_elective\r\n=1+1,+Math,-Sci,@Bio\r\n`;
    const parsed = await parseImportBuffer(Buffer.from(csv, "utf8"), "csv");
    expect(parsed.rows[0]?.values[0]).toBe("=1+1");

    expect(sanitizeCsvCell("=CMD()")).toBe("'=CMD()");
    expect(sanitizeCsvCell("+SUM(A1)")).toBe("'+SUM(A1)");
    expect(sanitizeCsvCell("-1+1")).toBe("'-1+1");
    expect(sanitizeCsvCell("@evil")).toBe("'@evil");

    const report = buildErrorReportCsv([
      { rowNumber: 2, field: "=bad", code: "+ERR", message: "@msg -detail" },
    ]).toString("utf8");
    expect(report).toContain("'=bad,'+ERR,'@msg -detail");
  });

  it("handles DD/MM/YYYY default, YYYY-MM-DD explicit, Excel Date cells, and rejects ambiguous slash dates when YYYY-MM-DD is chosen", () => {
    expect(parseImportDate("15/08/2014", "DD/MM/YYYY")).toEqual({
      ok: true,
      isoDate: "2014-08-15",
    });
    expect(parseImportDate("31/02/2014", "DD/MM/YYYY").ok).toBe(false);
    expect(parseImportDate("03/04/2015", "YYYY-MM-DD").ok).toBe(false);
    expect(parseImportDate("03/04/2015", "AUTO").ok).toBe(false);
    expect(parseImportDate("2015-04-03", "AUTO")).toEqual({
      ok: true,
      isoDate: "2015-04-03",
    });
    expect(parseImportDate("2015-04-03", "YYYY-MM-DD")).toEqual({
      ok: true,
      isoDate: "2015-04-03",
    });
    expect(parseImportDate(new Date("2015-03-10T00:00:00.000Z"), "YYYY-MM-DD")).toEqual({
      ok: true,
      isoDate: "2015-03-10",
    });
  });

  it("accepts 5,000 rows and rejects 5,001 rows", async () => {
    const header = "code,name,is_elective";
    const lines5000 = Array.from(
      { length: MAX_IMPORT_ROWS },
      (_, i) => `SUB-${i},Subject ${i},false`,
    );
    const ok = await parseImportBuffer(
      Buffer.from([header, ...lines5000].join("\n"), "utf8"),
      "csv",
    );
    expect(ok.rows).toHaveLength(MAX_IMPORT_ROWS);

    const lines5001 = [...lines5000, `SUB-5000,Subject 5000,false`];
    await expect(
      parseImportBuffer(Buffer.from([header, ...lines5001].join("\n"), "utf8"), "csv"),
    ).rejects.toThrow(/exceeding maximum of 5000/i);
  });

  it("generates CSV and XLSX templates with staff profile-only notice", async () => {
    const staffCsv = (await generateTemplateBuffer("staff", "csv")).toString("utf8");
    expect(staffCsv).toContain("No user accounts or login emails are sent");

    const studentsXlsx = await generateTemplateBuffer("students", "xlsx");
    const parsed = await parseImportBuffer(studentsXlsx, "xlsx");
    expect(parsed.headers).toContain("admission_number");
    expect(parsed.rows).toHaveLength(1);

    // Ensure XLSX round-trip works for Devanagari
    const buf = buildSimpleXlsxBuffer([["first_name"], ["आरव"]]);
    const parsedDevanagari = await parseImportBuffer(buf, "xlsx");
    expect(parsedDevanagari.rows[0]?.values[0]).toBe("आरव");
  });
});
