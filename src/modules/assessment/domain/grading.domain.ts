export type MarkStatus = "present" | "absent" | "exempt";

export interface LowerBoundGradeBand {
  label: string;
  minPercentage: number;
  gradePoint: number;
  remark?: string | null;
}

export interface GradingSchemeConfig {
  id?: string;
  name: string;
  templateSource: "cbse_style" | "icse_style" | "custom";
  isStartingTemplate: boolean;
  passPercentage: number;
  bands: LowerBoundGradeBand[];
}

export interface GradingTemplateDefinition extends GradingSchemeConfig {
  notice: string;
}

export const CBSE_STYLE_TEMPLATE: GradingTemplateDefinition = {
  name: "CBSE-style Starting Template (9-Point)",
  templateSource: "cbse_style",
  isStartingTemplate: true,
  passPercentage: 33,
  notice: "Starting template only — editable per school; not official CBSE board rules.",
  bands: [
    { label: "A1", minPercentage: 90, gradePoint: 10, remark: "Outstanding" },
    { label: "A2", minPercentage: 80, gradePoint: 9, remark: "Excellent" },
    { label: "B1", minPercentage: 70, gradePoint: 8, remark: "Very Good" },
    { label: "B2", minPercentage: 60, gradePoint: 7, remark: "Good" },
    { label: "C1", minPercentage: 50, gradePoint: 6, remark: "Above Average" },
    { label: "C2", minPercentage: 40, gradePoint: 5, remark: "Average" },
    { label: "D", minPercentage: 33, gradePoint: 4, remark: "Pass" },
    { label: "E1", minPercentage: 20, gradePoint: 0, remark: "Needs Improvement" },
    { label: "E2", minPercentage: 0, gradePoint: 0, remark: "Unsatisfactory" },
  ],
};

export const ICSE_STYLE_TEMPLATE: GradingTemplateDefinition = {
  name: "ICSE-style Starting Template (7-Point)",
  templateSource: "icse_style",
  isStartingTemplate: true,
  passPercentage: 35,
  notice: "Starting template only — editable per school; not official ICSE board rules.",
  bands: [
    { label: "1", minPercentage: 90, gradePoint: 10, remark: "Very Good" },
    { label: "2", minPercentage: 80, gradePoint: 9, remark: "Good" },
    { label: "3", minPercentage: 70, gradePoint: 8, remark: "Credit" },
    { label: "4", minPercentage: 60, gradePoint: 7, remark: "Credit" },
    { label: "5", minPercentage: 50, gradePoint: 6, remark: "Pass" },
    { label: "6", minPercentage: 35, gradePoint: 4, remark: "Pass" },
    { label: "7", minPercentage: 0, gradePoint: 0, remark: "Fail" },
  ],
};

function scaleToMicros(value: number): bigint {
  const fixed = value.toFixed(6);
  const [intPart = "0", fracPart = ""] = fixed.split(".");
  return BigInt(intPart) * 1_000_000n + BigInt(fracPart.padEnd(6, "0").slice(0, 6));
}

/**
 * Computes (obtained / maxMarks) * 100 rounded to 2 decimal places using exact
 * integer half-up arithmetic so values like 90.50 or 0.005 never suffer IEEE-754 drift.
 */
export function roundHalfUp2(obtained: number, maxMarks: number): number {
  if (!Number.isFinite(obtained) || !Number.isFinite(maxMarks) || maxMarks <= 0) {
    throw new Error("maxMarks must be a positive finite number");
  }
  if (obtained < 0) {
    throw new Error("obtained cannot be negative");
  }
  const obtainedScaled = scaleToMicros(obtained);
  const maxScaled = scaleToMicros(maxMarks);
  if (maxScaled <= 0n) {
    throw new Error("maxMarks must be greater than zero");
  }
  const numerator = obtainedScaled * 10000n;
  const quotient = numerator / maxScaled;
  const remainder = numerator % maxScaled;
  const roundedBp = remainder * 2n >= maxScaled ? quotient + 1n : quotient;
  return Number(roundedBp) / 100;
}

