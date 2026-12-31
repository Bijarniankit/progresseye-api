export const MAX_SCHOOL_LOGO_BYTES = 2 * 1024 * 1024;

export function detectLogoMimeType(buffer: Buffer): "image/png" | "image/jpeg" | null {
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_SCHOOL_LOGO_BYTES) {
    return null;
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.byteLength >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buffer.byteLength >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  return null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatMinute(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  const suffix = h >= 12 ? "PM" : "AM";
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour12).padStart(2, "0")}:${String(m).padStart(2, "0")} ${suffix}`;
}

export interface ReportCardRenderInput {
  schoolName: string;
  logoDataUri: string | null;
  examName: string;
  academicYearName: string;
  studentName: string;
  admissionNumber: string;
  className: string;
  sectionName: string;
  schemeName: string;
  totalObtained: number;
  totalMax: number;
  percentage: number | null;
  grade: string | null;
  gradePoint: number | null;
  passed: boolean;
  sectionRank: number | null;
  classRank: number | null;
  subjects: Array<{
    subjectName: string;
    subjectCode: string | null;
    maxMarks: number;
    passMarks: number | null;
    status: "present" | "absent" | "exempt";
    marksObtained: number | null;
  }>;
}

export function renderReportCardHtml(input: ReportCardRenderInput): string {
  const logoHtml = input.logoDataUri
    ? `<img src="${input.logoDataUri}" alt="School Logo" class="logo" />`
    : "";

  const rowsHtml = input.subjects
    .map((s) => {
      const displayMark =
        s.status === "absent"
          ? "AB"
          : s.status === "exempt"
            ? "EXEMPT"
            : String(s.marksObtained ?? 0);
      const displayMax = s.status === "exempt" ? "-" : String(s.maxMarks);
      const displayPass = s.passMarks !== null ? String(s.passMarks) : "-";
      return `<tr>
        <td>${escapeHtml(s.subjectName)}${s.subjectCode ? ` (${escapeHtml(s.subjectCode)})` : ""}</td>
        <td class="num">${displayMax}</td>
        <td class="num">${displayPass}</td>
        <td class="num"><strong>${escapeHtml(displayMark)}</strong></td>
      </tr>`;
    })
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  @page { size: A4; margin: 12mm; }
  body { font-family: Arial, Helvetica, sans-serif; color: #111827; font-size: 12px; margin: 0; }
  .sheet { border: 1.5px solid #1f2937; padding: 20px; }
  .header { display: flex; align-items: center; gap: 16px; border-bottom: 1.5px solid #1f2937; padding-bottom: 12px; margin-bottom: 16px; }
  .logo { max-height: 56px; max-width: 96px; object-fit: contain; }
  .school { font-size: 20px; font-weight: 700; margin: 0; }
  .subtitle { font-size: 13px; color: #4b5563; margin: 4px 0 0; }
  .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 24px; margin-bottom: 16px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 16px; }
  th, td { border: 1px solid #d1d5db; padding: 8px; text-align: left; }
  th { background: #f3f4f6; font-weight: 600; }
  .num { text-align: right; }
  .summary { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; background: #f9fafb; border: 1px solid #d1d5db; padding: 12px; margin-bottom: 36px; }
  .summary-label { font-size: 10px; text-transform: uppercase; color: #6b7280; }
  .summary-val { font-size: 14px; font-weight: 700; margin-top: 2px; }
  .signatures { display: flex; justify-content: space-between; margin-top: 48px; padding-top: 12px; }
  .sig-box { width: 180px; border-top: 1px solid #111827; text-align: center; padding-top: 6px; font-size: 11px; }
</style>
</head>
<body>
  <div class="sheet">
    <div class="header">
      ${logoHtml}
      <div>
        <h1 class="school">${escapeHtml(input.schoolName)}</h1>
        <p class="subtitle">Report Card &mdash; ${escapeHtml(input.examName)} (${escapeHtml(input.academicYearName)})</p>
      </div>
    </div>
    <div class="meta">
      <div><strong>Student:</strong> ${escapeHtml(input.studentName)}</div>
      <div><strong>Admission No:</strong> ${escapeHtml(input.admissionNumber)}</div>
      <div><strong>Class &amp; Section:</strong> ${escapeHtml(input.className)} - ${escapeHtml(input.sectionName)}</div>
      <div><strong>Grading Scheme:</strong> ${escapeHtml(input.schemeName)}</div>
    </div>
    <table>
      <thead>
        <tr>
          <th>Subject</th>
          <th class="num">Max Marks</th>
          <th class="num">Pass Marks</th>
          <th class="num">Marks Obtained</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <div class="summary">
      <div><div class="summary-label">Total</div><div class="summary-val">${input.totalObtained} / ${input.totalMax}</div></div>
      <div><div class="summary-label">Percentage</div><div class="summary-val">${input.percentage !== null ? `${input.percentage.toFixed(2)}%` : "EXEMPT"}</div></div>
      <div><div class="summary-label">Grade</div><div class="summary-val">${escapeHtml(input.grade ?? "-")}</div></div>
      <div><div class="summary-label">Result / Rank</div><div class="summary-val">${input.passed ? "PASS" : "FAIL"}${input.classRank !== null ? ` (Class #${input.classRank}${input.sectionRank !== null ? `, Sec #${input.sectionRank}` : ""})` : ""}</div></div>
    </div>
    <div class="signatures">
      <div class="sig-box">Class Teacher</div>
      <div class="sig-box">Principal</div>
    </div>
  </div>
</body>
</html>`;
}

export interface HallTicketRenderInput {
  schoolName: string;
  logoDataUri: string | null;
  examName: string;
  academicYearName: string;
  studentName: string;
  admissionNumber: string;
  className: string;
  sectionName: string;
  subjects: Array<{
    subjectName: string;
    subjectCode: string | null;
    examDate: string;
    startMinute: number;
    endMinute: number;
  }>;
}

export function renderHallTicketsHtml(tickets: HallTicketRenderInput[]): string {
  const pages = tickets
    .map((t) => {
      const logoHtml = t.logoDataUri
        ? `<img src="${t.logoDataUri}" alt="School Logo" class="logo" />`
        : "";
      const rows = t.subjects
        .map(
          (s) => `<tr>
            <td>${escapeHtml(s.examDate)}</td>
            <td>${escapeHtml(formatMinute(s.startMinute))} &ndash; ${escapeHtml(formatMinute(s.endMinute))}</td>
            <td>${escapeHtml(s.subjectName)}${s.subjectCode ? ` (${escapeHtml(s.subjectCode)})` : ""}</td>
          </tr>`,
        )
        .join("");

      return `<div class="ticket">
        <div class="header">
          ${logoHtml}
          <div>
            <h1 class="school">${escapeHtml(t.schoolName)}</h1>
            <p class="subtitle">Hall Ticket &mdash; ${escapeHtml(t.examName)} (${escapeHtml(t.academicYearName)})</p>
          </div>
        </div>
        <div class="meta">
          <div><strong>Student:</strong> ${escapeHtml(t.studentName)}</div>
          <div><strong>Admission No:</strong> ${escapeHtml(t.admissionNumber)}</div>
          <div><strong>Class &amp; Section:</strong> ${escapeHtml(t.className)} - ${escapeHtml(t.sectionName)}</div>
        </div>
        <table>
          <thead><tr><th>Date</th><th>Time</th><th>Subject</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <div class="signatures">
          <div class="sig-box">Student Signature</div>
          <div class="sig-box">Principal</div>
        </div>
      </div>`;
    })
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  @page { size: A4; margin: 12mm; }
  body { font-family: Arial, Helvetica, sans-serif; color: #111827; font-size: 12px; margin: 0; }
  .ticket { border: 1.5px solid #1f2937; padding: 20px; page-break-after: always; }
  .ticket:last-child { page-break-after: auto; }
  .header { display: flex; align-items: center; gap: 16px; border-bottom: 1.5px solid #1f2937; padding-bottom: 12px; margin-bottom: 16px; }
  .logo { max-height: 52px; max-width: 90px; object-fit: contain; }
  .school { font-size: 18px; font-weight: 700; margin: 0; }
  .subtitle { font-size: 13px; color: #4b5563; margin: 4px 0 0; }
  .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 24px; margin-bottom: 16px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 24px; }
  th, td { border: 1px solid #d1d5db; padding: 8px; text-align: left; }
  th { background: #f3f4f6; font-weight: 600; }
  .signatures { display: flex; justify-content: space-between; margin-top: 40px; }
  .sig-box { width: 180px; border-top: 1px solid #111827; text-align: center; padding-top: 6px; font-size: 11px; }
</style>
</head>
<body>${pages}</body>
</html>`;
}
