// Marketing Phase 1 feature pages (Danny 2026-10-18): Invoice Fly-style SEO
// pages served as static HTML from app/client/marketing/ via explicit routes
// in server.mjs (unknown paths get a real 404 since Batch 4, 2026-11-06, so
// the routes are load-bearing). Pins: routes exist, each page has a distinct
// title/H1/meta/canonical, real prices on /pricing, FAQPage JSON-LD matches
// the visible FAQ, sitemap lists everything, shared chrome interlinks all
// pages. Batch 4 (2026-11-06) pins: QuickBooks sold as "coming soon" (the
// server throws until QB env is configured), Office presented at $49/mo with
// $490/yr beside it and the $39 first-100 founding rate labelled as such,
// tools recounted to the app's real 15 doors / 3 groups, compare table has
// an Office column, the undirected estimates.html mascot placement is gone.
// Run from app/:  bun test marketing-pages.behavior.test.ts
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const MKT = join(import.meta.dir, "client", "marketing");
const SERVER = readFileSync(join(import.meta.dir, "..", "server.mjs"), "utf8");
const CSS = readFileSync(join(MKT, "styles.css"), "utf8");
const SITEMAP = readFileSync(join(MKT, "sitemap.xml"), "utf8");
const HOME = readFileSync(join(MKT, "index.html"), "utf8");

const PAGES: Record<string, { title: string; h1: string }> = {
  pricing: {
    title: "Contractor App Pricing — Free, $19/mo Premium | Crewkat",
    h1: "Pricing a small crew can actually justify.",
  },
  invoicing: {
    title: "Invoice Software for Contractors | Crewkat",
    h1: "Invoice software built for contractors in the field.",
  },
  estimates: {
    title: "Estimate &amp; Quote Software for Contractors | Crewkat",
    h1: "Estimates your clients can approve line by line.",
  },
  contracts: {
    title: "Contract e-Signatures for Contractors | Crewkat",
    h1: "Contracts signed from a link — no printing, no scanning.",
  },
  jobs: {
    title: "Job Management Software for Contractors | Crewkat",
    h1: "Every job, organized in one place.",
  },
  clients: {
    title: "Client Portal for Contractors | Crewkat",
    h1: "One link for everything your client needs.",
  },
  marketplace: {
    title: "Contractor Marketplace — Find Work &amp; Hire Pros | Crewkat",
    h1: "Find work. Get found. Free.",
  },
};
const SLUGS = Object.keys(PAGES);
const html = (slug: string) => readFileSync(join(MKT, `${slug}.html`), "utf8");

function wordCount(page: string): number {
  const text = page
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.split(" ").length;
}

describe("server.mjs routes the phase-1 pages", () => {
  test("explicit route pattern covers all 7 slugs and serves <slug>.html", () => {
    for (const slug of SLUGS) expect(SERVER).toContain(slug);
    expect(SERVER).toMatch(/\(pricing\|invoicing\|estimates\|contracts\|jobs\|clients\|marketplace\)/);
    expect(SERVER).toContain("`${marketingPage[1]}.html`");
  });
});

describe("each page is a real, distinct, crawlable document", () => {
  for (const slug of SLUGS) {
    test(`/${slug}: title, single H1, meta, canonical, OG`, () => {
      const page = html(slug);
      expect(page).toContain(`<title>${PAGES[slug].title}</title>`);
      expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(page).toContain(`<h1>${PAGES[slug].h1}</h1>`);
      const desc = /<meta name="description" content="([^"]+)"/.exec(page)?.[1] ?? "";
      expect(desc.length).toBeGreaterThanOrEqual(80);
      expect(desc.length).toBeLessThanOrEqual(170);
      expect(page).toContain(`<link rel="canonical" href="https://www.crewkat.com/${slug}">`);
      expect(page).toContain('property="og:title"');
      expect(page).toContain('property="og:image" content="https://www.crewkat.com/marketing/og-image.jpg"');
      expect(page).toContain('href="/marketing/styles.css"');
    });

    test(`/${slug}: substantial copy and shared chrome interlinks everything`, () => {
      const page = html(slug);
      expect(wordCount(page)).toBeGreaterThanOrEqual(520);
      for (const other of SLUGS) expect(page).toContain(`href="/${other}"`);
      expect(page).toContain('href="/privacy"');
      expect(page).toContain('href="/tools"');
      expect(page).toContain('href="/app"');
      expect(page).toContain("Start free");
    });

    test(`/${slug}: no unbuilt-feature or store claims`, () => {
      const page = html(slug);
      expect(page).not.toContain("AI receptionist");
      expect(page).not.toContain("Google Play");
      expect(page).not.toContain("App Store");
      expect(page).not.toContain("accept card payments");
      expect(page).not.toContain("Pay now");
    });
  }

  test("all 7 titles are distinct", () => {
    const titles = SLUGS.map((s) => PAGES[s].title);
    expect(new Set(titles).size).toBe(7);
  });
});

