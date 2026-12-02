/* eslint-disable @typescript-eslint/no-explicit-any -- loose Prisma/Admin mocks */
/**
 * Billing plan isolation check. Local only:
 * - no Shopify calls (fake Admin GraphQL client)
 * - no database (in-memory Prisma stand-in installed as globalThis.prismaGlobal
 *   before app/db.server.ts loads, so the real client is never created)
 *
 * Run: npx tsx scripts/verify-billing-plans.ts
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

process.env.DATABASE_URL = "";
process.env.DEV_UNLOCK_LIMITS = "false";
process.env.BILLING_TEST_MODE = "true";

// ---------------------------------------------------------------- fake Prisma
type Row = Record<string, any>;
const db = {
  shops: new Map<string, Row>(),
  subs: new Map<string, Row>(),
  productCount: 0,
};

function withSub(shop: Row | undefined, include?: Row) {
  if (!shop) return null;
  const copy = { ...shop };
  if (include?.subscription) {
    const sub = db.subs.get(shop.id);
    copy.subscription = sub ? { ...sub } : null;
  }
  return copy;
}

function findShop(where: Row) {
  if (where.id) return db.shops.get(where.id);
  return [...db.shops.values()].find((s) => s.domain === where.domain);
}

function writeSub(shopId: string, data: Row) {
  const now = new Date();
  const prev = db.subs.get(shopId);
  const next = {
    id: prev?.id ?? `sub_${shopId}`,
    shopId,
    shopifySubscriptionId: null,
    confirmationUrl: null,
    productLimit: 5000,
    filterLimit: 25,
    test: false,
    trialEndsAt: null,
    limitsGraceUntil: null,
    createdAt: prev?.createdAt ?? now,
    ...(prev ?? {}),
    ...data,
    updatedAt: now,
  };
  db.subs.set(shopId, next);
  return { ...next };
}

const fakePrisma: any = {
  shop: {
    findUnique: async ({ where, include }: Row) =>
      withSub(findShop(where), include),
    upsert: async ({ where, create, update, include }: Row) => {
      let shop: Row | undefined = findShop(where);
      if (!shop) {
        const created: Row = {
          id: `shop_${db.shops.size + 1}`,
          plan: "free",
          partnerDevelopment: false,
          uninstalledAt: null,
          ...create,
        };
        db.shops.set(created.id, created);
        shop = created;
      } else {
        Object.assign(shop, update);
      }
      return withSub(shop, include);
    },
    update: async ({ where, data, include }: Row) => {
      const shop = findShop(where);
      if (!shop) throw new Error("shop not found");
      Object.assign(shop, data);
      return withSub(shop, include);
    },
  },
  subscription: {
    findUnique: async ({ where }: Row) => {
      const sub = db.subs.get(where.shopId);
      return sub ? { ...sub } : null;
    },
    upsert: async ({ where, create, update }: Row) =>
      writeSub(where.shopId, db.subs.has(where.shopId) ? update : create),
    update: async ({ where, data }: Row) => writeSub(where.shopId, data),
  },
  session: { findFirst: async () => ({ id: "offline" }) },
  productFacet: { count: async () => db.productCount },
  metafieldMapping: { count: async () => 0 },
  $transaction: async (fn: (tx: unknown) => unknown) =>
    fn({ $executeRaw: async () => 0 }),
};
(globalThis as any).prismaGlobal = fakePrisma;

// --------------------------------------------------------------- fake Shopify
type FakeCharge = {
  id: string;
  name: string;
  amount: number;
  currencyCode: string;
  interval: string;
  trialDays: number;
  test: boolean;
  replacementBehavior: string;
  status: string;
  confirmationUrl: string;
};

function createFakeShopify(opts: { partnerDevelopment: boolean }) {
  let seq = 0;
  const charges: FakeCharge[] = [];
  const createCalls: FakeCharge[] = [];
  const cancelCalls: { id: string; statusAtCall: string | null }[] = [];
  const faults = {
    failNextCreate: false,
    cancel: "ok" as "ok" | "userErrors" | "throw",
    activeSubs: "ok" as "ok" | "errors" | "throw",
    /** Runs just before a saved-charge lookup reads status (e.g. approve in another tab). */
    beforeSavedLookup: null as null | ((id: string) => void),
  };
  const admin = {
    async graphql(query: string, options?: { variables?: Row }) {
      const v = options?.variables ?? {};
      let data: Row = {};
      if (query.includes("ActiveSubscriptions") && faults.activeSubs === "throw") {
        throw new Error("simulated network failure");
      } else if (query.includes("ActiveSubscriptions") && faults.activeSubs === "errors") {
        return {
          json: async () => ({ errors: [{ message: "Throttled" }] }),
        } as unknown as Response;
      } else if (query.includes("ActiveSubscriptions")) {
        data = {
          currentAppInstallation: {
            activeSubscriptions: charges
              .filter((c) => c.status === "ACTIVE")
              .map((c) => ({
                id: c.id,
                name: c.name,
                status: c.status,
                test: c.test,
                trialDays: c.trialDays,
                createdAt: new Date().toISOString(),
                currentPeriodEnd: null,
              })),
          },
        };
      } else if (query.includes("SavedAppSubscription")) {
        faults.beforeSavedLookup?.(String(v.id));
        const c = charges.find((x) => x.id === v.id);
        data = { node: c ? { id: c.id, status: c.status } : null };
      } else if (query.includes("ShopPartnerDevelopment")) {
        data = { shop: { plan: { partnerDevelopment: opts.partnerDevelopment } } };
      } else if (query.includes("AppSubscriptionCreate") && faults.failNextCreate) {
        faults.failNextCreate = false;
        data = {
          appSubscriptionCreate: {
            appSubscription: null,
            confirmationUrl: null,
            userErrors: [{ field: ["name"], message: "simulated create failure" }],
          },
        };
      } else if (query.includes("AppSubscriptionCreate")) {
        seq += 1;
        const details = v.lineItems[0].plan.appRecurringPricingDetails;
        const charge: FakeCharge = {
          id: `gid://shopify/AppSubscription/${seq}`,
          name: v.name,
          amount: details.price.amount,
          currencyCode: details.price.currencyCode,
          interval: details.interval,
          trialDays: v.trialDays,
          test: v.test,
          replacementBehavior: v.replacementBehavior,
          status: "PENDING",
          confirmationUrl: `https://admin.shopify.com/store/demo/charges/${seq}/confirm_recurring_application_charge`,
        };
        charges.push(charge);
        createCalls.push({ ...charge });
        data = {
          appSubscriptionCreate: {
            appSubscription: { id: charge.id, status: "PENDING", trialDays: v.trialDays },
            confirmationUrl: charge.confirmationUrl,
            userErrors: [],
          },
        };
      } else if (query.includes("AppSubscriptionCancel")) {
        const c = charges.find((x) => x.id === v.id);
        cancelCalls.push({ id: v.id, statusAtCall: c?.status ?? null });
        if (faults.cancel === "throw") throw new Error("simulated network failure");
        if (faults.cancel === "userErrors") {
          data = {
            appSubscriptionCancel: {
              appSubscription: null,
              userErrors: [{ field: ["id"], message: "simulated cancel refusal" }],
            },
          };
        } else {
          if (c) c.status = "CANCELLED";
          data = {
            appSubscriptionCancel: {
              appSubscription: c ? { id: c.id, status: "CANCELLED" } : null,
              userErrors: [],
            },
          };
        }
      }
      return { json: async () => ({ data }) } as unknown as Response;
    },
  };
  return {
    admin,
    charges,
    createCalls,
    cancelCalls,
    faults,
    /** Merchant clicks Approve on the page behind `url` (immediate replacement). */
    approveByUrl(url: string) {
      const charge = charges.find((c) => c.confirmationUrl === url);
      if (!charge) throw new Error(`no charge for ${url}`);
      for (const c of charges) {
        if (c.status === "ACTIVE" && c !== charge) c.status = "CANCELLED";
      }
      charge.status = "ACTIVE";
      return charge;
    },
    chargeByUrl(url: string) {
      return charges.find((c) => c.confirmationUrl === url) ?? null;
    },
  };
}

