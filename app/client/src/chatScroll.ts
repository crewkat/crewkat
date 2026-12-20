// Chat scroll anchoring — shared by every message-thread view (Marketplace
// conversation, job crew/client thread, client-portal messages).
//
// The bug this replaces (Danny, 2026-12-20): thread views set
// `el.scrollTop = el.scrollHeight` on the message-list element, but in the
// phone layout that element is NOT the scroller — the marketplace and job
// thread lists are unbounded (max-height:none inside a page that grows with
// its content), so the assignment was a no-op and every conversation opened
// on its FIRST messages while the app shell sat at the top.
//
// The helpers here anchor through whichever element actually scrolls: the
// list itself when it is a bounded box (portal thread), otherwise the
// nearest overflowing ancestor (the app shell / document). Pinning rule:
// a thread opens on its newest message; later arrivals keep the view at
// the bottom only while the reader is already at/near it, so someone
// scrolled up reading history is never yanked down.

export const CHAT_PIN_THRESHOLD_PX = 120;

export interface ChatScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function chatDistanceToBottom(metrics: ChatScrollMetrics): number {
  return metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop;
}

export function chatIsPinned(metrics: ChatScrollMetrics, thresholdPx: number = CHAT_PIN_THRESHOLD_PX): boolean {
  return chatDistanceToBottom(metrics) <= thresholdPx;
}

// Anchor on the first messages render unconditionally; after that, only
// while the reader is pinned to the bottom (or just sent a message, which
// re-pins via the hook's pinToBottom).
export function chatShouldAnchor(options: { isFirst: boolean; pinned: boolean }): boolean {
  return options.isFirst || options.pinned;
}

// The element that actually scrolls for a thread list: the list itself
// when it clips overflow, else the nearest ancestor that does (the app
// shell, or the document element in hosts that scroll the page). Falls
// back to the list element when nothing overflows (short thread — the
// scroll assignment is then a harmless no-op).
export function findChatScrollContainer(el: HTMLElement): HTMLElement {
  let node: HTMLElement | null = el;
  while (node) {
    if (node.scrollHeight > node.clientHeight + 1) return node;
    node = node.parentElement;
  }
  return el;
}

export function scrollChatToBottom(el: HTMLElement): void {
  const container = findChatScrollContainer(el);
  container.scrollTop = container.scrollHeight;
}