describe("pricing page: real prices + schema that matches the page", () => {
  const page = html("pricing");

  test("shows the three real prices and the free-tier document limit", () => {
    expect(page).toContain("<strong>$0</strong>");
    expect(page).toContain("<strong>$19</strong>");
    expect(page).toContain("<strong>$149</strong>");
    expect(page).toContain("3 active jobs and 5 invoices a month");
    expect(page).toContain("first 100");
    expect(page).toContain("compare-table");
  });

  test("SoftwareApplication JSON-LD parses with the 3 real offers", () => {
    const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
    const app = blocks.find((b) => b["@type"] === "SoftwareApplication");
    expect(app).toBeTruthy();
    const prices = app.offers.map((o: any) => `${o.name}:${o.price}`);
    expect(prices).toEqual(["Free:0", "Premium:19", "Founding Member:149"]);
  });

  test("FAQPage JSON-LD matches the visible FAQ exactly", () => {
    const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
    const faq = blocks.find((b) => b["@type"] === "FAQPage");
    expect(faq).toBeTruthy();
    const visibleQ = [...page.matchAll(/data-faq-button>([^<]+)<span/g)].map((m) => m[1].trim());
    const visibleA = [...page.matchAll(/faq-answer" id="faq-\d+" hidden><p>([^<]+)<\/p>/g)].map((m) => m[1].trim());
    expect(faq.mainEntity.map((q: any) => q.name)).toEqual(visibleQ);
    expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(visibleA);
    expect(visibleQ.length).toBeGreaterThanOrEqual(5);
  });
});

describe("sitemap + homepage chrome", () => {
  test("sitemap lists all 7 new pages plus existing entries", () => {
    for (const slug of SLUGS) expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/${slug}</loc>`);
    expect(SITEMAP).toContain("<loc>https://www.crewkat.com/</loc>");
    expect(SITEMAP).toContain("<loc>https://www.crewkat.com/tools</loc>");
    expect(SITEMAP).toContain("<loc>https://www.crewkat.com/privacy</loc>");
  });

  test("homepage nav and footer use the shared chrome", () => {
    for (const slug of SLUGS) expect(HOME).toContain(`href="/${slug}"`);
    expect(HOME).toContain('href="/tools"');
    expect(HOME).not.toContain('href="#features"');
    expect(HOME).not.toContain('href="#pricing"');
  });

  test("phase-1 component styles exist", () => {
    for (const cls of [".page-hero", ".check-list", ".step-card", ".compare-table", ".related-card", ".faq-lite", ".pricing-grid-3"]) {
      expect(CSS).toContain(cls);
    }
  });
});

describe("brand mascot placements (2026-10-25)", () => {
  test("homepage hero carries the phone cat beside the app phone mock", () => {
    const img = /<img class="hero-mascot"[^>]*>/.exec(HOME)?.[0] ?? "";
    expect(img).toContain('src="/marketing/mascot-phone.webp"');
    expect(img).toContain('alt="Crewkat cat mascot');
    // Anchored inside the phone stage, after the phone itself.
    const stage = HOME.indexOf('class="phone-stage"');
    const phone = HOME.indexOf('class="phone"', stage);
    const cat = HOME.indexOf('class="hero-mascot"', stage);
    expect(stage).toBeGreaterThan(-1);
    expect(phone).toBeGreaterThan(stage);
    expect(cat).toBeGreaterThan(phone);
    expect(existsSync(join(MKT, "mascot-phone.webp"))).toBe(true);
    expect(CSS).toContain(".hero-mascot");
  });

  test("estimates page carries NO mascot (Batch 4: the mid-content float was an undirected placement; directed hero placements only)", () => {
    const page = html("estimates");
    expect(page).not.toContain("mascot");
    expect(CSS).not.toContain(".mascot-float");
    // The clipboard cat asset itself stays — it is the directed hero
    // placement on office.html.
    expect(existsSync(join(MKT, "mascot-clipboard.webp"))).toBe(true);
  });

  test("no other marketing page carries a mascot image", () => {
    for (const slug of SLUGS) {
      expect(html(slug)).not.toContain("mascot");
    }
    expect(HOME).not.toContain("mascot-premium");
    expect(HOME).not.toContain("mascot-ipad");
  });
});

describe("office marketing page (2026-11-01)", () => {
  const OFFICE = readFileSync(join(MKT, "office.html"), "utf8");
  const PRICING = html("pricing");

  test("route: /office-tour serves office.html; /office stays the desktop app", () => {
    expect(SERVER).toContain('urlPath === "/office-tour"');
    expect(SERVER).toContain('join(MARKETING_DIST, "office.html")');
    // The desktop CRM keeps /office (OFFICE_DIST) — the showcase route is an
    // exact match on /office-tour only, matched before the app block, and
    // "office" must never join the marketing slug alternation (which runs
    // earlier and would shadow the app at its root).
    expect(SERVER).toContain('urlPath === "/office" || urlPath.startsWith("/office/")');
    expect(SERVER.indexOf('"/office-tour"')).toBeLessThan(SERVER.indexOf('urlPath === "/office"'));
    expect(SERVER).not.toMatch(/\(pricing\|invoicing\|estimates\|contracts\|jobs\|clients\|marketplace\|office\)/);
  });

  test("/office-tour: title, single H1, meta, canonical, OG", () => {
    expect(OFFICE).toContain("<title>Contractor Office Software &amp; CRM for Contractors | Crewkat</title>");
    expect(OFFICE.match(/<h1[\s>]/g)?.length).toBe(1);
    expect(OFFICE).toContain("<h1>Your whole business, on the big screen.</h1>");
    const desc = /<meta name="description" content="([^"]+)"/.exec(OFFICE)?.[1] ?? "";
    expect(desc.length).toBeGreaterThanOrEqual(80);
    expect(desc.length).toBeLessThanOrEqual(170);
    expect(OFFICE).toContain('<link rel="canonical" href="https://www.crewkat.com/office-tour">');
    expect(OFFICE).toContain('property="og:title"');
    expect(OFFICE).toContain('property="og:image" content="https://www.crewkat.com/marketing/og-image.jpg"');
    expect(OFFICE).toContain('href="/marketing/styles.css"');
  });

  test("/office-tour: substantial copy, approved wording, shared chrome", () => {
    expect(wordCount(OFFICE)).toBeGreaterThanOrEqual(520);
    for (const slug of SLUGS) expect(OFFICE).toContain(`href="/${slug}"`);
    expect(OFFICE).toContain('href="/office-tour"');
    expect(OFFICE).toContain('href="/privacy"');
    expect(OFFICE).toContain('href="/tools"');
    expect(OFFICE).toContain('href="/app"');
    expect(OFFICE).toContain("Start free");
    // Approved copy anchors (office-webpage-home-promo-copy-2026-11-01.md §3).
    expect(OFFICE).toContain("Crewkat on your phone runs the job.");
    expect(OFFICE).toContain("For whoever runs the office");
    expect(OFFICE).toContain("One business, two screens");
    expect(OFFICE).toContain("Less admin. More building — now with a bigger screen.");
    for (const h of ["Pipeline", "Production Board", "Money dashboard", "Follow-ups that don't slip", "Promotions", "Proposals that report back", "QuickBooks sync (coming soon)", "Get paid from the invoice", "Your crew, their logins"]) {
      expect(OFFICE).toContain(`<h3>${h}</h3>`);
    }
    for (const stage of ["Scheduled", "In Progress", "Punch List", "Complete", "Paid in Full"]) {
      expect(OFFICE).toContain(stage);
    }
    // Pay Now shipped 2026-11-01 and is sold here as the Premium feature it is —
    // but the phase-1 claim guards still hold verbatim on this page too.
    expect(OFFICE).toContain("(Premium feature, connects through Stripe.)");
    expect(OFFICE).not.toContain("AI receptionist");
    expect(OFFICE).not.toContain("Google Play");
    expect(OFFICE).not.toContain("App Store");
  });

  test("Office price treatment is identical on the office page, home, and /pricing (Batch 4: $49 is the price, $490/yr beside it, $39 labelled the first-100 founding rate)", () => {
    for (const page of [OFFICE, HOME, PRICING]) {
      expect(page).toContain("Crewkat Office");
      expect(page).toContain("Office founding — first 100 companies");
      expect(page).toContain("<strong>$49</strong>");
      expect(page).toContain("$490/year");
      expect(page).toContain("Office founding rate: the first 100 companies lock $39/month for life");
      expect(page).toContain("Free while the founding period lasts — no card to start.");
      expect(page).toContain("Everything in Premium");
      expect(page).toContain("Unlimited team logins included");
      expect(page).toContain("Promotions, review tools, and QuickBooks sync (coming soon)");
      expect(page).toContain("100-day money-back guarantee");
      // Office only — exactly once per page, never on the Premium card.
      expect(page.match(/100-day money-back guarantee/g)?.length).toBe(1);
    }
  });

  test("home promo section sits between the feature grid and Pricing, CTA to the office page", () => {
    const promo = HOME.indexOf("The office side of Crewkat, on a real screen.");
    expect(promo).toBeGreaterThan(HOME.indexOf('id="features"'));
    expect(promo).toBeLessThan(HOME.indexOf('id="pricing"'));
    expect(HOME).toContain("New — Crewkat Office");
    expect(HOME).toContain('href="/office-tour">See Crewkat Office');
    for (const point of [
      "Every lead in one board, from first call to signed job",
      "what's still owed — by month or by week",
      "with the stuck ones flagged before they cost you",
      "Email past clients and old estimates in a couple of clicks",
    ]) {
      expect(HOME).toContain(point);
    }
  });

  test("every marketing page's chrome links to the office page", () => {
    for (const slug of SLUGS) expect(html(slug)).toContain('href="/office-tour"');
    expect(HOME).toContain('href="/office-tour"');
    const privacy = readFileSync(join(MKT, "privacy.html"), "utf8");
    expect(privacy).toContain('href="/office-tour"');
    const paperwork = readFileSync(join(MKT, "paperwork.html"), "utf8");
    expect(paperwork).toContain('href="/office-tour"');
  });

  test("sitemap lists the office page", () => {
    expect(SITEMAP).toContain("<loc>https://www.crewkat.com/office-tour</loc>");
  });

  test("office visuals: CSS panels + clipboard cat in the hero stage", () => {
    expect(OFFICE).toContain('class="office-window"');
    expect(OFFICE).toContain("Collected this year");
    expect(OFFICE).toContain('class="board"');
    const img = /<img class="office-mascot"[^>]*>/.exec(OFFICE)?.[0] ?? "";
    expect(img).toContain('src="/marketing/mascot-clipboard.webp"');
    expect(img).toContain('alt="Crewkat cat mascot');
    const stage = OFFICE.indexOf('class="office-stage"');
    const cat = OFFICE.indexOf('class="office-mascot"', stage);
    expect(stage).toBeGreaterThan(-1);
    expect(cat).toBeGreaterThan(stage);
    for (const cls of [".office-window", ".office-features", ".board-col", ".office-promo-panel", ".office-point", ".price-card-office", ".office-mascot"]) {
      expect(CSS).toContain(cls);
    }
  });
});

describe("trade-solution pages /for/<trade> (Item 4, 2026-11-01)", () => {
  const TRADES: Record<string, { title: string; h1: string }> = {
    roofing: {
      title: "Roofing Contractor Software — Estimates, Jobs and Invoicing | Crewkat",
      h1: "Roofing jobs, from tear-off to paid in full.",
    },
    plumbing: {
      title: "Plumbing Contractor Software — Service Calls, Estimates and Invoicing | Crewkat",
      h1: "Service calls in, invoices out — same day.",
    },
    electrical: {
      title: "Electrical Contractor Software — Estimates, Permits and Job Records | Crewkat",
      h1: "Every wire, permit, and inspection — on the job record.",
    },
    hvac: {
      title: "HVAC Contractor Software — Service History, Estimates and Invoicing | Crewkat",
      h1: "Every system, every visit, one service history.",
    },
    painting: {
      title: "Painting Contractor Software — Estimates, Color Approvals and Invoicing | Crewkat",
      h1: "Colors approved before the first can opens.",
    },
    concrete: {
      title: "Concrete Contractor Software — Pour Scheduling, Loads and Invoicing | Crewkat",
      h1: "Pours scheduled, loads logged, invoices sent.",
    },
    handyman: {
      title: "Handyman Software — Fast Estimates, Punch Lists and Same-Day Invoicing | Crewkat",
      h1: "Small jobs, handled like a big operation.",
    },
    remodeling: {
      title: "Remodeling Contractor Software — Estimates, Contracts and Change Orders | Crewkat",
      h1: "The whole remodel, from first estimate to final payment.",
    },
    landscaping: {
      title: "Landscaping Software — Estimates, Recurring Visits & Invoicing | Crewkat",
      h1: "Every yard, every visit, on one record.",
    },
    flooring: {
      title: "Flooring Software — Measures, Materials & Invoicing | Crewkat",
      h1: "Measured once, invoiced once, paid in full.",
    },
    "general-contracting": {
      title: "General Contractor Software — Jobs, Contracts & Change Orders | Crewkat",
      h1: "Every sub, every stage, one job record.",
    },
  };
  const TRADE_SLUGS = Object.keys(TRADES);
  const tradeHtml = (slug: string) => readFileSync(join(MKT, "for", `${slug}.html`), "utf8");

  test("server.mjs routes /for/<trade> on its own pattern; office never joins it", () => {
    for (const slug of TRADE_SLUGS) expect(SERVER).toContain(slug);
    expect(SERVER).toContain("(roofing|plumbing|electrical|hvac|painting|concrete|handyman|remodeling|landscaping|flooring|general-contracting)");
    expect(SERVER).toContain('join(MARKETING_DIST, "for", `${tradePage[1]}.html`)');
    expect(SERVER).not.toMatch(/\(roofing\|[^)]*office/);
    expect(SERVER).not.toMatch(/\/for\/\(office\)/);
    // The phase-1 alternation stays exactly as the other suites pin it.
    expect(SERVER).toMatch(/\(pricing\|invoicing\|estimates\|contracts\|jobs\|clients\|marketplace\)/);
  });

  for (const slug of TRADE_SLUGS) {
    test(`/for/${slug}: title, single H1, meta, canonical, OG`, () => {
      const page = tradeHtml(slug);
      expect(page).toContain(`<title>${TRADES[slug].title}</title>`);
      expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(page).toContain(`<h1>${TRADES[slug].h1}</h1>`);
      const desc = /<meta name="description" content="([^"]+)"/.exec(page)?.[1] ?? "";
      expect(desc.length).toBeGreaterThanOrEqual(80);
      expect(desc.length).toBeLessThanOrEqual(170);
      expect(page).toContain(`<link rel="canonical" href="https://www.crewkat.com/for/${slug}">`);
      expect(page).toContain('property="og:title"');
      expect(page).toContain('property="og:image" content="https://www.crewkat.com/marketing/og-image.jpg"');
      expect(page).toContain('href="/marketing/styles.css"');
    });

    test(`/for/${slug}: substantial copy, shared chrome, and trade interlinks`, () => {
      const page = tradeHtml(slug);
      expect(wordCount(page)).toBeGreaterThanOrEqual(520);
      for (const other of SLUGS) expect(page).toContain(`href="/${other}"`);
      for (const trade of TRADE_SLUGS) expect(page).toContain(`href="/for/${trade}"`);
      expect(page).toContain("For your trade");
      expect(page).toContain('href="/office-tour"');
      expect(page).toContain('href="/privacy"');
      expect(page).toContain('href="/tools"');
      expect(page).toContain('href="/app"');
      expect(page).toContain("Start free");
      expect(page).not.toContain("mascot");
    });

    test(`/for/${slug}: sells Pay Now + the Item 6 pricing strip, guarantee on Office only`, () => {
      const page = tradeHtml(slug);
      expect(page).toContain("Pay Now");
      expect(page).toContain("(Premium feature, connects through Stripe.)");
      expect(page).toContain("<strong>$19</strong>");
      expect(page).toContain("Crewkat Office");
      expect(page).toContain("<strong>$49</strong>");
      expect(page).toContain("Office founding rate: the first 100 companies lock $39/month for life");
      expect(page).toContain("$490/year");
      expect(page).toContain("Free while the founding period lasts — no card to start.");
      expect(page).toContain("Everything in Premium");
      expect(page).toContain("Unlimited team logins included");
      expect(page).toContain("Promotions, review tools, and QuickBooks sync (coming soon)");
      expect(page.match(/100-day money-back guarantee/g)?.length).toBe(1);
    });

    test(`/for/${slug}: CSS sample board with generic labels only, no fabricated claims`, () => {
      const page = tradeHtml(slug);
      expect(page).toContain('class="board"');
      expect(page).toContain("generic labels only");
      expect(page).toContain("Sample");
      expect(page).not.toContain("AI receptionist");
      expect(page).not.toContain("Google Play");
      expect(page).not.toContain("App Store");
      expect(page).not.toContain("accept card payments");
      expect(page).not.toContain("Pay now");
      expect(page).not.toMatch(/testimonial/i);
      expect(page).not.toMatch(/★|\bstars?\b[^<]{0,20}\brating/i);
      expect(page).not.toMatch(/loved by|customers say|join \d+|thousands of (contractors|customers)/i);
    });

    test(`/for/${slug}: FAQPage JSON-LD matches the visible FAQ exactly`, () => {
      const page = tradeHtml(slug);
      const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
      const faq = blocks.find((b) => b["@type"] === "FAQPage");
      expect(faq).toBeTruthy();
      const lite = page.slice(page.indexOf('class="faq-lite"'));
      const visible = [...lite.matchAll(/<h3>([^<]+)<\/h3>\s*<p>([^<]+)<\/p>/g)].map((m) => [m[1].trim(), m[2].trim()]);
      expect(visible.length).toBeGreaterThanOrEqual(3);
      expect(faq.mainEntity.map((q: any) => q.name)).toEqual(visible.map((v) => v[0]));
      expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(visible.map((v) => v[1]));
    });
  }

  test("all 11 trade titles and H1s are distinct, and distinct from the feature pages", () => {
    const titles = TRADE_SLUGS.map((s) => TRADES[s].title);
    const h1s = TRADE_SLUGS.map((s) => TRADES[s].h1);
    expect(new Set(titles).size).toBe(11);
    expect(new Set(h1s).size).toBe(11);
    for (const slug of SLUGS) {
      expect(titles).not.toContain(PAGES[slug].title);
      expect(h1s).not.toContain(PAGES[slug].h1);
    }
  });

  test("sitemap lists all 8 trade pages", () => {
    for (const slug of TRADE_SLUGS) expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/for/${slug}</loc>`);
  });

  test("homepage carries the For your trade link set to all 8 pages", () => {
    expect(HOME).toContain("For your trade");
    for (const slug of TRADE_SLUGS) expect(HOME).toContain(`href="/for/${slug}"`);
  });
});

describe("Batch 4 — public-site truth (2026-11-06)", () => {
  test("pricing counts the app's real tools: 15 doors / 3 groups, and the compare table has an Office column", () => {
    const page = html("pricing");
    expect(page).not.toContain("52 tools");
    expect(page).not.toContain("52 built-in tools");
    expect(page).not.toContain("10 groups");
    expect(page).toContain("Built-in tools (15 total)");
    expect(page).toContain("2 of 3 groups free");
    expect(page).toContain('Office <span>$49/mo</span>');
    expect(page).toContain("Desktop Office (pipeline, production board, money dashboard)");
    expect(page).toContain("Monthly or $490/year, cancel anytime");
    // The two "first 100" offers are labelled distinctly.
    expect(page).toContain("App founding — first 100 members");
    expect(page).toContain("Office founding — first 100 companies");
  });

  test("no public page sells QuickBooks as live", () => {
    const files = [...SLUGS, "index", "office", "paperwork", "privacy"];
    for (const slug of files) {
      const page = slug === "index" ? HOME : html(slug);
      expect(page).not.toContain("Promotions, QuickBooks sync, and review tools");
      if (page.includes("QuickBooks")) expect(page).toContain("QuickBooks sync (coming soon)");
    }
    for (const trade of ["roofing", "plumbing", "electrical", "hvac", "painting", "concrete", "handyman", "remodeling"]) {
      const page = readFileSync(join(MKT, "for", `${trade}.html`), "utf8");
      expect(page).toContain("QuickBooks sync (coming soon)");
    }
  });

  test("sitemap /tools entries match the public calculator set (no materials/punchlist index-dupes)", () => {
    expect(SITEMAP).not.toContain("https://www.crewkat.com/tools/materials");
    expect(SITEMAP).not.toContain("https://www.crewkat.com/tools/punchlist");
    for (const slug of ["loan", "angle", "convert", "area", "yards", "board", "drywall", "roofing", "tile", "margin", "paint", "flooring", "fence", "block", "gravel", "stairs", "insulation", "gutter", "rate"]) {
      expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/tools/${slug}</loc>`);
    }
  });

  test("unknown marketing paths get a real 404 page, not the homepage", () => {
    expect(SERVER).toContain('join(MARKETING_DIST, "404.html"), undefined, 404');
    const notFound = readFileSync(join(MKT, "404.html"), "utf8");
    expect(notFound).toContain("<title>Page Not Found | Crewkat</title>");
    expect(notFound).toContain('src="/marketing/script.js"');
    expect(notFound).toContain('href="/paperwork"');
  });

  test("privacy page carries the standard header block + script.js", () => {
    const privacy = readFileSync(join(MKT, "privacy.html"), "utf8");
    expect(privacy).toContain('src="/marketing/script.js"');
    expect(privacy).toContain("data-nav-toggle");
    expect(privacy).toContain('class="button button-small"');
    expect(privacy).not.toContain("btn btn-primary");
    expect(privacy).toContain('href="/paperwork"');
  });

  test("paperwork eyebrow: the dot rule can no longer crush the i18n text span (live defect)", () => {
    expect(CSS).toContain('.eyebrow > span[aria-hidden="true"]');
    expect(CSS).not.toMatch(/\.eyebrow span \{/);
  });

  test("OG hygiene: one canonical image per surface, no backup/duplicate files served", () => {
    expect(existsSync(join(MKT, "og-image-cat-backup.jpg"))).toBe(false);
    expect(existsSync(join(MKT, "og-image-v2.jpg"))).toBe(false);
    expect(SERVER).toContain("/marketing/og-image.jpg");
    expect(SERVER).not.toContain("og-image-v2");
    expect(SERVER).toContain("/marketing/og-portal.jpg");
  });
});

describe("SEO Phase A — free tool pages (2026-12-20)", () => {
  const TOOLS: Record<string, { title: string; h1: string }> = {
    "hourly-rate-calculator": {
      title: "Contractor Hourly Rate Calculator — What to Charge per Hour | Crewkat",
      h1: "What should you actually charge per hour?",
    },
    "markup-vs-margin-calculator": {
      title: "Markup vs Margin Calculator for Contractors | Crewkat",
      h1: "Markup is not margin. Run the real numbers.",
    },
    "invoice-generator": {
      title: "Free Invoice Generator for Contractors — No Sign-Up | Crewkat",
      h1: "A clean invoice, built right in your browser.",
    },
  };
  const TOOL_SLUGS = Object.keys(TOOLS);
  const toolHtml = (slug: string) => readFileSync(join(MKT, `${slug}.html`), "utf8");
  const TOOLS_JS = readFileSync(join(MKT, "tools.js"), "utf8");

  test("server.mjs routes the tool pages on their own pattern", () => {
    expect(SERVER).toContain("(hourly-rate-calculator|markup-vs-margin-calculator|invoice-generator|concrete-calculator|paint-calculator|flooring-calculator|job-pricing-calculator|labor-burden-calculator|estimate-generator|roofing-calculator|mulch-calculator|paver-calculator|square-footage-calculator|florida-lien-deadline-calculator)");
    expect(SERVER).toContain("`${toolPage[1]}.html`");
    // The phase-1 alternation stays exactly as pinned.
    expect(SERVER).toMatch(/\(pricing\|invoicing\|estimates\|contracts\|jobs\|clients\|marketplace\)/);
  });

  for (const slug of TOOL_SLUGS) {
    test(`/${slug}: title, single H1, meta, canonical, OG, tools.js`, () => {
      const page = toolHtml(slug);
      expect(page).toContain(`<title>${TOOLS[slug].title}</title>`);
      expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(page).toContain(`<h1>${TOOLS[slug].h1}</h1>`);
      const desc = /<meta name="description" content="([^"]+)"/.exec(page)?.[1] ?? "";
      expect(desc.length).toBeGreaterThanOrEqual(80);
      expect(desc.length).toBeLessThanOrEqual(170);
      expect(page).toContain(`<link rel="canonical" href="https://www.crewkat.com/${slug}">`);
      expect(page).toContain('property="og:title"');
      expect(page).toContain('property="og:image" content="https://www.crewkat.com/marketing/og-image.jpg"');
      expect(page).toContain('href="/marketing/styles.css"');
      expect(page).toContain('src="/marketing/tools.js"');
    });

    test(`/${slug}: substantial copy, shared chrome, sitemap`, () => {
      const page = toolHtml(slug);
      expect(wordCount(page)).toBeGreaterThanOrEqual(520);
      for (const other of SLUGS) expect(page).toContain(`href="/${other}"`);
      expect(page).toContain('href="/office-tour"');
      expect(page).toContain('href="/privacy"');
      expect(page).toContain('href="/tools"');
      expect(page).toContain('href="/app"');
      expect(page).toContain("Start free");
      expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/${slug}</loc>`);
      expect(page).not.toContain("mascot");
    });

    test(`/${slug}: FAQPage JSON-LD matches the visible FAQ exactly`, () => {
      const page = toolHtml(slug);
      const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
      const faq = blocks.find((b) => b["@type"] === "FAQPage");
      expect(faq).toBeTruthy();
      const lite = page.slice(page.indexOf('class="faq-lite"'));
      const visible = [...lite.matchAll(/<h3>([^<]+)<\/h3>\s*<p>([^<]+)<\/p>/g)].map((m) => [m[1].trim(), m[2].trim()]);
      expect(visible.length).toBeGreaterThanOrEqual(3);
      expect(faq.mainEntity.map((q: any) => q.name)).toEqual(visible.map((v) => v[0]));
      expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(visible.map((v) => v[1]));
    });
  }

  test("tool component styles exist", () => {
    for (const cls of [".tool-panel", ".tool-grid", ".tool-field", ".tool-results", ".result-row", ".doc-sheet", ".doc-table", ".doc-totals"]) {
      expect(CSS).toContain(cls);
    }
    expect(CSS).toContain("@media print");
  });

  test("invoice generator: in-browser doc tool, privacy promise, print path", () => {
    const page = toolHtml("invoice-generator");
    expect(page).toContain('data-doc-tool="invoice"');
    expect(page).toContain("data-items");
    expect(page).toContain("data-print");
    expect(page).toContain("Nothing you type here leaves your device");
    expect(TOOLS_JS).toContain("localStorage");
    expect(TOOLS_JS).toContain("window.print");
  });

  test("calculators carry their working inputs and outputs", () => {
    const rate = toolHtml("hourly-rate-calculator");
    for (const id of ["rate-pay", "rate-billable", "rate-crew", "rate-overhead", "rate-out-rate"]) expect(rate).toContain(`id="${id}"`);
    const mm = toolHtml("markup-vs-margin-calculator");
    for (const id of ["mm-cost", "mm-markup", "mm-margin", "mm-price", "mm-out-margin"]) expect(mm).toContain(`id="${id}"`);
    expect(mm).toContain("33.3%");
  });
});

