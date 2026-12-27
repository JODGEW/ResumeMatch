import { useState, useEffect, useCallback, useMemo, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { usePolling, isInProgress, normalizeAnalysisStatus } from '../hooks/usePolling';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { ProgressRing } from '../components/ProgressRing';
import { Badge } from '../components/Badge';
import { DiffChangesSummary, DiffView } from '../components/DiffView';
import { countSafeEdits } from '../utils/resumeDiff';
import { getScoreBand, getScoreColor, type ScoreTier } from '../utils/scoreBands';
import { isNotRequired } from '../utils/scoreBreakdown';
import DownloadOptimizedButton from '../components/DownloadOptimizedButton';
import { AnalysisProgressCard, COMPLETION_BEAT_MS } from '../components/AnalysisProgressCard';
import { SignupPromptModal } from '../components/SignupPromptModal';
import { Mascot } from '../components/Mascot';
import { fetchAuthSession } from 'aws-amplify/auth';
import { getResumeUrl } from '../api/upload';
import { getSession, isMissingInterviewSessionError, listSessions } from '../api/interview';
import { clearInterviewPointer, loadInterviewPointer } from '../utils/interviewPointer';
import { getTrackerPrefill } from '../utils/trackerPrefill';
import { useAuth } from '../auth/AuthContext';
import { SAMPLE_ANALYSIS } from '../types/sampleAnalysis';
import { DEMO_ANALYSES_BY_ID } from '../types/demoAnalyses';
import './Results.css';

type LastInterview = {
  sessionId: string;
  createdAt?: string;
  completedAt?: string;
  interviewType?: string;
  // undefined = not looked up yet (a listSessions summary carries no assessment);
  // null = looked up and the session has no score.
  overallScore?: number | null;
};

type RailItem = { href: string; label: string; count: string | number };

// Unknown on purpose: older analyses have no such key and the API does not check its type.
// Repeats are matched without case or outer spaces; the first spelling is kept.
function getJobConditions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Map<string, string>();
  for (const item of value) {
    const text = typeof item === 'string' ? item.trim() : '';
    if (text && !unique.has(text.toLowerCase())) unique.set(text.toLowerCase(), text);
  }
  return [...unique.values()];
}

type SignupPromptContent = {
  title: string;
  body: string;
};

function getLastInterviewTime(session: LastInterview) {
  const timestamp = new Date(session.completedAt || session.createdAt || '').getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

// Same shape as the local helpers in InterviewHistory/InterviewResults.
function formatInterviewType(type?: string): string {
  if (!type) return '';
  return type.charAt(0).toUpperCase() + type.slice(1);
}

function formatLastInterviewDate(session: LastInterview): string {
  const raw = session.completedAt || session.createdAt;
  if (!raw) return '';
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// The action-row entry shows the interview's score, which only getSession
// returns — listSessions summaries have no assessment. The pointer path already
// pays for a getSession; when the winning session came from listSessions
// instead, fetch that one session once to fill the pill in.
function useLastInterview({ resumeText, jobDescription, analysisId, enabled }: {
  resumeText: string;
  jobDescription: string;
  analysisId?: string;
  enabled: boolean;
}) {
  const [lastInterview, setLastInterview] = useState<LastInterview | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function loadLastInterview() {
      setLastInterview(null);
      // Read-only (shared demo account or signed-out /sample) or nothing to key
      // on: skip the authed session lookups (listSessions / getSession) entirely.
      if (!enabled || !resumeText || !jobDescription) return;
      const candidates: LastInterview[] = [];

      const pointer = loadInterviewPointer(resumeText, jobDescription);
      if (pointer) {
        try {
          const session = await getSession(pointer.sessionId);
          if (cancelled) return;
          if (session.status === 'completed') {
            candidates.push({
              sessionId: session.sessionId,
              createdAt: session.createdAt,
              completedAt: session.completedAt,
              interviewType: session.interviewType,
              overallScore: session.assessment?.overallScore ?? null,
            });
          }
        } catch (err) {
          if (cancelled) return;
          if (isMissingInterviewSessionError(err)) {
            clearInterviewPointer(resumeText, jobDescription);
          }
        }
      }

      if (analysisId) {
        try {
          const sessions = await listSessions();
          if (cancelled) return;
          sessions
            .filter(session => session.analysisId === analysisId && session.status === 'completed')
            .forEach(session => candidates.push({
              sessionId: session.sessionId,
              createdAt: session.createdAt,
              completedAt: session.completedAt,
              interviewType: session.interviewType,
            }));
        } catch (err) {
          console.error('Failed to load interview sessions:', err);
        }
      }

      const latest = candidates.sort((a, b) => getLastInterviewTime(b) - getLastInterviewTime(a))[0];
      if (!latest) return;

      if (latest.overallScore === undefined) {
        try {
          const session = await getSession(latest.sessionId);
          if (cancelled) return;
          latest.overallScore = session.assessment?.overallScore ?? null;
          latest.interviewType = session.interviewType || latest.interviewType;
        } catch (err) {
          if (cancelled) return;
          // The entry still links to a real session — render it without the pill.
          console.error('Failed to load last interview score:', err);
          latest.overallScore = null;
        }
      }

      if (!cancelled) {
        setLastInterview(latest);
      }
    }

    loadLastInterview();

    return () => {
      cancelled = true;
    };
  }, [resumeText, jobDescription, analysisId, enabled]);

  return lastInterview;
}

