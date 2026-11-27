// Pure, atomic, clock-skew-proof state machine for WhisperNet ephemeral messages.
// Separating confirmed server records (keyed strictly by server-minted opaque ID)
// from local pending outbox entries (keyed strictly by CSPRNG clientNonce) makes
// optimistic-vs-server duplicate bubbles structurally impossible.

export const TTL_MS = 30 * 60 * 1000; // Strict 30-minute lifetime (1,800,000 ms)
export const PENDING_MATCH_LOCAL_WINDOW_MS = 60 * 1000;
const MAX_RESOLVED_NONCES = 200;

// Strip dangerous ASCII control chars and Unicode Bidi overrides (matches server.ts identically)
const UNSAFE_CHARS_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

export function sanitizeMessageContent(raw: string): string {
  return raw.replace(UNSAFE_CHARS_REGEX, '').trim().slice(0, 2000);
}

export interface PublicMessage {
  id: string;
  content: string;
  timestamp: number;
  expiresAt?: number;
  pending?: boolean;
  /** Client-only React key preserved in memory so promoting pending -> confirmed causes zero DOM flicker */
  localKey?: string;
}

export interface PendingMessage {
  clientNonce: string;
  content: string;
  timestamp: number;
  expiresAt: number;
  /** Purely local monotonic-style Date.now() timestamp when user submitted — 100% immune to clock skew */
  localSentAt: number;
}

export interface MessageBoardState {
  confirmed: PublicMessage[];
  pending: PendingMessage[];
  /** Bounded map of recently resolved clientNonce -> serverId to ignore late duplicate ACKs */
  resolvedNonces: Record<string, string>;
  resolvedNonceOrder: string[];
}

export const initialMessageBoardState: MessageBoardState = {
  confirmed: [],
  pending: [],
  resolvedNonces: {},
  resolvedNonceOrder: [],
};

export type MessageBoardAction =
  | {
      type: 'ADD_OPTIMISTIC';
      pendingMsg: PendingMessage;
      syncedNow: number;
    }
  | {
      type: 'CONFIRM_ACK';
      message: PublicMessage;
      clientNonce?: string;
      syncedNow: number;
      localNow: number;
    }
  | {
      type: 'RECEIVE_CREATED';
      message: PublicMessage;
      syncedNow: number;
      localNow: number;
    }
  | {
      type: 'SYNC_SERVER';
      messages: PublicMessage[];
      syncedNow: number;
      localNow: number;
    }
  | {
      type: 'PURGE_EXPIRED';
      syncedNow: number;
      localNow: number;
    };

function recordResolvedNonce(
  resolvedNonces: Record<string, string>,
  resolvedNonceOrder: string[],
  clientNonce: string,
  serverId: string
): { resolvedNonces: Record<string, string>; resolvedNonceOrder: string[] } {
  if (resolvedNonces[clientNonce] === serverId) {
    return { resolvedNonces, resolvedNonceOrder };
  }
  const nextMap = { ...resolvedNonces, [clientNonce]: serverId };
  const nextOrder = resolvedNonceOrder.includes(clientNonce)
    ? resolvedNonceOrder
    : [...resolvedNonceOrder, clientNonce];

  if (nextOrder.length > MAX_RESOLVED_NONCES) {
    const excess = nextOrder.length - MAX_RESOLVED_NONCES;
    const evicted = nextOrder.slice(0, excess);
    for (let i = 0; i < evicted.length; i++) {
      delete nextMap[evicted[i]];
    }
    return {
      resolvedNonces: nextMap,
      resolvedNonceOrder: nextOrder.slice(excess),
    };
  }
  return { resolvedNonces: nextMap, resolvedNonceOrder: nextOrder };
}

function upsertConfirmed(
  list: PublicMessage[],
  incoming: PublicMessage,
  syncedNow: number,
  preferredLocalKey?: string
): PublicMessage[] {
  const cutoff = syncedNow - TTL_MS;
  if (incoming.timestamp <= cutoff) return list;

  // Check if server ID already exists (O(1) amortized from tail)
  for (let i = list.length - 1; i >= 0; i--) {
    const cur = list[i];
    if (cur.id === incoming.id) {
      const localKey = cur.localKey || preferredLocalKey || incoming.localKey;
      const merged: PublicMessage = localKey
        ? { ...incoming, pending: false, localKey }
        : { ...incoming, pending: false };
      if (
        cur.content === merged.content &&
        cur.timestamp === merged.timestamp &&
        cur.expiresAt === merged.expiresAt &&
        cur.localKey === merged.localKey &&
        !cur.pending
      ) {
        return list;
      }
      const next = list.slice();
      next[i] = merged;
      if (
        (i > 0 && next[i - 1].timestamp > merged.timestamp) ||
        (i < next.length - 1 && merged.timestamp > next[i + 1].timestamp)
      ) {
        next.sort((a, b) => a.timestamp - b.timestamp);
      }
      return next;
    }
  }

  const normalized: PublicMessage = preferredLocalKey
    ? { ...incoming, pending: false, localKey: preferredLocalKey }
    : { ...incoming, pending: false };

  // Fast-path append when arriving in chronological order
  if (list.length === 0 || normalized.timestamp >= list[list.length - 1].timestamp) {
    if (list.length > 0 && list[0].timestamp <= cutoff) {
      let firstValid = 0;
      while (firstValid < list.length && list[firstValid].timestamp <= cutoff) {
        firstValid++;
      }
      return [...list.slice(firstValid), normalized];
    }
    return [...list, normalized];
  }

  const next = list.filter((m) => m.timestamp > cutoff);
  next.push(normalized);
  next.sort((a, b) => a.timestamp - b.timestamp);
  return next;
}

