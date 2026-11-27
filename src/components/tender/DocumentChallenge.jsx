import { useEffect, useRef, useState } from 'react';
import { Button, Field, Modal } from '../ui.jsx';
import { useToast } from '../Toast.jsx';
import { useI18n } from '../../i18n/index.jsx';
import { api } from '../../lib/api.js';

/**
 * Fetch a portal-gated tender document with the user in the loop.
 *
 * The government portals hand their bid documents to anyone — no account and no
 * digital signature — but only after a visitor types a verification code. We do
 * not answer that code on anyone's behalf. This shows the portal's own challenge
 * image to the person who asked for the file, sends the code they type, and then
 * downloads the document.
 *
 * A pending challenge holds a live session on the server, so the dialog starts
 * one only when opened, releases it on close, and shows the user how long they
 * have.
 */
export default function DocumentChallenge({ tenderId, doc, onClose, onFetched }) {
  const { t } = useI18n();
  const toast = useToast();
  const [state, setState] = useState({ phase: 'starting' });
  const [answer, setAnswer] = useState('');
  const [secondsLeft, setSecondsLeft] = useState(null);
  const challengeRef = useRef(null);

  // Start the challenge on open; release the server session on close.
  useEffect(() => {
    let live = true;
    api.post(`/tenders/${tenderId}/documents/${doc.id}/challenge`)
      .then((res) => {
        if (!live) return;
        if (res.ready) { onFetched?.(); onClose(); return; }
        challengeRef.current = res.challengeId;
        setState({ phase: 'asking', image: res.image, expiresAt: res.expiresAt });
      })
      .catch((err) => { if (live) setState({ phase: 'failed', message: err.message }); });
    return () => {
      live = false;
      const id = challengeRef.current;
      if (id) api.delete(`/tenders/${tenderId}/documents/${doc.id}/challenge/${id}`).catch(() => {});
    };
  }, [tenderId, doc.id]);

  // Countdown, so an expired session is obvious rather than mysterious.
  useEffect(() => {
    if (state.phase !== 'asking' || !state.expiresAt) return undefined;
    const tick = () => setSecondsLeft(Math.max(0, Math.round((state.expiresAt - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [state.phase, state.expiresAt]);

  const submit = async (e) => {
    e.preventDefault();
    if (!answer.trim()) return;
    setState((s) => ({ ...s, phase: 'submitting' }));
    try {
      await api.post(`/tenders/${tenderId}/documents/${doc.id}/challenge/${challengeRef.current}`, { answer: answer.trim() });
      challengeRef.current = null; // consumed; nothing to cancel
      toast.success(t('tender.docReady'));
      onFetched?.();
      onClose();
    } catch (err) {
      // A refused code is ordinary: the portal issues a new image to try again.
      if (err.code === 'captcha_retry' && err.details?.image) {
        setAnswer('');
        setState({ phase: 'asking', image: err.details.image, expiresAt: state.expiresAt });
        toast.error(t('tender.docCodeWrong'));
        return;
      }
      setState({ phase: 'failed', message: err.message });
    }
  };

  return (
    <Modal title={t('tender.docFetchTitle')} onClose={onClose}>
      {state.phase === 'starting' && <p className="cell-sub">{t('tender.docFetchStarting')}</p>}

      {state.phase === 'failed' && (
        <>
          <div className="note note-warn">{state.message}</div>
          <p className="cell-sub">{t('tender.docFetchFailedHint')}</p>
        </>
      )}

      {(state.phase === 'asking' || state.phase === 'submitting') && (
        <form onSubmit={submit}>
          <p className="cell-sub" style={{ marginTop: 0 }}>{t('tender.docFetchWhy')}</p>
          <p style={{ margin: '4px 0 10px' }}><b>{doc.name}</b></p>
          <img
            src={state.image}
            alt={t('tender.docCaptchaAlt')}
            style={{ display: 'block', border: '1px solid var(--slate-300)', borderRadius: 4, marginBottom: 10, maxWidth: '100%' }}
          />
          <Field label={t('tender.docCodeLabel')}>
            <input
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck="false"
              maxLength={24}
              disabled={state.phase === 'submitting'}
            />
          </Field>
          {secondsLeft !== null && (
            <p className="cell-sub">
              {secondsLeft > 0 ? t('tender.docCodeExpiresIn', { n: secondsLeft }) : t('tender.docCodeExpired')}
            </p>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <Button type="submit" pending={state.phase === 'submitting'} disabled={!answer.trim() || secondsLeft === 0}>
              {t('tender.docFetchSubmit')}
            </Button>
            <Button type="button" variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