// --------------------------------------------------------------------- report
let passCount = 0;
let failCount = 0;
function check(label: string, ok: boolean, detail = "") {
  if (ok) passCount += 1;
  else failCount += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}
function section(title: string) {
  console.log(`\n=== ${title} ===`);
}

// ------------------------------------------------------------------ the tests
const billing = await import("../app/services/billing.server");
const { retentionDaysForPlan } = await import("../app/services/analytics.server");
const { PLANS, planKeyFromName } = await import("../app/constants/plans");
type Paid = "standard" | "pro" | "plus";
const PAID: Paid[] = ["standard", "pro", "plus"];
const EXPECTED = {
  standard: { name: "Findly Standard", amount: 11.99, products: 200, filters: 6, days: 90 },
  pro: { name: "Findly Pro", amount: 19.99, products: 1000, filters: 15, days: 180 },
  plus: { name: "Findly Plus", amount: 34.99, products: 5000, filters: 40, days: 365 },
} as const;

let shopSeq = 0;
const allContexts: { domain: string; allowActiveCancel: boolean; shopify: ReturnType<typeof createFakeShopify> }[] = [];
async function freshShop(partnerDevelopment = false) {
  shopSeq += 1;
  const domain = `plan-test-${shopSeq}.myshopify.com`;
  const { shop } = await billing.ensureShopAccess(domain);
  await fakePrisma.shop.update({ where: { id: shop.id }, data: { partnerDevelopment } });
  const ctx = {
    domain,
    shopId: shop.id,
    shopify: createFakeShopify({ partnerDevelopment }),
    allowActiveCancel: false,
  };
  allContexts.push(ctx);
  return ctx;
}
/** Let fire-and-forget billing calls (superseded-charge cancel) settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const RETURN_URL = "https://admin.shopify.com/store/demo/apps/findly/app/billing";

async function choose(
  ctx: Awaited<ReturnType<typeof freshShop>>,
  plan: Paid,
) {
  return billing.startOrReusePaidSubscription(
    ctx.shopify.admin,
    ctx.shopId,
    ctx.domain,
    RETURN_URL,
    plan,
  );
}

async function storedPlan(shopId: string) {
  const caps = await billing.resolvePlanCaps(shopId);
  return caps;
}

section("UI payload (static: app/routes/app.billing.tsx)");
{
  const src = readFileSync(join(root, "app/routes/app.billing.tsx"), "utf8");
  for (const plan of PAID) {
    const re = new RegExp(`fetcher\\.submit\\(\\{\\s*plan:\\s*"${plan}"\\s*\\}`);
    check(`${plan}: button submits { plan: "${plan}" }`, re.test(src));
  }
  check(
    "approve_pending does not fall back to Standard for an unknown pending plan",
    !/isPaidPlanKey\(named\)\s*\?\s*named\s*:\s*"standard"/.test(src),
  );
}

section("Per-plan: request -> approval page -> callback -> storage -> limits");
for (const plan of PAID) {
  const ctx = await freshShop(false);
  const exp = EXPECTED[plan];
  const result = await choose(ctx, plan);
  const url = "confirmationUrl" in result ? result.confirmationUrl : "";
  const sent = ctx.shopify.createCalls.at(-1);
  check(`${plan}: one appSubscriptionCreate`, ctx.shopify.createCalls.length === 1);
  check(`${plan}: name sent = ${exp.name}`, sent?.name === exp.name, sent?.name);
  check(`${plan}: amount sent = ${exp.amount}`, sent?.amount === exp.amount, String(sent?.amount));
  check(`${plan}: currency USD`, sent?.currencyCode === "USD");
  check(`${plan}: interval EVERY_30_DAYS`, sent?.interval === "EVERY_30_DAYS");
  check(`${plan}: trialDays 0`, sent?.trialDays === 0);
  check(`${plan}: test flag true (BILLING_TEST_MODE)`, sent?.test === true);
  check(`${plan}: replacementBehavior STANDARD`, sent?.replacementBehavior === "STANDARD");
  const page = ctx.shopify.chargeByUrl(url);
  check(
    `${plan}: approval page shows ${exp.name} $${exp.amount}`,
    page?.name === exp.name && page?.amount === exp.amount,
    page ? `${page.name} $${page.amount}` : "no page",
  );
  const pending = db.subs.get(ctx.shopId);
  check(`${plan}: pending row planName = ${exp.name}`, pending?.planName === exp.name);
  check(
    `${plan}: pending is not paid access`,
    (await storedPlan(ctx.shopId)).plan === "free",
  );

  ctx.shopify.approveByUrl(url);
  await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
  const caps = await storedPlan(ctx.shopId);
  const shopRow = findShop({ id: ctx.shopId });
  check(`${plan}: stored plan key = ${plan}`, caps.plan === plan, caps.plan);
  check(`${plan}: Shop.plan = ${plan}`, shopRow?.plan === plan, shopRow?.plan);
  check(
    `${plan}: product cap ${exp.products}, filter cap ${exp.filters}`,
    caps.productLimit === exp.products && caps.filterLimit === exp.filters,
    `${caps.productLimit}/${caps.filterLimit}`,
  );
  check(
    `${plan}: analytics retention ${exp.days} days`,
    retentionDaysForPlan(caps.plan) === exp.days,
  );
}

section("Bug report: live install kickoff (Standard pending) then merchant picks a plan");
for (const plan of PAID) {
  const ctx = await freshShop(false);
  const kickoff = await billing.startStandardSubscriptionIfLive(
    ctx.shopify.admin,
    ctx.domain,
    RETURN_URL,
  );
  check(`kickoff created a pending Standard charge`, Boolean(kickoff?.confirmationUrl));
  const result = await choose(ctx, plan);
  const url = "confirmationUrl" in result ? result.confirmationUrl : "";
  const page = ctx.shopify.chargeByUrl(url);
  check(
    `after kickoff, choose ${plan}: approval page is ${EXPECTED[plan].name}`,
    page?.name === EXPECTED[plan].name && page?.amount === EXPECTED[plan].amount,
    page ? `got ${page.name} $${page.amount} (result=${result.kind})` : `result=${result.kind}`,
  );
  if (page) ctx.shopify.approveByUrl(url);
  await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
  const caps = await storedPlan(ctx.shopId);
  check(`after kickoff, choose ${plan}: stored plan = ${plan}`, caps.plan === plan, caps.plan);
}

section("Cross-contamination: Pro (abandon) -> Plus (abandon) -> Standard in one session");
{
  const ctx = await freshShop(false);
  for (const plan of ["pro", "plus", "standard"] as Paid[]) {
    const result = await choose(ctx, plan);
    const url = "confirmationUrl" in result ? result.confirmationUrl : "";
    const page = ctx.shopify.chargeByUrl(url);
    check(
      `pick ${plan}: approval page is ${EXPECTED[plan].name} $${EXPECTED[plan].amount}`,
      page?.name === EXPECTED[plan].name && page?.amount === EXPECTED[plan].amount,
      page ? `got ${page.name} $${page.amount} (result=${result.kind})` : `result=${result.kind}`,
    );
    const row = db.subs.get(ctx.shopId);
    check(
      `pick ${plan}: pending row planName = ${EXPECTED[plan].name}`,
      row?.planName === EXPECTED[plan].name,
      row?.planName,
    );
  }
  const last = db.subs.get(ctx.shopId);
  ctx.shopify.approveByUrl(last?.confirmationUrl);
  await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
  const caps = await storedPlan(ctx.shopId);
  check(`approve last (standard): stored plan = standard`, caps.plan === "standard", caps.plan);
}

section("Same plan twice reuses the pending charge (no duplicate charge)");
{
  const ctx = await freshShop(false);
  const a = await choose(ctx, "pro");
  const b = await choose(ctx, "pro");
  check("pro twice: second click is kind=pending", b.kind === "pending", b.kind);
  check(
    "pro twice: same approval URL",
    "confirmationUrl" in a && "confirmationUrl" in b && a.confirmationUrl === b.confirmationUrl,
  );
  check("pro twice: only one appSubscriptionCreate", ctx.shopify.createCalls.length === 1);
}

section("Paid -> paid switches (pending keeps current plan; approval stores target)");
for (const from of PAID) {
  for (const to of PAID) {
    if (from === to) continue;
    const ctx = await freshShop(false);
    const first = await choose(ctx, from);
    ctx.shopify.approveByUrl((first as { confirmationUrl: string }).confirmationUrl);
    await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);

    const result = await choose(ctx, to);
    const url = "confirmationUrl" in result ? result.confirmationUrl : "";
    const sent = ctx.shopify.createCalls.at(-1);
    check(
      `${from}->${to}: sends ${EXPECTED[to].name} $${EXPECTED[to].amount} STANDARD`,
      result.kind === "created" &&
        sent?.name === EXPECTED[to].name &&
        sent?.amount === EXPECTED[to].amount &&
        sent?.replacementBehavior === "STANDARD",
      `${result.kind} ${sent?.name}`,
    );
    const during = await storedPlan(ctx.shopId);
    check(
      `${from}->${to}: while pending, shop keeps ${from} caps`,
      during.plan === from && during.productLimit === EXPECTED[from].products,
      `${during.plan} ${during.productLimit}/${during.filterLimit}`,
    );
    // Abandon, then come back to the admin (loader sync).
    await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
    const abandoned = await storedPlan(ctx.shopId);
    check(`${from}->${to}: abandoned keeps ${from}`, abandoned.plan === from, abandoned.plan);
    // Approve.
    ctx.shopify.approveByUrl(url);
    await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
    const after = await storedPlan(ctx.shopId);
    check(
      `${from}->${to}: approved stores ${to} ${EXPECTED[to].products}/${EXPECTED[to].filters}`,
      after.plan === to &&
        after.productLimit === EXPECTED[to].products &&
        after.filterLimit === EXPECTED[to].filters,
      `${after.plan} ${after.productLimit}/${after.filterLimit}`,
    );
  }
}

section("Choosing the active plan again does not charge");
{
  const ctx = await freshShop(false);
  const r = await choose(ctx, "plus");
  ctx.shopify.approveByUrl((r as { confirmationUrl: string }).confirmationUrl);
  await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
  const again = await choose(ctx, "plus");
  check("plus active, choose plus: already_active", again.kind === "already_active", again.kind);
  check("plus active, choose plus: no second create", ctx.shopify.createCalls.length === 1);
}

section("Paid -> Development (cancel) on a development store");
for (const from of PAID) {
  const ctx = await freshShop(true);
  const r = await choose(ctx, from);
  ctx.shopify.approveByUrl((r as { confirmationUrl: string }).confirmationUrl);
  await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
  ctx.allowActiveCancel = true;
  const res = await billing.cancelSubscription(ctx.shopify.admin, ctx.shopId);
  const caps = await storedPlan(ctx.shopId);
  check(
    `${from}->Development (dev store): cancelled, plan free with dev caps 5000/25`,
    res.ok && caps.plan === "free" && caps.productLimit === 5000 && caps.filterLimit === 25,
    `${caps.plan} ${caps.productLimit}/${caps.filterLimit}`,
  );
  check(
    `${from}->Development: Shopify charge cancelled`,
    ctx.shopify.charges.every((c) => c.status !== "ACTIVE"),
  );
}

section("Test flag: development store vs live store");
{
  process.env.BILLING_TEST_MODE = "false";
  const dev = await freshShop(true);
  await choose(dev, "pro");
  check("dev store, BILLING_TEST_MODE=false: charge test=true", dev.shopify.createCalls[0]?.test === true);
  const live = await freshShop(false);
  await choose(live, "pro");
  check("live store, BILLING_TEST_MODE=false: charge test=false (mock only)", live.shopify.createCalls[0]?.test === false);
  const liveCaps = await storedPlan(live.shopId);
  check("live unpaid store gets 0/0, not development caps", liveCaps.productLimit === 0 && liveCaps.filterLimit === 0);
  process.env.BILLING_TEST_MODE = "true";
}

section("Callback mapping: Shopify subscription name -> stored plan");
for (const key of ["standard", "pro", "plus"] as Paid[]) {
  const name = PLANS[key].name;
  check(`planKeyFromName("${name}") = ${key}`, planKeyFromName(name) === key);
  check(`paidPlanKeyFromShopifyName("${name}") = ${key}`, billing.paidPlanKeyFromShopifyName(name) === key);
}
for (const key of PAID) {
  const ctx = await freshShop(false);
  // Simulate Shopify reporting an ACTIVE charge for this plan (e.g. approved elsewhere).
  ctx.shopify.charges.push({
    id: `gid://shopify/AppSubscription/ext-${key}`,
    name: PLANS[key].name,
    amount: PLANS[key].amount,
    currencyCode: "USD",
    interval: "EVERY_30_DAYS",
    trialDays: 0,
    test: true,
    replacementBehavior: "STANDARD",
    status: "ACTIVE",
    confirmationUrl: "",
  });
  await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
  const caps = await storedPlan(ctx.shopId);
  check(`sync with ACTIVE "${PLANS[key].name}" stores ${key}`, caps.plan === key, caps.plan);
  const mirrored = await billing.mirrorAppSubscriptionWebhook(ctx.domain, {
    app_subscription: {
      admin_graphql_api_id: `gid://shopify/AppSubscription/ext-${key}`,
      name: PLANS[key].name,
      status: "ACTIVE",
    },
  });
  const afterHook = await storedPlan(ctx.shopId);
  check(
    `webhook ACTIVE "${PLANS[key].name}" leaves ${key} (GraphQL sync owns ACTIVE)`,
    !mirrored.applied && afterHook.plan === key,
  );
}

// ------------------------------------------------- hardening pass (Items A/B)
type Ctx = Awaited<ReturnType<typeof freshShop>>;
const urlOf = (r: { kind: string }) =>
  "confirmationUrl" in r ? (r as { confirmationUrl: string }).confirmationUrl : "";
const idOfUrl = (ctx: Ctx, url: string) => ctx.shopify.chargeByUrl(url)?.id ?? "";
/** Webhook as the route delivers it: with the admin client unless the token is gone. */
async function hook(ctx: Ctx, id: string, status: string, withAdmin = true) {
  const charge = ctx.shopify.charges.find((c) => c.id === id);
  return billing.mirrorAppSubscriptionWebhook(
    ctx.domain,
    { app_subscription: { admin_graphql_api_id: id, name: charge?.name, status } },
    withAdmin ? { admin: ctx.shopify.admin } : undefined,
  );
}
async function activate(ctx: Ctx, plan: Paid) {
  const r = await choose(ctx, plan);
  ctx.shopify.approveByUrl(urlOf(r));
  await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
  return idOfUrl(ctx, urlOf(r));
}

