import { useState, useCallback, useEffect, useRef } from 'react';
import { useAuth } from '../auth/AuthContext';
import type { Application } from '../types/tracker';
import { SAMPLE_DATA, calculateOutreachScore } from '../types/tracker';
import * as api from '../api/applications';
import { extractApiErrorMessage } from '../api/errors';

const STORAGE_KEY = 'resumematch_tracker_applications';
// Email of the account that started the localStorage migration. While it is set,
// leftover records are retried on each load by that account only.
const MIGRATION_OWNER_KEY = 'resumematch_tracker_migration_owner';
// True while a migration loop runs in this page. Leaving Tracker does not cancel
// the loop, so a remount must not start a second one over the same records.
let migrationInFlight = false;

// The backend never recomputes outreachWorth, so what it returns is not used.
function withWorth(app: Application): Application {
  return { ...app, outreachWorth: calculateOutreachScore(app).worth };
}

/**
 * Migrate legacy localStorage applications to the API and return the list to show.
 *
 * A first migration starts only when the API has no applications. Each record is
 * removed from storage as soon as its create succeeds; failed records stay and are
 * retried on the next load, as long as the same account is signed in. Both keys
 * are removed once no records remain.
 */
export async function syncLocalApplications(remote: Application[], userEmail: string): Promise<Application[]> {
  if (migrationInFlight) return remote;
  const raw = localStorage.getItem(STORAGE_KEY);
  const local: Application[] = raw ? JSON.parse(raw) : [];
  if (local.length === 0) return remote;

  const owner = localStorage.getItem(MIGRATION_OWNER_KEY);
  if (owner !== null && owner !== userEmail) {
    console.warn('Tracker migration belongs to a different account; leaving local records untouched');
    return remote;
  }
  if (owner === null) {
    if (remote.length > 0) {
      // Clean up localStorage if API has data (migration already done)
      localStorage.removeItem(STORAGE_KEY);
      return remote;
    }
    localStorage.setItem(MIGRATION_OWNER_KEY, userEmail);
  }

  const migrated: Application[] = [];
  let remaining = local;
  migrationInFlight = true;
  for (const app of local) {
    try {
      const { id, createdAt, updatedAt, outreachWorth, ...payload } = app;
      void id;
      void createdAt;
      void updatedAt;
      void outreachWorth;
      // An old form could store a reply without a type while showing "Positive";
      // the backend refuses a reply without one.
      const reply = payload.response;
      if (reply && !reply.type && (reply.date || reply.notes || reply.nextStep)) {
        payload.response = { ...reply, type: 'positive' };
      }
      const created = await api.createApplication(payload);
      remaining = remaining.filter(r => r !== app);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(remaining));
      created.outreachWorth = calculateOutreachScore(created).worth;
      migrated.push(created);
    } catch (err) {
      // Message only: an axios error carries the request body, i.e. the record.
      console.warn('Tracker migration: create failed, will retry on next load:', err instanceof Error ? err.message : 'unknown error');
    }
  }
  migrationInFlight = false;
  if (remaining.length === 0) {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(MIGRATION_OWNER_KEY);
  }
  return [...migrated, ...remote];
}

const NONE_DELETING: ReadonlySet<string> = new Set();