describe("SEO Phase B — comparison pages (2026-12-20)", () => {
  const COMPARES: Record<string, { title: string; h1: string; anchors: string[] }> = {
    joist: {
      title: "Crewkat vs Joist — Pricing and Features Compared (Dec 2026) | Crewkat",
      h1: "Crewkat vs Joist, side by side.",
      anchors: ["$10", "$17", "$32", "$100", "3.49%"],
    },
    "housecall-pro": {
      title: "Crewkat vs Housecall Pro — Pricing Compared (Dec 2026) | Crewkat",
      h1: "Crewkat vs Housecall Pro, side by side.",
      anchors: ["$79", "$189", "$329", "2.59%"],
    },
    jobber: {
      title: "Crewkat vs Jobber — Pricing and Features Compared (Dec 2026) | Crewkat",
      h1: "Crewkat vs Jobber, side by side.",
      anchors: ["$29", "$99", "$149", "$399"],
    },
  };
  const cmpHtml = (slug: string) => readFileSync(join(MKT, "compare", `${slug}.html`), "utf8");

  test("server.mjs routes the comparison pages", () => {
    expect(SERVER).toContain("(joist|housecall-pro|jobber)");
    expect(SERVER).toContain('"compare", `${comparePage[1]}.html`');
  });

  for (const slug of Object.keys(COMPARES)) {
    test(`/compare/${slug}: title, H1, date stamp, facts, FAQ match`, () => {
      const page = cmpHtml(slug);
      expect(page).toContain(`<title>${COMPARES[slug].title}</title>`);
      expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(page).toContain(`<h1>${COMPARES[slug].h1}</h1>`);
      expect(page).toContain(`<link rel="canonical" href="https://www.crewkat.com/compare/${slug}">`);
      expect(page).toContain("Prices checked December 2026");
      expect(wordCount(page)).toBeGreaterThanOrEqual(520);
      for (const a of COMPARES[slug].anchors) expect(page).toContain(a);
      for (const other of SLUGS) expect(page).toContain(`href="/${other}"`);
      expect(page).toContain('href="/pricing"');
      expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/compare/${slug}</loc>`);
      expect(page).not.toContain("mascot");
      const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
      const faq = blocks.find((b) => b["@type"] === "FAQPage");
      expect(faq).toBeTruthy();
      const lite = page.slice(page.indexOf('class="faq-lite"'));
      const visible = [...lite.matchAll(/<h3>([^<]+)<\/h3>\s*<p>([^<]+)<\/p>/g)].map((m) => [m[1].trim(), m[2].trim()]);
      expect(visible.length).toBeGreaterThanOrEqual(4);
      expect(faq.mainEntity.map((q: any) => q.name)).toEqual(visible.map((v) => v[0]));
      expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(visible.map((v) => v[1]));
    });
  }
});

describe("SEO Phase D1 — material calculators (2026-12-20)", () => {
  const CALCS: Record<string, { title: string; h1: string; ids: string[] }> = {
    "concrete-calculator": {
      title: "Concrete Calculator — Cubic Yards for Slabs, Patios & Footings | Crewkat",
      h1: "How much concrete do you actually need?",
      ids: ["cc-length", "cc-width", "cc-thick", "cc-out-yards", "cc-out-80"],
    },
    "paint-calculator": {
      title: "Paint Calculator — How Many Gallons by Room Size & Coats | Crewkat",
      h1: "How many gallons does the room really take?",
      ids: ["pc-length", "pc-width", "pc-coats", "pc-out-buy", "pc-out-area"],
    },
    "flooring-calculator": {
      title: "Tile & Flooring Calculator — Square Footage, Waste, Tiles & Boxes | Crewkat",
      h1: "Measure once. Order once.",
      ids: ["fc-length", "fc-width", "fc-waste", "fc-out-needed", "fc-out-boxes"],
    },
  };
  for (const slug of Object.keys(CALCS)) {
    test(`/${slug}: title, H1, working inputs, FAQ match, sitemap`, () => {
      const page = readFileSync(join(MKT, `${slug}.html`), "utf8");
      expect(page).toContain(`<title>${CALCS[slug].title}</title>`);
      expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(page).toContain(`<h1>${CALCS[slug].h1}</h1>`);
      expect(page).toContain(`<link rel="canonical" href="https://www.crewkat.com/${slug}">`);
      expect(page).toContain('src="/marketing/tools.js"');
      expect(wordCount(page)).toBeGreaterThanOrEqual(520);
      for (const id of CALCS[slug].ids) expect(page).toContain(`id="${id}"`);
      expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/${slug}</loc>`);
      const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
      const faq = blocks.find((b) => b["@type"] === "FAQPage");
      expect(faq).toBeTruthy();
      const lite = page.slice(page.indexOf('class="faq-lite"'));
      const visible = [...lite.matchAll(/<h3>([^<]+)<\/h3>\s*<p>([^<]+)<\/p>/g)].map((m) => [m[1].trim(), m[2].trim()]);
      expect(faq.mainEntity.map((q: any) => q.name)).toEqual(visible.map((v) => v[0]));
      expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(visible.map((v) => v[1]));
    });
  }
});

