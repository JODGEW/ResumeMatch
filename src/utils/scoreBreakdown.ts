import type { Analysis, ScoreBreakdown } from '../types';

const REQUIREMENT_FIELD = {
  technical: 'technicalSkills',
  tools: 'tools',
  softSkills: 'softSkills',
  experience: 'experienceLevel',
} as const satisfies Record<keyof ScoreBreakdown, keyof NonNullable<Analysis['extractedKeywords']>>;

/** True when the job asks nothing of this category, so its score means nothing.
    Only an empty array counts: anything else leaves the score on screen. */
export function isNotRequired(
  category: keyof ScoreBreakdown,
  extractedKeywords: unknown,
  requiredYears: unknown,
): boolean {
  const fields = extractedKeywords as Record<string, unknown> | null | undefined;
  const asked = fields?.[REQUIREMENT_FIELD[category]];
  if (!Array.isArray(asked) || asked.length > 0) return false;
  // A required number of years is a requirement even with no experience entry.
  return category !== 'experience' || String(requiredYears ?? '').trim() === '';
}
