/** Same value as MAX_JD_CHARS in the backend's generatePresignedUrl and interviewStart. */
export const MAX_JD_CHARS = 20_000;

/** Code points, like the backend's Python len(). `.length` counts an emoji as 2. */
export function countChars(text: string): number {
  return Array.from(text).length;
}
