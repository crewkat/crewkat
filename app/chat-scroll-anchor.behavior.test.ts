// Chat scroll-anchor behavior tests (2026-12-20).
//
// Danny's report: opening a Marketplace conversation landed on the FIRST
// messages and he had to scroll all the way down to the latest. Root
// cause: the thread views wrote `scrollTop = scrollHeight` to the
// message-list element, but in the phone layout that element is not the
// scroller (the marketplace/job lists are unbounded — max-height:none in a
// page that grows with content) so the write was a no-op and the app
// shell stayed at the top.
//
// Coverage, in the repo's source-pin + pure-logic style:
// - The pure anchoring math in client/src/chatScroll.ts (pin detection,
//   anchor decision) with plain numbers.
// - findChatScrollContainer / scrollChatToBottom against fake element
//   chains shaped like the real layouts: an unbounded list inside an
//   overflowing shell (marketplace/job — the reported bug) and a bounded
//   list that scrolls itself (portal). The old code fails the first
//   shape: it only ever wrote to the list element.
// - Source pins: every chat-style thread view routes through the shared
//   anchor (phone marketplace, job thread, portal) or the same pattern
//   (Office conversation panel), and the old no-op per-view effects are
//   gone.
//
// Run from app/:  bun chat-scroll-anchor.behavior.test.ts
import { readFile } from "node:fs/promises";
import {
  CHAT_PIN_THRESHOLD_PX,
  chatDistanceToBottom,
  chatIsPinned,
  chatShouldAnchor,
  findChatScrollContainer,
  scrollChatToBottom,
} from "./client/src/chatScroll";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) {
    console.log(`ok   ${name}`);
  } else {
    failures++;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// --- 1. Pin math ---------------------------------------------------------------
check("distance to bottom at the very bottom is 0", chatDistanceToBottom({ scrollTop: 600, scrollHeight: 1000, clientHeight: 400 }) === 0);
check("pinned when scrolled to the bottom", chatIsPinned({ scrollTop: 600, scrollHeight: 1000, clientHeight: 400 }));
check("pinned within the threshold of the bottom", chatIsPinned({ scrollTop: 600 - (CHAT_PIN_THRESHOLD_PX - 1), scrollHeight: 1000, clientHeight: 400 }));
check("not pinned well above the bottom", !chatIsPinned({ scrollTop: 0, scrollHeight: 1000, clientHeight: 400 }));
check("not pinned just past the threshold", !chatIsPinned({ scrollTop: 600 - (CHAT_PIN_THRESHOLD_PX + 40), scrollHeight: 1000, clientHeight: 400 }));

// --- 2. Anchor decision ----------------------------------------------------------
check("first render always anchors", chatShouldAnchor({ isFirst: true, pinned: false }));
check("later arrival anchors while pinned", chatShouldAnchor({ isFirst: false, pinned: true }));
check("later arrival does NOT anchor while the reader is scrolled up", !chatShouldAnchor({ isFirst: false, pinned: false }));

// --- 3. The real scroller is found through the ancestor chain --------------------
type FakeEl = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  parentElement: FakeEl | null;
};
function fakeEl(scrollHeight: number, clientHeight: number, parentElement: FakeEl | null = null): FakeEl {
  return { scrollTop: 0, scrollHeight, clientHeight, parentElement };
}

// Marketplace/job shape: list height == content height (unbounded), the
// shell above it is the element that overflows and scrolls.
{
  const shell = fakeEl(2400, 800);
  const page = fakeEl(2400, 2400, shell);
  const list = fakeEl(1500, 1500, page);
  const found = findChatScrollContainer(list as unknown as HTMLElement);
  check("unbounded list resolves to the overflowing shell", (found as unknown as FakeEl) === shell);
  scrollChatToBottom(list as unknown as HTMLElement);
  check("anchor writes the SHELL's scrollTop to its full height", shell.scrollTop === 2400, `shell.scrollTop=${shell.scrollTop}`);
  check("anchor does not pretend the list scrolled", list.scrollTop === 0);
}

// Portal shape: the list itself is a bounded box that clips overflow.
{
  const page = fakeEl(900, 900);
  const list = fakeEl(1500, 360, page);
  const found = findChatScrollContainer(list as unknown as HTMLElement);
  check("bounded list resolves to itself", (found as unknown as FakeEl) === list);
  scrollChatToBottom(list as unknown as HTMLElement);
  check("anchor writes the list's own scrollTop", list.scrollTop === 1500);
}

// Short thread: nothing overflows — the list is the fallback, write is harmless.
{
  const shell = fakeEl(800, 800);
  const list = fakeEl(300, 300, shell);
  const found = findChatScrollContainer(list as unknown as HTMLElement);
  check("no overflow falls back to the list element", (found as unknown as FakeEl) === list);
}

// --- 4. Source pins: every chat thread view uses the shared anchor ---------------
const appSrc = await readFile("client/src/App.tsx", "utf8");
const chatScrollSrc = await readFile("client/src/chatScroll.ts", "utf8");
const officeMarketplaceSrc = await readFile("office/src/views/Marketplace.tsx", "utf8");

check("chatScroll exports the container finder", chatScrollSrc.includes("export function findChatScrollContainer"));
check("chatScroll exports the bottom anchor", chatScrollSrc.includes("export function scrollChatToBottom"));
check("App imports the shared chat-scroll helpers", appSrc.includes('from "./chatScroll"'));
check("App defines the shared anchor hook", appSrc.includes("function useChatScrollAnchor"));
check("marketplace thread uses the anchor hook", appSrc.includes("useChatScrollAnchor<HTMLDivElement>(`marketplace-${conversationId}`, latestId)"));
check("marketplace send re-pins to the bottom", appSrc.includes("onSuccess: async () => { pinToBottom(); setMessage(\"\")"));
check("job thread uses the anchor hook", appSrc.includes("useChatScrollAnchor<HTMLDivElement>(`job-${jobId}`, latestMessageId)"));
check("portal thread uses the anchor hook", appSrc.includes("useChatScrollAnchor<HTMLDivElement>(`portal-${token}`, latestMessageId)"));
check("portal thread list carries the anchor ref", appSrc.includes('<div className="thread-scroll portal-thread" ref={threadScrollRef}>'));
check("the old no-op marketplace scroll effect is gone", !appSrc.includes("el.scrollTop = el.scrollHeight; }, [latestId]"));
check("the old no-op job-thread scroll effect is gone", !appSrc.includes("if (el) el.scrollTop = el.scrollHeight;"));
check("office conversation panel anchors its list", officeMarketplaceSrc.includes("const listRef = useRef<HTMLDivElement | null>(null)") && officeMarketplaceSrc.includes("el.scrollTop = el.scrollHeight"));
check("office conversation panel tracks pinning", officeMarketplaceSrc.includes("pinnedRef") && officeMarketplaceSrc.includes("ref={listRef}"));

if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("\nAll chat-scroll-anchor behavior checks passed.");
