import { useEffect, useState } from 'react';
import '../pages/InterviewResults.css';

const COPIED_RESET_MS = 1600;

interface Props {
  answer: string;
  detail: string;
  /** 'status' where an alert next to it already announces the failure. */
  role: 'alert' | 'status';
}

/** An interview answer that never reached the backend, on the live and results pages. */
export function UnsavedAnswerNotice({ answer, detail, role }: Props) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_RESET_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  function copyAnswer() {
    // If the browser refuses, the text stays on screen to select by hand.
    navigator.clipboard.writeText(answer).then(() => setCopied(true), () => {});
  }

  return (
    <div className="ir-state-banner ir-state-banner--error ir-unsaved" role={role}>
      <div className="ir-state-banner__body">
        <h3>Your last answer wasn&apos;t saved</h3>
        <p>{detail}</p>
        <div className="ir-jd__content">{answer}</div>
        <div className="ir-state-banner__actions">
          <button type="button" className="ir-btn" onClick={copyAnswer}>
            {copied ? 'Copied' : 'Copy answer'}
          </button>
        </div>
      </div>
    </div>
  );
}
