# UI text guide

Rules for every word on screen: labels, hints, errors, placeholders, buttons, empty states. Each rule can be checked as pass or fail. The interface is in English only.

Text that may be shortened but never removed is listed in `CLAUDE.md`, section "UI text".

## 1. Principles

1. Say what the user needs at this step, and nothing else. If removing a sentence changes no decision, remove it.
2. Say each thing once per screen.
3. Never promise more than the product does. Check the behaviour in code before writing "only", "never", "always", "instant" or a time.
4. Limits, errors and warnings stay visible. Secondary detail goes in an info popover next to the label.
5. Shorten first. Use a popover only for what still matters after shortening.

## 2. Length limits

Count characters, spaces included. Do not count inserted user data such as a file name.

| Text | Limit | Lines | Over the limit |
| --- | --- | --- | --- |
| Field or section label | 3 words, 24 characters | 1 | Move the detail to a hint or popover |
| Placeholder | 20 characters | 1 | Move it to a hint outside the field |
| Hint, section intro | 60 characters, or 2 sentences of 40 | 2 on a phone | Popover |
| Page subtitle | 80 characters | 2 on a phone | Cut |
| Button, link | 4 words | 1 | Shorter verb and noun |
| Status (loading, progress) | 80 characters | 2 on a phone | Cut |
| Notice, warning, disabled reason | 2 sentences, 140 characters | 4 on a phone | Popover for the background only |
| Error | 2 sentences: what happened, what to do | 4 on a phone | Cut |
| Empty state | 1 title, 2 sentences | 4 on a phone | Cut |
| Dialog body | 2 sentences: what changes, whether it can be undone | 4 on a phone | Cut |
| Popover | 1 title, 2 paragraphs, 1 list of up to 5 items | fits the phone screen | Split or cut |

A form section has at most two hint areas.

## 3. Wording

1. Use plain verbs and "you". No slogans, no "please note", no "simply" or "just".
2. An error gives the reason, then the next step. "Failed to load" alone does not pass.
3. A placeholder is a short example only ("company.com"). It never carries a rule, an instruction or the field's name. A field whose value cannot have an example, such as a password, has no placeholder.
4. Every field has a visible label or an `aria-label`. A placeholder does not count.
5. A single sentence has no final period. Two or more sentences each end with one. Exceptions: errors, warnings and dialog bodies may keep the period on a single sentence.
6. No em dash or en dash. Use a period, a comma, a colon, or "to" for a range ("10 to 20 seconds"). A missing value in a table is "N/A".
7. The middle dot separates short facts of equal rank ("Behavioral · 8 questions"). It does not join sentences.
8. Buttons start with a verb and use sentence case.
9. Name controls exactly as they appear on screen ("select Finish answer").
10. Do not name internal services unless the user will see that name, for example as an email sender.
11. In a popover, write mappings one per line as `name = meaning`.

## 4. Typography

1. Hints, errors, rules and explanations are at least 12px, with line height 1.4 to 1.5.
2. Badges, chart labels and glyphs in icons may go down to 10px, but not to carry a rule or an error.
3. Hints, errors and rules are never cut with an ellipsis and never use `white-space: nowrap`.
4. User data (file name, job title, company) wraps by default. It may be cut where one line is required, if the full text can be read elsewhere: on the same screen, or in a `title` plus another page.
5. A hint sits 4 to 8px from its field or heading, or 12px when it shares a row with a control. The next field is 16 to 24px away.
6. No page scrolls sideways at 390px, including with an 80-character file name.

## 5. Info popover

1. Use `src/components/InfoPopover.tsx`. No second popover, no `title` tooltip for explanations.
2. Place it right after the label or heading it explains.
3. It holds secondary detail only. Text on the must-keep list in `CLAUDE.md` is also visible outside it.
4. Do not place it on the live interview screen, where Space records.

## 6. Exceptions

These may break sections 2 to 4:

- Sample and demo data, model output, user input, and text returned by the backend.
- Privacy, Terms and Support pages.
- Landing page marketing copy and its scaled-down product previews.
- The analysis timeout message. The frozen release oracle checks it word for word, and it carries the warning not to submit twice.

## 7. Old text

Text that breaks a rule and is not in the screen you are changing stays as it is. Fix it when you change that screen. Do not start a repo-wide rewrite.

Known old text: several buttons in title case ("Start Interview", "View Resume", "Analyze Resume"). Release checks and browser tests look some of them up by name. In Tracker, the status names ("Not Applied", "Followed Up", "No Response") are in title case, and the quick actions "Replied", "Interviewing" and "Offer" do not start with a verb.

## 8. Checks

Before handing off a text change:

1. Every new or changed string is within section 2.
2. `grep -rnE '—|–' src/pages src/components --include='*.tsx'` shows only comments the exceptions in section 6 and the old text in section 7.
3. No hint, error or rule in the changed CSS is under 12px, cut, or `nowrap`.
4. Everything on the must-keep list that the screen had is still visible without opening a popover.
5. The screen was viewed at 1440, 1280 and 390px, light and dark, in its error, empty and long-content states.
6. Terms match section 9.
7. If Results or Interview Results changed, `src/pages/landing/` shows the same text.
8. Tests changed only where they quote the text.

## 9. Glossary

One name per thing.

| Use | For | Not |
| --- | --- | --- |
| analysis | One resume scored against one job description | scan, run, report |
| job description | The text the user pastes | posting, JD, ad |
| resume | The uploaded PDF | CV, document |
| match score | The 0 to 100 score of an analysis | rating, fit score |
| matched keywords, missing keywords | The two keyword lists | hits, misses |
| job condition | A physical, schedule, travel, work authorization or location requirement. Shown, not counted as a keyword | requirement, constraint |
| real gap | A missing keyword the resume cannot support | weakness |
| safe edit | A wording change the resume already backs up | safe rewrite, fix |
| suggestion | A recommended addition the user makes | tip, recommendation |
| mock interview, or interview | One practice session | practice, call |
| session | A saved interview in a list or count | run |
| answer | What the user says to one question | response, turn |
| transcript | The text of an interview | log, recording |
| assessment | The scored review of an interview | evaluation, grading |
| interview report | The downloadable file | export |
| Tracker | The applications page and its data | board, pipeline |
| application | One tracked job | entry, card |
| outreach | Contacting someone about an application | networking |
| outreach score | The 0 to 100 score in Tracker | priority |
| contact | A person found or saved for outreach | lead |
| History | The list of analyses | archive |
| sign in, sign out, sign up | Account actions | log in, login, register |
| demo | The shared, read-only account | trial, sandbox |
| microphone, or mic | The input device ("mic" only for the button) | audio input |