section("A1. Pending Standard exists, merchant clicks Pro");
for (const source of ["pricing click", "install kickoff"] as const) {
  const ctx = await freshShop(false);
  let standardUrl = "";
  if (source === "install kickoff") {
    const k = await billing.startStandardSubscriptionIfLive(ctx.shopify.admin, ctx.domain, RETURN_URL);
    standardUrl = k?.confirmationUrl ?? "";
  } else {
    standardUrl = urlOf(await choose(ctx, "standard"));
  }
  const standardId = idOfUrl(ctx, standardUrl);
  const pro = await choose(ctx, "pro");
  await flush();
  const proId = idOfUrl(ctx, urlOf(pro));
  const page = ctx.shopify.chargeByUrl(urlOf(pro));
  check(`[${source}] approval page is Findly Pro $19.99`, page?.name === "Findly Pro" && page?.amount === 19.99);
  check(
    `[${source}] exactly one appSubscriptionCancel, for the Standard charge`,
    ctx.shopify.cancelCalls.length === 1 && ctx.shopify.cancelCalls[0].id === standardId,
    JSON.stringify(ctx.shopify.cancelCalls),
  );
  check(`[${source}] no cancel for the Pro charge`, !ctx.shopify.cancelCalls.some((c) => c.id === proId));
  check(
    `[${source}] Standard charge closed at Shopify`,
    ctx.shopify.charges.find((c) => c.id === standardId)?.status === "CANCELLED",
  );
  const row = db.subs.get(ctx.shopId);
  check(
    `[${source}] stored row no longer offers Standard (row is Pro pending)`,
    row?.planName === "Findly Pro" &&
      row?.shopifySubscriptionId === proId &&
      row?.confirmationUrl === urlOf(pro) &&
      row?.confirmationUrl !== standardUrl,
  );
}

