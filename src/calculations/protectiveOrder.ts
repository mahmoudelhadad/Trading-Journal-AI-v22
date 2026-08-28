import type {
  ProjectedProtectiveOrder, ProtectiveOrderCreatedEvent, ProtectiveOrderEvent,
} from '@apptypes/protectiveOrder.js';

interface ProtectiveProjectionResult {
  ok: boolean;
  working: ProjectedProtectiveOrder[];
}

/**
 * Projects protective lifecycle at one cursor while also detecting lifecycle
 * corruption. Stored-session validation still owns trade and fill integrity;
 * this helper deliberately knows only the protective event language.
 */
export function projectProtectiveOrdersAt(
  events: readonly ProtectiveOrderEvent[], cursorUtcMs: number,
): ProtectiveProjectionResult {
  const created = new Map<string, ProtectiveOrderCreatedEvent>();
  const terminal = new Set<string>();
  for (const event of events) {
    const origin = created.get(event.protectiveOrderId);
    if (event.kind === 'CREATED') {
      if (origin !== undefined || terminal.has(event.protectiveOrderId)) return { ok: false, working: [] };
      created.set(event.protectiveOrderId, event);
      continue;
    }
    if (origin === undefined || terminal.has(event.protectiveOrderId)
      || event.eventUtcMs < origin.eventUtcMs) return { ok: false, working: [] };
    terminal.add(event.protectiveOrderId);
  }
  const working = [...created.values()]
    .filter((event) => event.eventUtcMs <= cursorUtcMs && !events.some((candidate) => (
      candidate.protectiveOrderId === event.protectiveOrderId
      && candidate.kind !== 'CREATED'
      && candidate.eventUtcMs <= cursorUtcMs
    )))
    .map((event) => ({ ...event, status: 'working' as const }));
  return { ok: true, working };
}

export function workingProtectiveOrders(
  events: readonly ProtectiveOrderEvent[],
): ProjectedProtectiveOrder[] {
  const projected = projectProtectiveOrdersAt(events, Number.MAX_SAFE_INTEGER);
  return projected.ok ? projected.working : [];
}
