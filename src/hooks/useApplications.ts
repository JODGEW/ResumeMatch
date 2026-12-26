import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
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

export function useApplications() {
  const { user } = useAuth();
  const userEmail = user?.email;
  const isDemo = userEmail === 'demo123@resumeapp.com';

  const [applications, setApplications] = useState<Application[]>([]);
  // Records with a delete request in flight: hidden, but kept in the list so that
  // a failed delete shows its record again in place, with nothing else touched.
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(new Set());
  const visibleApplications = useMemo(
    () => applications.filter(app => !deletingIds.has(app.id)),
    [applications, deletingIds],
  );
  const [isLoading, setIsLoading] = useState(!isDemo);
  const [error, setError] = useState<string | null>(null);
  const hasFetched = useRef(false);

  // Fetch applications from API on mount (non-demo only)
  useEffect(() => {
    if (isDemo || !userEmail || hasFetched.current) return;
    hasFetched.current = true;

    async function fetchAndMigrate(email: string) {
      try {
        const remote = await api.getApplications();
        setApplications(await syncLocalApplications(remote, email));
      } catch (err) {
        setError(extractApiErrorMessage(err, 'Failed to load applications'));
      } finally {
        setIsLoading(false);
      }
    }

    fetchAndMigrate(userEmail);
  }, [isDemo, userEmail]);

  // addApplication and updateApplication resolve to null once saved, or to the
  // message to show when the request failed.
  const addApplication = useCallback(async (
    data: Omit<Application, 'id' | 'createdAt' | 'updatedAt' | 'outreachWorth'>,
  ): Promise<string | null> => {
    try {
      const created = await api.createApplication(data);
      created.outreachWorth = calculateOutreachScore(created).worth;
      setApplications(prev => [created, ...prev]);
      setError(null);
      return null;
    } catch (err) {
      const message = extractApiErrorMessage(err, 'Failed to add application');
      setError(message);
      return message;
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
        const updated = { ...app, ...enriched, updatedAt: new Date().toISOString() };
        updated.outreachWorth = calculateOutreachScore(updated).worth;
        return updated;
      });
    });

    try {
      await api.updateApplication(id, resolvedEnriched);
      setError(null);
      return null;
    } catch (err) {
      // Revert on failure — re-fetch from server
      const message = extractApiErrorMessage(err, 'Failed to update application');
      setError(message);
      try {
        const remote = await api.getApplications();
        setApplications(remote);
      } catch {
        // Re-fetch failed too (e.g. offline): put back only the fields this update changed.
        const before = previous;
        if (before) {
          const changed = Object.keys(resolvedEnriched) as (keyof Application)[];
          const restored = Object.fromEntries(changed.map(key => [key, before[key]]));
          setApplications(prev => prev.map(app => {
            if (app.id !== id) return app;
            const reverted = { ...app, ...restored, updatedAt: before.updatedAt };
            reverted.outreachWorth = calculateOutreachScore(reverted).worth;
            return reverted;
          }));
        }
      }
      return message;
    }
  }, []);

  const deleteApplication = useCallback(async (id: string) => {
    // Optimistic delete
    setDeletingIds(ids => new Set(ids).add(id));
    // Cleared here, not on success: in a bulk delete, a later success would
    // remove the reason why another record came back.
    setError(null);

    try {
      await api.deleteApplication(id);
      setApplications(apps => apps.filter(app => app.id !== id));
    } catch (err) {
      setError(extractApiErrorMessage(err, 'Failed to delete application'));
    }
    setDeletingIds(ids => new Set([...ids].filter(other => other !== id)));
  }, []);

  const noopAddApplication = useCallback(async () => null, []);
  const noopUpdateApplication = useCallback(async () => null, []);
  const noopDeleteApplication = useCallback(async () => {}, []);

  // Demo mode: return sample data with no API calls
  if (isDemo) {
    return {
      applications: SAMPLE_DATA,
      isReadOnly: true,
      isLoading: false,
      error: null,
      addApplication: noopAddApplication,
      updateApplication: noopUpdateApplication,
      deleteApplication: noopDeleteApplication,
    };
  }

  return {
    applications: visibleApplications,
    isReadOnly: false,
    isLoading,
    error,
    addApplication,
    updateApplication,
    deleteApplication,
  };
}
