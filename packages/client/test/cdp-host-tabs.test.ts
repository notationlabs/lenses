import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/auth-banner.js", () => ({
  showAuthBanner: async () => ({ update: () => {}, dispose: () => {} }),
  clearAuthBanners: async () => {},
}));
const raised = vi.hoisted(() => ({ order: [] as string[] }));
vi.mock("../src/launch-browser.js", () => ({ raiseChrome: async () => { raised.order.push("chrome"); } }));

import { createCdpBackend, sameSite } from "../src/cdp-host.js";
import { SignInRequired, TabClosed, TabDisconnected } from "../src/browser-backend.js";
import { createAuthLeases, createBrokerAuthLeases } from "../src/auth-leases.js";
import { createBrokerOrchestrator } from "../src/broker-orchestrator.js";
import type { TabLink } from "../src/playwright-relay/browser-model.js";

const origin = "https://bank.example";

/**
 * A site that sends any page but its sign-in page to the sign-in page while
 * the profile is signed out. `served` lists every page the site was asked for.
 */
class BankSite {
  signedIn = false;
  served: string[] = [];
  /** The pages a load of `url` passes through: the site redirects before it renders. */
  hops(url: string): string[] {
    return this.signedIn || url.includes("/login") ? [url] : [url, `${origin}/login`];
  }
}

/** A tab whose session lives in the document: any load or reload signs it out. */
class SpaPage extends EventEmitter {
  currentUrl = "about:blank";
  closed = false;
  loads: string[] = [];
  reloads = 0;
  routes: string[] = [];
  foregrounded = 0;
  /** Where the app's boot-time session check sends a fresh document, if anywhere. */
  bootRedirect: string | undefined;
  private booting = false;
  constructor(private readonly owner: () => unknown) { super(); }
  url() { return this.currentUrl; }
  isClosed() { return this.closed; }
  browser() { return this.owner(); }
  mainFrame() { return this; }
  async title() { return "Bank"; }
  async bringToFront() { this.foregrounded += 1; raised.order.push("tab"); }
  /** With a site, each load asks it for pages and follows its redirects. */
  site: BankSite | undefined;
  interception = false;
  async setRequestInterception(on: boolean) { this.interception = on; }
  async goto(url: string) {
    this.loads.push(url);
    const hops = this.site?.hops(url) ?? [url];
    for (const hop of hops) {
      if (this.interception && (await this.intercept(hop)) === "abort") throw new Error(`net::ERR_ABORTED at ${hop}`);
      this.site?.served.push(hop);
    }
    this.currentUrl = hops.at(-1)!;
    this.booting = true;
  }
  /** Puppeteer's request interception: a "request" event the listener must continue or abort. */
  private intercept(url: string): Promise<"abort" | "continue"> {
    return new Promise((resolve) => {
      this.emit("request", {
        url: () => url,
        isNavigationRequest: () => true,
        frame: () => this,
        abort: async () => resolve("abort"),
        continue: async () => resolve("continue"),
      });
    });
  }
  async reload() {
    this.reloads += 1;
    if (!this.site) return;
    const hops = this.site.hops(this.currentUrl);
    for (const hop of hops) {
      if (this.interception && (await this.intercept(hop)) === "abort") throw new Error(`net::ERR_ABORTED at ${hop}`);
      this.site.served.push(hop);
    }
    this.currentUrl = hops.at(-1)!;
  }
  /** Selectors the rendered page currently matches. */
  present = new Set<string>();
  /** A debugger session that never reports the page's JavaScript context: evaluates hang. */
  wedged = false;
  async evaluate(_fn: unknown, arg?: string) {
    if (this.wedged) return await new Promise(() => {});
    if (arg === undefined) return true;
    // Routing passes a path; a ready probe passes a selector.
    if (!arg.startsWith("/")) return this.present.has(arg);
    this.routes.push(arg);
    this.currentUrl = `${origin}${arg}`;
  }
  /** The app finishes booting while its requests are in flight. */
  async waitForNetworkIdle() {
    if (this.booting && this.bootRedirect) this.currentUrl = this.bootRedirect;
    this.booting = false;
  }
  async close() { this.closed = true; this.emit("close"); }
}

function setup({ keyed = true } = {}) {
  const pages: SpaPage[] = [];
  const keys = new WeakMap<SpaPage, string>();
  const browser = Object.assign(new EventEmitter(), {
    connected: true,
    version: async () => "Chrome/144.0.0.0",
    newPage: vi.fn(async () => {
      const page = new SpaPage(() => browser);
      pages.push(page);
      return page;
    }),
    pages: async () => pages.filter((page) => !page.closed),
  });
  const host = createCdpBackend(() => {}, {
    name: "test", pollForConnection: false, retryConnect: false,
    looksReady: () => true, probeLive: async () => true,
    connect: async () => browser as never,
    connectHint: () => "test", staleHint: () => "test",
    tabKey: (page: SpaPage) => {
      if (!keyed) return undefined;
      if (!keys.has(page)) keys.set(page, String(pages.indexOf(page) + 1));
      return keys.get(page);
    },
  } as never);
  return { host, browser, pages };
}

