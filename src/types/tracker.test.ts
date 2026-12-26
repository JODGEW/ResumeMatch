import { describe, expect, it } from 'vitest';
import { contactLabel } from './tracker';

describe('contactLabel', () => {
  const contact = { name: '', role: 'Recruiter', source: '', email: 'riley@example.com' };

  it('prefers the name and falls back to the email', () => {
    expect(contactLabel({ ...contact, name: 'Riley Synthetic' })).toBe('Riley Synthetic');
    expect(contactLabel(contact)).toBe('riley@example.com');
    expect(contactLabel({ ...contact, name: '  ' })).toBe('riley@example.com');
    // The contact lookup can return a contact whose name is null.
    expect(contactLabel({ ...contact, name: null as unknown as string })).toBe('riley@example.com');
  });

  it('is empty without a name and an email', () => {
    expect(contactLabel({ ...contact, email: undefined })).toBe('');
    expect(contactLabel(null)).toBe('');
    expect(contactLabel(undefined)).toBe('');
  });
});
