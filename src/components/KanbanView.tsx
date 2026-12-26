import { useMemo, useState, useCallback, useRef } from 'react';
import type { Application } from '../types/tracker';
import { calculateOutreachScore, contactLabel } from '../types/tracker';
import { outreachText, STAGE_COLOR } from '../pages/Tracker';
import './KanbanView.css';

const COLUMNS: { key: Application['applicationStatus']; label: string }[] = [
  { key: 'not_applied', label: 'Not Applied' },
  { key: 'applied', label: 'Applied' },
  { key: 'screening', label: 'Screening' },
  { key: 'interviewing', label: 'Interviewing' },
  { key: 'offer', label: 'Offer' },
  { key: 'rejected', label: 'Rejected' },
];

// Column marker colour per stage: the shared stage palette.
function getColumnAccent(key: Application['applicationStatus']): string {
  return STAGE_COLOR[key];
}

interface Props {
  applications: Application[];
  // Still listed in place, but marked and unusable.
  deletingIds: ReadonlySet<string>;
  isReadOnly: boolean;
  onUpdateStatus: (id: string, status: Application['applicationStatus']) => void;
  onCardClick: (id: string) => void;
}

export function KanbanView({ applications, deletingIds, isReadOnly, onUpdateStatus, onCardClick }: Props) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<Application['applicationStatus'] | null>(null);
  const columnRefs = useRef<Map<Application['applicationStatus'], HTMLDivElement>>(new Map());
  const touchState = useRef<{
    id: string;
    startX: number;
    startY: number;
    moved: boolean;
    ghost: HTMLDivElement | null;
  } | null>(null);

  const grouped = useMemo(() => {
    const map = new Map<Application['applicationStatus'], Application[]>();
    for (const col of COLUMNS) {
      map.set(col.key, []);
    }
    for (const app of applications) {
      const list = map.get(app.applicationStatus);
      if (list) list.push(app);
    }
    return map;
  }, [applications]);

  const handleDragOver = useCallback((e: React.DragEvent, colKey: Application['applicationStatus']) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDropTarget(colKey);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent, colKey: Application['applicationStatus']) => {
    e.preventDefault();
    const id = e.dataTransfer.getData('text/plain');
    if (id) {
      const app = applications.find(a => a.id === id);
      if (app && app.applicationStatus !== colKey) {
        onUpdateStatus(id, colKey);
      }
    }
    setDragId(null);
    setDropTarget(null);
  }, [applications, onUpdateStatus]);

  const handleDragEnd = useCallback(() => {
    setDragId(null);
    setDropTarget(null);
  }, []);

  // Touch drag helpers
  const findColumnAtPoint = useCallback((x: number, y: number): Application['applicationStatus'] | null => {
    for (const [key, el] of columnRefs.current.entries()) {
      const rect = el.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        return key;
      }
    }
    return null;
  }, []);

  const handleTouchStart = useCallback((e: React.TouchEvent, appId: string) => {
    if (isReadOnly || window.innerWidth <= 480) return;
    const touch = e.touches[0];
    touchState.current = {
      id: appId,
      startX: touch.clientX,
      startY: touch.clientY,
      moved: false,
      ghost: null,
    };
  }, [isReadOnly]);

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    const state = touchState.current;
    if (!state) return;

    const touch = e.touches[0];
    const dx = touch.clientX - state.startX;
    const dy = touch.clientY - state.startY;

    // Require minimum movement to start drag (avoid blocking taps)
    if (!state.moved && Math.abs(dx) + Math.abs(dy) < 10) return;

    if (!state.moved) {
      state.moved = true;
      setDragId(state.id);

      // Create ghost element
      const target = e.currentTarget as HTMLElement;
      const ghost = document.createElement('div');
      ghost.className = 'kanban__card kanban__card--ghost';
      ghost.textContent = target.querySelector('.kanban__card-company')?.textContent ?? '';
      ghost.style.cssText = `
        position: fixed; z-index: 1000; pointer-events: none;
        width: ${target.offsetWidth}px; opacity: 0.85;
        box-shadow: var(--shadow-popover);
        transform: rotate(2deg);
      `;
      document.body.appendChild(ghost);
      state.ghost = ghost;
    }

    e.preventDefault(); // prevent scroll while dragging

    if (state.ghost) {
      state.ghost.style.left = `${touch.clientX - 40}px`;
      state.ghost.style.top = `${touch.clientY - 20}px`;
    }

    const col = findColumnAtPoint(touch.clientX, touch.clientY);
    setDropTarget(col);
  }, [findColumnAtPoint]);

  const handleTouchEnd = useCallback(() => {
    const state = touchState.current;
    if (!state) return;

    if (state.ghost) {
      state.ghost.remove();
    }

    if (state.moved && dropTarget) {
      const app = applications.find(a => a.id === state.id);
      if (app && app.applicationStatus !== dropTarget) {
        onUpdateStatus(state.id, dropTarget);
      }
    }

    touchState.current = null;
    setDragId(null);
    setDropTarget(null);
  }, [dropTarget, applications, onUpdateStatus]);

  return (
    <div className="kanban">
      {COLUMNS.map(col => {
        const apps = grouped.get(col.key) || [];
        const accent = getColumnAccent(col.key);
        const isOver = dropTarget === col.key && dragId !== null;
        return (
          <div
            key={col.key}
            ref={el => { if (el) columnRefs.current.set(col.key, el); }}
            className={`kanban__column${isOver ? ' kanban__column--drop-target' : ''}`}
            onDragOver={(e) => handleDragOver(e, col.key)}
            onDragLeave={() => setDropTarget(null)}
            onDrop={(e) => handleDrop(e, col.key)}
          >
            <div className="kanban__column-header" style={{ borderBottomColor: accent }}>
              <span className="kanban__column-dot" style={{ background: accent }} />
              <span className="kanban__column-title">{col.label}</span>
              <span className="kanban__column-count">{apps.filter(app => !deletingIds.has(app.id)).length}</span>
            </div>
            <div className="kanban__column-body">
              {apps.length === 0 && (
                <div className="kanban__empty">
                  {isOver ? 'Drop here' : 'No applications'}
                </div>
              )}
              {apps.map(app => (
                <KanbanCard
                  key={app.id}
                  app={app}
                  isReadOnly={isReadOnly}
                  isDeleting={deletingIds.has(app.id)}
                  isDragging={dragId === app.id}
                  onDragStart={() => setDragId(app.id)}
                  onDragEnd={handleDragEnd}
                  // Read-only (demo) cards are inert, the same as OutreachQueue's rows.
                  onClick={isReadOnly || deletingIds.has(app.id) ? undefined : () => { if (!touchState.current?.moved) onCardClick(app.id); }}
                  onTouchStart={(e) => { if (!deletingIds.has(app.id)) handleTouchStart(e, app.id); }}
                  onTouchMove={handleTouchMove}
                  onTouchEnd={handleTouchEnd}
                  onUpdateStatus={onUpdateStatus}
                />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function KanbanCard({
  app,
  isReadOnly,
  isDeleting,
  isDragging,
  onDragStart,
  onDragEnd,
  onClick,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
  onUpdateStatus,
}: {
  app: Application;
  isReadOnly: boolean;
  isDeleting: boolean;
  isDragging: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onClick: (() => void) | undefined;
  onTouchStart: (e: React.TouchEvent) => void;
  onTouchMove: (e: React.TouchEvent) => void;
  onTouchEnd: () => void;
  onUpdateStatus: (id: string, status: Application['applicationStatus']) => void;
}) {
  const scoring = calculateOutreachScore(app);
  const locked = isReadOnly || isDeleting;
  const contact = contactLabel(app.contact);

  const handleDragStart = (e: React.DragEvent) => {
    e.dataTransfer.setData('text/plain', app.id);
    e.dataTransfer.effectAllowed = 'move';
    onDragStart();
  };

  // Spans, not divs, so the same markup can sit inside the title button.
  const titleContent = (
    <>
      <span className="kanban__card-header">
        <span className="kanban__card-company">{app.companyName}</span>
        <span className="kanban__card-match">
          {app.skillMatch.matchPercentage}%
        </span>
      </span>
      <span className="kanban__card-role">{app.roleTitle}</span>
    </>
  );

  return (
    <div
      className={`kanban__card${locked ? ' kanban__card--readonly' : ''}${isDeleting ? ' kanban__card--deleting' : ''}${isDragging ? ' kanban__card--dragging' : ''}`}
      draggable={!locked}
      onDragStart={handleDragStart}
      onDragEnd={onDragEnd}
      onClick={onClick}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
    >
      {onClick ? (
        <button
          type="button"
          className="kanban__card-title-btn"
          onClick={e => { e.stopPropagation(); onClick(); }}
        >
          {titleContent}
        </button>
      ) : titleContent}
      <div className="kanban__card-tags tracker-dotlist">
        <span>{outreachText(app)}</span>
        {scoring.worth && <span>Worth outreach</span>}
      </div>
      {contact && <span className="kanban__card-contact">{contact}</span>}
      {isDeleting && <span className="tracker-deleting" role="status">Deleting...</span>}
      {!locked && (
        <select
          aria-label="Application status"
          className="kanban__card-status-select"
          value={app.applicationStatus}
          onClick={e => e.stopPropagation()}
          onChange={e => {
            e.stopPropagation();
            onUpdateStatus(app.id, e.target.value as Application['applicationStatus']);
          }}
        >
          {COLUMNS.map(col => (
            <option key={col.key} value={col.key}>{col.label}</option>
          ))}
        </select>
      )}
    </div>
  );
}