section("A2. Pro creation FAILS while Standard is pending");
{
  const ctx = await freshShop(false);
  const standardUrl = urlOf(await choose(ctx, "standard"));
  const standardId = idOfUrl(ctx, standardUrl);
  ctx.shopify.faults.failNextCreate = true;
  const pro = await choose(ctx, "pro");
  await flush();
  check("create failure returns an error", pro.kind === "error", pro.kind);
  check("no cancel attempted", ctx.shopify.cancelCalls.length === 0);
  check(
    "Standard charge still PENDING at Shopify",
    ctx.shopify.charges.find((c) => c.id === standardId)?.status === "PENDING",
  );
  const row = db.subs.get(ctx.shopId);
  check(
    "stored Standard link unchanged",
    row?.shopifySubscriptionId === standardId && row?.confirmationUrl === standardUrl,
  );
  const again = await choose(ctx, "standard");
  check("choosing Standard again reuses its link", again.kind === "pending" && urlOf(again) === standardUrl);
}

section("A3. Cancel of the superseded charge FAILS");
for (const mode of ["userErrors", "throw"] as const) {
  const ctx = await freshShop(false);
  await choose(ctx, "standard");
  const planBefore = (await storedPlan(ctx.shopId)).plan;
  ctx.shopify.faults.cancel = mode;
  const pro = await choose(ctx, "pro");
  await flush();
  const page = ctx.shopify.chargeByUrl(urlOf(pro));
  check(`[cancel ${mode}] still redirects to Findly Pro`, pro.kind === "created" && page?.name === "Findly Pro", pro.kind);
  check(`[cancel ${mode}] cancel was attempted once`, ctx.shopify.cancelCalls.length === 1);
  const planAfter = (await storedPlan(ctx.shopId)).plan;
  check(`[cancel ${mode}] shop plan unchanged (${planBefore})`, planAfter === planBefore, planAfter);
  check(`[cancel ${mode}] stored row is the Pro pending charge`, db.subs.get(ctx.shopId)?.planName === "Findly Pro");
}