/**
 * Validates lower-bound-only grading bands so no percentage in [0, 100] falls between bands.
 */
export function validateLowerBoundBands(
  bands: LowerBoundGradeBand[],
  passPercentage: number,
): void {
  if (passPercentage < 0 || passPercentage > 100) {
    throw new Error("passPercentage must be between 0 and 100");
  }
  if (bands.length === 0) {
    throw new Error("At least one grade band is required");
  }
  const seen = new Set<number>();
  let hasZeroLowerBound = false;
  for (const band of bands) {
    if (!band.label.trim()) {
      throw new Error("Grade band label cannot be empty");
    }
    if (band.minPercentage < 0 || band.minPercentage > 100) {
      throw new Error("Band minPercentage must be between 0 and 100");
    }
    const key = Math.round(band.minPercentage * 100);
    if (seen.has(key)) {
      throw new Error(`Duplicate band minPercentage: ${band.minPercentage}`);
    }
    seen.add(key);
    if (key === 0) {
      hasZeroLowerBound = true;
    }
  }
  if (!hasZeroLowerBound) {
    throw new Error("Grading bands must include a 0% lower bound so every score maps to a grade");
  }
}

export function lookupGradeBand(
  percentage: number,
  bands: LowerBoundGradeBand[],
): LowerBoundGradeBand {
  const sorted = [...bands].sort((a, b) => b.minPercentage - a.minPercentage);
  for (const band of sorted) {
    if (percentage >= band.minPercentage) {
      return band;
    }
  }
  const fallback = sorted[sorted.length - 1];
  if (!fallback) {
    throw new Error("No grade bands configured");
  }
  return fallback;
}

export interface StudentSubjectMarkInput {
  examSubjectId: string;
  maxMarks: number;
  passMarks: number | null;
  status: MarkStatus;
  marksObtained: number | null;
}

export interface EvaluatedSubjectMark {
  examSubjectId: string;
  status: MarkStatus;
  displayValue: string;
  countedObtained: number;
  countedMax: number;
  passedSubject: boolean;
}

export interface EvaluatedStudentExamResult {
  totalObtained: number;
  totalMax: number;
  percentage: number | null;
  grade: string | null;
  gradePoint: number | null;
  passed: boolean;
  rankable: boolean;
  subjects: EvaluatedSubjectMark[];
}

export function evaluateStudentExamResult(
  subjects: StudentSubjectMarkInput[],
  scheme: GradingSchemeConfig,
): EvaluatedStudentExamResult {
  validateLowerBoundBands(scheme.bands, scheme.passPercentage);

  let totalObtainedBp = 0;
  let totalMaxBp = 0;
  let allNonExemptSubjectsPassed = true;
  let nonExemptCount = 0;

  const evaluatedSubjects: EvaluatedSubjectMark[] = subjects.map((subj) => {
    if (subj.status === "exempt") {
      return {
        examSubjectId: subj.examSubjectId,
        status: "exempt",
        displayValue: "EXEMPT",
        countedObtained: 0,
        countedMax: 0,
        passedSubject: true,
      };
    }

    nonExemptCount += 1;
    const obtained = subj.status === "absent" ? 0 : (subj.marksObtained ?? 0);
    if (obtained < 0 || obtained > subj.maxMarks) {
      throw new Error(`Marks ${obtained} out of range [0, ${subj.maxMarks}]`);
    }
    const passedSubject = subj.passMarks === null ? true : obtained >= subj.passMarks;
    if (!passedSubject) {
      allNonExemptSubjectsPassed = false;
    }

    totalObtainedBp += Math.round(obtained * 100);
    totalMaxBp += Math.round(subj.maxMarks * 100);

    return {
      examSubjectId: subj.examSubjectId,
      status: subj.status,
      displayValue: subj.status === "absent" ? "AB" : String(obtained),
      countedObtained: obtained,
      countedMax: subj.maxMarks,
      passedSubject,
    };
  });

  if (nonExemptCount === 0 || totalMaxBp === 0) {
    return {
      totalObtained: 0,
      totalMax: 0,
      percentage: null,
      grade: null,
      gradePoint: null,
      passed: true,
      rankable: false,
      subjects: evaluatedSubjects,
    };
  }

  const totalObtained = totalObtainedBp / 100;
  const totalMax = totalMaxBp / 100;
  const percentage = roundHalfUp2(totalObtained, totalMax);
  const band = lookupGradeBand(percentage, scheme.bands);
  const passed = allNonExemptSubjectsPassed && percentage >= scheme.passPercentage;

  return {
    totalObtained,
    totalMax,
    percentage,
    grade: band.label,
    gradePoint: band.gradePoint,
    passed,
    rankable: true,
    subjects: evaluatedSubjects,
  };
}