function InterviewButton({ resumeText, jobDescription, fileName, analysisId, jobTitle, matchScore, navigate, isDemo, onDemoAction }: {
  resumeText: string;
  jobDescription: string;
  fileName?: string;
  analysisId?: string;
  jobTitle?: string;
  matchScore?: number;
  navigate: ReturnType<typeof useNavigate>;
  isDemo: boolean;
  onDemoAction: (content: SignupPromptContent) => void;
}) {
  return (
    <button
      className="btn btn-primary"
      title={isDemo ? 'Sign up for full access' : undefined}
      onClick={() => {
        if (isDemo) {
          onDemoAction({
            title: 'Start Your Mock Interview',
            body: 'Create a free account to practice role-specific interview questions and get a detailed interview report.',
          });
          return;
        }
        navigate('/interview', {
          state: { resumeText, jobDescription, fileName, analysisId, jobTitle, matchScore, startFresh: true }
        });
      }}
    >
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
        <rect x="3.5" y="1" width="7" height="9" rx="3.5" stroke="currentColor" strokeWidth="1.5" />
        <path d="M2 7c0 2.75 2.25 5 5 5s5-2.25 5-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <path d="M7 12v1.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      Start Interview
    </button>
  );
}

// A completed interview is a result you can return to, so it reads as an entry
// in the action row — divider, score pill, meta line, chevron — rather than a
// link dangling under Start Interview.
function LastInterviewEntry({ entry }: { entry: LastInterview }) {
  const interviewType = formatInterviewType(entry.interviewType);
  const date = formatLastInterviewDate(entry);
  const meta = [interviewType, date].filter(Boolean).join(' · ');
  const score = entry.overallScore != null ? Math.round(entry.overallScore) : null;
  // Left to its text content the link announces as a bare "71%" ahead of the
  // label, so name it explicitly instead.
  const label = ['View last interview', score != null ? `${score}% score` : '', interviewType, date]
    .filter(Boolean)
    .join(', ');

  return (
    <>
      <span className="results-tools__divider" aria-hidden="true" />
      <Link
        className={`results-last-interview${score == null ? ' results-last-interview--no-score' : ''}`}
        to={`/interview/results/${entry.sessionId}`}
        aria-label={label}
      >
        {score != null && (
          <span className="results-last-interview__score">{score}%</span>
        )}
        <span className="results-last-interview__text">
          <span className="results-last-interview__label">View last interview</span>
          {meta && <span className="results-last-interview__meta">{meta}</span>}
        </span>
        <svg className="results-last-interview__chevron" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </Link>
    </>
  );
}

// Only the recommended action is unique to this page — the label and colour
// come from the shared rubric so they can't drift from the ring beside them.
const SCORE_ACTIONS: Record<ScoreTier, string> = {
  high: 'You are well aligned. Apply with minimal changes and emphasize your strongest matched skills.',
  good: 'Apply after a light resume pass. Add missing keywords only where they honestly fit.',
  mid: 'Tailor your resume before applying. Focus on the highest-priority missing keywords.',
  low: 'Apply selectively. The role has meaningful gaps, so prioritize stronger matches unless you can clearly address them.',
  poor: 'This role is likely a poor fit based on the current resume. Target roles with closer alignment first.',
};

function getScoreInterpretation(score: number) {
  const band = getScoreBand(score);
  return { label: band.label, color: band.color, action: SCORE_ACTIONS[band.tier] };
}

/**
 * The score ring plus its recommended action (RM-12). The action used to sit in
 * a hover/focus tooltip; it is now visible text in a full-width row at the foot
 * of the score card, so the ring is a plain ring again.
 */
function ScoreRingWithAdvice({ score, label }: { score: number; label: string }) {
  return <ProgressRing score={score} label={label} />;
}

function ScoreAdvice({ action }: { action: string }) {
  return (
    <div className="results-score-advice">
      <span className="results-score-advice__label">What to do</span>
      <p className="results-score-advice__action">{action}</p>
    </div>
  );
}

