import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import './InfoPopover.css';

const VIEWPORT_MARGIN = 12;

interface InfoPopoverProps {
  /** Completes "About ..." for the button name and the panel heading. */
  title: string;
  children: ReactNode;
}

/**
 * The ⓘ button next to a label, with secondary details in a small panel. The only
 * info popover in the app: see docs/ui-text.md for what may and may not go in it.
 */
export function InfoPopover({ title, children }: InfoPopoverProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const titleId = `${id}-title`;

  // Keep the panel inside the viewport: shift it sideways from the button, and
  // scroll the page when it reaches below the fold. It never opens upwards, where
  // sticky headers would cover it.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const button = buttonRef.current;
      const panel = panelRef.current;
      if (!button || !panel) return;
      const anchor = button.getBoundingClientRect();
      const { width } = panel.getBoundingClientRect();
      const maxLeft = document.documentElement.clientWidth - VIEWPORT_MARGIN - width;
      const left = Math.max(VIEWPORT_MARGIN, Math.min(anchor.left, maxLeft));
      panel.style.left = `${left - anchor.left}px`;
    };
    place();
    panelRef.current?.focus({ preventScroll: true });
    panelRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [open]);

  function handleKeyDown(event: KeyboardEvent) {
    // The interview page listens for Space on document and cancels it.
    if (event.key === ' ') event.stopPropagation();
    if (event.key !== 'Escape' || !open) return;
    event.stopPropagation();
    setOpen(false);
    buttonRef.current?.focus();
  }

  function handleBlur(event: FocusEvent) {
    // Tabbing past the panel closes it. No relatedTarget means focus left the page.
    if (event.relatedTarget && !wrapRef.current?.contains(event.relatedTarget)) setOpen(false);
  }

  return (
    <div
      className="info-popover"
      ref={wrapRef}
      onKeyDown={handleKeyDown}
      onKeyUp={event => { if (event.key === ' ') event.stopPropagation(); }}
      onBlur={handleBlur}
    >
      <button
        ref={buttonRef}
        type="button"
        className="info-popover__button"
        aria-label={`About ${title}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(value => !value)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.3" />
          <path d="M8 7.2v3.4M8 5.2v.01" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      </button>
      {open && (
        <div
          ref={panelRef}
          id={id}
          className="info-popover__panel"
          role="dialog"
          aria-labelledby={titleId}
          tabIndex={-1}
        >
          <p className="info-popover__title" id={titleId}>About {title}</p>
          {children}
        </div>
      )}
    </div>
  );
}