section("A4. Pending Pro -> Plus -> Standard");
{
  const ctx = await freshShop(false);
  const proId = idOfUrl(ctx, urlOf(await choose(ctx, "pro")));
  await flush();
  const plusId = idOfUrl(ctx, urlOf(await choose(ctx, "plus")));
  await flush();
  const std = await choose(ctx, "standard");
  await flush();
  const stdId = idOfUrl(ctx, urlOf(std));
  const ids = ctx.shopify.cancelCalls.map((c) => c.id);
  check("cancelled exactly [Pro, Plus] in order", JSON.stringify(ids) === JSON.stringify([proId, plusId]), JSON.stringify(ids));
  check("Standard (latest) not cancelled", !ids.includes(stdId));
  check("final approval page is Findly Standard $11.99", ctx.shopify.chargeByUrl(urlOf(std))?.name === "Findly Standard");
  check("stored row is the Standard pending charge", db.subs.get(ctx.shopId)?.shopifySubscriptionId === stdId);
}

section("A5. Same plan clicked twice");
{
  const ctx = await freshShop(false);
  const a = await choose(ctx, "pro");
  const b = await choose(ctx, "pro");
  await flush();
  check("no cancel", ctx.shopify.cancelCalls.length === 0);
  check("URL reused", b.kind === "pending" && urlOf(a) === urlOf(b));
  check("one charge", ctx.shopify.createCalls.length === 1);
}

