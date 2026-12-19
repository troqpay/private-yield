// Umbu tags: the name a person or a company picks so a payee can send it
// payment requests, written with an @ (`@atlas`). A tag is not a document
// number, a phone or an e-mail address: it carries nothing about who holds it.
import { type PaymentRequest, type Settlement, verifyRequest } from "./requests/index.ts";

/** 3 to 20 lowercase letters, digits or underscores, starting with a letter. */
export const TAG = /^[a-z][a-z0-9_]{2,19}$/;

/** The tag in `text`, with or without its @, in lowercase; null when it is not a tag. */
export function parseTag(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const value = text.trim().replace(/^@/, "").toLowerCase();
  return TAG.test(value) ? value : null;
}

/** A request a payee sent to this account's tag, as the network lists it. */
export interface SentRequestView {
  id: string;
  status: string;
  request: unknown;
  sentAt: string;
  /** This account never paid the payee before. */
  newContact: boolean;
}

export interface SentRequest {
  id: string;
  status: string;
  request: PaymentRequest;
  sentAt: string;
  newContact: boolean;
}

/**
 * The requests sent to this account that a payer can trust: each one signed
 * by its payee, for this settlement and with the id the network gave it.
 * Anything else is left out rather than shown.
 */
export function checkSentRequests(views: readonly SentRequestView[], settlement: Settlement, now = new Date()): SentRequest[] {
  const checked: SentRequest[] = [];
  for (const view of views) {
    try {
      const { id, request } = verifyRequest(view.request, settlement, now);
      if (id !== view.id) continue;
      checked.push({ id, status: view.status, request, sentAt: view.sentAt, newContact: view.newContact === true });
    } catch {
      // A request the payee did not sign, or for another settlement, is never shown.
    }
  }
  return checked;
}