describe("SEO Phase D2 — template library (2026-12-20)", () => {
  const TEMPLATES: Record<string, { title: string; h1: string; doc: string }> = {
    "invoice-template": {
      title: "Free Invoice Template for Contractors — Fill In & Print | Crewkat",
      h1: "The contractor invoice template, ready to fill in.",
      doc: "invoice-template",
    },
    "estimate-template": {
      title: "Free Estimate Template for Contractors — Fill In & Print | Crewkat",
      h1: "An estimate template that reads like a pro wrote it.",
      doc: "estimate-template",
    },
    "change-order-template": {
      title: "Free Change Order Template for Contractors — Fill In & Print | Crewkat",
      h1: "Change orders in writing, every time.",
      doc: "change-order-template",
    },
    "work-order-template": {
      title: "Free Work Order Template for Contractors — Fill In & Print | Crewkat",
      h1: "A work order the crew can actually run from.",
      doc: "work-order-template",
    },
  };
  test("server.mjs routes the template pages", () => {
    expect(SERVER).toContain("(invoice-template|estimate-template|change-order-template|work-order-template)");
    expect(SERVER).toContain('"templates", `${templatePage[1]}.html`');
  });
  for (const slug of Object.keys(TEMPLATES)) {
    test(`/templates/${slug}: title, H1, doc tool, FAQ match, sitemap`, () => {
      const page = readFileSync(join(MKT, "templates", `${slug}.html`), "utf8");
      expect(page).toContain(`<title>${TEMPLATES[slug].title}</title>`);
      expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(page).toContain(`<h1>${TEMPLATES[slug].h1}</h1>`);
      expect(page).toContain(`<link rel="canonical" href="https://www.crewkat.com/templates/${slug}">`);
      expect(page).toContain(`data-doc-tool="${TEMPLATES[slug].doc}"`);
      expect(page).toContain("data-items");
      expect(page).toContain("Nothing you type here leaves your device");
      expect(page).toContain('src="/marketing/tools.js"');
      expect(wordCount(page)).toBeGreaterThanOrEqual(520);
      expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/templates/${slug}</loc>`);
      const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
      const faq = blocks.find((b) => b["@type"] === "FAQPage");
      expect(faq).toBeTruthy();
      const lite = page.slice(page.indexOf('class="faq-lite"'));
      const visible = [...lite.matchAll(/<h3>([^<]+)<\/h3>\s*<p>([^<]+)<\/p>/g)].map((m) => [m[1].trim(), m[2].trim()]);
      expect(faq.mainEntity.map((q: any) => q.name)).toEqual(visible.map((v) => v[0]));
      expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(visible.map((v) => v[1]));
    });
  }
  test("change order carries the original-amount and new-total machinery", () => {
    const page = readFileSync(join(MKT, "templates", "change-order-template.html"), "utf8");
    expect(page).toContain('data-input="original"');
    expect(page).toContain('data-total="changeTotal"');
    expect(page).toContain('data-total="grand"');
  });
  test("work order runs price-free", () => {
    const page = readFileSync(join(MKT, "templates", "work-order-template.html"), "utf8");
    expect(page).toContain('data-prices="off"');
  });
});

describe("SEO Phase D4 — alternative pages (2026-12-20)", () => {
  const ALTS: Record<string, { title: string; h1: string }> = {
    "joist-alternative": {
      title: "The Joist Alternative for Small Contractors | Crewkat",
      h1: "Looking for a Joist alternative?",
    },
    "housecall-pro-alternative": {
      title: "The Housecall Pro Alternative for Small Crews | Crewkat",
      h1: "Looking for a Housecall Pro alternative?",
    },
  };
  test("server.mjs routes the alternative pages", () => {
    expect(SERVER).toContain("(joist-alternative|housecall-pro-alternative)");
    expect(SERVER).toContain("`${altPage[1]}.html`");
  });
  for (const slug of Object.keys(ALTS)) {
    test(`/${slug}: title, H1, date stamp, FAQ match, sitemap`, () => {
      const page = readFileSync(join(MKT, `${slug}.html`), "utf8");
      expect(page).toContain(`<title>${ALTS[slug].title}</title>`);
      expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(page).toContain(`<h1>${ALTS[slug].h1}</h1>`);
      expect(page).toContain(`<link rel="canonical" href="https://www.crewkat.com/${slug}">`);
      expect(page).toContain("December 2026");
      expect(wordCount(page)).toBeGreaterThanOrEqual(520);
      expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/${slug}</loc>`);
      const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
      const faq = blocks.find((b) => b["@type"] === "FAQPage");
      expect(faq).toBeTruthy();
      const lite = page.slice(page.indexOf('class="faq-lite"'));
      const visible = [...lite.matchAll(/<h3>([^<]+)<\/h3>\s*<p>([^<]+)<\/p>/g)].map((m) => [m[1].trim(), m[2].trim()]);
      expect(visible.length).toBeGreaterThanOrEqual(4);
      expect(faq.mainEntity.map((q: any) => q.name)).toEqual(visible.map((v) => v[0]));
      expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(visible.map((v) => v[1]));
    });
  }
});