section("A6b. Paid -> paid while a switch is pending: no cancel of anything");
{
  const ctx = await freshShop(false);
  await activate(ctx, "standard");
  await choose(ctx, "pro");
  await choose(ctx, "plus");
  await flush();
  check("no appSubscriptionCancel calls while Standard is ACTIVE", ctx.shopify.cancelCalls.length === 0);
  check("shop still on Standard", (await storedPlan(ctx.shopId)).plan === "standard");
}

section("B7. Approved upgrade Standard -> Pro, both webhook orders");
for (const order of ["ACTIVE(Pro) then CANCELLED(Standard)", "CANCELLED(Standard) then ACTIVE(Pro)"] as const) {
  const ctx = await freshShop(false);
  const standardId = await activate(ctx, "standard");
  const proUrl = urlOf(await choose(ctx, "pro"));
  const proId = idOfUrl(ctx, proUrl);
  ctx.shopify.approveByUrl(proUrl); // Shopify: Standard CANCELLED, Pro ACTIVE
  const seen: string[] = [];
  const snap = async () => {
    const c = await storedPlan(ctx.shopId);
    seen.push(`${c.plan} ${c.productLimit}/${c.filterLimit}`);
  };
  // Worst case: webhooks arrive before the merchant's browser hits the return URL.
  const steps =
    order === "ACTIVE(Pro) then CANCELLED(Standard)"
      ? [() => hook(ctx, proId, "ACTIVE"), () => hook(ctx, standardId, "CANCELLED")]
      : [() => hook(ctx, standardId, "CANCELLED"), () => hook(ctx, proId, "ACTIVE")];
  for (const step of steps) {
    await step();
    await snap();
    await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId); // queued worker job
    await snap();
  }
  const final = await storedPlan(ctx.shopId);
  check(
    `[${order}] ends on Pro 1000/15, 180-day analytics`,
    final.plan === "pro" && final.productLimit === 1000 && final.filterLimit === 15 && retentionDaysForPlan(final.plan) === 180,
    `${final.plan} ${final.productLimit}/${final.filterLimit}`,
  );
  check(
    `[${order}] never free or 0/0 at any step`,
    seen.every((s) => !s.startsWith("free") && !s.endsWith(" 0/0")),
    seen.join(" -> "),
  );
}