/**
 * Competition ranking (1, 2, 2, 4). Entries with null percentage receive null rank.
 */
export function computeCompetitionRanks<T extends { id: string; percentage: number | null }>(
  entries: T[],
): Map<string, number | null> {
  const rankMap = new Map<string, number | null>();
  const rankable = entries
    .filter((e): e is T & { percentage: number } => e.percentage !== null)
    .sort((a, b) => b.percentage - a.percentage);

  for (const e of entries) {
    if (e.percentage === null) {
      rankMap.set(e.id, null);
    }
  }

  let prevPct: number | null = null;
  let currentRank = 0;
  for (let i = 0; i < rankable.length; i++) {
    const item = rankable[i];
    if (!item) continue;
    if (prevPct === null || item.percentage !== prevPct) {
      currentRank = i + 1;
      prevPct = item.percentage;
    }
    rankMap.set(item.id, currentRank);
  }
  return rankMap;
}

export interface TermExamResultEntry {
  studentId: string;
  weightage: number;
  percentage: number | null;
  passed: boolean;
}

export interface EvaluatedTermWeightedResult {
  studentId: string;
  weightedPercentage: number | null;
  grade: string | null;
  gradePoint: number | null;
  passed: boolean;
  rank: number | null;
}

export function validateTermExamWeights(weights: number[]): void {
  if (weights.length === 0) {
    throw new Error("At least one exam is required for term weighted results");
  }
  let sumBp = 0;
  for (const w of weights) {
    if (!Number.isFinite(w) || w <= 0) {
      throw new Error("Each exam weightage must be positive");
    }
    sumBp += Math.round(w * 100);
  }
  if (sumBp !== 10000) {
    throw new Error(`Term exam weightages must sum to 100 (got ${sumBp / 100})`);
  }
}

export function computeTermWeightedResults(
  entriesByStudent: Map<string, TermExamResultEntry[]>,
  scheme: GradingSchemeConfig,
): EvaluatedTermWeightedResult[] {
  validateLowerBoundBands(scheme.bands, scheme.passPercentage);

  const interim: Array<Omit<EvaluatedTermWeightedResult, "rank">> = [];
  for (const [studentId, entries] of entriesByStudent.entries()) {
    let weightedSum = 0;
    let activeWeightSum = 0;
    let allPassed = true;

    for (const entry of entries) {
      if (entry.percentage === null) {
        continue;
      }
      weightedSum += entry.percentage * entry.weightage;
      activeWeightSum += entry.weightage;
      if (!entry.passed) {
        allPassed = false;
      }
    }

    if (activeWeightSum === 0) {
      interim.push({
        studentId,
        weightedPercentage: null,
        grade: null,
        gradePoint: null,
        passed: true,
      });
      continue;
    }

    // Divide weightedSum by activeWeightSum*100 via roundHalfUp2(weightedSum, activeWeightSum * 100)
    const weightedPercentage = roundHalfUp2(weightedSum, activeWeightSum * 100);
    const band = lookupGradeBand(weightedPercentage, scheme.bands);
    interim.push({
      studentId,
      weightedPercentage,
      grade: band.label,
      gradePoint: band.gradePoint,
      passed: allPassed && weightedPercentage >= scheme.passPercentage,
    });
  }

  const ranks = computeCompetitionRanks(
    interim.map((r) => ({ id: r.studentId, percentage: r.weightedPercentage })),
  );

  return interim.map((r) => ({
    ...r,
    rank: ranks.get(r.studentId) ?? null,
  }));
}
