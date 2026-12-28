import React, { useCallback, useEffect, useState } from 'react';
import { openJournal, journalKey, type PendingJournal } from '@services/journalStorage.js';
import { useAuth } from '@hooks/useAuth.js';
import { COLORS as C } from '@constants/lists.js';
import { Button } from '@components/ui/Button.js';
import { Spinner } from '@components/ui/Spinner.js';
import { UserStorageProvider } from '@contexts/UserStorageContext.js';
import { createUserStorageScope, type UserStorageScope } from '@services/storageNamespace.js';
import {
  claimLegacyOwnership,
  declineLegacyOwnership,
  inspectLegacyOwnership,
  type OwnershipInspection,
} from '@services/legacyOwnership.js';
import { preflightGlobalIndexedDb } from '@services/localDatabase.js';
import { isStorageCutoverEnabled, isSyncEngineEnabled } from '@services/syncEngineSetup.js';

type GateState =
  | { kind: 'loading' }
  | { kind: 'journal'; scope: UserStorageScope }
  | { kind: 'journal_block'; message: string }
  | { kind: 'safety_block'; message: string }
  | { kind: 'ownership'; inspection: OwnershipInspection };

function GatePanel({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ minHeight: '100vh', background: C.bg, color: C.text, display: 'grid', placeItems: 'center', padding: 24 }}>
      <div style={{ width: 'min(560px, 100%)', border: `1px solid ${C.border}`, borderRadius: 12, background: C.card, padding: 24 }}>
        {children}
      </div>
    </div>
  );
}

function downloadRecovery(copy: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(copy)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'journal-recovery.json';
  link.click();
  URL.revokeObjectURL(url);
}