section("B8. CANCELLED webhook for a superseded pending charge");
{
  const ctx = await freshShop(false);
  const standardId = idOfUrl(ctx, urlOf(await choose(ctx, "standard")));
  const pro = await choose(ctx, "pro");
  await flush();
  const before = { ...db.subs.get(ctx.shopId) };
  const res = await hook(ctx, standardId, "CANCELLED");
  const after = db.subs.get(ctx.shopId);
  check("[no active plan] webhook ignored", !res.applied);
  check(
    "[no active plan] stored Pro pending row unchanged",
    after?.shopifySubscriptionId === before.shopifySubscriptionId &&
      after?.status === "PENDING" &&
      after?.confirmationUrl === urlOf(pro),
  );
}
{
  const ctx = await freshShop(false);
  const standardId = await activate(ctx, "standard");
  const p1 = idOfUrl(ctx, urlOf(await choose(ctx, "pro")));
  await choose(ctx, "plus");
  const res = await hook(ctx, p1, "CANCELLED");
  const caps = await storedPlan(ctx.shopId);
  check("[Standard active] webhook ignored", !res.applied);
  check(
    "[Standard active] plan, caps and row unchanged",
    caps.plan === "standard" && caps.productLimit === 200 && db.subs.get(ctx.shopId)?.shopifySubscriptionId === standardId,
  );
}