describe("tab reuse and in-page navigation", () => {
  it("binds one tab per origin, routes in-page, and never closes it", async () => {
    const { host, browser, pages } = setup();
    const first = await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true,
      navigation: "reuse", loadTimeoutMs: 100,
    });
    expect(first.created).toBe(true);
    await host.finish(first, "close-if-created");
    expect(pages[0].closed).toBe(false);

    const second = await host.bind({
      target: `${origin}/statements?account=1`, reuse: true, inPage: true,
      navigation: "fresh", loadTimeoutMs: 100,
    });
    expect(browser.newPage).toHaveBeenCalledTimes(1);
    expect(second.created).toBe(false);
    expect(second.navigated).toBe(true);
    expect(second.tab).toBe(first.tab);
    expect(pages[0].loads).toEqual([`${origin}/account-summary`]);
    expect(pages[0].routes).toEqual(["/statements?account=1"]);
    expect(pages[0].reloads).toBe(0);

    // An intercept miss under in-page navigation re-routes, never reloads.
    await second.reload(100);
    expect(pages[0].reloads).toBe(0);
    expect(pages[0].routes).toHaveLength(2);
    await host.finish(second, "close-if-created");
    expect(pages[0].closed).toBe(false);
  });

  it("does not reload a reused tab already at the target", async () => {
    const { host, pages } = setup();
    const first = await host.bind({
      target: `${origin}/a`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    await host.finish(first, "close-if-created");
    const again = await host.bind({
      target: `${origin}/a`, reuse: true, inPage: true, navigation: "fresh", loadTimeoutMs: 100,
    });
    expect(again.navigated).toBe(false);
    expect(pages[0].reloads).toBe(0);
    expect(pages[0].routes).toEqual([]);
  });

  it("binds a tab by id in place, and fails a closed tab with TabClosed", async () => {
    const { host, browser, pages } = setup();
    const opened = await host.bind({
      target: `${origin}/login`, reuse: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    await host.finish(opened, "close-if-created");
    pages[0].currentUrl = `${origin}/account-summary`;

    const inPlace = await host.bind({ tab: opened.tab, navigation: "reuse", loadTimeoutMs: 100 });
    expect(inPlace.tab).toBe(opened.tab);
    expect(inPlace.navigated).toBe(false);
    expect(pages[0].loads).toHaveLength(1);
    expect(pages[0].routes).toEqual([]);
    await host.finish(inPlace, "close-if-created");
    expect(pages[0].closed).toBe(false);

    const routed = await host.bind({
      tab: opened.tab, target: `${origin}/payees`, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    expect(pages[0].routes).toEqual(["/payees"]);
    await host.finish(routed, "close-if-created");

    await pages[0].close();
    await expect(host.bind({ tab: opened.tab, navigation: "reuse", loadTimeoutMs: 100 }))
      .rejects.toBeInstanceOf(TabClosed);
    expect(await host.hasOpenTarget?.(`${origin}/payees`, { tab: opened.tab })).toBe(false);
    expect(browser.newPage).toHaveBeenCalledTimes(1);
  });

  it("lets an auth retry follow the reused tab through a multi-step sign-in", async () => {
    const { host, browser, pages } = setup();
    const target = `${origin}/account-summary`;
    const gate = await host.bind({ target, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100 });
    // The app redirects to its login route; the call keeps the tab for sign-in.
    pages[0].currentUrl = `${origin}/login`;
    await host.finish(gate, "keep");

    pages[0].currentUrl = `${origin}/login/security-details/option-2`;
    expect(await host.hasOpenTarget?.(target)).toBe(false);
    expect(await host.hasOpenTarget?.(target, { reuse: true })).toBe(true);
    const retry = await host.bind({
      target, reuse: true, inPage: true, existingOnly: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    // A retry reads the tab where sign-in has taken it, without moving it.
    expect(retry.atAuthGate).toBe(false);
    expect(pages[0].routes).toEqual([]);
    expect(pages[0].currentUrl).toBe(`${origin}/login/security-details/option-2`);
    await host.finish(retry, "close-if-created");
    expect(pages[0].closed).toBe(false);
    expect(browser.newPage).toHaveBeenCalledTimes(1);
  });

  it("lets an in-page app finish booting before tiers read a fresh tab", async () => {
    const { host, browser } = setup();
    browser.newPage.mockImplementationOnce(async () => {
      const page = new SpaPage(() => browser);
      page.bootRedirect = `${origin}/login`;
      return page;
    });
    const session = await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    // The transient /account-summary screen is gone; a needs_auth matcher sees /login.
    expect((await session.recordingState()).url).toBe(`${origin}/login`);
  });

  it("brings a kept sign-in tab to the front only when a sign-in wait begins", async () => {
    const { host, pages } = setup();
    raised.order.length = 0;
    const session = await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    await host.finish(session, "keep");
    // Keeping the tab is not yet something for the user to do.
    expect(raised.order).toEqual([]);
    expect(await host.findAuthGate(origin)).toMatchObject({ target: `${origin}/account-summary` });
    const watch = await host.watchAuthGate?.(origin, () => {});
    expect(watch).toBeDefined();
    // The tab is activated before Chrome is raised, so the user lands on it.
    expect(raised.order).toEqual(["tab", "chrome"]);
    expect(pages[0].foregrounded).toBe(1);
    watch!.dispose();
  });

  it("closes a new tab whose load fails", async () => {
    const { host, browser, pages } = setup();
    browser.newPage.mockImplementationOnce(async () => {
      const page = new SpaPage(() => browser);
      page.goto = async () => { throw new Error("net::ERR_NAME_NOT_RESOLVED"); };
      pages.push(page);
      return page;
    });
    await expect(host.bind({
      target: `${origin}/account-summary`, navigation: "reuse", loadTimeoutMs: 100,
    })).rejects.toThrow("ERR_NAME_NOT_RESOLVED");
    expect(pages[0].closed).toBe(true);
  });

  it("routes in-page on an open tab found at the target", async () => {
    const { host, browser, pages } = setup();
    const page = new SpaPage(() => browser);
    page.currentUrl = `${origin}/account-summary`;
    pages.push(page);
    const session = await host.bind({
      target: `${origin}/account-summary`, inPage: true, navigation: "fresh", loadTimeoutMs: 100,
    });
    expect(session.navigated).toBe(false);
    expect(page.reloads).toBe(0);
    await session.reload(100);
    expect(page.reloads).toBe(0);
    expect(page.routes).toEqual(["/account-summary"]);
  });

  it("gives a tab without a transport key no id", async () => {
    const { host } = setup({ keyed: false });
    const session = await host.bind({
      target: `${origin}/account-summary`, reuse: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    expect(session.tab).toBeUndefined();
  });

  it("keeps closing ordinary created tabs", async () => {
    const { host, pages } = setup();
    const session = await host.bind({ target: `${origin}/public`, navigation: "reuse", loadTimeoutMs: 100 });
    await host.finish(session, "close-if-created");
    expect(pages[0].closed).toBe(true);
  });
});

describe("tabs outside the group", () => {
  /**
   * One Chrome, many broker connections. Like the Playwright Extension, a
   * connection only sees tabs in its group: the ones it opened. A tab keeps
   * its Chrome id across connections, but leaves the group when one ends.
   */
  function chrome() {
    const tabs = new Map<string, SpaPage>();
    let nextId = 100;
    const connect = () => {
      const visible = new Set<SpaPage>();
      const browser = Object.assign(new EventEmitter(), {
        connected: true,
        version: async () => "Chrome/144.0.0.0",
        newPage: vi.fn(async () => {
          const page = new SpaPage(() => browser);
          tabs.set(String(nextId++), page);
          visible.add(page);
          return page;
        }),
        pages: async () => [...visible].filter((page) => !page.closed),
      });
      const transport = {
        name: "test", pollForConnection: false, retryConnect: false,
        looksReady: () => true, probeLive: async () => true,
        connect: async () => browser as never,
        connectHint: () => "test", staleHint: () => "test",
        tabKey: (page: SpaPage) => [...tabs].find(([, tab]) => tab === page)?.[0],
      };
      return { browser, transport, visible };
    };
    return { tabs, connect };
  }

  it("opens a new tab after a restart instead of pulling the old one back into the group", async () => {
    const world = chrome();
    const first = world.connect();
    const before = createCdpBackend(() => {}, first.transport as never);
    const opened = await before.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    await before.finish(opened, "close-if-created");

    const second = world.connect();
    const after = createCdpBackend(() => {}, second.transport as never);
    const resumed = await after.bind({
      target: `${origin}/payees`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    expect(second.browser.newPage).toHaveBeenCalledTimes(1);
    expect(resumed.tab).toBe("t101");
    const old = world.tabs.get("100")!;
    expect(old.loads).toEqual([`${origin}/account-summary`]);
    expect(old.routes).toEqual([]);
  });

  it("reports a tab named by id as closed once it is outside the group", async () => {
    const world = chrome();
    const first = world.connect();
    const before = createCdpBackend(() => {}, first.transport as never);
    const opened = await before.bind({ target: `${origin}/a`, navigation: "reuse", loadTimeoutMs: 100 });
    await before.finish(opened, "keep");

    const second = world.connect();
    const after = createCdpBackend(() => {}, second.transport as never);
    await expect(after.bind({ tab: opened.tab, navigation: "reuse", loadTimeoutMs: 100 }))
      .rejects.toBeInstanceOf(TabClosed);
    await after.acquire();
    expect(await after.hasOpenTarget?.(`${origin}/a`, { tab: opened.tab })).toBe(false);
    expect(second.browser.newPage).not.toHaveBeenCalled();
  });

  it("finds the reused tab again after a full navigation replaces its page object", async () => {
    const world = chrome();
    const { browser, transport, visible } = world.connect();
    const host = createCdpBackend(() => {}, transport as never);
    const first = await host.bind({
      target: `${origin}/login`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    await host.finish(first, "keep");

    // Signing in forces a document load: the debugger re-attaches the same
    // Chrome tab, and puppeteer hands out a new page object for it.
    const before = world.tabs.get("100")!;
    before.closed = true;
    const after = new SpaPage(() => browser);
    after.currentUrl = `${origin}/account-summary?isForcedNavigation=true`;
    world.tabs.set("100", after);
    visible.add(after);

    const session = await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    expect(session.tab).toBe("t100");
    expect(browser.newPage).toHaveBeenCalledTimes(1);
    expect(after.loads).toEqual([]);
  });

  it("signs in on the reused tab instead of opening a sign-in tab", async () => {
    const world = chrome();
    const { browser, transport } = world.connect();
    const host = createCdpBackend(() => {}, transport as never);
    const opened = await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    await host.finish(opened, "close-if-created");

    expect(await host.openAuthGate?.(origin, `${origin}/account-summary`)).toBe(true);
    expect(browser.newPage).toHaveBeenCalledTimes(1);
    // The wait that follows shows it; opening the gate alone does not.
    expect(world.tabs.get("100")!.foregrounded).toBe(0);
    expect(await host.findAuthGate(origin)).toMatchObject({ target: `${origin}/account-summary` });
  });
});

describe("a sign-in the user started", () => {
  it("keeps the user's login tab as the gate and watches it without touching it", async () => {
    const { host, browser, pages } = setup();
    await host.acquire();
    // The user is part-way through signing in; no call kept this tab.
    const tab = new SpaPage(() => browser);
    tab.currentUrl = `${origin}/login/step-two`;
    pages.push(tab);
    const evaluate = vi.spyOn(tab, "evaluate");
    const needsUser = async (place: { url: string }) => place.url.includes("/login");

    expect(await host.findAuthGate(origin)).toBeUndefined();
    expect(await host.findAuthGate(origin, needsUser)).toEqual({
      url: `${origin}/login/step-two`, target: `${origin}/login/step-two`,
    });
    // The wait signs in there: no second login tab, no navigation.
    expect(await host.openAuthGate?.(origin, `${origin}/account-summary`)).toBe(true);
    const leases = createAuthLeases((o, _target, onExit, resume) => host.watchAuthGate!(o, onExit, resume));
    leases.retain(origin);
    const waiting = leases.wait(origin, `${origin}/account-summary`, Date.now() + 10_000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(browser.newPage).not.toHaveBeenCalled();
    expect(tab.loads).toEqual([]);
    expect(tab.reloads).toBe(0);
    expect(evaluate).not.toHaveBeenCalled();
    expect(await host.findAuthGate(origin)).toMatchObject({ url: `${origin}/login/step-two` });
    expect(await waiting).toBe("poll");
    leases.close(origin);
  });
});

describe("a sign-in tab from an earlier connection", () => {
  it("is forgotten once its tab is gone, so the next wait opens one the user sees", async () => {
    // The extension reconnects; the old connection's page never hears that its tab closed.
    const make = () => {
      const pages: SpaPage[] = [];
      const browser = Object.assign(new EventEmitter(), {
        connected: true,
        version: async () => "Chrome/144.0.0.0",
        newPage: vi.fn(async () => {
          const page = new SpaPage(() => browser);
          pages.push(page);
          return page;
        }),
        pages: async () => pages.filter((page) => !page.closed),
      });
      return { browser, pages };
    };
    let current = make();
    const first = current;
    let next = 0;
    const keys = new WeakMap<SpaPage, string>();
    const host = createCdpBackend(() => {}, {
      name: "test", pollForConnection: false, retryConnect: false,
      looksReady: () => true, probeLive: async () => true,
      connect: async () => current.browser as never,
      connectHint: () => "test", staleHint: () => "test",
      tabKey: (page: SpaPage) => {
        if (!keys.has(page)) keys.set(page, String(++next));
        return keys.get(page);
      },
    } as never);
    const session = await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    await host.finish(session, "keep");
    expect(await host.findAuthGate(origin)).toBeDefined();

    first.browser.connected = false;
    first.browser.emit("disconnected");
    current = make();
    await host.acquire();

    expect(await host.findAuthGate(origin)).toBeUndefined();
    expect(await host.openAuthGate?.(origin, `${origin}/account-summary`)).toBe(true);
    expect(current.browser.newPage).toHaveBeenCalledTimes(1);
    raised.order.length = 0;
    const watch = await host.watchAuthGate?.(origin, () => {});
    expect(watch).toBeDefined();
    expect(current.pages[0].foregrounded).toBe(1);
    expect(first.pages[0].foregrounded).toBe(0);
    watch!.dispose();
  });
});

describe("same-site reuse", () => {
  it("treats a bank's logout host as the same site, and other sites as not", () => {
    expect(sameSite("https://www.rbs.co.uk/business/logout.html", origin)).toBe(false); // bank.example fixture
    const bank = "https://www.digitalbanking.rbs.co.uk";
    expect(sameSite("https://www.rbs.co.uk/business/logout.html", bank)).toBe(true);
    expect(sameSite("https://evil.co.uk/", bank)).toBe(false);
    expect(sameSite("https://app.example.com/x", "https://www.example.com")).toBe(true);
    expect(sameSite("chrome://newtab/", bank)).toBe(false);
  });

  it("reuses a signed-out tab on the site's logout page instead of opening another", async () => {
    const { host, browser, pages } = setup();
    const first = await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    await host.finish(first, "close-if-created");
    pages[0].currentUrl = "https://www.bank.example/logout.html";
    const again = await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    expect(again.tab).toBe(first.tab);
    expect(browser.newPage).toHaveBeenCalledTimes(1);
    // Cross-origin, so the lens URL is loaded, not routed.
    expect(pages[0].loads).toEqual([`${origin}/account-summary`, `${origin}/account-summary`]);
  });

  it("waits for a lens ready selector, or a page that needs the user", async () => {
    const { host, browser } = setup();
    const timed = (after: (page: SpaPage) => void) =>
      browser.newPage.mockImplementationOnce(async () => {
        const page = new SpaPage(() => browser);
        const goto = page.goto.bind(page);
        page.goto = async (url: string) => {
          await goto(url);
          setTimeout(() => after(page), 30);
        };
        return page;
      });
    const bindReady = () => host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse",
      loadTimeoutMs: 5000, ready: "#accounts",
      holdAt: async (page) => page.url.endsWith("/login"),
    });

    // The app shows an error screen, then redirects to sign-in on a timer.
    timed((page) => { page.currentUrl = `${origin}/login`; });
    let started = Date.now();
    const signedOut = await bindReady();
    expect((await signedOut.recordingState()).url).toBe(`${origin}/login`);
    expect(Date.now() - started).toBeLessThan(2000);
    await host.finish(signedOut, "close-if-created");
  });

  it("returns as soon as the ready selector renders", async () => {
    const { host, browser } = setup();
    browser.newPage.mockImplementationOnce(async () => {
      const page = new SpaPage(() => browser);
      const goto = page.goto.bind(page);
      page.goto = async (url: string) => {
        await goto(url);
        setTimeout(() => page.present.add("#accounts"), 30);
      };
      return page;
    });
    const started = Date.now();
    await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse",
      loadTimeoutMs: 5000, ready: "#accounts",
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(25);
    expect(elapsed).toBeLessThan(2000);
  });

  it("waits for a ready selector for the whole load timeout", async () => {
    vi.useFakeTimers();
    try {
      const { host, browser } = setup();
      browser.newPage.mockImplementationOnce(async () => {
        const page = new SpaPage(() => browser);
        const goto = page.goto.bind(page);
        page.goto = async (url: string) => {
          await goto(url);
          setTimeout(() => page.present.add("#accounts"), 15_000);
        };
        return page;
      });
      let bound = false;
      const binding = host.bind({
        target: `${origin}/account-summary`, reuse: true, navigation: "reuse",
        loadTimeoutMs: 30_000, ready: "#accounts",
      }).then(() => { bound = true; });
      await vi.advanceTimersByTimeAsync(12_000);
      expect(bound).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      await binding;
      expect(bound).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("adds no fixed delay without a ready selector", async () => {
    const { host } = setup();
    const started = Date.now();
    await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 5000,
    });
    // Only the post-load grace (LOAD_GRACE_MS) remains.
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe("tabs part-way through sign-in", () => {
  it("leaves a reused tab on a sign-in page where it is", async () => {
    const { host, pages } = setup();
    const first = await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
    });
    await host.finish(first, "close-if-created");
    pages[0].currentUrl = `${origin}/login/security-details/option-2`;
    const seen: string[] = [];
    const held = await host.bind({
      target: `${origin}/account-summary`, reuse: true, inPage: true, navigation: "reuse", loadTimeoutMs: 100,
      holdAt: async ({ url }) => { seen.push(url); return url.includes("/login"); },
    });
    expect(seen).toEqual([`${origin}/login/security-details/option-2`]);
    expect(held.navigated).toBe(false);
    expect(pages[0].routes).toEqual([]);
    expect(pages[0].currentUrl).toBe(`${origin}/login/security-details/option-2`);
  });
});

describe("tabs the debugger loses", () => {
  const passwordManager = "Cannot access a chrome-extension:// URL of different extension";

  /**
   * Like the Playwright Extension relay: a password manager's frame makes
   * Chrome detach the debugger from the whole tab. The tab stays open in the
   * group, its page object goes away, and re-attaching fails until the frame
   * is gone.
   */
  function relayChrome(site?: BankSite) {
    const tabs = new Map<string, SpaPage>();
    const keys = new WeakMap<SpaPage, string>();
    const links = new Map<string, TabLink>();
    const listeners = new Set<(key: string, link: TabLink) => void>();
    const visible = new Set<SpaPage>();
    let nextId = 100;
    const setLink = (key: string, link: TabLink) => {
      links.set(key, link);
      for (const listener of listeners) listener(key, link);
    };
    const browser = Object.assign(new EventEmitter(), {
      connected: true,
      version: async () => "Chrome/144.0.0.0",
      newPage: vi.fn(async () => {
        const page = new SpaPage(() => browser);
        page.site = site;
        const key = String(nextId++);
        tabs.set(key, page);
        keys.set(page, key);
        links.set(key, { state: "connected" });
        visible.add(page);
        return page;
      }),
      pages: async () => [...visible].filter((page) => !page.closed),
    });
    /** The debugger has the tab again: Puppeteer hands out a new page object for it. */
    const reconnect = (key: string) => {
      const after = new SpaPage(() => browser);
      after.site = site;
      after.currentUrl = tabs.get(key)!.currentUrl;
      tabs.set(key, after);
      keys.set(after, key);
      visible.add(after);
      setLink(key, { state: "connected" });
      return after;
    };
    const transport = {
      name: "test", pollForConnection: false, retryConnect: false,
      looksReady: () => true, probeLive: async () => true,
      connect: async () => browser as never,
      connectHint: () => "test", staleHint: () => "test",
      tabKey: (page: SpaPage) => keys.get(page),
      tabLink: (key: string) => links.get(key),
      onTabLinkChange(listener: (key: string, link: TabLink) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    return {
      browser: browser as { newPage: ReturnType<typeof vi.fn> },
      transport,
      tabs,
      reconnect,
      /** Chrome lets go of the tab; it stays open in the group. */
      detach(key: string, detachedAt?: number) {
        const page = tabs.get(key)!;
        setLink(key, { state: "disconnected", ...(detachedAt !== undefined ? { detachedAt } : {}) });
        visible.delete(page);
        page.closed = true;
        page.emit("close");
      },
      /** The extension asks for the tab back, and Chrome refuses while the frame is there. */
      retryFails(key: string) {
        setLink(key, { ...links.get(key), state: "disconnected", lastError: passwordManager });
      },
      /** The user closes the tab. */
      close(key: string) {
        const page = tabs.get(key)!;
        visible.delete(page);
        page.closed = true;
        setLink(key, { state: "closed" });
        page.emit("close");
      },
      /** A detach the extension never asked to undo: the user dragged the tab out. */
      dragOut(key: string) {
        setLink(key, { state: "removed" });
      },
    };
  }

  const reuse = (target = `${origin}/account-summary`) => ({
    target, reuse: true, inPage: true, navigation: "reuse" as const, loadTimeoutMs: 100,
  });

  it("does not open a second tab when the reused tab detaches and later re-attaches", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    const first = await host.bind(reuse(`${origin}/login`));
    await host.finish(first, "close-if-created");

    chrome.detach("100");
    chrome.retryFails("100");
    const failure = await host.bind(reuse()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TabDisconnected);
    expect(failure).toMatchObject({ tab: "t100", url: `${origin}/login`, detail: passwordManager });
    expect(chrome.browser.newPage).toHaveBeenCalledTimes(1);

    // The frame goes and the tab's URL changes; the extension re-attaches it.
    chrome.reconnect("100");
    const again = await host.bind(reuse());
    expect(again.tab).toBe("t100");
    expect(again.created).toBe(false);
    expect(chrome.browser.newPage).toHaveBeenCalledTimes(1);
  });

  it("ends a load the debugger loses part-way as a detached sign-in tab", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    chrome.browser.newPage.mockImplementationOnce(async () => {
      chrome.browser.newPage.mockClear();
      const page = await chrome.browser.newPage();
      page.goto = async (url: string) => {
        page.loads.push(url);
        page.currentUrl = `${origin}/login`;
        chrome.detach("100");
        throw new Error("Navigating frame was detached");
      };
      return page;
    });
    const failure = await host.bind(reuse()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TabDisconnected);
    // The extension asks for the tab back after the load has already failed.
    expect(failure).toMatchObject({ tab: "t100", detail: undefined });
    // The next call finds the same tab still detached, and opens no other.
    await expect(host.bind(reuse())).rejects.toMatchObject({ tab: "t100" });
    expect(chrome.browser.newPage).toHaveBeenCalledTimes(1);
  });

  it("keeps a new unreused tab the debugger loses mid-load, and closes one whose load just fails", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    // Tabs are keyed 100, 101, ... in the order they open.
    let nextKey = 100;
    const failingTab = (detach: boolean) => {
      const close = vi.fn(async () => {});
      const key = String(nextKey++);
      chrome.browser.newPage.mockImplementationOnce(async () => {
        const page = await chrome.browser.newPage();
        page.goto = async () => {
          if (detach) chrome.detach(key);
          throw new Error("Navigating frame was detached");
        };
        page.close = close;
        return page;
      });
      return close;
    };
    const unreused = { target: `${origin}/account-summary`, navigation: "reuse" as const, loadTimeoutMs: 100 };

    const detachedClose = failingTab(true);
    await expect(host.bind(unreused)).rejects.toBeInstanceOf(TabDisconnected);
    expect(detachedClose).not.toHaveBeenCalled();

    const failedClose = failingTab(false);
    await expect(host.bind(unreused)).rejects.toThrow("Navigating frame was detached");
    expect(failedClose).toHaveBeenCalled();
  });

  it("still fails a load whose tab was closed", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    chrome.browser.newPage.mockImplementationOnce(async () => {
      chrome.browser.newPage.mockClear();
      const page = await chrome.browser.newPage();
      page.goto = async () => {
        page.closed = true;
        chrome.transport.tabLink = () => ({ state: "closed" });
        throw new Error("Navigating frame was detached");
      };
      return page;
    });
    await expect(host.bind(reuse())).rejects.toThrow("Navigating frame was detached");
  });

  it("finds a tab the extension re-attached on its own", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    const first = await host.bind(reuse());
    await host.finish(first, "close-if-created");
    chrome.detach("100");
    chrome.reconnect("100");

    const again = await host.bind({ tab: first.tab, navigation: "reuse", loadTimeoutMs: 100 });
    expect(again.tab).toBe("t100");
    expect(chrome.browser.newPage).toHaveBeenCalledTimes(1);
  });

  it("forgets a tab that detached and never re-attached", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    const first = await host.bind(reuse());
    await host.finish(first, "close-if-created");
    chrome.detach("100");
    chrome.dragOut("100");

    await expect(host.bind({ tab: first.tab, navigation: "reuse", loadTimeoutMs: 100 }))
      .rejects.toThrow("tab t100 is no longer in the Lenses tab group");
    const next = await host.bind(reuse());
    expect(next.tab).toBe("t101");
    expect(next.created).toBe(true);
    expect(chrome.tabs.get("100")!.loads).toEqual([`${origin}/account-summary`]);
  });

  it("says a closed tab was closed", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    const first = await host.bind(reuse());
    await host.finish(first, "close-if-created");
    await chrome.tabs.get("100")!.close();
    chrome.transport.tabLink = (key: string) => (key === "100" ? { state: "closed" } : undefined);

    await expect(host.bind({ tab: first.tab, navigation: "reuse", loadTimeoutMs: 100 }))
      .rejects.toThrow("tab t100 was closed");
    await expect(host.bind({ tab: "t999", navigation: "reuse", loadTimeoutMs: 100 }))
      .rejects.toThrow("tab t999 is closed or no longer in the Lenses tab group");
  });

  it("keeps the sign-in wait through a detach, and retries once the tab re-attaches", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    const target = `${origin}/account-summary`;
    const gate = await host.bind(reuse());
    chrome.tabs.get("100")!.currentUrl = `${origin}/login`;
    await host.finish(gate, "keep");

    const leases = createAuthLeases((gateOrigin, _target, onExit, resume) =>
      host.watchAuthGate!(gateOrigin, onExit, resume));
    leases.retain(origin);
    const waiting = leases.wait(origin, target, Date.now() + 10_000);
    await vi.waitFor(async () => expect(await host.findAuthGate(origin)).toBeDefined());

    // The user focuses the password field; the password manager's frame detaches the tab.
    chrome.detach("100");
    chrome.retryFails("100");
    expect(await waiting).toBe("poll");
    expect(await host.findAuthGate(origin)).toMatchObject({ url: `${origin}/login`, target });

    // Each poll tick's retry finds it still detached: still signing in.
    await expect(host.hasOpenTarget!(target, { reuse: true })).rejects.toMatchObject({
      tab: "t100", detail: passwordManager,
    });
    expect(await host.openAuthGate!(origin, target)).toBe(true);
    expect(chrome.browser.newPage).toHaveBeenCalledTimes(1);

    // The extension re-attaches it: the wait ends as a move, and the retry reads the same tab.
    const next = leases.wait(origin, target, Date.now() + 10_000);
    await vi.waitFor(async () => expect(await host.findAuthGate(origin)).toBeDefined());
    chrome.reconnect("100");
    expect(await next).toBe("moved");
    expect(await host.hasOpenTarget!(target, { reuse: true })).toBe(true);
    expect(chrome.browser.newPage).toHaveBeenCalledTimes(1);
    leases.close(origin);
  });

  it("ends the sign-in wait when the detached tab is dragged out of the group", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    const gate = await host.bind(reuse(`${origin}/login`));
    await host.finish(gate, "keep");
    const exits: string[] = [];
    const prompt = await host.watchAuthGate!(origin, (reason) => exits.push(reason));
    expect(prompt).toBeDefined();

    chrome.detach("100");
    expect(exits).toEqual([]);
    chrome.dragOut("100");
    expect(exits).toEqual(["closed"]);
    prompt!.dispose();
    expect(await host.findAuthGate(origin)).toBeUndefined();
  });

  it("attaches afresh a re-found tab whose evaluates hang", async () => {
    const chrome = relayChrome();
    const refreshes: string[] = [];
    const transport = {
      ...chrome.transport,
      async refreshAttach(key: string) {
        refreshes.push(key);
        chrome.detach(key);
        chrome.reconnect(key);
        return { state: "connected" as const };
      },
    };
    const host = createCdpBackend(() => {}, transport as never);
    const first = await host.bind(reuse());
    await host.finish(first, "close-if-created");
    chrome.detach("100");
    chrome.reconnect("100").wedged = true;

    const next = await host.bind(reuse());
    expect(next.tab).toBe("t100");
    expect(refreshes).toEqual(["100"]);
    expect(chrome.tabs.get("100")!.wedged).toBe(false);
    expect(chrome.browser.newPage).toHaveBeenCalledTimes(1);
  });

  it("signs in on a reused tab it finds detached, without opening another", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    const target = `${origin}/account-summary`;
    const first = await host.bind(reuse());
    await host.finish(first, "close-if-created");
    chrome.detach("100");

    await expect(host.bind(reuse())).rejects.toBeInstanceOf(TabDisconnected);
    // Not a gate for a fresh call: that call should try re-attaching instead.
    expect(await host.findAuthGate(origin)).toBeUndefined();
    expect(await host.openAuthGate!(origin, target)).toBe(true);
    const exits: string[] = [];
    const prompt = await host.watchAuthGate!(origin, (reason) => exits.push(reason));
    expect(prompt).toBeDefined();
    expect(chrome.browser.newPage).toHaveBeenCalledTimes(1);

    chrome.reconnect("100");
    await vi.waitFor(() => expect(exits).toEqual(["moved"]));
    prompt!.dispose();
  });

  it("opens a new sign-in tab once a wait ends with the old one still detached", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    const target = `${origin}/account-summary`;
    const first = await host.bind(reuse(`${origin}/login`));
    await host.finish(first, "keep");
    chrome.detach("100");
    chrome.retryFails("100");

    // The wait watches the detached tab, unseen, and expires with it still detached.
    await expect(host.bind(reuse())).rejects.toBeInstanceOf(TabDisconnected);
    expect(await host.openAuthGate!(origin, target)).toBe(true);
    const prompt = await host.watchAuthGate!(origin, () => {});
    expect(prompt).toBeDefined();
    prompt!.dispose();

    // The next call leaves it behind and signs in on a tab of its own.
    expect(await host.findAuthGate(origin)).toBeUndefined();
    const next = await host.bind(reuse());
    expect(next.tab).toBe("t101");
    expect(next.created).toBe(true);
  });

  it("closes a kept sign-in tab when no sign-in is under way", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    const first = await host.bind(reuse(`${origin}/login`));
    await host.finish(first, "keep");
    expect(await host.findAuthGate(origin)).toBeDefined();

    await host.discardAuthGates!(origin);

    expect(chrome.tabs.get("100")!.closed).toBe(true);
    expect(await host.findAuthGate(origin)).toBeUndefined();
    const next = await host.bind(reuse());
    expect(next.created).toBe(true);
  });

  it("closes a reused tab once it has been detached too long and no wait watches it", async () => {
    const chrome = relayChrome();
    const closed: string[] = [];
    const transport = {
      ...chrome.transport,
      async closeTab(key: string) {
        closed.push(key);
      },
    };
    const host = createCdpBackend(() => {}, transport as never);
    const first = await host.bind(reuse(`${origin}/login`));
    await host.finish(first, "keep");

    chrome.detach("100", Date.now() - 60_000);
    chrome.retryFails("100");
    await expect(host.bind(reuse())).rejects.toBeInstanceOf(TabDisconnected);

    chrome.detach("100", Date.now() - 6 * 60_000);
    chrome.retryFails("100");
    const next = await host.bind(reuse());
    expect(next.tab).toBe("t101");
    expect(next.created).toBe(true);
    // Left open, a signed-in page would sign the site out when its idle timer ran out.
    expect(closed).toEqual(["100"]);
  });

  it("asks for a detached sign-in tab back while a wait watches it, and reports where it is", async () => {
    const chrome = relayChrome();
    const retries: string[] = [];
    const transport = {
      ...chrome.transport,
      async retryAttach(key: string) {
        retries.push(key);
        // The user signed in while the tab was detached.
        chrome.tabs.get(key)!.currentUrl = `${origin}/account-summary`;
        chrome.reconnect(key);
        return { state: "connected" as const };
      },
    };
    const host = createCdpBackend(() => {}, transport as never);
    const target = `${origin}/account-summary`;
    const first = await host.bind(reuse(`${origin}/login`));
    await host.finish(first, "keep");
    chrome.detach("100");
    chrome.retryFails("100");

    const prompt = await host.watchAuthGate!(origin, () => {});
    expect(prompt).toBeDefined();
    expect(await host.findAuthGate(origin)).toMatchObject({ url: target });
    expect(retries).toEqual(["100"]);
    expect(await host.hasOpenTarget!(target, { reuse: true })).toBe(true);
    expect(chrome.browser.newPage).toHaveBeenCalledTimes(1);
    prompt!.dispose();
  });

  it("opens and shows a replacement sign-in tab when a resumed wait finds the old one closed", async () => {
    const chrome = relayChrome();
    const host = createCdpBackend(() => {}, chrome.transport as never);
    const orchestrator = createBrokerOrchestrator(host);
    const target = `${origin}/account-summary`;
    const first = await host.bind(reuse(`${origin}/login`));
    await host.finish(first, "keep");

    // A resumed wait keeps watching a tab that is only detached.
    chrome.detach("100");
    const watching = await orchestrator.watchAuthGate(origin, target, () => {}, true);
    expect(watching).toBeDefined();
    watching!.dispose();
    expect(chrome.browser.newPage).toHaveBeenCalledTimes(1);

    chrome.close("100");
    const replaced = await orchestrator.watchAuthGate(origin, target, () => {}, true);
    expect(replaced).toBeDefined();
    expect(chrome.browser.newPage).toHaveBeenCalledTimes(2);
    expect(chrome.tabs.get("101")!.loads).toEqual([target]);
    expect(chrome.tabs.get("101")!.foregrounded).toBe(1);
    replaced!.dispose();
  });

  describe("a sign-in tab a password manager's frame detached", () => {
    const target = `${origin}/account-summary`;
    const needsUser = async ({ url }: { url: string }) => url.includes("/login");
    const login = `${origin}/login`;

    /** A keep-alive lands on the sign-in page, and the user focuses its password field. */
    async function lostSignIn() {
      const site = new BankSite();
      const chrome = relayChrome(site);
      const host = createCdpBackend(() => {}, chrome.transport as never);
      const first = await host.bind({ ...reuse(target), holdAt: needsUser });
      expect(chrome.tabs.get("100")!.currentUrl).toBe(login);
      await host.finish(first, "keep", "needs_auth");
      chrome.detach("100");
      chrome.retryFails("100");
      return { site, chrome, host, servedBefore: site.served.length };
    }
    const signInPagesServed = (site: BankSite, from: number) =>
      site.served.slice(from).filter((url) => url.includes("/login"));

    it("ends the wait from a background tab once the user signs in, without waiting for the lost tab", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const { site, chrome, host, servedBefore } = await lostSignIn();
        const leases = createBrokerAuthLeases(createBrokerOrchestrator(host));
        const startedAt = Date.now();
        // As the broker does: wait, polling each second, until the wait ends.
        leases.retain(origin);
        const waitForSignIn = async () => {
          for (let resume = false; ; resume = true) {
            const reason = await leases.wait(origin, target, startedAt + 15 * 60_000, undefined, resume, { target, needsUser });
            if (reason !== "poll") return reason;
          }
        };
        const waiting = waitForSignIn();

        // The wait checks straight away from a tab of its own. The site is
        // signed out, so the check stops before the sign-in page is asked for.
        await vi.waitFor(() => expect(chrome.tabs.get("101")?.loads).toEqual([target]));
        expect(signInPagesServed(site, servedBefore)).toEqual([]);
        expect(chrome.tabs.get("101")!.foregrounded).toBe(0);

        // The user signs in on the lost tab; the next check finds the session.
        site.signedIn = true;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await waiting).toBe("moved");
        expect(Date.now() - startedAt).toBeLessThan(15_000);
        expect(signInPagesServed(site, servedBefore)).toEqual([]);
        leases.close(origin);

        // The retry reads the checked tab, which is now the site's reused tab.
        expect(await host.findAuthGate(origin, needsUser)).toBeUndefined();
        expect(await host.hasOpenTarget(target, { reuse: true })).toBe(true);
        const retry = await host.bind({ ...reuse(target), existingOnly: true });
        expect(retry.tab).toBe("t101");
        expect(retry.created).toBe(false);
        expect(chrome.browser.newPage).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("answers a keep-alive with the site's real state from a tab of its own", async () => {
      const { site, chrome, host, servedBefore } = await lostSignIn();

      // Still signed out: the call reports it, and the sign-in page is never asked for.
      const failure = await host.bind({ ...reuse(target), holdAt: needsUser }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SignInRequired);
      expect(failure).toMatchObject({ url: login });
      expect(chrome.tabs.get("101")!.closed).toBe(true);
      expect(signInPagesServed(site, servedBefore)).toEqual([]);

      // Signed in: the call reads the site in a new tab, and later calls reuse it.
      site.signedIn = true;
      const signedIn = await host.bind({ ...reuse(target), holdAt: needsUser });
      expect(signedIn).toMatchObject({ tab: "t102", created: true });
      expect(chrome.tabs.get("102")!.currentUrl).toBe(target);
      expect(chrome.tabs.get("102")!.interception).toBe(false);
      await host.finish(signedIn, "close-if-created");
      const next = await host.bind({ ...reuse(target), holdAt: needsUser });
      expect(next).toMatchObject({ tab: "t102", created: false });
      expect(chrome.browser.newPage).toHaveBeenCalledTimes(3);
    });

    it("aborts a sign-in redirect before loading the login page when abortSignIn is set", async () => {
      const site = new BankSite();
      const chrome = relayChrome(site);
      const host = createCdpBackend(() => {}, chrome.transport as never);

      const failure = await host
        .bind({ ...reuse(target), holdAt: needsUser, abortSignIn: true })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SignInRequired);
      expect(failure).toMatchObject({ url: login });
      expect(chrome.tabs.get("100")!.closed).toBe(true);
      expect(signInPagesServed(site, 0)).toEqual([]);

      // Signed in: reads the site, then aborts a fresh reload once signed out.
      site.signedIn = true;
      const signedIn = await host.bind({ ...reuse(target), inPage: false, holdAt: needsUser, abortSignIn: true });
      expect(signedIn).toMatchObject({ tab: "t101", created: true });
      expect(chrome.tabs.get("101")!.interception).toBe(false);
      site.signedIn = false;
      const reloadFailure = await signedIn
        .perform([{ navigate: "fresh" }])
        .catch((error: unknown) => error);
      expect(reloadFailure).toBeInstanceOf(SignInRequired);
      expect(reloadFailure).toMatchObject({ url: login });
      expect(signInPagesServed(site, 0)).toEqual([]);
    });
  });
});