describe("SEO Phase E — structured data, hub, internal linking (2026-12-20)", () => {
  const jsonBlocks = (page: string) =>
    [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const stripTags = (t: string) => t.replace(/<[^>]+>/g, "").trim();

  test("homepage SoftwareApplication: 3 offers + Play downloadUrl, no ratings", () => {
    const blocks = jsonBlocks(HOME);
    const app = blocks.find((b) => b["@type"] === "SoftwareApplication");
    expect(app).toBeTruthy();
    expect(app.operatingSystem).toContain("Android");
    expect(app.downloadUrl).toBe("https://play.google.com/store/apps/details?id=com.crewkat.app");
    expect(app.offers.map((o: any) => `${o.name}:${o.price}`)).toEqual(["Free:0", "Premium:19", "Founding Member:149"]);
    expect(JSON.stringify(app)).not.toContain("aggregateRating");
    expect(JSON.stringify(app)).not.toContain("review");
  });

  test("homepage FAQPage matches the visible accordion exactly", () => {
    const faq = jsonBlocks(HOME).find((b) => b["@type"] === "FAQPage");
    expect(faq).toBeTruthy();
    const qs = [...HOME.matchAll(/data-faq-button>([^<]+)<span/g)].map((m) => m[1].trim());
    const ans = [...HOME.matchAll(/<div class="faq-answer"[^>]*><p>([\s\S]*?)<\/p>/g)].map((m) => stripTags(m[1]));
    expect(qs.length).toBeGreaterThanOrEqual(4);
    expect(faq.mainEntity.map((q: any) => q.name)).toEqual(qs);
    expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(ans);
  });

  for (const slug of SLUGS.filter((s) => s !== "pricing")) {
    test(`/${slug}: FAQPage JSON-LD matches its visible faq-lite`, () => {
      const page = html(slug);
      const faq = jsonBlocks(page).find((b) => b["@type"] === "FAQPage");
      expect(faq).toBeTruthy();
      const lite = page.slice(page.indexOf('class="faq-lite"'));
      const visible = [...lite.matchAll(/<h3>([\s\S]*?)<\/h3>\s*<p>([\s\S]*?)<\/p>/g)].map((m) => [stripTags(m[1]), stripTags(m[2])]);
      expect(visible.length).toBeGreaterThanOrEqual(3);
      expect(faq.mainEntity.map((q: any) => q.name)).toEqual(visible.map((v) => v[0]));
      expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(visible.map((v) => v[1]));
    });
  }

  test("breadcrumbs ride the new page families", () => {
    const samples: Array<[string, string]> = [
      [readFileSync(join(MKT, "for", "landscaping.html"), "utf8"), "https://www.crewkat.com/for/landscaping"],
      [readFileSync(join(MKT, "compare", "joist.html"), "utf8"), "https://www.crewkat.com/compare/joist"],
      [readFileSync(join(MKT, "hourly-rate-calculator.html"), "utf8"), "https://www.crewkat.com/hourly-rate-calculator"],
      [readFileSync(join(MKT, "templates", "invoice-template.html"), "utf8"), "https://www.crewkat.com/templates/invoice-template"],
      [readFileSync(join(MKT, "free-tools.html"), "utf8"), "https://www.crewkat.com/free-tools"],
    ];
    for (const [page, url] of samples) {
      const crumbs = jsonBlocks(page).find((b) => b["@type"] === "BreadcrumbList");
      expect(crumbs).toBeTruthy();
      const items = crumbs.itemListElement;
      expect(items[0].item).toBe("https://www.crewkat.com/");
      expect(items[items.length - 1].item).toBe(url);
      expect(items.map((i: any) => i.position)).toEqual(items.map((_: any, i: number) => i + 1));
    }
  });

  test("/free-tools hub: route, page, links to every tool and template", () => {
    expect(SERVER).toContain('urlPath === "/free-tools"');
    const page = readFileSync(join(MKT, "free-tools.html"), "utf8");
    expect(page).toContain("<title>Free Contractor Tools — Calculators, Invoice Generator & Templates | Crewkat</title>");
    expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
    expect(page).toContain('<link rel="canonical" href="https://www.crewkat.com/free-tools">');
    expect(wordCount(page)).toBeGreaterThanOrEqual(520);
    for (const href of ["/hourly-rate-calculator", "/markup-vs-margin-calculator", "/concrete-calculator",
      "/paint-calculator", "/flooring-calculator", "/invoice-generator", "/templates/invoice-template",
      "/templates/estimate-template", "/templates/change-order-template", "/templates/work-order-template", "/tools"]) {
      expect(page).toContain(`href="${href}"`);
    }
    expect(SITEMAP).toContain("<loc>https://www.crewkat.com/free-tools</loc>");
  });

  test("every marketing footer links the free-tools hub", () => {
    for (const slug of SLUGS) expect(html(slug)).toContain('href="/free-tools"');
    expect(HOME).toContain('href="/free-tools"');
    expect(html("pricing")).toContain('href="/free-tools"');
  });
});

describe("SEO tools batch 2 — pricing, materials, estimate, lien (2026-12-20)", () => {
  const B2: Record<string, { title: string; h1: string; ids: string[]; anchors: string[] }> = {
    "job-pricing-calculator": {
      title: "Job Pricing Calculator — How Much Should I Charge for a Job? | Crewkat",
      h1: "How much should you charge for the job?",
      ids: ["jp-hours", "jp-rate", "jp-mode", "jp-pct", "jp-materials", "jp-out-price", "jp-out-profit", "jp-out-cost", "jp-out-margin"],
      anchors: ["$5,812.50", "$6,200"],
    },
    "labor-burden-calculator": {
      title: "Labor Burden Calculator — What an Employee Really Costs per Hour | Crewkat",
      h1: "What does an employee really cost you per hour?",
      ids: ["lb-wage", "lb-fica", "lb-comp", "lb-benefits", "lb-out-total", "lb-out-burden", "lb-out-pct", "lb-out-annual"],
      anchors: ["7.65%", "$32.36", "29.5%"],
    },
    "roofing-calculator": {
      title: "Roofing Calculator — Squares, Shingle Bundles & Underlayment | Crewkat",
      h1: "How many squares is that roof, really?",
      ids: ["rc-length", "rc-width", "rc-pitch", "rc-waste", "rc-out-order", "rc-out-area", "rc-out-squares", "rc-out-bundles", "rc-out-rolls"],
      anchors: ["45 bundles", "1,342 sq ft"],
    },
    "mulch-calculator": {
      title: "Mulch Calculator — Cubic Yards & Bag Counts by Bed Size and Depth | Crewkat",
      h1: "How much mulch does the bed actually take?",
      ids: ["mc-shape", "mc-length", "mc-width", "mc-depth", "mc-out-yards", "mc-out-cuft", "mc-out-bags2", "mc-out-bags3"],
      anchors: ["1.11 cubic yards", "27 cubic feet"],
    },
    "paver-calculator": {
      title: "Paver Calculator — Paver Count, Base Gravel & Bedding Sand | Crewkat",
      h1: "Pavers, base, and sand — the whole order.",
      ids: ["pv-length", "pv-width", "pv-size", "pv-base", "pv-out-count", "pv-out-area", "pv-out-gravel", "pv-out-tons", "pv-out-sand"],
      anchors: ["594 pavers", "1.48 cubic yards"],
    },
    "square-footage-calculator": {
      title: "Square Footage Calculator — Rooms, L-Shapes, Triangles & Circles | Crewkat",
      h1: "Every room. Every shape. One total.",
      ids: ["sf-rows", "sf-add", "sf-out-total", "sf-out-count"],
      anchors: ["533.1 square feet"],
    },
    "florida-lien-deadline-calculator": {
      title: "Florida Lien Deadline Calculator — NTO 45 Days, Claim of Lien 90 Days | Crewkat",
      h1: "Florida lien deadlines, counted for you.",
      ids: ["fl-first", "fl-final", "fl-recorded", "fl-out-nto", "fl-out-claim", "fl-out-serve", "fl-out-suit"],
      anchors: ["February 19, 2026", "June 18, 2026", "713.06", "713.08", "713.22"],
    },
  };
  const B2_SLUGS = [...Object.keys(B2), "estimate-generator"];
  const b2Html = (slug: string) => readFileSync(join(MKT, `${slug}.html`), "utf8");
  const TOOLS_JS2 = readFileSync(join(MKT, "tools.js"), "utf8");

  for (const slug of Object.keys(B2)) {
    test(`/${slug}: title, H1, meta, canonical, OG, tools.js, ids, worked example`, () => {
      const page = b2Html(slug);
      expect(page).toContain(`<title>${B2[slug].title}</title>`);
      expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(page).toContain(`<h1>${B2[slug].h1}</h1>`);
      const desc = /<meta name="description" content="([^"]+)"/.exec(page)?.[1] ?? "";
      expect(desc.length).toBeGreaterThanOrEqual(80);
      expect(desc.length).toBeLessThanOrEqual(170);
      expect(page).toContain(`<link rel="canonical" href="https://www.crewkat.com/${slug}">`);
      expect(page).toContain('property="og:title"');
      expect(page).toContain('property="og:image" content="https://www.crewkat.com/marketing/og-image.jpg"');
      expect(page).toContain('src="/marketing/tools.js"');
      for (const id of B2[slug].ids) expect(page).toContain(`id="${id}"`);
      for (const a of B2[slug].anchors) expect(page).toContain(a);
    });

    test(`/${slug}: copy depth, chrome links, sitemap, FAQ match`, () => {
      const page = b2Html(slug);
      expect(wordCount(page)).toBeGreaterThanOrEqual(520);
      for (const other of SLUGS) expect(page).toContain(`href="/${other}"`);
      expect(page).toContain('href="/office-tour"');
      expect(page).toContain('href="/privacy"');
      expect(page).toContain('href="/tools"');
      expect(page).toContain('href="/app"');
      expect(page).toContain("Start free");
      expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/${slug}</loc>`);
      expect(page).not.toContain("mascot");
      const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
      const faq = blocks.find((b) => b["@type"] === "FAQPage");
      expect(faq).toBeTruthy();
      const crumbs = blocks.find((b) => b["@type"] === "BreadcrumbList");
      expect(crumbs).toBeTruthy();
      expect(crumbs.itemListElement[crumbs.itemListElement.length - 1].item).toBe(`https://www.crewkat.com/${slug}`);
      const lite = page.slice(page.indexOf('class="faq-lite"'));
      const visible = [...lite.matchAll(/<h3>([^<]+)<\/h3>\s*<p>([^<]+)<\/p>/g)].map((m) => [m[1].trim(), m[2].trim()]);
      expect(visible.length).toBeGreaterThanOrEqual(3);
      expect(faq.mainEntity.map((q: any) => q.name)).toEqual(visible.map((v) => v[0]));
      expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(visible.map((v) => v[1]));
    });
  }

  test("estimate generator: doc tool with options, validity, approval line", () => {
    const page = b2Html("estimate-generator");
    expect(page).toContain("<title>Free Estimate Generator for Contractors — No Sign-Up | Crewkat</title>");
    expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
    expect(page).toContain("<h1>A professional estimate, built right in your browser.</h1>");
    expect(page).toContain('<link rel="canonical" href="https://www.crewkat.com/estimate-generator">');
    expect(page).toContain('data-doc-tool="estimate"');
    expect(page).toContain("data-items");
    expect(page).toContain("data-options");
    expect(page).toContain("data-add-option");
    expect(page).toContain('data-total="options"');
    expect(page).toContain('data-total="balance"');
    expect(page).toContain("Valid until");
    expect(page).toContain("Deposit to start");
    expect(page).toContain("Client approval");
    expect(page).toContain("data-print");
    expect(page).toContain("Nothing you type here leaves your device");
    expect(wordCount(page)).toBeGreaterThanOrEqual(520);
    expect(SITEMAP).toContain("<loc>https://www.crewkat.com/estimate-generator</loc>");
    expect(page).not.toContain("mascot");
    const blocks = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
    const faq = blocks.find((b) => b["@type"] === "FAQPage");
    expect(faq).toBeTruthy();
    const lite = page.slice(page.indexOf('class="faq-lite"'));
    const visible = [...lite.matchAll(/<h3>([^<]+)<\/h3>\s*<p>([^<]+)<\/p>/g)].map((m) => [m[1].trim(), m[2].trim()]);
    expect(faq.mainEntity.map((q: any) => q.name)).toEqual(visible.map((v) => v[0]));
    expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(visible.map((v) => v[1]));
  });

  test("tools.js carries the batch-2 engines and the doc options feature", () => {
    for (const marker of ["jp-tool", "lb-tool", "rc-tool", "mc-tool", "pv-tool", "sf-tool", "fl-tool", "data-add-option", "data-options"]) {
      expect(TOOLS_JS2).toContain(marker);
    }
    for (const cls of [".result-note", ".sf-row"]) expect(CSS).toContain(cls);
  });

  test("lien calculator: statute cites and the not-legal-advice disclaimer", () => {
    const page = b2Html("florida-lien-deadline-calculator");
    expect(page).toContain("General information, not legal advice");
    expect(page).toContain("Florida construction attorney");
    expect(page).toContain("§713.06(2)(a)");
    expect(page).toContain("§713.08(5)");
    expect(page).toContain("§713.08(4)(c)");
    expect(page).toContain("§713.22(1)");
    expect(page).toContain("Notice of Contest");
  });

  test("hub and siblings link the batch-2 tools both ways", () => {
    const hub = b2Html("free-tools");
    for (const slug of B2_SLUGS) expect(hub).toContain(`href="/${slug}"`);
    const rate = b2Html("hourly-rate-calculator");
    expect(rate).toContain('href="/job-pricing-calculator"');
    expect(rate).toContain('href="/labor-burden-calculator"');
    const inv = b2Html("invoice-generator");
    expect(inv).toContain('href="/estimate-generator"');
    for (const slug of B2_SLUGS) {
      const page = b2Html(slug);
      expect(page).toContain('href="/free-tools"');
    }
  });
});

