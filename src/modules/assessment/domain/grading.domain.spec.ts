import {
  CBSE_STYLE_TEMPLATE,
  computeCompetitionRanks,
  computeTermWeightedResults,
  evaluateStudentExamResult,
  ICSE_STYLE_TEMPLATE,
  lookupGradeBand,
  roundHalfUp2,
  validateLowerBoundBands,
  validateTermExamWeights,
} from "./grading.domain";

describe("Assessment Grading & Ranking Domain (Phase 17)", () => {
  it("rounds percentages to 2 decimals using half-up arithmetic without float drift", () => {
    expect(roundHalfUp2(90.5, 100)).toBe(90.5);
    expect(roundHalfUp2(1, 3)).toBe(33.33);
    expect(roundHalfUp2(2, 3)).toBe(66.67);
    expect(roundHalfUp2(1.005, 100)).toBe(1.01);
    expect(roundHalfUp2(10.005, 100)).toBe(10.01);
    expect(roundHalfUp2(10.004, 100)).toBe(10);
  });

  it("uses lower-bound-only bands so fractional percentages like 90.50 never fall between bands", () => {
    validateLowerBoundBands(CBSE_STYLE_TEMPLATE.bands, CBSE_STYLE_TEMPLATE.passPercentage);
    validateLowerBoundBands(ICSE_STYLE_TEMPLATE.bands, ICSE_STYLE_TEMPLATE.passPercentage);

    expect(lookupGradeBand(90.5, CBSE_STYLE_TEMPLATE.bands).label).toBe("A1");
    expect(lookupGradeBand(89.99, CBSE_STYLE_TEMPLATE.bands).label).toBe("A2");
    expect(lookupGradeBand(33.0, CBSE_STYLE_TEMPLATE.bands).label).toBe("D");
    expect(lookupGradeBand(32.99, CBSE_STYLE_TEMPLATE.bands).label).toBe("E1");
    expect(lookupGradeBand(0, CBSE_STYLE_TEMPLATE.bands).label).toBe("E2");
    expect(lookupGradeBand(35.0, ICSE_STYLE_TEMPLATE.bands).label).toBe("6");
    expect(lookupGradeBand(34.99, ICSE_STYLE_TEMPLATE.bands).label).toBe("7");

    expect(() =>
      validateLowerBoundBands([{ label: "A", minPercentage: 50, gradePoint: 8 }], 33),
    ).toThrow(/0%/);
  });

  it("treats AB as 0 marks in denominator and fails subject/exam while keeping student ranked", () => {
    const res = evaluateStudentExamResult(
      [
        {
          examSubjectId: "math",
          maxMarks: 100,
          passMarks: 33,
          status: "present",
          marksObtained: 90,
        },
        {
          examSubjectId: "sci",
          maxMarks: 100,
          passMarks: 33,
          status: "absent",
          marksObtained: null,
        },
      ],
      CBSE_STYLE_TEMPLATE,
    );

    expect(res.totalObtained).toBe(90);
    expect(res.totalMax).toBe(200);
    expect(res.percentage).toBe(45);
    expect(res.grade).toBe("C2");
    expect(res.passed).toBe(false); // failed Science (AB) even though overall 45% >= 33%
    expect(res.rankable).toBe(true);
    expect(res.subjects[1]?.displayValue).toBe("AB");
  });

  it("excludes EXEMPT subjects from both marks and maximum without failing the student", () => {
    const res = evaluateStudentExamResult(
      [
        {
          examSubjectId: "math",
          maxMarks: 100,
          passMarks: 33,
          status: "present",
          marksObtained: 90,
        },
        {
          examSubjectId: "music",
          maxMarks: 100,
          passMarks: 33,
          status: "exempt",
          marksObtained: null,
        },
      ],
      CBSE_STYLE_TEMPLATE,
    );

    expect(res.totalObtained).toBe(90);
    expect(res.totalMax).toBe(100);
    expect(res.percentage).toBe(90);
    expect(res.grade).toBe("A1");
    expect(res.passed).toBe(true);
    expect(res.rankable).toBe(true);
  });

  it("marks an all-EXEMPT student as non-rankable with null percentage and null rank", () => {
    const res = evaluateStudentExamResult(
      [
        {
          examSubjectId: "math",
          maxMarks: 100,
          passMarks: 33,
          status: "exempt",
          marksObtained: null,
        },
      ],
      CBSE_STYLE_TEMPLATE,
    );

    expect(res.percentage).toBeNull();
    expect(res.rankable).toBe(false);

    const ranks = computeCompetitionRanks([
      { id: "s1", percentage: 95 },
      { id: "s2", percentage: 90 },
      { id: "s3", percentage: 90 },
      { id: "s4", percentage: 80 },
      { id: "s5", percentage: res.percentage },
    ]);
    expect(ranks.get("s1")).toBe(1);
    expect(ranks.get("s2")).toBe(2);
    expect(ranks.get("s3")).toBe(2);
    expect(ranks.get("s4")).toBe(4);
    expect(ranks.get("s5")).toBeNull();
  });

  it("combines exam results into term weighted results with competition ranks", () => {
    validateTermExamWeights([20, 30, 50]);
    expect(() => validateTermExamWeights([20, 30])).toThrow(/100/);

    const byStudent = new Map([
      [
        "s1",
        [
          { studentId: "s1", weightage: 20, percentage: 90, passed: true },
          { studentId: "s1", weightage: 30, percentage: 80, passed: true },
          { studentId: "s1", weightage: 50, percentage: 95, passed: true },
        ],
      ],
      [
        "s2",
        [
          { studentId: "s2", weightage: 20, percentage: 90, passed: true },
          { studentId: "s2", weightage: 30, percentage: 80, passed: true },
          { studentId: "s2", weightage: 50, percentage: 95, passed: true },
        ],
      ],
      [
        "s3",
        [
          { studentId: "s3", weightage: 20, percentage: 60, passed: true },
          { studentId: "s3", weightage: 30, percentage: 50, passed: false },
          { studentId: "s3", weightage: 50, percentage: 70, passed: true },
        ],
      ],
    ]);

    const results = computeTermWeightedResults(byStudent, CBSE_STYLE_TEMPLATE);
    const s1 = results.find((r) => r.studentId === "s1");
    const s2 = results.find((r) => r.studentId === "s2");
    const s3 = results.find((r) => r.studentId === "s3");

    // 90*0.2 + 80*0.3 + 95*0.5 = 18 + 24 + 47.5 = 89.5
    expect(s1?.weightedPercentage).toBe(89.5);
    expect(s1?.grade).toBe("A2");
    expect(s1?.passed).toBe(true);
    expect(s1?.rank).toBe(1);
    expect(s2?.rank).toBe(1);
    expect(s3?.rank).toBe(3);
    expect(s3?.passed).toBe(false);
  });
});