export function useApplications() {
  const { user } = useAuth();
  const userEmail = user?.email;
  const isDemo = userEmail === 'demo123@resumeapp.com';

  const [applications, setApplications] = useState<Application[]>([]);
  // Records with a delete request in flight. They stay in the list, for the page to
  // mark in place, until the backend confirms.
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(NONE_DELETING);
  const [isLoading, setIsLoading] = useState(!isDemo);
  const [loadError, setLoadError] = useState<string | null>(null);
  const hasFetched = useRef(false);

  // Fetch applications from API on mount (non-demo only)
  useEffect(() => {
    if (isDemo || !userEmail || hasFetched.current) return;
    hasFetched.current = true;

    async function fetchAndMigrate(email: string) {
      try {
        const remote = await api.getApplications();
        setApplications(await syncLocalApplications(remote.map(withWorth), email));
      } catch (err) {
        setLoadError(extractApiErrorMessage(err, "Couldn't load your applications. Refresh the page to try again."));
      } finally {
        setIsLoading(false);
      }
    }

    fetchAndMigrate(userEmail);
  }, [isDemo, userEmail]);

  // Each write resolves to null once saved, or to the message to show when the
  // request failed. The caller decides where to show it.
  const addApplication = useCallback(async (
    data: Omit<Application, 'id' | 'createdAt' | 'updatedAt' | 'outreachWorth'>,
  ): Promise<string | null> => {
    try {
      const created = await api.createApplication(data);
      created.outreachWorth = calculateOutreachScore(created).worth;
      setApplications(prev => [created, ...prev]);
      return null;
    } catch (err) {
      return extractApiErrorMessage(err, "Couldn't add the application. Check your connection and try again.");
    }
  }, []);

  const updateApplication = useCallback(async (
    id: string,
    updates: Partial<Application>,
  ): Promise<string | null> => {
    // Auto-set statusChangedAt only when advancing to a new stage (not when reverting)
    const APP_STAGE_ORDER = ['not_applied', 'applied', 'screening', 'interviewing', 'offer', 'rejected'] as const;
    const enriched = { ...updates };

    // Use functional updater to read the truly current state
    let resolvedEnriched = enriched;
    let previous: Application | undefined;
    setApplications(prev => {
      const existing = prev.find(app => app.id === id);
      previous = existing;
      if (existing && updates.applicationStatus && updates.applicationStatus !== existing.applicationStatus) {
        const oldIdx = APP_STAGE_ORDER.indexOf(existing.applicationStatus);
        const newIdx = APP_STAGE_ORDER.indexOf(updates.applicationStatus);
        if (newIdx > oldIdx) {
          enriched.statusChangedAt = new Date().toISOString();
        }
      }
      resolvedEnriched = { ...enriched };
      return prev.map(app => {
        if (app.id !== id) return app;
        return withWorth({ ...app, ...enriched, updatedAt: new Date().toISOString() });
      });
    });

    try {
      await api.updateApplication(id, resolvedEnriched);
      return null;
    } catch (err) {
      const message = extractApiErrorMessage(err, "Couldn't save the change. Check your connection and try again.");
      try {
        // Revert to what the server has, for this record only: the others may have
        // edits in flight, or have been deleted since the server answered.
        const saved = (await api.getApplications()).find(app => app.id === id);
        setApplications(prev => prev.flatMap(app => app.id !== id ? [app] : saved ? [withWorth(saved)] : []));
      } catch {
        // Re-fetch failed too (e.g. offline): put back only the fields this update changed.
        const before = previous;
        if (before) {
          const changed = Object.keys(resolvedEnriched) as (keyof Application)[];
          const restored = Object.fromEntries(changed.map(key => [key, before[key]]));
          setApplications(prev => prev.map(app => {
            if (app.id !== id) return app;
            return withWorth({ ...app, ...restored, updatedAt: before.updatedAt });
          }));
        }
      }
      return message;
    }
  }, []);

  const deleteApplication = useCallback(async (id: string): Promise<string | null> => {
    setDeletingIds(ids => new Set(ids).add(id));
    let message: string | null = null;
    try {
      await api.deleteApplication(id);
      setApplications(apps => apps.filter(app => app.id !== id));
    } catch (err) {
      message = extractApiErrorMessage(err, 'Check your connection and try again.');
    }
    setDeletingIds(ids => new Set([...ids].filter(other => other !== id)));
    return message;
  }, []);

  const noopAddApplication = useCallback(async () => null, []);
  const noopUpdateApplication = useCallback(async () => null, []);
  const noopDeleteApplication = useCallback(async () => null, []);

  // Demo mode: return sample data with no API calls
  if (isDemo) {
    return {
      applications: SAMPLE_DATA,
      isReadOnly: true,
      isLoading: false,
      loadError: null,
      deletingIds: NONE_DELETING,
      addApplication: noopAddApplication,
      updateApplication: noopUpdateApplication,
      deleteApplication: noopDeleteApplication,
    };
  }

  return {
    applications,
    isReadOnly: false,
    isLoading,
    loadError,
    deletingIds,
    addApplication,
    updateApplication,
    deleteApplication,
  };
}