function ProgressPage({ children }: { children: React.ReactNode }) {
  return (
    <div className="page-container">
      <div className="analysis-progress-hero">{children}</div>
    </div>
  );
}

function ResultsRouteLoadingState() {
  return (
    <div className="page-container">
      <div className="results-loading results-loading--route">
        <div className="loading-spinner" />
        <p className="text-secondary">Loading results...</p>
      </div>
    </div>
  );
}

// useFocusTrap assumes mounted-means-open, but the resume modal is rendered
// conditionally inside the page component where hooks can't be conditional.
// Rendering this inside the modal gives the trap the right lifetime.
function ModalFocusTrap({ panelRef, onEscape }: { panelRef: RefObject<HTMLDivElement>; onEscape: () => void }) {
  useFocusTrap(panelRef, onEscape);
  useBodyScrollLock();
  return null;
}

export function Results({ sample = false }: { sample?: boolean }) {
  const { analysisId } = useParams<{ analysisId: string }>();
  const { user } = useAuth();
  const isDemo = user?.email === 'demo123@resumeapp.com';
  // The shared demo account is read-only: its History deep-links resolve to
  // committed fixtures, never the backend. An id outside the fixture map falls
  // through with a null analysis and renders the normal not-found state.
  const demoAnalysis = !sample && isDemo && analysisId ? DEMO_ANALYSES_BY_ID[analysisId] : undefined;
  // In sample/demo-fixture mode we render canned data with no backend: pass
  // `null` to usePolling so it short-circuits (no getAnalysis call, no
  // stale-state guard), then override its outputs with the fixture.
  const poll = usePolling(sample || demoAnalysis ? null : (analysisId ?? null));
  const analysis = sample ? SAMPLE_ANALYSIS : demoAnalysis ?? poll.analysis;
  const loading = sample || demoAnalysis ? false : poll.loading;
  const error = sample || demoAnalysis ? null : poll.error;
  const timedOut = sample || demoAnalysis ? false : poll.timedOut;
  const uploadMissing = sample || demoAnalysis ? false : poll.uploadMissing;
  const status = normalizeAnalysisStatus(analysis?.status);
  const [resumeUrl, setResumeUrl] = useState<string | null>(null);
  const [resumeLoading, setResumeLoading] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [jdOpen, setJdOpen] = useState(false);
  const [signupPrompt, setSignupPrompt] = useState<SignupPromptContent | null>(null);
  // Read-only covers both the shared demo account and the signed-out /sample page:
  // every write/action button routes to the signup prompt instead of the backend.
  const isReadOnly = isDemo || sample;
  const navigate = useNavigate();
  const lastInterview = useLastInterview({
    resumeText: analysis?.originalText || analysis?.suggestedText || '',
    jobDescription: analysis?.jobDescription || '',
    analysisId,
    enabled: !isReadOnly,
  });
  // Above 1024px the page gains the "On this page" rail, and the download
  // control moves into it. Chosen in JS, not CSS, so the control is mounted
  // exactly once at any width.
  const showRail = useMediaQuery('(min-width: 1025px)');

  // Completion beat: after the user has watched the analysis run, hold a brief
  // all-steps-done card before revealing the report. Never plays when landing
  // on an already-finished analysis (e.g. from History).
  const sawProgressRef = useRef(false);
  const [completionBeatDone, setCompletionBeatDone] = useState(false);
  const isComplete = status === 'completed' && analysis?.matchScore != null;

  useEffect(() => {
    sawProgressRef.current = false;
    setCompletionBeatDone(false);
  }, [analysisId]);

  useEffect(() => {
    if (analysis && (isInProgress(status) || (status === 'completed' && analysis.matchScore == null))) {
      sawProgressRef.current = true;
    }
  }, [analysis, status]);

  const showCompletionBeat = isComplete && !completionBeatDone && sawProgressRef.current;

  useEffect(() => {
    if (!showCompletionBeat) return;
    const timer = setTimeout(() => setCompletionBeatDone(true), COMPLETION_BEAT_MS);
    return () => clearTimeout(timer);
  }, [showCompletionBeat]);

  // How many edits the guard let through. Drives the diff caption; 0 means the texts are
  // identical and the no-safe-rewrites empty state renders instead.
  const safeEditCount = useMemo(() => {
    const originalText = analysis?.originalText;
    const suggestedText = analysis?.suggestedText;
    if (!originalText || !suggestedText) return 0;
    return countSafeEdits(originalText, suggestedText);
  }, [analysis?.originalText, analysis?.suggestedText]);

  const closeModal = useCallback(() => {
    setResumeUrl(null);
    setResumeError(null);
    setIframeLoaded(false);
  }, []);
  const resumeModalRef = useRef<HTMLDivElement>(null);

  async function handleDownload() {
    if (!resumeUrl) return;
    try {
      const res = await fetch(resumeUrl);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = analysis?.fileName ?? 'resume.pdf';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      console.error('Download failed');
    }
  }

  async function handleViewResume() {
    // Demo fixtures have no S3 object behind them; the PDF ships with the site
    // (public/demo-resumes/, gitignored — see .gitignore). Skip the presigned
    // URL mint entirely.
    if (demoAnalysis) {
      setResumeError(null);
      setResumeUrl(`/demo-resumes/${demoAnalysis.fileName}`);
      return;
    }
    setResumeLoading(true);
    setResumeError(null);
    const timeout = setTimeout(() => {
      setResumeLoading(false);
      setResumeError('Loading took too long. Please try again or re-upload your resume.');
    }, 12000);
    try {
      const session = await fetchAuthSession();
      const userId = (session.tokens?.idToken?.payload?.email as string) || '';
      const url = await getResumeUrl(analysisId ?? '', userId);
      clearTimeout(timeout);
      setResumeUrl(url);
    } catch (err) {
      clearTimeout(timeout);
      console.error('Failed to load resume', err);
      setResumeError('Failed to load resume. Check your connection and try again.');
    } finally {
      setResumeLoading(false);
    }
  }

  function handleAddToTracker() {
    if (!analysis) return;
    const prefill = getTrackerPrefill(analysis);
    navigate(`/tracker?prefill=${encodeURIComponent(JSON.stringify(prefill))}`);
  }

  if (error) {
    return (
      <div className="page-container">
        <div className="results-empty">
          <div className="results-empty__mascot" aria-hidden="true">
            <Mascot state="error" size={112} />
          </div>
          <h2>Something went wrong</h2>
          <p className="text-secondary">{error}</p>
          <Link to="/upload" className="btn btn-primary" style={{ marginTop: '1rem' }}>
            Try again
          </Link>
        </div>
      </div>
    );
  }

  if (loading) {
    return <ResultsRouteLoadingState />;
  }

  if (!analysis || isInProgress(status)) {
    if (uploadMissing) {
      return (
        <ProgressPage>
          <AnalysisProgressCard mode="upload_missing" />
        </ProgressPage>
      );
    }

    if (!timedOut) {
      return (
        <ProgressPage>
          <AnalysisProgressCard
            key={analysisId}
            mode="active"
            status={status}
            analysisId={analysisId}
            fileName={analysis?.fileName}
          />
        </ProgressPage>
      );
    }

    return (
      <ProgressPage>
        <AnalysisProgressCard mode="timeout" analysisId={analysisId} />
      </ProgressPage>
    );
  }

  if (status === 'failed') {
    return (
      <ProgressPage>
        <AnalysisProgressCard mode="failed" errorMessage={analysis.errorMessage} />
      </ProgressPage>
    );
  }

  if (analysis.matchScore == null) {
    return (
      <ProgressPage>
        <AnalysisProgressCard mode="finalizing" analysisId={analysisId} fileName={analysis.fileName} />
      </ProgressPage>
    );
  }

  if (showCompletionBeat) {
    return (
      <ProgressPage>
        <AnalysisProgressCard
          mode="complete"
          analysisId={analysisId}
          fileName={analysis.fileName}
          roleLabel={analysis.jobTitle}
          onViewReport={() => setCompletionBeatDone(true)}
        />
      </ProgressPage>
    );
  }

  const calculatedExperienceYears = analysis.experienceCheck?.displayYears ?? analysis.experienceCheck?.actualYears;
  const resumeStatedYears = analysis.experienceCheck?.resumeStatedYears || 'Not specified';

  const interp = getScoreInterpretation(Number(analysis.matchScore));

  // Download Optimized Resume. Both bundles gate this on the rewrite outcome:
  // the no-safe-rewrites page ends at "Review suggestions to close these gaps"
  // with no download CTA. If originalText is absent we can't prove there are no
  // edits, so the button stays. Rendered in exactly one place (rail or page foot).
  const download = (!analysis.originalText
    || !analysis.suggestedText
    || analysis.suggestedText.trim() !== analysis.originalText.trim()) ? (
    <DownloadOptimizedButton
      suggestedText={analysis.suggestedText}
      status="completed"
      isDemo={isReadOnly}
    />
  ) : null;

  // One row per section that renders, under the same conditions as the JSX below.
  const presentCount = analysis.presentKeywords?.length ?? 0;
  const missingCount = analysis.missingKeywords?.length ?? 0;
  const jobConditions = getJobConditions(analysis.extractedKeywords?.jobConditions);
  const railItems = ([
    analysis.scoreBreakdown && { href: '#score-breakdown', label: 'Score Breakdown', count: `${analysis.matchScore}%` },
    (presentCount > 0 || missingCount > 0) && { href: '#keywords', label: 'Keywords', count: `${presentCount} / ${missingCount}` },
    jobConditions.length > 0 && { href: '#job-conditions', label: 'Job Conditions', count: jobConditions.length },
    (analysis.topMissing?.length ?? 0) > 0 && { href: '#top-priority', label: 'Top Priority', count: analysis.topMissing!.length },
    (analysis.suggestions?.length ?? 0) > 0 && { href: '#suggestions', label: 'Suggestions', count: analysis.suggestions!.length },
    analysis.originalText && analysis.suggestedText && { href: '#detailed-changes', label: 'Detailed Changes', count: safeEditCount },
  ] as (RailItem | false | '' | undefined)[]).filter((item): item is RailItem => Boolean(item));

  const analyzedAt = analysis.timestamp ?? analysis.createdAt;
  const analyzedDate = analyzedAt
    ? new Date(analyzedAt.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(analyzedAt) ? analyzedAt : analyzedAt + 'Z')
        .toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : null;

  return (
    <div className={`page-container results-reading-page${completionBeatDone ? ' results-reading-page--reveal' : ''}`}>
      {/* Sample-report banner: /sample renders bare (no app nav), so this is the
          only persistent affordance for direct visitors. Required, not optional. */}
      {sample && (
        <div className="results-sample-banner" role="region" aria-label="Sample report">
          <div className="results-sample-banner__text">
            <span className="results-sample-banner__badge">Sample report</span>
            <span className="results-sample-banner__note">
              This is an example analysis. Run your own for free, no card needed.
            </span>
          </div>
          <div className="results-sample-banner__actions">
            <Link to="/" className="btn btn-ghost btn--sm">Back to site</Link>
            <Link to="/signup" className="btn btn-primary btn--sm">Create a free account</Link>
          </div>
        </div>
      )}

      {/* /sample renders bare for signed-out visitors — no history to go back to. */}
      {!sample && (
        <Link to="/history" className="results-back animate-in">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <path d="M10 4l-4 4 4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Back to history
        </Link>
      )}

      {/* Header */}
      <div className="page-header animate-in">
        <div className="results-header">
          <div className="results-header__top">
            <div className="results-header__title">
              <h1>{analysis.jobTitle || 'Analysis Results'}</h1>
              <div className="results-header__meta">
                {analysis.fileName && (
                  <span className="results-filename">{analysis.fileName}</span>
                )}
                {analysis.fileName && analyzedDate && <span className="results-header__sep">·</span>}
                {analyzedDate && <span className="results-analyzed">Analyzed {analyzedDate}</span>}
              </div>
            </div>
            {isReadOnly ? (
              <button
                type="button"
                className="btn btn-primary btn-create-action results-header__primary"
                onClick={() => setSignupPrompt({
                  title: 'Run Your Own Analysis',
                  body: 'Create a free account to match your resume against any job description. No card needed.',
                })}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                </svg>
                New analysis
              </button>
            ) : (
              <Link to="/upload" className="btn btn-primary btn-create-action results-header__primary">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                </svg>
                New analysis
              </Link>
            )}
          </div>
          <div className="results-header__tools">
            {analysis.jobDescription && (analysis.originalText || analysis.suggestedText) ? (
              <InterviewButton
                resumeText={analysis.originalText || analysis.suggestedText || ''}
                jobDescription={analysis.jobDescription}
                fileName={analysis.fileName}
                analysisId={analysisId}
                jobTitle={analysis.jobTitle}
                matchScore={analysis.matchScore}
                navigate={navigate}
                isDemo={isReadOnly}
                onDemoAction={setSignupPrompt}
              />
            ) : null}
            {!sample && (
              <button
                className="btn btn-secondary"
                onClick={handleViewResume}
                disabled={resumeLoading}
              >
                {resumeLoading ? (
                  <>
                    <span className="btn-spinner" />
                    Loading...
                  </>
                ) : (
                  <>
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                      <path d="M2 10v2h10v-2M7 2v7M4 6l3 3 3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    View Resume
                  </>
                )}
              </button>
            )}
            <button
              className="btn btn-outline"
              title={isReadOnly ? 'Sign up for full access' : 'Add to Outreach Tracker'}
              onClick={() => {
                if (isReadOnly) {
                  setSignupPrompt({
                    title: 'Add This Role to Your Outreach Tracker',
                    body: 'Create a free account to save roles, track follow-ups, and manage your application pipeline.',
                  });
                  return;
                }
                handleAddToTracker();
              }}
            >
              Add to Tracker
            </button>
            {lastInterview && <LastInterviewEntry entry={lastInterview} />}
          </div>
        </div>
      </div>

      <div className={`results-layout${showRail ? ' results-layout--rail' : ''}`}>
      <div className="results-main">
      {/* Job Description (collapsible) */}
      {analysis.jobDescription && (
        <div className="results-jd animate-in">
          <button
            type="button"
            className="results-jd__toggle"
            onClick={() => setJdOpen(!jdOpen)}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 14 14"
              fill="none"
              className={`results-jd__chevron ${jdOpen ? 'results-jd__chevron--open' : ''}`}
            >
              <path d="M4.5 3l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="results-jd__label">Job Description</span>
            <span className="results-jd__hint">{jdOpen ? 'Hide' : 'View full text'}</span>
          </button>
          {jdOpen && (
            <div className="results-jd__content">
              {analysis.jobDescription}
            </div>
          )}
        </div>
      )}

      {/* Experience Insight */}
      {analysis.experienceCheck?.hasMismatch && (
        <div className="results-experience animate-in">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className="results-experience__icon">
            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
            <path d="M8 5.5v3M8 10v.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <div>
            <p className="results-experience__title">
              {analysis.experienceCheck.warning}
            </p>
            <p className="results-experience__body">
              {analysis.experienceCheck.recommendation}
            </p>
            {analysis.experienceCheck.requiredYears && (
              <p className="results-experience__detail">
                Required: {analysis.experienceCheck.requiredYears} years ·
                Explicitly stated on resume: {resumeStatedYears} ·
                Calculated from dates: {calculatedExperienceYears} years
              </p>
            )}
          </div>
        </div>
      )}

      {/* Score Row: Ring & Breakdown in one card */}
      <div id="score-breakdown" className="results-score-row results-anchor card animate-in stagger-1">
        <div className="results-score">
          <ScoreRingWithAdvice score={Number(analysis.matchScore)} label={interp.label} />
        </div>

        {/* Score Breakdown */}
        {analysis.scoreBreakdown && (
          <div className="results-score-breakdown">
            <h2 className="results-breakdown-title">Score Breakdown</h2>

            {analysis.scoreSummary && (
              <p className="results-score-summary">{analysis.scoreSummary}</p>
            )}

            {analysis.matchedCount != null && analysis.totalCount != null && (
              <p className="results-score-count text-muted">
                Matched {analysis.matchedCount} of {analysis.totalCount} required keywords
              </p>
            )}

            <div className="results-breakdown-bars">
              {([
                { key: 'technical',  label: 'Technical Skills' },
                { key: 'tools',      label: 'Tools' },
                { key: 'softSkills', label: 'Soft Skills' },
                { key: 'experience', label: 'Experience' },
              ] as const).map(({ key, label }) => {
                if (isNotRequired(key, analysis.extractedKeywords, analysis.experienceCheck?.requiredYears)) {
                  return (
                    <div key={label} className="results-breakdown-row">
                      <div className="results-breakdown-label">
                        <span>{label}</span>
                        <span className="results-breakdown-value results-breakdown-value--none">Not required</span>
                      </div>
                      {/* Hidden, not removed: the row keeps its height. */}
                      <div className="results-breakdown-track results-breakdown-track--none" />
                    </div>
                  );
                }
                const value = analysis.scoreBreakdown![key];
                // Same rubric as the ring above it — a sub-score of 85 must not
                // read green here while an 85 match score reads blue there.
                const color = getScoreColor(value);
                return (
                  <div key={label} className="results-breakdown-row">
                    <div className="results-breakdown-label">
                      <span>{label}</span>
                      <span className="results-breakdown-value" style={{ color }}>
                        {value}<span className="results-breakdown-denom">/100</span>
                      </span>
                    </div>
                    <div className="results-breakdown-track">
                      <div
                        className="results-breakdown-fill"
                        style={{ width: `${value}%`, background: color }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <ScoreAdvice action={interp.action} />
      </div>

      {/* Keywords: full width below */}
      <div id="keywords" className="results-keywords results-anchor animate-in stagger-2">
        {/* Matched & Missing side by side */}
        <div className="results-keywords-row">
          {analysis.presentKeywords && analysis.presentKeywords.length > 0 && (
            <div className="card results-keyword-section">
              <h3>
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  {/* --success-alt, not --success: the bundle's green for this
                      icon, and what the pills and the safe-edits callout use. */}
                  <circle cx="8" cy="8" r="6" stroke="var(--success-alt)" strokeWidth="1.5" />
                  <path d="M5.5 8l2 2 3.5-4" stroke="var(--success-alt)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                Matched Keywords
                <span className="results-keyword-count text-success">
                  {analysis.presentKeywords.length}
                </span>
              </h3>
              <div className="results-badges">
                {analysis.presentKeywords.map((kw) => (
                  <Badge key={kw} label={kw} variant="success" />
                ))}
              </div>
            </div>
          )}

          {analysis.missingKeywords && analysis.missingKeywords.length > 0 && (
            <div className="card results-keyword-section results-keyword-section--missing">
              <h3>
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <circle cx="8" cy="8" r="6" stroke="var(--danger)" strokeWidth="1.5" />
                  <path d="M6 6l4 4M10 6l-4 4" stroke="var(--danger)" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
                Missing Keywords
                <span className="results-keyword-count text-danger">
                  {analysis.missingKeywords.length}
                </span>
              </h3>
              <div className="results-badges">
                {analysis.missingKeywords.map((kw) => (
                  <Badge key={kw} label={kw} variant="danger" />
                ))}
              </div>
              {/* Only when there is in fact something below to point at — the
                  sentence names the priorities and suggestions sections. */}
              {((analysis.topMissing?.length ?? 0) > 0 || (analysis.suggestions?.length ?? 0) > 0) && (
                <p className="results-keyword-note">
                  These are real gaps, not phrasing differences. See the priorities and
                  suggestions below to close them.
                </p>
              )}
            </div>
          )}
        </div>

      </div>

      {/* Job Conditions: only when the backend found any */}
      {jobConditions.length > 0 && (
        <div id="job-conditions" className="results-section results-anchor animate-in stagger-2">
          <h2 id="job-conditions-title">Job Conditions</h2>
          <p className="text-secondary results-section__intro">
            Check these yourself. They are not counted as keywords.
          </p>
          {/* role="list": Safari drops the list role when list-style is none. */}
          <ul role="list" aria-labelledby="job-conditions-title" className="results-badges results-conditions">
            {jobConditions.map((condition) => (
              <li key={condition}>
                <Badge label={condition} variant="neutral" />
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Top Priority Keywords */}
      {analysis.topMissing && analysis.topMissing.length > 0 && (
        <div id="top-priority" className="results-section results-anchor animate-in stagger-3">
          <h2>Top Priority Keywords</h2>
          <p className="text-secondary results-section__intro">
            Missing keywords ranked by importance
          </p>

          <div className="results-priority-list">
            {analysis.topMissing.map((item, i) => (
              <div key={item.keyword} className="results-priority">
                <span className="results-priority__rank">{i + 1}</span>
                <div className="results-priority__body">
                  <div className="results-priority__head">
                    <span className="results-priority__kw">{item.keyword}</span>
                    <div className="results-priority__score">
                      <div className="results-priority__track">
                        <div
                          className="results-priority__fill"
                          style={{ width: `${Math.max(0, Math.min(10, Number(item.importanceScore) || 0)) * 10}%` }}
                        />
                      </div>
                      <span className="results-priority__value">
                        {item.importanceScore}<span className="results-priority__denom">/10</span>
                      </span>
                    </div>
                  </div>
                  <p className="results-priority__reason">{item.reason}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Suggestions */}
      {analysis.suggestions && analysis.suggestions.length > 0 && (
        <div id="suggestions" className="results-section results-anchor animate-in stagger-3">
          <h2>Suggestions</h2>
          <p className="text-secondary results-section__intro">
            Recommended additions to improve your match score
          </p>

          <div className="results-suggestions">
            {/* Column header for the wide layout; each row also carries its own
                labels, visually hidden there and shown when rows stack. */}
            <div className="results-suggestions__head" aria-hidden="true">
              <span>Keyword</span>
              <span>Where to add</span>
              <span>Why</span>
            </div>
            {analysis.suggestions.map((s, i) => (
              <div key={i} className="results-suggestion">
                <div className="results-suggestion__header">
                  <span className="results-suggestion__section">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                      <path d="M2 4h10M2 7h6M2 10h8" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" />
                    </svg>
                    {s.keyword}
                  </span>
                </div>
                <div className="results-suggestion__cell">
                  <span className="results-suggestion__label">Where to add</span>
                  <p className="results-suggestion__text">{s.whereToAdd}</p>
                </div>
                <div className="results-suggestion__cell">
                  <span className="results-suggestion__label">Why</span>
                  <p className="results-suggestion__reason text-muted">{s.reason}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Diff View. The rewrite guard refuses to insert anything your resume doesn't back
          up, so a clean run legitimately produces zero edits. Say so plainly instead of
          rendering a "suggested improvements" heading over an unchanged document. */}
      {analysis.originalText && analysis.suggestedText && (
        <div id="detailed-changes" className="results-section results-anchor animate-in stagger-4">
          <h2>Detailed Changes</h2>
          <p className="text-secondary results-section__intro">
            Wording edits your resume already supports
          </p>
          {analysis.suggestedText.trim() === analysis.originalText.trim() ? (
            <div className="results-no-rewrites">
              <span className="results-no-rewrites__icon">
                <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
                  <circle cx="9" cy="9" r="7.5" stroke="var(--info)" strokeWidth="1.4" />
                  <path d="M9 5.8v.01M9 8.5v4" stroke="var(--info)" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
              </span>
              <div className="results-no-rewrites__copy">
                <p className="results-no-rewrites__title">No safe edits for this job description</p>
                <p className="results-no-rewrites__body">
                  The missing keywords are real gaps: nothing in your resume backs them up. We
                  won&apos;t add tools or skills you haven&apos;t used.
                </p>
                {analysis.suggestions && analysis.suggestions.length > 0 && (
                  <a href="#suggestions" className="results-no-rewrites__cta">
                    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                      <path d="M8 12V4M4.5 7.5L8 4l3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    Review suggestions to close these gaps
                  </a>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="results-diff-callout">
                <span className="results-diff-callout__icon">
                  <svg width="16" height="16" viewBox="0 0 18 18" fill="none">
                    <circle cx="9" cy="9" r="7.5" stroke="var(--success-alt)" strokeWidth="1.4" />
                    <polyline points="5.5,9 8,11.3 12.5,6.2" stroke="var(--success-alt)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </span>
                <div>
                  <div className="results-diff-callout__title">
                    {safeEditCount > 0 && (
                      <span className="results-diff-callout__count">
                        {safeEditCount === 1 ? '1 safe edit found.' : `${safeEditCount} safe edits found.`}
                      </span>
                    )}{' '}
                    We only change wording your resume already backs up.
                  </div>
                  <p className="results-diff-callout__body">
                    Anything still missing is a real gap, covered in the suggestions above. Review
                    the highlighted changes below before downloading.
                  </p>
                </div>
              </div>
              <DiffChangesSummary
                original={analysis.originalText}
                suggested={analysis.suggestedText}
              />
              <DiffView
                original={analysis.originalText}
                suggested={analysis.suggestedText}
              />
            </>
          )}
        </div>
      )}

      {!showRail && download}
      </div>

      {showRail && (
        <aside className="results-rail" aria-label="On this page">
          <div className="results-rail__box">
            <p className="results-rail__title">On this page</p>
            <ul className="results-rail__list">
              {railItems.map(item => (
                <li key={item.href}>
                  <a href={item.href} className="results-rail__link">
                    <span>{item.label}</span>
                    <span className="results-rail__count">{item.count}</span>
                  </a>
                </li>
              ))}
            </ul>
          </div>
          {download}
        </aside>
      )}
      </div>

      {signupPrompt && (
        <SignupPromptModal
          onClose={() => setSignupPrompt(null)}
          title={signupPrompt.title}
          body={signupPrompt.body}
        />
      )}

      {/* Resume Modal */}
      {(resumeUrl || resumeError) && createPortal(
        <div className="modal-overlay" onClick={closeModal}>
          <div
            ref={resumeModalRef}
            className="modal-content"
            role="dialog"
            aria-modal="true"
            aria-label="Resume viewer"
            onClick={e => e.stopPropagation()}
          >
            <ModalFocusTrap panelRef={resumeModalRef} onEscape={closeModal} />
            <div className="modal-header">
              <div className="modal-header__left">
                <h3>{analysis.fileName ?? 'Resume'}</h3>
                {analysis.createdAt && (
                  <span className="modal-meta">
                    Uploaded {new Date(analysis.createdAt).toLocaleDateString()}
                  </span>
                )}
              </div>
              <div className="modal-header__actions">
                {resumeUrl && (
                  <>
                    <button
                      className="modal-action-btn"
                      onClick={handleDownload}
                      title="Download PDF"
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                        <path d="M2 11v3h12v-3M8 2v8M5 7l3 3 3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                    <a
                      href={resumeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="modal-action-btn"
                      title="Open in new tab"
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                        <path d="M6 3H3v10h10v-3M9 3h4v4M14 2L7 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </a>
                  </>
                )}
                <button className="modal-close" autoFocus onClick={closeModal} aria-label="Close">
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </button>
              </div>
            </div>
            {resumeError ? (
              <div className="modal-error">
                <p>{resumeError}</p>
                <button className="btn btn-secondary" onClick={handleViewResume}>
                  Retry
                </button>
              </div>
            ) : (
              <div className="modal-body">
                {!iframeLoaded && (
                  <div className="modal-loading">
                    <div className="btn-spinner btn-spinner--lg" />
                    <p className="text-muted">Loading PDF...</p>
                  </div>
                )}
                <iframe
                  src={resumeUrl!}
                  width="100%"
                  height="100%"
                  style={{ border: 'none', display: iframeLoaded ? 'block' : 'none' }}
                  title="Resume PDF"
                  onLoad={() => setIframeLoaded(true)}
                  onError={() => {
                    setResumeError('The resume could not be loaded. The link may have expired.');
                    setResumeUrl(null);
                  }}
                />
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