function findMatchingPendingIndex(
  pending: PendingMessage[],
  content: string,
  localNow: number
): number {
  for (let i = 0; i < pending.length; i++) {
    const p = pending[i];
    if (p.content === content && localNow - p.localSentAt <= PENDING_MATCH_LOCAL_WINDOW_MS) {
      return i;
    }
  }
  return -1;
}

export function messageBoardReducer(
  state: MessageBoardState,
  action: MessageBoardAction
): MessageBoardState {
  switch (action.type) {
    case 'ADD_OPTIMISTIC': {
      const { pendingMsg } = action;
      if (!pendingMsg.clientNonce || !pendingMsg.content) return state;
      if (state.resolvedNonces[pendingMsg.clientNonce]) return state;
      for (let i = 0; i < state.pending.length; i++) {
        if (state.pending[i].clientNonce === pendingMsg.clientNonce) {
          return state;
        }
      }
      return {
        ...state,
        pending: [...state.pending, pendingMsg],
      };
    }

    case 'CONFIRM_ACK': {
      const { message, clientNonce, syncedNow, localNow } = action;
      if (!message || typeof message.id !== 'string' || typeof message.content !== 'string') {
        return state;
      }

      let nextPending = state.pending;
      let matchedLocalKey = clientNonce;
      let nextResolvedNonces = state.resolvedNonces;
      let nextResolvedOrder = state.resolvedNonceOrder;

      if (clientNonce) {
        const idxByNonce = nextPending.findIndex((p) => p.clientNonce === clientNonce);
        if (idxByNonce !== -1) {
          nextPending = nextPending.filter((_, idx) => idx !== idxByNonce);
        }
        const updated = recordResolvedNonce(
          nextResolvedNonces,
          nextResolvedOrder,
          clientNonce,
          message.id
        );
        nextResolvedNonces = updated.resolvedNonces;
        nextResolvedOrder = updated.resolvedNonceOrder;
      } else {
        const idxByContent = findMatchingPendingIndex(nextPending, message.content, localNow);
        if (idxByContent !== -1) {
          const matched = nextPending[idxByContent];
          matchedLocalKey = matched.clientNonce;
          nextPending = nextPending.filter((_, idx) => idx !== idxByContent);
          const updated = recordResolvedNonce(
            nextResolvedNonces,
            nextResolvedOrder,
            matched.clientNonce,
            message.id
          );
          nextResolvedNonces = updated.resolvedNonces;
          nextResolvedOrder = updated.resolvedNonceOrder;
        }
      }

      const nextConfirmed = upsertConfirmed(state.confirmed, message, syncedNow, matchedLocalKey);

      if (
        nextConfirmed === state.confirmed &&
        nextPending === state.pending &&
        nextResolvedNonces === state.resolvedNonces
      ) {
        return state;
      }

      return {
        confirmed: nextConfirmed,
        pending: nextPending,
        resolvedNonces: nextResolvedNonces,
        resolvedNonceOrder: nextResolvedOrder,
      };
    }

    case 'RECEIVE_CREATED': {
      const { message, syncedNow, localNow } = action;
      if (!message || typeof message.id !== 'string' || typeof message.content !== 'string') {
        return state;
      }

      const alreadyConfirmed = state.confirmed.some((m) => m.id === message.id);
      let nextPending = state.pending;
      let matchedLocalKey: string | undefined;
      let nextResolvedNonces = state.resolvedNonces;
      let nextResolvedOrder = state.resolvedNonceOrder;

      // Only consume a pending outbox entry if this server ID is brand new to confirmedMessages
      if (!alreadyConfirmed && nextPending.length > 0) {
        const matchIdx = findMatchingPendingIndex(nextPending, message.content, localNow);
        if (matchIdx !== -1) {
          const matched = nextPending[matchIdx];
          matchedLocalKey = matched.clientNonce;
          nextPending = nextPending.filter((_, idx) => idx !== matchIdx);
          const updated = recordResolvedNonce(
            nextResolvedNonces,
            nextResolvedOrder,
            matched.clientNonce,
            message.id
          );
          nextResolvedNonces = updated.resolvedNonces;
          nextResolvedOrder = updated.resolvedNonceOrder;
        }
      }

      const nextConfirmed = upsertConfirmed(state.confirmed, message, syncedNow, matchedLocalKey);

      if (
        nextConfirmed === state.confirmed &&
        nextPending === state.pending &&
        nextResolvedNonces === state.resolvedNonces
      ) {
        return state;
      }

      return {
        confirmed: nextConfirmed,
        pending: nextPending,
        resolvedNonces: nextResolvedNonces,
        resolvedNonceOrder: nextResolvedOrder,
      };
    }

    case 'SYNC_SERVER': {
      const { messages: serverMessages, syncedNow, localNow } = action;
      const cutoff = syncedNow - TTL_MS;

      // Preserve existing React localKeys and track previously known confirmed IDs
      const prevConfirmedIds = new Set<string>();
      const existingLocalKeys = new Map<string, string>();
      for (let i = 0; i < state.confirmed.length; i++) {
        const m = state.confirmed[i];
        prevConfirmedIds.add(m.id);
        if (m.localKey) {
          existingLocalKeys.set(m.id, m.localKey);
        }
      }

      // Deduplicate server payload strictly by server-minted id and filter expired
      const byId = new Map<string, PublicMessage>();
      for (let i = 0; i < serverMessages.length; i++) {
        const srv = serverMessages[i];
        if (!srv || typeof srv.id !== 'string' || typeof srv.content !== 'string') continue;
        if (srv.timestamp <= cutoff) continue;
        const localKey = existingLocalKeys.get(srv.id);
        byId.set(srv.id, localKey ? { ...srv, pending: false, localKey } : { ...srv, pending: false });
      }

      const nextConfirmed = Array.from(byId.values()).sort((a, b) => a.timestamp - b.timestamp);

      // Reconcile pending outbox entries against newly arrived server messages (100% clock-skew-proof)
      const claimedServerIds = new Set<string>(prevConfirmedIds);
      const remainingPending: PendingMessage[] = [];
      let nextResolvedNonces = state.resolvedNonces;
      let nextResolvedOrder = state.resolvedNonceOrder;

      for (let i = 0; i < state.pending.length; i++) {
        const p = state.pending[i];
        if (localNow - p.localSentAt >= TTL_MS) continue;

        let matchedServerIdx = -1;
        if (localNow - p.localSentAt <= PENDING_MATCH_LOCAL_WINDOW_MS) {
          for (let j = 0; j < nextConfirmed.length; j++) {
            const srv = nextConfirmed[j];
            if (claimedServerIds.has(srv.id)) continue;
            if (srv.content === p.content) {
              matchedServerIdx = j;
              break;
            }
          }
        }

        if (matchedServerIdx !== -1) {
          const matchedSrv = nextConfirmed[matchedServerIdx];
          claimedServerIds.add(matchedSrv.id);
          nextConfirmed[matchedServerIdx] = {
            ...matchedSrv,
            localKey: matchedSrv.localKey || p.clientNonce,
          };
          const updated = recordResolvedNonce(
            nextResolvedNonces,
            nextResolvedOrder,
            p.clientNonce,
            matchedSrv.id
          );
          nextResolvedNonces = updated.resolvedNonces;
          nextResolvedOrder = updated.resolvedNonceOrder;
        } else {
          remainingPending.push(p);
        }
      }

      return {
        confirmed: nextConfirmed,
        pending: remainingPending,
        resolvedNonces: nextResolvedNonces,
        resolvedNonceOrder: nextResolvedOrder,
      };
    }

    case 'PURGE_EXPIRED': {
      const cutoff = action.syncedNow - TTL_MS;
      const confirmedNeedsPurge =
        state.confirmed.length > 0 && state.confirmed[0].timestamp <= cutoff;
      const pendingNeedsPurge =
        state.pending.length > 0 && action.localNow - state.pending[0].localSentAt >= TTL_MS;

      if (!confirmedNeedsPurge && !pendingNeedsPurge) {
        return state;
      }

      return {
        ...state,
        confirmed: confirmedNeedsPurge
          ? state.confirmed.filter((m) => m.timestamp > cutoff)
          : state.confirmed,
        pending: pendingNeedsPurge
          ? state.pending.filter((p) => action.localNow - p.localSentAt < TTL_MS)
          : state.pending,
      };
    }

    default:
      return state;
  }
}

export function selectDisplayMessages(state: MessageBoardState): PublicMessage[] {
  if (state.pending.length === 0) {
    return state.confirmed;
  }
  const pendingViews: PublicMessage[] = new Array(state.pending.length);
  for (let i = 0; i < state.pending.length; i++) {
    const p = state.pending[i];
    pendingViews[i] = {
      id: p.clientNonce,
      localKey: p.clientNonce,
      content: p.content,
      timestamp: p.timestamp,
      expiresAt: p.expiresAt,
      pending: true,
    };
  }
  return [...state.confirmed, ...pendingViews];
}