function LocalOwnershipSession({ userId, children }: { userId: string; children: React.ReactNode }) {
  const [scope] = useState<UserStorageScope>(() => createUserStorageScope(userId, localStorage));
  const [state, setState] = useState<GateState>({ kind: 'loading' });
  const [pending, setPending] = useState<PendingJournal>({});
  const [busy, setBusy] = useState(false);

  const inspect = useCallback(async () => {
    if (isSyncEngineEnabled() || isStorageCutoverEnabled()) {
      setState({ kind: 'safety_block', message: 'Local ownership safety requires Sync and Storage Cutover to remain disabled.' });
      return;
    }
    const idb = await preflightGlobalIndexedDb();
    if (idb.kind === 'blocked') {
      setState({
        kind: 'safety_block',
        message: idb.reason === 'marker_present'
          ? 'This browser has an existing global IndexedDB cutover marker. User-scoped data is blocked pending safe migration.'
          : 'The existing IndexedDB cutover marker could not be read safely. User-scoped data remains blocked.',
      });
      return;
    }
    const inspection = await inspectLegacyOwnership(userId, scope);
    if (inspection.kind !== 'ready') {
      setState({ kind: 'ownership', inspection });
      return;
    }
    try {
      if (!navigator.locks) throw new Error('Web Locks are required to protect journal writes.');
      setState({ kind: 'journal', scope: await openJournal(scope, localStorage, undefined, setPending) });
    } catch (error) {
      const message = error instanceof Error && error.name === 'QuotaExceededError'
        ? 'Not enough browser storage to create a verified journal copy. Free space without clearing site data.'
        : error instanceof Error && error.name === 'Error' ? error.message : 'Could not verify the journal. Keep your site data intact.';
      setState({ kind: 'journal_block', message });
    }
  }, [scope, userId]);

  useEffect(() => {
    let cancelled = false;
    inspect().catch(() => {
      if (!cancelled) setState({ kind: 'safety_block', message: 'Local ownership could not be established safely.' });
    });
    return () => { cancelled = true; };
  }, [inspect]);

  if (state.kind === 'loading') return <GatePanel><Spinner message="Preparing your local journal…" /></GatePanel>;
  if (state.kind === 'safety_block') {
    return <GatePanel><h2 style={{ marginTop: 0 }}>Local data safety block</h2><p>{state.message}</p></GatePanel>;
  }

  if (state.kind === 'journal') return (
    <UserStorageProvider scope={state.scope}>
      {children}
      {Object.keys(pending).length > 0 && (
        <aside role="alert" style={{ position: 'fixed', bottom: 12, left: 12, zIndex: 500, maxWidth: 380,
          background: C.card, border: '1px solid ' + C.red, color: C.text, padding: 12, borderRadius: 8 }}>
          <p style={{ margin: '0 0 8px' }}>Unsaved journal changes. Download a recovery copy before reloading or closing this tab.</p>
          <Button variant="secondary" size="sm" onClick={() => downloadRecovery({ pending })}>Download unsaved changes</Button>
        </aside>
      )}
    </UserStorageProvider>
  );
  if (state.kind === 'journal_block') {
    const download = () => {
      const current = localStorage.getItem(journalKey(scope));
      let journal = null;
      try {
        if (current && JSON.parse(current)?.owner === scope.userId) journal = current;
      } catch {
        // Never include unverified ownership in an account recovery download.
      }
      downloadRecovery({ previousTrades: scope.getRaw('fxj_v4_trades'),
        previousLists: scope.getRaw('fxj_v4_lists'), journal });
    };
    return <GatePanel>
      <h2>Journal protection</h2><p>{state.message}</p>
      <p>The recovery file includes available records for this account. It is not a standard backup.</p>
      <Button variant="secondary" size="sm" onClick={download}>Download recovery copy</Button>
      <Button variant="primary" size="sm" onClick={() => window.location.reload()}>Retry</Button>
    </GatePanel>;
  }
  const inspection = state.inspection;

  const runClaim = async () => {
    setBusy(true);
    const result = await claimLegacyOwnership(userId, scope);
    if (result.kind === 'verified') await inspect();
    else setState({ kind: 'ownership', inspection: result.kind === 'destination_conflict'
      ? { kind: 'destination_conflict' }
      : result.kind === 'malformed_legacy'
        ? { kind: 'quarantined', reason: 'malformed_legacy', canContinue: true }
      : result.kind === 'lock_unavailable'
        ? { kind: 'lock_unavailable' }
        : result.kind === 'source_changed'
          ? { kind: 'retry_required' }
          : { kind: 'lock_unavailable' } });
    setBusy(false);
  };

  const continueWithoutClaim = async () => {
    setBusy(true);
    if (await declineLegacyOwnership(userId)) await inspect();
    else setState({ kind: 'ownership', inspection: { kind: 'lock_unavailable' } });
    setBusy(false);
  };

  if (inspection.kind === 'claim_required') {
    return (
      <GatePanel>
        <h2 style={{ marginTop: 0 }}>Local journal data found</h2>
        <p>Claim this browser’s existing local journal only if it belongs to this account.</p>
        <p>Continuing without claiming starts an independent journal. Once you add scoped data, this legacy data cannot be claimed automatically later.</p>
        <div style={{ display: 'flex', gap: 10 }}>
          <Button variant="primary" size="sm" disabled={busy} onClick={runClaim}>Claim local journal</Button>
          <Button variant="secondary" size="sm" disabled={busy} onClick={continueWithoutClaim}>Continue without claiming</Button>
        </div>
      </GatePanel>
    );
  }

  if (inspection.kind === 'retry_required') {
    return <GatePanel><h2 style={{ marginTop: 0 }}>Local claim needs retry</h2><p>Partial destination data is quarantined and has not been opened.</p><Button variant="primary" size="sm" disabled={busy} onClick={runClaim}>Retry complete claim</Button></GatePanel>;
  }

  if (inspection.kind === 'quarantined' && inspection.canContinue) {
    return <GatePanel><h2 style={{ marginTop: 0 }}>Legacy data quarantined</h2><p>The preserved local data cannot be claimed because at least one stored value is malformed.</p><Button variant="secondary" size="sm" disabled={busy} onClick={continueWithoutClaim}>Continue with an independent journal</Button></GatePanel>;
  }

  const message = inspection.kind === 'destination_conflict'
    ? 'This account already has scoped local data, so the legacy journal cannot be replaced or merged automatically.'
    : inspection.kind === 'lock_unavailable'
      ? 'The browser ownership lock is unavailable. No legacy claim or ownership transition was attempted.'
      : 'Local ownership metadata is ambiguous or invalid. The journal remains quarantined.';
  return <GatePanel><h2 style={{ marginTop: 0 }}>Local ownership unavailable</h2><p>{message}</p></GatePanel>;
}

export function LocalOwnershipGate({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  if (!user) return null;
  return <LocalOwnershipSession key={user.id} userId={user.id}>{children}</LocalOwnershipSession>;
}
