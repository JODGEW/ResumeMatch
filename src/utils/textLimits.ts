/** Same value as MAX_JD_CHARS in the backend's generatePresignedUrl and interviewStart. */
export const MAX_JD_CHARS = 20_000;

/** Same value as MAX_RESUME_PAGES in the backend's analyzeResume, which does the counting. */
export const MAX_RESUME_PAGES = 5;

/** Code points, like the backend's Python len(). `.length` counts an emoji as 2. */
export function countChars(text: string): number {
  return Array.from(text).length;
}