section("B9. Genuine cancellation of the current subscription, no replacement");
{
  const ctx = await freshShop(false);
  const proId = await activate(ctx, "pro");
  ctx.shopify.charges.find((c) => c.id === proId)!.status = "CANCELLED";
  const res = await hook(ctx, proId, "CANCELLED");
  const caps = await storedPlan(ctx.shopId);
  const row = db.subs.get(ctx.shopId);
  check("webhook demotes directly (no worker needed)", res.applied);
  check("shop is free", caps.plan === "free" && findShop({ id: ctx.shopId })?.plan === "free", caps.plan);
  check("row CANCELLED, subscription id cleared", row?.status === "CANCELLED" && row?.shopifySubscriptionId === null);
  await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
  check("later sync keeps free", (await storedPlan(ctx.shopId)).plan === "free");
}
{
  const ctx = await freshShop(false);
  const proId = await activate(ctx, "pro");
  ctx.shopify.charges.find((c) => c.id === proId)!.status = "CANCELLED";
  const res = await hook(ctx, proId, "CANCELLED", false);
  check("B9b. no admin client (token gone): webhook demotes directly", res.applied && (await storedPlan(ctx.shopId)).plan === "free");
}
for (const mode of ["errors", "throw"] as const) {
  const ctx = await freshShop(false);
  const proId = await activate(ctx, "pro");
  ctx.shopify.charges.find((c) => c.id === proId)!.status = "CANCELLED";
  ctx.shopify.faults.activeSubs = mode;
  const res = await hook(ctx, proId, "CANCELLED");
  ctx.shopify.faults.activeSubs = "ok";
  check(`B9c. activeSubscriptions lookup ${mode}: webhook defers, shop keeps pro`, !res.applied && (await storedPlan(ctx.shopId)).plan === "pro");
  await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
  check(`B9c. [${mode}] queued sync then demotes`, (await storedPlan(ctx.shopId)).plan === "free");
}
{
  const ctx = await freshShop(false);
  const standardId = await activate(ctx, "standard");
  const proUrl = urlOf(await choose(ctx, "pro"));
  ctx.shopify.approveByUrl(proUrl); // Standard CANCELLED, Pro ACTIVE at Shopify
  const res = await hook(ctx, standardId, "CANCELLED");
  check("B9d. replacement ACTIVE: webhook defers, shop never free", !res.applied && (await storedPlan(ctx.shopId)).plan === "standard");
}

section("A7. Superseded charge approved in another tab before the re-check");
{
  const ctx = await freshShop(false);
  const standardUrl = urlOf(await choose(ctx, "standard"));
  const standardId = idOfUrl(ctx, standardUrl);
  ctx.shopify.faults.beforeSavedLookup = (id) => {
    if (id === standardId && ctx.shopify.cancelCalls.length === 0) ctx.shopify.approveByUrl(standardUrl);
  };
  await choose(ctx, "pro");
  await flush();
  ctx.shopify.faults.beforeSavedLookup = null;
  check(
    "no appSubscriptionCancel for the just-approved Standard charge",
    !ctx.shopify.cancelCalls.some((c) => c.id === standardId),
    JSON.stringify(ctx.shopify.cancelCalls),
  );
  check("Standard charge still ACTIVE at Shopify", ctx.shopify.charges.find((c) => c.id === standardId)?.status === "ACTIVE");
}
{
  const ctx = await freshShop(false);
  const standardId = idOfUrl(ctx, urlOf(await choose(ctx, "standard")));
  const res = await hook(ctx, standardId, "DECLINED");
  check("declined pending charge (no active plan) still demotes locally", res.applied && (await storedPlan(ctx.shopId)).plan === "free");
}

section("B10. DECLINED / EXPIRED of a pending charge while a plan is active");
for (const status of ["DECLINED", "EXPIRED"] as const) {
  const ctx = await freshShop(false);
  const plusId = await activate(ctx, "plus");
  const pendingId = idOfUrl(ctx, urlOf(await choose(ctx, "pro")));
  ctx.shopify.charges.find((c) => c.id === pendingId)!.status = status;
  const res = await hook(ctx, pendingId, status);
  await billing.syncActiveSubscriptions(ctx.shopify.admin, ctx.shopId);
  const caps = await storedPlan(ctx.shopId);
  const row = db.subs.get(ctx.shopId);
  check(`[${status}] webhook ignored`, !res.applied);
  check(
    `[${status}] Plus untouched (5000/40, row is Plus ACTIVE)`,
    caps.plan === "plus" && caps.productLimit === 5000 && caps.filterLimit === 40 &&
      row?.shopifySubscriptionId === plusId && row?.status === "ACTIVE",
    `${caps.plan} ${caps.productLimit}/${caps.filterLimit}`,
  );
}

section("A6. No ACTIVE subscription is ever cancelled by a plan switch");
{
  await flush();
  const offenders = allContexts
    .filter((c) => !c.allowActiveCancel)
    .flatMap((c) => c.shopify.cancelCalls.filter((x) => x.statusAtCall === "ACTIVE").map((x) => `${c.domain}:${x.id}`));
  const total = allContexts.filter((c) => !c.allowActiveCancel).reduce((n, c) => n + c.shopify.cancelCalls.length, 0);
  check(
    `across ${allContexts.length - allContexts.filter((c) => c.allowActiveCancel).length} switching shops (${total} cancel calls), none hit an ACTIVE charge`,
    offenders.length === 0,
    offenders.join(", "),
  );
}

console.log(`\n${failCount === 0 ? "ALL PASS" : "FAILURES"}: ${passCount} passed, ${failCount} failed`);
process.exit(failCount === 0 ? 0 : 1);
