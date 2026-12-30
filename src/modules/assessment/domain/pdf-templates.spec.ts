import {
  detectLogoMimeType,
  MAX_SCHOOL_LOGO_BYTES,
  renderHallTicketsHtml,
  renderReportCardHtml,
} from "./pdf-templates";

describe("Assessment PDF Templates & Logo Validation (Phase 17b)", () => {
  it("accepts PNG and JPEG magic bytes and rejects SVG or oversized buffers", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', "utf8");
    const oversized = Buffer.alloc(MAX_SCHOOL_LOGO_BYTES + 1, 0);
    oversized[0] = 0x89;
    oversized[1] = 0x50;
    oversized[2] = 0x4e;
    oversized[3] = 0x47;
    oversized[4] = 0x0d;
    oversized[5] = 0x0a;
    oversized[6] = 0x1a;
    oversized[7] = 0x0a;

    expect(detectLogoMimeType(png)).toBe("image/png");
    expect(detectLogoMimeType(jpg)).toBe("image/jpeg");
    expect(detectLogoMimeType(svg)).toBeNull();
    expect(detectLogoMimeType(oversized)).toBeNull();
  });

  it("renders A4 report card HTML with snapshotted scheme, AB/EXEMPT labels, and blank signature lines", () => {
    const html = renderReportCardHtml({
      schoolName: "Green Valley <Public> School",
      logoDataUri: "data:image/png;base64,AAAA",
      examName: "Mid-Term",
      academicYearName: "AY 2026-27",
      studentName: "Aarav One",
      admissionNumber: "2026/0001",
      className: "VIII",
      sectionName: "A",
      schemeName: "Snapshotted CBSE",
      totalObtained: 90,
      totalMax: 200,
      percentage: 45,
      grade: "C2",
      gradePoint: 6,
      passed: false,
      sectionRank: 2,
      classRank: 3,
      subjects: [
        {
          subjectName: "Mathematics",
          subjectCode: "MATH",
          maxMarks: 100,
          passMarks: 33,
          status: "present",
          marksObtained: 90,
        },
        {
          subjectName: "Science",
          subjectCode: "SCI",
          maxMarks: 100,
          passMarks: 33,
          status: "absent",
          marksObtained: null,
        },
        {
          subjectName: "Art",
          subjectCode: null,
          maxMarks: 50,
          passMarks: null,
          status: "exempt",
          marksObtained: null,
        },
      ],
    });

    expect(html).toContain("@page { size: A4;");
    expect(html).toContain("Green Valley &lt;Public&gt; School");
    expect(html).toContain("Snapshotted CBSE");
    expect(html).toContain("AB");
    expect(html).toContain("EXEMPT");
    expect(html).toContain("Class Teacher");
    expect(html).toContain("Principal");
    expect(html).not.toContain("<svg");
  });

  it("renders hall ticket HTML with section schedule", () => {
    const html = renderHallTicketsHtml([
      {
        schoolName: "Green Valley School",
        logoDataUri: null,
        examName: "Mid-Term",
        academicYearName: "AY 2026-27",
        studentName: "Aarav One",
        admissionNumber: "2026/0001",
        className: "VIII",
        sectionName: "A",
        subjects: [
          {
            subjectName: "Mathematics",
            subjectCode: "MATH",
            examDate: "2026-09-10",
            startMinute: 540,
            endMinute: 660,
          },
        ],
      },
    ]);

    expect(html).toContain("Hall Ticket");
    expect(html).toContain("09:00 AM");
    expect(html).toContain("11:00 AM");
    expect(html).toContain("Mathematics (MATH)");
  });
});
