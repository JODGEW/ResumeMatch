import { describe, it, expect } from 'vitest';
import { MAX_JD_CHARS, countChars } from './textLimits';

describe('countChars', () => {
  it('matches the backend limit', () => {
    expect(MAX_JD_CHARS).toBe(20_000);
  });

  // Expected values are what Python's len() returns for the same text.
  it('counts code points like Python len(), not UTF-16 units', () => {
    expect(countChars('')).toBe(0);
    expect(countChars(' a\nb ')).toBe(5);
    expect(countChars('职位描述')).toBe(4);
    expect(countChars('🚀')).toBe(1);
    expect(countChars('👩‍💻')).toBe(3);
    expect(countChars('e\u0301')).toBe(2);
  });
});
