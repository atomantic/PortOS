/**
 * `useGoogleOAuthSetup({ returnTo, testUserEmail, reload })` — Google OAuth setup state and
 * handlers: callback errors, credential save, authorization and automated browser setup.
 *
 * Use when: Calendar and Messages Google setup, beside `useGoogleAuthStatus` (pass its `reload`).
 * Render the form with `components/GoogleOAuthSetupSection`.
 */

import { useEffect, useState } from 'react';
import { useSearchParams } from '../lib/router/index.js';
import toast from '../components/ui/Toast';
import { failureMessage } from '../components/messages/failureMessage';
import { getGoogleAuthUrl, saveGoogleAuthCredentials, startGoogleAutoConfig } from '../services/apiCalendar.js';
import { openExternalUrl } from '../utils/openExternalUrl.js';
import { useGoogleAutoConfigProgress } from './useGoogleAutoConfigProgress';

const AUTH_URL_FAILURE = 'Could not get the Google authorization URL';

export function useGoogleOAuthSetup({ returnTo, testUserEmail, reload }) {
  const [form, setForm] = useState({ clientId: '', clientSecret: '' });
  const [saving, setSaving] = useState(false);
  const [reauthorizing, setReauthorizing] = useState(false);
  const [step, setStep] = useState(null); // null | 'login' | 'running' | 'done'
  const { progress, run, mounted } = useGoogleAutoConfigProgress();

  // Google redirects back to the surface that started authorization. Surface a
  // callback failure once, then remove it so reloads do not repeat the toast.
  const [searchParams, setSearchParams] = useSearchParams();
  const oauthError = searchParams.get('oauthError');
  useEffect(() => {
    if (!oauthError) return;
    toast.error(`Google OAuth failed: ${oauthError}`);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('oauthError');
      return next;
    }, { replace: true });
  }, [oauthError, setSearchParams]);

  const reauthorize = () => {
    setReauthorizing(true);
    getGoogleAuthUrl({ returnTo, silent: true })
      .then(({ url }) => {
        if (!openExternalUrl(url)) return toast.error(AUTH_URL_FAILURE);
        toast.success('Complete authorization in the opened browser tab');
      })
      .catch(err => toast.error(failureMessage(AUTH_URL_FAILURE, err)))
      .finally(() => setReauthorizing(false));
  };

  const saveCredentials = async () => {
    if (!form.clientId || !form.clientSecret) {
      return toast.error('Both Client ID and Client Secret are required');
    }
    setSaving(true);
    let failure = null;
    const saved = await saveGoogleAuthCredentials(form, { silent: true }).catch(err => { failure = err; return null; });
    setSaving(false);
    if (!saved) return toast.error(failureMessage('Could not save credentials', failure, 'Check the Client ID and Secret and try again.'));
    toast.success('OAuth credentials saved');
    reload();
    reauthorize();
  };

  const startAutoSetup = async () => {
    let failure = null;
    const result = await startGoogleAutoConfig({ silent: true }).catch(err => { failure = err; return null; });
    if (!result || result.error) return toast.error(result?.error || failureMessage('Could not open the browser', failure, 'Make sure the PortOS browser is running.'));
    setStep('login');
    toast.success('Google Cloud Console opened in PortOS browser');
  };

  const continueAutoSetup = async () => {
    setStep('running');
    const result = await run(testUserEmail || '');
    if (!mounted.current) return;
    // The server run has two outcomes: `status: 'success'`, or a rejected request
    // (including partially captured credentials). There is no partial success.
    if (!result || result.error || result.failure) {
      setStep('login');
      return toast.error(result?.error || failureMessage('Automated setup failed', result?.failure, 'Try manual setup instead.'));
    }
    setStep('done');
    reload();
    toast.success('Google OAuth setup complete');
    // The run's own `authUrl` always returns to Calendar; ask for this surface's.
    reauthorize();
  };

  const cancelAutoSetup = () => setStep(null);

  return {
    form, setForm, saving, saveCredentials,
    reauthorize, reauthorizing,
    step, progress, startAutoSetup, continueAutoSetup, cancelAutoSetup,
  };
}
