import {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  startTransition,
  type ReactNode,
} from 'react';
import {
  signIn,
  signInWithRedirect,
  signOut,
  signUp,
  confirmSignUp,
  resetPassword,
  confirmResetPassword,
  getCurrentUser,
  fetchAuthSession,
} from 'aws-amplify/auth';
import { Hub } from 'aws-amplify/utils';
import { useNavigate } from 'react-router-dom';
import { clearUserScopedStorage } from '../utils/appStorage';
import { isAccountLinkRetry, oauthFailureMessage } from '../utils/oauthLinking';

interface User {
  email: string;
  name?: string;
}

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  loadingMessage: string | null;
  authError: string | null;
  clearAuthError: () => void;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  signup: (email: string, password: string, name: string) => Promise<void>;
  confirmAccount: (email: string, code: string) => Promise<void>;
  forgotPassword: (email: string) => Promise<void>;
  confirmForgotPassword: (email: string, code: string, newPassword: string) => Promise<void>;
}

const DEV_MODE = import.meta.env.VITE_DEV_BYPASS === 'true';
const HOSTED_UI_SIGN_IN_KEY = 'amplify-signin-with-hostedUI';
const COGNITO_STORAGE_PREFIX = 'CognitoIdentityServiceProvider';
const HOSTED_UI_LOGOUT_TIMEOUT_MS = 10_000;
const OAUTH_LINK_RETRY_KEY = 'resumematch_oauth_link_retry';

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(
    DEV_MODE ? { email: 'dev@example.com', name: 'Dev User' } : null,
  );
  // Only show loading spinner if there might be an active session to restore.
  // An OAuth callback (?code= or ?error=) always needs loading; otherwise, check if tokens exist in storage.
  const [isOAuthCallback] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return !DEV_MODE && ['code', 'error', 'error_description'].some(key => params.has(key));
  });
  const hasTokens = !DEV_MODE && Object.keys(localStorage).some(k => k.startsWith(COGNITO_STORAGE_PREFIX));
  const [isLoading, setIsLoading] = useState(isOAuthCallback || hasTokens);
  const [loadingMessage, setLoadingMessage] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const authCheckId = useRef(0);
  const hostedUiLogoutInProgress = useRef(false);
  const hostedUiLogoutTimeoutRef = useRef<number | null>(null);

  // Through a ref: navigate changes on every route change, and as an effect
  // dependency it would re-run the auth check each time.
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  const clearAuthError = useCallback(() => setAuthError(null), []);

  const clearHostedUiLogoutTimeout = useCallback(() => {
    if (hostedUiLogoutTimeoutRef.current !== null) {
      window.clearTimeout(hostedUiLogoutTimeoutRef.current);
      hostedUiLogoutTimeoutRef.current = null;
    }
  }, []);

  const clearAuthenticatedUser = useCallback(() => {
    authCheckId.current += 1;
    hostedUiLogoutInProgress.current = false;
    clearHostedUiLogoutTimeout();
    setUser(null);
    setIsLoading(false);
    setLoadingMessage(null);
  }, [clearHostedUiLogoutTimeout]);

  const getAuthenticatedUser = useCallback(async (): Promise<User | null> => {
    try {
      const currentUser = await getCurrentUser();
      const session = await fetchAuthSession();
      const idToken = session.tokens?.idToken?.payload;
      return {
        email: (idToken?.email as string) || currentUser.signInDetails?.loginId || currentUser.username,
        name: (idToken?.name as string) || undefined,
      };
    } catch {
      return null;
    }
  }, []);

  const checkAuth = useCallback(async () => {
    const requestId = ++authCheckId.current;
    const authenticatedUser = await getAuthenticatedUser();
    if (requestId !== authCheckId.current) return;
    setUser(authenticatedUser);
    setIsLoading(false);
    setLoadingMessage(null);
  }, [getAuthenticatedUser]);

  // A failure that will not be retried. Takes over from checkAuth: an existing
  // session outlives a failed Google sign-in, so the error is for signed-out
  // users only.
  const finishOAuthFailure = useCallback(async (failureData: unknown) => {
    console.error('OAuth sign-in failed:', failureData);
    sessionStorage.removeItem(OAUTH_LINK_RETRY_KEY);
    const requestId = ++authCheckId.current;
    const authenticatedUser = await getAuthenticatedUser();
    if (requestId !== authCheckId.current) return;
    // The router navigates in a transition. Everything else joins it, or the
    // landing page would show for a moment before the sign-in page.
    startTransition(() => {
      setUser(authenticatedUser);
      if (!authenticatedUser) {
        setAuthError(oauthFailureMessage(failureData));
        // Cognito redirects to `/`, but only the sign-in page shows authError.
        // Without callback parameters the user just left Google's page: stay.
        if (isOAuthCallback) navigateRef.current('/login', { replace: true });
      }
      setIsLoading(false);
      setLoadingMessage(null);
    });
  }, [getAuthenticatedUser, isOAuthCallback]);

  // Shared handler for OAuth error redirects. Runs at most once per page load
  // (the mount-time URL check and the Hub event can both observe the same
  // failure). The ref also survives StrictMode's dev-mode effect re-run, whose
  // second pass sees a cleaned URL.
  const oauthFailureHandled = useRef(false);
  const handleOAuthFailure = useCallback((failureData: unknown) => {
    if (oauthFailureHandled.current) return;
    oauthFailureHandled.current = true;
    window.history.replaceState({}, '', window.location.pathname);

    if (isAccountLinkRetry(failureData) && sessionStorage.getItem(OAUTH_LINK_RETRY_KEY) === null) {
      // The pre-sign-up trigger just linked this Google identity to an
      // existing email/password account and aborted the duplicate signup.
      // Retry once — the second redirect signs into the linked account.
      sessionStorage.setItem(OAUTH_LINK_RETRY_KEY, '1');
      setIsLoading(true);
      setLoadingMessage('Finishing sign-in...');
      signInWithRedirect({ provider: 'Google' }).catch(finishOAuthFailure);
      return;
    }

    void finishOAuthFailure(failureData);
  }, [finishOAuthFailure]);

  useEffect(() => {
    if (DEV_MODE) return;

    // Listen for OAuth redirect completion
    const unsubscribe = Hub.listen('auth', ({ payload }) => {
      if (payload.event === 'signInWithRedirect') {
        sessionStorage.removeItem(OAUTH_LINK_RETRY_KEY);
        // Clean up OAuth params from the URL
        window.history.replaceState({}, '', window.location.pathname);
        setAuthError(null);
        checkAuth();
      }
      if (payload.event === 'signInWithRedirect_failure') {
        handleOAuthFailure(payload.data);
      }
      if (payload.event === 'signedOut') {
        if (hostedUiLogoutInProgress.current) return;
        clearAuthenticatedUser();
      }
    });

    // Amplify processes an OAuth *error* redirect synchronously on load — no
    // token exchange — so signInWithRedirect_failure can fire before this
    // listener subscribes. Read the failure straight from the URL instead of
    // depending on the event. (The success path has no such race: its Hub
    // event only fires after the async code-for-token exchange.)
    const params = new URLSearchParams(window.location.search);
    const oauthError = params.get('error_description') || params.get('error');
    if (oauthError) handleOAuthFailure(oauthError);

    // Still check on mount for existing sessions (e.g. page refresh while already logged in).
    // Not after an OAuth failure: its handler either checks itself or is redirecting,
    // and ending the loading state here would flash the landing page.
    if (!oauthFailureHandled.current) checkAuth();

    return () => unsubscribe();
  }, [checkAuth, clearAuthenticatedUser, handleOAuthFailure]);

  function getSignInStepError(step?: string) {
    if (!step) {
      return 'Sign-in is not complete. Please verify account status and credentials.';
    }
    if (step === 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED') {
      return 'This account requires a new password before it can sign in.';
    }
    if (step === 'CONFIRM_SIGN_UP') {
      return 'This account is not confirmed yet.';
    }
    return `Sign-in requires additional step: ${step}`;
  }

  function hasHostedUiSession() {
    if (localStorage.getItem(HOSTED_UI_SIGN_IN_KEY) === 'true') {
      return true;
    }

    return Object.keys(localStorage).some(key => {
      if (!key.startsWith(COGNITO_STORAGE_PREFIX)) return false;

      const value = localStorage.getItem(key);
      if (key.endsWith('.oauthSignIn')) {
        return value?.startsWith('true') ?? false;
      }

      if (!key.endsWith('.oauthMetadata') || !value) {
        return false;
      }

      try {
        return JSON.parse(value)?.oauthSignIn === true;
      } catch {
        return false;
      }
    });
  }

  async function login(email: string, password: string) {
    setAuthError(null);
    if (DEV_MODE) {
      setUser({ email, name: 'Dev User' });
      return;
    }
    setIsLoading(true);
    setLoadingMessage(null);
    try {
      const result = await signIn({ username: email, password });

      if (!result.isSignedIn) {
        throw new Error(getSignInStepError(result.nextStep?.signInStep));
      }

      const authenticatedUser = await getAuthenticatedUser();
      if (!authenticatedUser) {
        throw new Error('Signed in, but failed to load user session.');
      }

      setUser(authenticatedUser);
    } finally {
      setIsLoading(false);
      setLoadingMessage(null);
    }
  }

  async function signup(email: string, password: string, name: string) {
    await signUp({
      username: email,
      password,
      options: {
        userAttributes: { email, name },
      },
    });
  }

  async function confirmAccount(email: string, code: string) {
    await confirmSignUp({ username: email, confirmationCode: code });
  }

  async function forgotPassword(email: string) {
    await resetPassword({ username: email });
  }

  async function confirmForgotPassword(email: string, code: string, newPassword: string) {
    await confirmResetPassword({ username: email, confirmationCode: code, newPassword });
  }

  async function logout() {
    // Scrub the app's own user-scoped localStorage before anything can unload
    // the page (the hosted-UI path redirects). Deliberate sign-outs only —
    // clearAuthenticatedUser also runs on session-restore misses and must not
    // scrub there.
    clearUserScopedStorage();

    if (DEV_MODE) {
      clearAuthenticatedUser();
      return;
    }

    const shouldRedirectToHostedUiLogout = hasHostedUiSession();
    hostedUiLogoutInProgress.current = shouldRedirectToHostedUiLogout;
    authCheckId.current += 1;
    setAuthError(null);
    setIsLoading(true);
    setLoadingMessage('Logging out...');

    if (shouldRedirectToHostedUiLogout) {
      clearHostedUiLogoutTimeout();
      hostedUiLogoutTimeoutRef.current = window.setTimeout(() => {
        // The Cognito redirect never arrived — recover so the user isn't stuck on the spinner.
        setAuthError('Sign out is taking longer than expected. You have been signed out locally.');
        clearAuthenticatedUser();
      }, HOSTED_UI_LOGOUT_TIMEOUT_MS);
    }

    try {
      await signOut({ global: false });
      if (!shouldRedirectToHostedUiLogout) {
        clearAuthenticatedUser();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Sign out failed. Please try again.';
      setAuthError(message);
      clearAuthenticatedUser();
      throw err;
    }
  }

  return (
    <AuthContext.Provider value={{ user, isLoading, loadingMessage, authError, clearAuthError, login, logout, signup, confirmAccount, forgotPassword, confirmForgotPassword }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