describe("SEO batch 3 — calculators, templates, trades, FieldPulse (2026-12-22)", () => {
  // The 11 batch-1/2 trade slugs, restated for the batch-3 interlink checks.
  const TRADE_SLUGS_ALL = ["roofing", "plumbing", "electrical", "hvac", "painting", "concrete", "handyman", "remodeling", "landscaping", "flooring", "general-contracting"];
  const jsonBlocks = (page: string) =>
    [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const faqMatch = (page: string, min: number) => {
    const faq = jsonBlocks(page).find((b) => b["@type"] === "FAQPage");
    expect(faq).toBeTruthy();
    const lite = page.slice(page.indexOf('class="faq-lite"'));
    const visible = [...lite.matchAll(/<h3>([^<]+)<\/h3>\s*<p>([^<]+)<\/p>/g)].map((m) => [m[1].trim(), m[2].trim()]);
    expect(visible.length).toBeGreaterThanOrEqual(min);
    expect(faq.mainEntity.map((q: any) => q.name)).toEqual(visible.map((v) => v[0]));
    expect(faq.mainEntity.map((q: any) => q.acceptedAnswer.text)).toEqual(visible.map((v) => v[1]));
  };
  const chrome = (page: string) => {
    for (const other of SLUGS) expect(page).toContain(`href="/${other}"`);
    expect(page).toContain('href="/office-tour"');
    expect(page).toContain('href="/privacy"');
    expect(page).toContain('href="/tools"');
    expect(page).toContain('href="/app"');
    expect(page).toContain("Start free");
    expect(page).not.toContain("mascot");
  };

  test("server.mjs routes batch 3 on its own patterns; the pinned alternations stay untouched", () => {
    expect(SERVER).toContain("(tile|drywall|excavation)");
    expect(SERVER).toContain("`${tradePage3[1]}.html`");
    expect(SERVER).toContain("(gravel-calculator|drywall-calculator)");
    expect(SERVER).toContain("`${toolPage3[1]}.html`");
    expect(SERVER).toContain("(punch-list-template|subcontractor-agreement-template)");
    expect(SERVER).toContain("`${templatePage3[1]}.html`");
    expect(SERVER).toContain("(fieldpulse)");
    expect(SERVER).toContain("`${comparePage3[1]}.html`");
    expect(SERVER).toContain("(roofing|plumbing|electrical|hvac|painting|concrete|handyman|remodeling|landscaping|flooring|general-contracting)");
    expect(SERVER).toContain("(joist|housecall-pro|jobber)");
    expect(SERVER).toContain("(invoice-template|estimate-template|change-order-template|work-order-template)");
  });

  const B3_TOOLS: Record<string, { title: string; h1: string; ids: string[]; anchors: string[] }> = {
    "gravel-calculator": {
      title: "Gravel Calculator — Cubic Yards &amp; Tons for Driveways &amp; Bases | Crewkat",
      h1: "How much gravel does the job actually take?",
      ids: ["gv-length", "gv-width", "gv-depth", "gv-waste", "gv-density", "gv-out-tons", "gv-out-yards", "gv-out-cuft", "gv-out-bags"],
      anchors: ["2.72 cubic yards", "3.8 tons", "147 of the half-cubic-foot bags"],
    },
    "drywall-calculator": {
      title: "Drywall Calculator — Sheets, Compound &amp; Screws by Room Size | Crewkat",
      h1: "How many sheets does the room really take?",
      ids: ["dw-length", "dw-width", "dw-height", "dw-doors", "dw-windows", "dw-sheet", "dw-ceiling", "dw-out-area", "dw-out-sheets", "dw-out-waste", "dw-out-compound", "dw-out-screws"],
      anchors: ["512 square feet", "16 sheets of 4×8", "5.1 gallons"],
    },
  };
  for (const slug of Object.keys(B3_TOOLS)) {
    test(`/${slug}: title, H1, meta, canonical, OG, tools.js, ids, worked example, FAQ match`, () => {
      const page = readFileSync(join(MKT, `${slug}.html`), "utf8");
      expect(page).toContain(`<title>${B3_TOOLS[slug].title}</title>`);
      expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(page).toContain(`<h1>${B3_TOOLS[slug].h1}</h1>`);
      const desc = /<meta name="description" content="([^"]+)"/.exec(page)?.[1] ?? "";
      expect(desc.length).toBeGreaterThanOrEqual(80);
      expect(desc.length).toBeLessThanOrEqual(170);
      expect(page).toContain(`<link rel="canonical" href="https://www.crewkat.com/${slug}">`);
      expect(page).toContain('property="og:image" content="https://www.crewkat.com/marketing/og-image.jpg"');
      expect(page).toContain('src="/marketing/tools.js"');
      for (const id of B3_TOOLS[slug].ids) expect(page).toContain(`id="${id}"`);
      for (const a of B3_TOOLS[slug].anchors) expect(page).toContain(a);
      expect(wordCount(page)).toBeGreaterThanOrEqual(520);
      chrome(page);
      expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/${slug}</loc>`);
      const crumbs = jsonBlocks(page).find((b) => b["@type"] === "BreadcrumbList");
      expect(crumbs.itemListElement[crumbs.itemListElement.length - 1].item).toBe(`https://www.crewkat.com/${slug}`);
      faqMatch(page, 3);
    });
  }

  test("tools.js carries the batch-3 engines", () => {
    const js = readFileSync(join(MKT, "tools.js"), "utf8");
    for (const marker of ["gv-tool", "dw-tool", "gv-out-tons", "dw-out-waste"]) expect(js).toContain(marker);
  });

  const B3_TEMPLATES: Record<string, { title: string; h1: string; doc: string }> = {
    "punch-list-template": {
      title: "Free Punch List Template for Contractors — Fill In &amp; Print | Crewkat",
      h1: "The punch list, closed out in writing.",
      doc: "punch-list-template",
    },
    "subcontractor-agreement-template": {
      title: "Free Subcontractor Agreement Template — Fill In &amp; Print | Crewkat",
      h1: "The subcontract, written down before the work starts.",
      doc: "subcontractor-agreement-template",
    },
  };
  for (const slug of Object.keys(B3_TEMPLATES)) {
    test(`/templates/${slug}: title, H1, doc tool, FAQ match, sitemap`, () => {
      const page = readFileSync(join(MKT, "templates", `${slug}.html`), "utf8");
      expect(page).toContain(`<title>${B3_TEMPLATES[slug].title}</title>`);
      expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(page).toContain(`<h1>${B3_TEMPLATES[slug].h1}</h1>`);
      expect(page).toContain(`<link rel="canonical" href="https://www.crewkat.com/templates/${slug}">`);
      expect(page).toContain(`data-doc-tool="${B3_TEMPLATES[slug].doc}"`);
      expect(page).toContain("data-items");
      expect(page).toContain("Nothing you type here leaves your device");
      expect(page).toContain('src="/marketing/tools.js"');
      expect(wordCount(page)).toBeGreaterThanOrEqual(520);
      chrome(page);
      expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/templates/${slug}</loc>`);
      faqMatch(page, 4);
    });
  }

  test("punch list runs price-free; the subcontract carries its total and the not-legal-advice line", () => {
    const punch = readFileSync(join(MKT, "templates", "punch-list-template.html"), "utf8");
    expect(punch).toContain('data-prices="off"');
    const sub = readFileSync(join(MKT, "templates", "subcontractor-agreement-template.html"), "utf8");
    expect(sub).toContain('data-total="grand"');
    expect(sub).toContain("not legal advice");
    expect(sub).toContain("attorney in your state");
  });

  const B3_TRADES: Record<string, { title: string; h1: string }> = {
    tile: {
      title: "Tile Contractor Software — Layouts, Materials &amp; Invoicing | Crewkat",
      h1: "Every layout, every cut, on one job record.",
    },
    drywall: {
      title: "Drywall Contractor Software — Sheets, Stages &amp; Invoicing | Crewkat",
      h1: "Hung, taped, finished — and invoiced.",
    },
    excavation: {
      title: "Excavation Contractor Software — Bids, Loads &amp; Invoicing | Crewkat",
      h1: "Dirt moved, loads counted, invoices sent.",
    },
  };
  const ALL_TRADES = [...TRADE_SLUGS_ALL, ...Object.keys(B3_TRADES)];
  for (const slug of Object.keys(B3_TRADES)) {
    test(`/for/${slug}: title, H1, meta, canonical, chrome, all-trade interlinks, pricing strip, FAQ match`, () => {
      const page = readFileSync(join(MKT, "for", `${slug}.html`), "utf8");
      expect(page).toContain(`<title>${B3_TRADES[slug].title}</title>`);
      expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(page).toContain(`<h1>${B3_TRADES[slug].h1}</h1>`);
      const desc = /<meta name="description" content="([^"]+)"/.exec(page)?.[1] ?? "";
      expect(desc.length).toBeGreaterThanOrEqual(80);
      expect(desc.length).toBeLessThanOrEqual(170);
      expect(page).toContain(`<link rel="canonical" href="https://www.crewkat.com/for/${slug}">`);
      expect(page).toContain('href="/marketing/styles.css"');
      expect(wordCount(page)).toBeGreaterThanOrEqual(520);
      chrome(page);
      for (const trade of ALL_TRADES) expect(page).toContain(`href="/for/${trade}"`);
      expect(page).toContain("For your trade");
      expect(page).toContain("Pay Now");
      expect(page).toContain("(Premium feature, connects through Stripe.)");
      expect(page).toContain("<strong>$19</strong>");
      expect(page).toContain("Crewkat Office");
      expect(page).toContain("<strong>$49</strong>");
      expect(page).toContain("Office founding rate: the first 100 companies lock $39/month for life");
      expect(page).toContain("$490/year");
      expect(page.match(/100-day money-back guarantee/g)?.length).toBe(1);
      expect(page).toContain('class="board"');
      expect(page).toContain("generic labels only");
      expect(page).toContain("Sample");
      expect(page).not.toContain("AI receptionist");
      expect(page).not.toContain("Google Play");
      expect(page).not.toContain("App Store");
      expect(page).not.toMatch(/testimonial/i);
      expect(SITEMAP).toContain(`<loc>https://www.crewkat.com/for/${slug}</loc>`);
      faqMatch(page, 3);
    });
  }

  test("existing trade pages and the homepage link the three new trades", () => {
    for (const slug of Object.keys(B3_TRADES)) {
      expect(HOME).toContain(`href="/for/${slug}"`);
      for (const old of TRADE_SLUGS_ALL) {
        expect(readFileSync(join(MKT, "for", `${old}.html`), "utf8")).toContain(`href="/for/${slug}"`);
      }
    }
  });

  test("/compare/fieldpulse: title, H1, date stamp, quote-only facts, FAQ match, sitemap", () => {
    const page = readFileSync(join(MKT, "compare", "fieldpulse.html"), "utf8");
    expect(page).toContain("<title>Crewkat vs FieldPulse — Pricing and Features Compared (Dec 2026) | Crewkat</title>");
    expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
    expect(page).toContain("<h1>Crewkat vs FieldPulse, side by side.</h1>");
    expect(page).toContain('<link rel="canonical" href="https://www.crewkat.com/compare/fieldpulse">');
    expect(page).toContain("Prices checked December 2026");
    expect(wordCount(page)).toBeGreaterThanOrEqual(520);
    // FieldPulse publishes no prices (its own pricing page + FAQ, checked
    // Dec 2026): the page must state the quote model, never a figure.
    expect(page).toContain("custom quote");
    expect(page).toContain("seat-based");
    expect(page).toContain("No free trial, by its own FAQ");
    expect(page).toContain("Engage");
    expect(page).toContain("Operator AI");
    // The figures third-party sites attach to FieldPulse ($65/$90/$115 per
    // user) must never appear — FieldPulse itself calls them unverified.
    for (const fig of ["$65", "$90", "$115"]) expect(page).not.toContain(fig);
    expect(page).toContain("FieldPulse does not publish a price");
    chrome(page);
    expect(SITEMAP).toContain("<loc>https://www.crewkat.com/compare/fieldpulse</loc>");
    faqMatch(page, 4);
  });

  test("free-tools hub links every batch-3 tool and template", () => {
    const hub = readFileSync(join(MKT, "free-tools.html"), "utf8");
    for (const href of ["/gravel-calculator", "/drywall-calculator", "/templates/punch-list-template", "/templates/subcontractor-agreement-template"]) {
      expect(hub).toContain(`href="${href}"`);
    }
  });
});
