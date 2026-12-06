"use client";

/**
 * Settlement activity list, adapted from Mandate's RoomChat presentation.
 *
 * Mandate, Copyright 2026 Mandate contributors, Apache License 2.0.
 * apps/web/components/demo/live/room-chat.tsx at e29d0d1.
 * The list renders events the caller already has. It does not invent quotes,
 * hashes, or a successful payout.
 */

import type { ExecutionEvent } from "@payblo/shared";
import type { ReactNode } from "react";

/**
 * Renders execution events, or an empty state when none were supplied.
 *
 * Inputs:
 *   events - Real quote, ENS, JEV, settler, payout, settlement, or HCS lines.
 *
 * Returns:
 *   The activity list. JEV is described as advisory.
 *
 * Errors: None.
 */
export function PaymentRoom({ events }: { events: readonly ExecutionEvent[] }): ReactNode {
  return (
    <section className="rounded-2xl border border-zinc-200 bg-zinc-50 p-4" aria-live="polite">
      <header className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-950">Settlement activity</h2>
          <p className="mt-1 text-sm text-zinc-600">Only events this session was given. Nothing here is simulated.</p>
        </div>
        <p className="text-right text-xs text-zinc-500">
          Authority
          <strong className="mt-1 block text-zinc-950">Customer wallet</strong>
        </p>
      </header>
      {events.length === 0 ? (
        <p className="mt-4 text-sm text-zinc-600">No execution events yet. Payblo will not invent a quote, a hash, or a payout.</p>
      ) : (
        <ol className="mt-4 space-y-3" aria-label="Settlement activity">
          {events.map((event) => (
            <li key={event.id} className="rounded-xl bg-white px-3 py-2 text-sm">
              <p className="font-medium text-zinc-950">{event.title}</p>
              <p className="text-zinc-600">{event.detail}</p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
