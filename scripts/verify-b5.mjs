/**
 * B5 gate: launch E2E QA (A12 collection filters + search + billing + compliance).
 * Usage: npm run verify:b5
 */
import "tsx/esm";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPrismaClient } from "./prisma-runtime.mjs";
import { log } from "./terminal-log.mjs";
import { seedFilterConfig } from "./seed-filter-config.mjs";

const SHOP_A = "b5-verify.myshopify.com";
const SHOP_B = "b5-other.myshopify.com";
const COL_A = "gid://shopify/Collection/51001";
const COL_B = "gid://shopify/Collection/51002";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const prisma = createPrismaClient();

function fail(message) {
  throw new Error(message);
}

function read(relPath) {
  return readFileSync(join(ROOT, relPath), "utf8");
}

function titles(result) {
  return (result.data?.products ?? []).map((p) => p.title).sort();
}

function assertThemeSeoAndUi() {
  const filterJs = read("extensions/smart-filter/assets/smart-filter.js");
  const filterCss = read("extensions/smart-filter/assets/smart-filter.css");
  const collectionLiquid = read(
    "extensions/smart-filter/blocks/collection-filters.liquid",
  );
  const searchLiquid = read(
    "extensions/smart-filter/blocks/product-search.liquid",
  );
  const searchJs = read("extensions/smart-filter/assets/smart-filter-search.js");
  const searchCss = read(
    "extensions/smart-filter/assets/smart-filter-search.css",
  );
  const toml = read("shopify.app.toml");
  const shopifyServer = read("app/shopify.server.ts");
  const billing = read("app/services/billing.server.ts");
  const uninstall = read("app/routes/webhooks.app.uninstalled.tsx");
  const dataRequest = read("app/routes/webhooks.customers.data_request.tsx");
  const customerRedact = read("app/routes/webhooks.customers.redact.tsx");
  const shopRedact = read("app/routes/webhooks.shop.redact.tsx");
  const compliance = read("app/services/compliance.server.ts");

  if (!filterJs.includes('HASH_KEY = "sf"')) {
    fail("smart-filter.js missing HASH_KEY sf");
  }
  if (!filterJs.includes("pathname + url.search")) {
    fail("writeHash must keep pathname+search (hash-only filter state)");
  }
  if (/history\.(push|replace)State[\s\S]{0,200}\?sf=/.test(filterJs)) {
    fail("filter state must not be written as ?sf= query params");
  }
  if (!filterJs.includes("ensureThemeBridgeStyles")) {
    fail("smart-filter.js must inject global theme-bridge CSS for layout + hidden cards");
  }
  if (!filterJs.includes("setCardHidden")) {
    fail("smart-filter.js must hide product cards with inline display:none !important");
  }
  if (!filterJs.includes("bindNativeFacetGuard")) {
    fail("smart-filter.js must neutralize native Dawn/Horizon facet forms");
  }
  if (!filterJs.includes("stripNativeCollectionParams")) {
    fail("smart-filter.js must strip native filter.v.* URL params so Findly AJAX owns the grid");
  }
  if (!filterJs.includes("sorting-filter")) {
    fail("smart-filter.js must hide Horizon .sorting-filter chrome");
  }
  if (!filterJs.includes("isFragileLayoutHost")) {
    fail("smart-filter.js must avoid reparenting Horizon results-list");
  }
  if (!filterJs.includes("hasPersistableHashState")) {
    fail("smart-filter.js must not write #sf=sortmanual when only default sort is set");
  }
  if (!filterJs.includes("watchThemeGrid")) {
    fail("smart-filter.js must re-apply visibility when Horizon/Dawn re-renders the grid");
  }
  if (!filterJs.includes("closestGridHost")) {
    fail("closestProductCard must walk the real product grid, not a fat .product-grid wrapper");
  }
  if (!filterJs.includes("isBareProductLink") || !filterJs.includes("product-card")) {
    fail("closestProductCard must keep Horizon product-card hosts, not title links");
  }
  if (!filterJs.includes("isLikelyProductCard(viaSel)") && !filterJs.includes("isLikelyProductCard(node)")) {
    fail("closestProductCard must reject fat grid wrappers so each product can hide");
  }
  if (!filterJs.includes("sf-sort-host")) {
    fail("Findly sort must mount in an owned host, not theme facet chrome");
  }
  if (
    !read("app/services/proxy-signature.server.ts").includes(
      "hmacMessageFromRawQueryEncoded",
    )
  ) {
    fail("app proxy HMAC must also accept encoded query signatures");
  }
  if (!read("app/routes/apps.smart-filter.filters.tsx").includes("private, no-store")) {
    fail("filter proxy responses must not be publicly cached");
  }
  if (!filterJs.includes("facets-form-component")) {
    fail("smart-filter.js must lift/hide Horizon facets-form-component");
  }
  if (!filterJs.includes("facets-form") || !filterJs.includes("facet-filters-form")) {
    fail("smart-filter.js must recognize Horizon/Dawn native facet hosts");
  }
  const themeCompat = read("extensions/smart-filter/assets/smart-filter-theme.js");
  if (!themeCompat.includes("discoverAnyThemeGrid")) {
    fail("smart-filter-theme.js must discover product grids on any theme");
  }
  const gridJs = read("extensions/smart-filter/assets/smart-filter-grid.js");
  if (!gridJs.includes("liftFragileLayout") || !gridJs.includes("findly-card-tray") || !gridJs.includes("resolveCardHost") || !gridJs.includes("sweepHostOrphans")) {
    fail("smart-filter-grid.js must tray-hide unmatched cards on any theme without leaking titles");
  }
  if (!gridJs.includes("PRODUCT_GRID_START_CSS") || !gridJs.includes("justify-content:start")) {
    fail("smart-filter-grid.js must left-align leftover filtered cards in a product grid");
  }
  if (gridJs.includes("minmax(11rem,1fr)")) {
    fail("smart-filter-grid.js must not override theme product-card grid columns");
  }
  /* Gated ?findly_debug=1 console helpers are allowed; always-on dumps are not. */
  if (gridJs.includes("__FINDLY_DUMP") || gridJs.includes("__FINDLY_LOGS")) {
    fail("smart-filter-grid.js must not ship always-on storefront debug dumps");
  }
  if (
    gridJs.includes("function findlyLog") &&
    !gridJs.includes("findly_debug=1")
  ) {
    fail("findlyLog must be gated behind ?findly_debug=1");
  }
  if (!gridJs.includes("fillMissingFilterCards") || !gridJs.includes("findly-grid-empty")) {
    fail("smart-filter-grid.js must import off-page matches and show a grid empty state");
  }
  if (!gridJs.includes("shouldTakeOverThemeCards") || !gridJs.includes("keep-theme-cards")) {
    fail("smart-filter-grid.js must keep native theme product cards unless a filter is active");
  }
  if (!gridJs.includes("markGridTakeover") || !gridJs.includes("_keepThemeCards")) {
    fail("Clear All must keep the Findly product grid after a filter session");
  }
  if (!gridJs.includes("resolveOuterThemeCard") || !gridJs.includes("isInnerCardSlice")) {
    fail("smart-filter-grid.js must move outer theme cards only, never title links");
  }
  if (!filterCss.includes("findly-grid-busy-overlay")) {
    fail("smart-filter.css must show a product-grid loader while filters fetch");
  }
  if (
    !gridJs.includes("GRID_BUSY_CSS") ||
    !gridJs.includes("findly-grid-busy-overlay") ||
    !gridJs.includes("data-findly-skel") ||
    !gridJs.includes("findly-grid-skel-img") ||
    !gridJs.includes("bootEarlyGridBusy")
  ) {
    fail("smart-filter-grid.js must show product-grid skeletons while filters fetch");
  }
  if (!filterCss.includes("findly-grid-skel-img")) {
    fail("smart-filter.css must style product-grid skeleton cards");
  }
  if (
    !searchJs.includes("renderSearchSkeletons") ||
    !searchCss.includes("sf-search-skel-img")
  ) {
    fail("product search must show result skeletons while fetching");
  }
  if (!filterJs.includes("syncProductGrid")) {
    fail("smart-filter.js must expose syncProductGrid so companions can hide cards without leaking titles");
  }
  if (!themeCompat.includes("hideNativeChromeHeuristic")) {
    fail("smart-filter-theme.js must hide native filter chrome without theme-specific class lists only");
  }
  if (!collectionLiquid.includes("smart-filter-grid.min.js")) {
    fail("collection-filters.liquid must load smart-filter-grid.min.js");
  }
  if (!collectionLiquid.includes("smart-filter-theme.min.js")) {
    fail("collection-filters.liquid must load smart-filter-theme.min.js");
  }
  if (!collectionLiquid.includes("smart-filter-privacy.min.js")) {
    fail("collection-filters.liquid must load smart-filter-privacy.min.js");
  }
  const privacyJs = read(
    "extensions/smart-filter/assets/smart-filter-privacy.js",
  );
  if (
    !privacyJs.includes("consent-tracking-api") ||
    !privacyJs.includes("analyticsProcessingAllowed") ||
    !privacyJs.includes("visitorConsentCollected")
  ) {
    fail("smart-filter-privacy.js must gate analytics on Customer Privacy API");
  }
  if (
    !filterJs.includes("__FINDLY_PRIVACY") ||
    !searchJs.includes("__FINDLY_PRIVACY")
  ) {
    fail("filter and search widgets must send analytics through __FINDLY_PRIVACY");
  }
  if (
    /localStorage\.setItem\(\s*["']findly:vid["']/.test(filterJs) ||
    /localStorage\.setItem\(\s*["']findly:vid["']/.test(searchJs)
  ) {
    fail("findly:vid must not be written outside the privacy helper");
  }
  if (!searchLiquid.includes("smart-filter-privacy.min.js")) {
    fail("product-search.liquid must load smart-filter-privacy.min.js");
  }
  if (
    collectionLiquid.includes("instant-search.min.js") ||
    collectionLiquid.includes("instant-search.css")
  ) {
    fail("collection-filters.liquid must not load instant-search");
  }
  if (!collectionLiquid.includes('"stylesheet": "smart-filter.min.css"')) {
    fail("collection-filters.liquid schema stylesheet must be smart-filter.min.css");
  }
  const embedLiquid = read(
    "extensions/smart-filter/blocks/collection-filters-embed.liquid",
  );
  if (!embedLiquid.includes("smart-filter-grid.min.js")) {
    fail("collection-filters-embed.liquid must load smart-filter-grid.min.js");
  }
  if (!embedLiquid.includes("smart-filter-theme.min.js")) {
    fail("collection-filters-embed.liquid must load smart-filter-theme.min.js");
  }
  if (!embedLiquid.includes("smart-filter-privacy.min.js")) {
    fail("collection-filters-embed.liquid must load smart-filter-privacy.min.js");
  }
  if (!embedLiquid.includes("smart-filter.min.js")) {
    fail("collection-filters-embed.liquid must load smart-filter.min.js from Liquid");
  }
  if (
    embedLiquid.includes("instant-search.min.js") ||
    embedLiquid.includes("instant-search.css")
  ) {
    fail("collection-filters-embed.liquid must not load instant-search");
  }
  const embedSchemaStart = embedLiquid.indexOf("{% schema %}");
  const embedSchema = embedSchemaStart === -1 ? "" : embedLiquid.slice(embedSchemaStart);
  if (
    /"stylesheet"\s*:/.test(embedSchema) ||
    /"javascript"\s*:/.test(embedSchema)
  ) {
    fail(
      "collection-filters-embed.liquid must omit schema stylesheet/javascript so body target does not inject assets on every page",
    );
  }
  const embedGuard = embedLiquid.indexOf(
    "{% if request.page_type == 'collection' or request.page_type == 'search' %}",
  );
  const embedFirstLink = embedLiquid.indexOf("<link ");
  const embedFirstScriptSrc = embedLiquid.indexOf("<script src=");
  if (embedGuard === -1 || embedFirstLink === -1 || embedFirstScriptSrc === -1) {
    fail("collection-filters-embed.liquid missing page_type guard or assets");
  }
  if (embedFirstLink < embedGuard || embedFirstScriptSrc < embedGuard) {
    fail(
      "collection-filters-embed.liquid must load <link> and <script src> inside the collection/search page_type guard",
    );
  }
  // Instant search app embed retired — skip instant-search.js behavior checks.
  if (!filterCss.includes("max-width: 320px") && !filterCss.includes("max-width: 280px")) {
    fail("smart-filter.css sidebar must use px (Dawn 10px rem would shrink 18rem to 180px)");
  }
  if (
    !filterCss.includes(".sf-price-field input[type=\"number\"]") ||
    !/\.sf-price-field input\[type=["']number["']\][^{]*\{[^}]*padding:\s*8px 10px/.test(
      filterCss.replace(/\s+/g, " "),
    )
  ) {
    fail("price inputs must use px padding (Dawn 10px rem would crush 0.5rem to 5px)");
  }
  if (!filterCss.includes(".sf-slider") || !/\.sf-slider[^{]*\{[^}]*height:\s*27px/.test(filterCss.replace(/\s+/g, " "))) {
    fail("price slider host height must use px, not rem");
  }
  if (!filterJs.includes("renderChips") || !filterJs.includes("clearFilters")) {
    fail("theme missing chips or clear filters");
  }
  if (!filterCss.includes("min-width: 375px")) {
    fail("smart-filter.css missing 375px mobile breakpoint");
  }
  if (
    !/smart-filter--left/.test(filterCss) ||
    !/smart-filter--right/.test(filterCss) ||
    !/smart-filter--top/.test(filterCss)
  ) {
    fail("CSS missing left|right|top position classes");
  }
  if (!collectionLiquid.includes('templates": ["collection", "search"]')) {
    fail("collection-filters block must enable collection + search templates");
  }
  if (!searchLiquid.includes("data-empty") || !searchJs.includes("data-empty")) {
    fail("product-search empty state markers missing");
  }
  if (!searchCss.includes(".smart-filter-search")) {
    fail("search CSS must be scoped under .smart-filter-search");
  }

  for (const topic of [
    "customers/data_request",
    "customers/redact",
    "shop/redact",
    "app/uninstalled",
  ]) {
    if (!toml.includes(topic)) {
      fail(`shopify.app.toml missing webhook topic ${topic}`);
    }
  }
  if (!toml.includes('api_version = "2026-07"')) {
    fail("shopify.app.toml webhook api_version must be 2026-07");
  }
  if (!shopifyServer.includes("ApiVersion.July26")) {
    fail("shopify.server.ts must use ApiVersion.July26 (2026-07)");
  }
  if (/apiVersion:\s*ApiVersion\.October25/.test(shopifyServer)) {
    fail("shopify.server.ts still targets ApiVersion.October25");
  }
  if (
    (!uninstall.includes("softUninstallShop") &&
      !uninstall.includes("markShopUninstalled") &&
      !uninstall.includes("processAppUninstalled")) ||
    uninstall.includes("ensureShopPurged")
  ) {
    fail(
      "app/uninstalled must soft-offboard (softUninstallShop / processAppUninstalled), not ensureShopPurged",
    );
  }
  if (
    (!compliance.includes("softUninstallShop") &&
      !compliance.includes("markShopUninstalled")) ||
    !compliance.includes("uninstalledAt")
  ) {
    fail(
      "compliance.server.ts must softUninstallShop / markShopUninstalled / set uninstalledAt on uninstall",
    );
  }
  // I-4: uninstall must demote local paid mirror; reinstall rebuilds from Shopify.
  if (!compliance.includes("applyLocalFreePlan")) {
    fail(
      "I-4: softUninstallShop must applyLocalFreePlan (no stale ACTIVE after uninstall)",
    );
  }
  if (!compliance.includes("webhookDelivery.deleteMany")) {
    fail("I-3: purgeShopData must delete WebhookDelivery rows by shopDomain");
  }
  if (
    !billing.includes("reconcileBillingFromShopify") ||
    !shopifyServer.includes("reconcileBillingFromShopify")
  ) {
    fail(
      "I-4: reconcileBillingFromShopify must exist and run from afterAuth",
    );
  }
  const appLayout = read("app/routes/app.tsx");
  if (!appLayout.includes("reconcileBillingFromShopify")) {
    fail("I-4: app.tsx must reconcileBillingFromShopify before kickoff");
  }
  if (!shopRedact.includes("ensureShopPurged")) {
    fail("shop/redact must ensureShopPurged (not enqueue-only)");
  }
  if (
    !compliance.includes("ensureShopPurged") ||
    !compliance.includes("webhook will 5xx so Shopify retries") ||
    compliance.includes("running inline purge")
  ) {
    fail(
      "compliance.server.ts must queue shop.cleanup and rethrow on enqueue failure (no inline purge)",
    );
  }
  if (
    customerRedact.includes("runSyncJobInline") ||
    customerRedact.includes("fire-and-forget inline")
  ) {
    fail(
      "customers/redact must not runSyncJobInline on enqueue failure (5xx for Shopify retry)",
    );
  }
  if (
    compliance.includes("timeoutMs: 800") ||
    customerRedact.includes("timeoutMs: 800") ||
    read("app/routes/webhooks.app_subscriptions.update.tsx").includes(
      "timeoutMs: 800",
    )
  ) {
    fail(
      "shop/redact, customers/redact, and billing webhooks must use the shared enqueue ack budget (no timeoutMs: 800)",
    );
  }
  const subscriptionsUpdate = read(
    "app/routes/webhooks.app_subscriptions.update.tsx",
  );
  if (
    subscriptionsUpdate.includes("runSyncJobInline") ||
    subscriptionsUpdate.includes("fire-and-forget inline")
  ) {
    fail(
      "app_subscriptions/update must not runSyncJobInline on enqueue failure (5xx for Shopify retry)",
    );
  }
  // Rule 7 / I-2: purgeShopData must refuse reinstalled shops (offline Session present).
  const purgeFnMatch = compliance.match(
    /export async function purgeShopData[\s\S]*?(?=export async function ensureShopPurged)/,
  );
  const purgeFn = purgeFnMatch?.[0] ?? "";
  const offlineGuards = (purgeFn.match(/isOnline:\s*false/g) || []).length;
  if (
    !purgeFn ||
    !purgeFn.includes("reinstalled_or_active") ||
    offlineGuards < 2
  ) {
    fail(
      "I-2: purgeShopData must re-check offline Session (≥2) and skip reinstalled_or_active shops",
    );
  }
  if (
    !compliance.includes('path: ["shop"]') ||
    !compliance.includes("queueJob.deleteMany") ||
    !compliance.includes("cacheGeneration.deleteMany") ||
    !compliance.includes("catalogCacheKey") ||
    !compliance.includes("configCacheKey")
  ) {
    fail(
      "purgeShopData must delete QueueJob by payload.shop and CacheGeneration catalog:/config: keys",
    );
  }
  if (!dataRequest.includes("logComplianceEvent")) {
    fail("customers/data_request must log compliance (not a stub)");
  }
  if (
    !dataRequest.includes("tryRecordWebhookDelivery") ||
    !dataRequest.includes("webhookDeliveryExists")
  ) {
    fail("customers/data_request must dedupe via WebhookDelivery");
  }
  if (!customerRedact.includes("ackWebhookBatch")) {
    fail(
      "customers/redact must ack via ackWebhookBatch (job + delivery in one commit)",
    );
  }
  if (
    !shopRedact.includes("tryRecordWebhookDelivery") ||
    !shopRedact.includes("webhookDeliveryExists")
  ) {
    fail("shop/redact must dedupe via WebhookDelivery");
  }
  const scopesUpdate = read("app/routes/webhooks.app.scopes_update.tsx");
  if (
    !scopesUpdate.includes("tryRecordWebhookDelivery") ||
    !scopesUpdate.includes("webhookDeliveryExists")
  ) {
    fail("app/scopes_update must dedupe via WebhookDelivery");
  }
  const catalogAction = read("app/services/webhook-action.server.ts");
  if (
    !catalogAction.includes("ackWebhookBatch") ||
    !catalogAction.includes("resolveCatalogWebhookDeliveryId") ||
    catalogAction.includes("webhookDeliveryExists")
  ) {
    fail(
      "catalogWebhookAction must ack via ackWebhookBatch (one commit per burst, no pre-SELECT)",
    );
  }
  const deliveryHelpers = read("app/services/webhook-delivery.server.ts");
  if (/\brandomUUID\s*\(/.test(deliveryHelpers)) {
    fail("webhook-delivery.server.ts must not use randomUUID for delivery ids");
  }
  if (!customerRedact.includes("compliance.customersRedact")) {
    fail("customers/redact must enqueue compliance.customersRedact");
  }
  if (/await\s+scrubCustomerData/.test(customerRedact)) {
    fail(
      "customers/redact must not await scrubCustomerData on the request path",
    );
  }
  if (!compliance.includes("scrubCustomerData")) {
    fail("compliance.server.ts missing scrubCustomerData");
  }
  if (compliance.includes("randomUUID()")) {
    fail(
      "logComplianceEvent must not fall back to randomUUID (stable webhook id / hash only)",
    );
  }
  if (!compliance.includes("purgeShopData")) {
    fail("compliance.server.ts missing purgeShopData");
  }
  if (!billing.includes("appSubscriptionCreate")) {
    fail("billing.server.ts missing Shopify Billing API appSubscriptionCreate");
  }
  // B-1: query Shopify activeSubscriptions before create; stop same ACTIVE plan.
  if (
    !billing.includes("fetchActiveSubscriptions") ||
    !billing.includes("decideChargeFromActiveSubscriptions")
  ) {
    fail(
      "B-1: billing must fetchActiveSubscriptions + decideChargeFromActiveSubscriptions before create",
    );
  }
  if (
    !billing.includes("stop_same_plan") ||
    !billing.includes("already_active") ||
    !billing.includes("stop_any_active")
  ) {
    fail(
      "B-1: must stop kickoff on any ACTIVE and Pricing on same-plan ACTIVE (already_active)",
    );
  }
  if (!billing.includes("replace_other_plan")) {
    fail(
      "B-1: Standard↔Pro switch must allow create via replace_other_plan (replacementBehavior)",
    );
  }
  if (!billing.includes("startStandardSubscriptionIfLive") || !billing.includes("partnerDevelopment")) {
    fail("billing.server.ts missing live-install Standard charge or development unlock");
  }
  // D-2 / D-3 / D-4 data + caching checklist.
  if (
    !billing.includes("logBillingAudit") ||
    !billing.includes("[billing-audit]")
  ) {
    fail("D-4: billing.server.ts must logBillingAudit for create/sync/cancel/demote");
  }
  if (
    !billing.includes("limitsGraceUntil") ||
    !billing.includes("resolveCapsWithGrace") ||
    !billing.includes("LIMITS_GRACE_MS")
  ) {
    fail("D-3: billing must retain paid limits via limitsGraceUntil / resolveCapsWithGrace");
  }
  if (
    !billing.includes("findShopByIdFresh") ||
    !read("app/lib/shop-cache.server.ts").includes("findShopByIdFresh")
  ) {
    fail("D-2: resolvePlanCaps/loadPlanLimits must use findShopByIdFresh (DB, not process cache)");
  }
  if (!read("prisma/schema.prisma").includes("limitsGraceUntil")) {
    fail("D-3: Subscription.limitsGraceUntil must exist in schema");
  }
  if (!billing.includes("shopPlanDisplayName") || !billing.includes("isDevelopmentStoreAccess")) {
    fail("billing.server.ts missing Development vs live unpaid display helpers");
  }
  const plansConstants = read("app/constants/plans.ts");
  if (!plansConstants.includes("planDisplayName") || !plansConstants.includes("LIVE_UNPAID_PLAN_LABEL")) {
    fail("plans.ts must distinguish Development (partner stores) from live unpaid");
  }
  if (
    !plansConstants.includes("productLimit: 200") ||
    !plansConstants.includes("productLimit: 1000") ||
    !plansConstants.includes("productLimit: 5000") ||
    !plansConstants.includes("filterLimit: 40") ||
    !plansConstants.includes("11.99") ||
    !plansConstants.includes("19.99") ||
    !plansConstants.includes("34.99")
  ) {
    fail("plans.ts missing Standard 11.99 / Pro 19.99 / Plus 34.99 caps / price");
  }
}

async function cleanup() {
  await prisma.session.deleteMany({
    where: { shop: { in: [SHOP_A, SHOP_B] } },
  });
  await prisma.shop.deleteMany({
    where: { domain: { in: [SHOP_A, SHOP_B] } },
  });
  await prisma.queueJob.deleteMany({
    where: {
      OR: [
        { payload: { path: ["shop"], equals: SHOP_A } },
        { payload: { path: ["shop"], equals: SHOP_B } },
      ],
    },
  });
  await prisma.cacheGeneration.deleteMany({
    where: {
      key: {
        in: [
          `catalog:${SHOP_A}`,
          `config:${SHOP_A}`,
          `catalog:${SHOP_B}`,
          `config:${SHOP_B}`,
        ],
      },
    },
  });
  await prisma.webhookDelivery.deleteMany({
    where: { shopDomain: { in: [SHOP_A, SHOP_B] } },
  });
}

async function upsertProduct(shopId, product) {
  await prisma.productFacet.upsert({
    where: {
      shopId_productGid: { shopId, productGid: product.productGid },
    },
    create: {
      shopId,
      ...product,
    },
    update: {
      handle: product.handle,
      title: product.title,
      vendor: product.vendor,
      productType: product.productType,
      tags: product.tags,
      options: product.options,
      priceMin: product.priceMin,
      priceMax: product.priceMax,
      available: product.available,
      status: product.status,
      metafields: product.metafields,
    },
  });
}

async function seed() {
  const shopA = await prisma.shop.upsert({
    where: { domain: SHOP_A },
    create: { domain: SHOP_A, plan: "free" },
    update: { uninstalledAt: null, plan: "free" },
  });
  const shopB = await prisma.shop.upsert({
    where: { domain: SHOP_B },
    create: { domain: SHOP_B, plan: "free" },
    update: { uninstalledAt: null, plan: "free" },
  });

  const filterFields = {
    enabled: true,
    enablePrice: true,
    enableAvailability: true,
    enableVendor: true,
    enableProductType: true,
    enableTags: true,
    enableOptions: true,
  };

  for (const collectionGid of ["", COL_A]) {
    await seedFilterConfig(prisma, shopA.id, {
      collectionGid,
      ...filterFields,
    });
  }

  await seedFilterConfig(prisma, shopA.id, {
    collectionGid: COL_B,
    ...filterFields,
    enabled: false,
  });

  await prisma.appSettings.upsert({
    where: { shopId: shopA.id },
    create: {
      shopId: shopA.id,
      widgetPosition: "left",
      showProductCounts: true,
      collapseByDefault: true,
      searchFields: ["title", "vendor", "productType", "tags"],
    },
    update: {
      widgetPosition: "left",
      showProductCounts: true,
      collapseByDefault: true,
    },
  });

  await prisma.metafieldMapping.createMany({
    data: [
      {
        shopId: shopA.id,
        namespace: "custom",
        key: "material",
        displayLabel: "Material",
        filterType: "LIST",
        enabled: true,
        sortOrder: 0,
      },
      {
        shopId: shopA.id,
        namespace: "custom",
        key: "length",
        displayLabel: "Length",
        filterType: "RANGE",
        enabled: true,
        sortOrder: 1,
      },
    ],
  });

  const productsA = [
    {
      productGid: "gid://shopify/Product/9505001",
      handle: "blue-tee",
      title: "Blue Tee",
      vendor: "Acme",
      productType: "Apparel",
      tags: ["summer"],
      options: { Size: ["M"], Color: ["Blue"] },
      priceMin: 20,
      priceMax: 20,
      available: true,
      status: "ACTIVE",
      imageUrl: null,
      metafields: { "custom.material": "Cotton", "custom.length": "10" },
    },
    {
      productGid: "gid://shopify/Product/9505002",
      handle: "red-jacket",
      title: "Red Jacket",
      vendor: "Northwind",
      productType: "Outerwear",
      tags: ["winter"],
      options: { Size: ["L"], Color: ["Red"] },
      priceMin: 80,
      priceMax: 80,
      available: false,
      status: "ACTIVE",
      imageUrl: null,
      metafields: { "custom.material": "Wool", "custom.length": "40" },
    },
    {
      productGid: "gid://shopify/Product/9505003",
      handle: "draft-tee",
      title: "Draft Tee",
      vendor: "Acme",
      productType: "Apparel",
      tags: ["summer"],
      options: {},
      priceMin: 10,
      priceMax: 10,
      available: false,
      status: "DRAFT",
      imageUrl: null,
      metafields: {},
    },
  ];

  for (const product of productsA) {
    await upsertProduct(shopA.id, product);
  }

  await prisma.collectionMembership.createMany({
    data: [
      {
        shopId: shopA.id,
        collectionGid: COL_A,
        productGid: "gid://shopify/Product/9505001",
      },
      {
        shopId: shopA.id,
        collectionGid: COL_B,
        productGid: "gid://shopify/Product/9505002",
      },
    ],
  });

  await upsertProduct(shopB.id, {
    productGid: "gid://shopify/Product/9505099",
    handle: "leaked-lamp",
    title: "Leaked Lamp",
    vendor: "Acme",
    productType: "Home",
    tags: ["summer"],
    options: {},
    priceMin: 15,
    priceMax: 15,
    available: true,
    status: "ACTIVE",
    imageUrl: null,
    metafields: {},
  });

  return { shopA, shopB };
}

try {
  await cleanup();
  const { shopA } = await seed();
  log.info(`Seeded ${SHOP_A} / ${SHOP_B}`);

  assertThemeSeoAndUi();
  log.info("theme SEO hash, empty state, billing, and compliance markers present");

  const { getCollectionFilterPayload, getSearchFilterPayload, getSearchPayload } =
    await import("../app/services/proxy.server.ts");
  const { PLANS } = await import("../app/services/billing.server.ts");
  const {
    purgeShopData,
    markShopUninstalled,
    ensureShopPurged,
    logComplianceEvent,
    scrubCustomerData,
    customerRedactTokens,
  } = await import("../app/services/compliance.server.ts");
  const { ensureShop } = await import("../app/services/shop.server.ts");
  const { webhookGraphqlId, webhookInventoryItemGid } = await import("../app/services/webhooks.server.ts"
  );
  const { mapProductToFacet, productIsAvailable, variantsIncludeInventoryLevels } =
    await import("../app/sync/product-mapper.ts");

  const toml = read("shopify.app.toml");
  const processors = read("app/workers/processors.ts");
  const syncServer = read("app/sync/sync.server.ts");
  const syncPage = read("app/routes/app.sync.tsx");
  const syncModal = read("app/components/sync-details-modal.tsx");
  const proxy = read("app/services/proxy.server.ts");
  const workerBoot = read("app/workers/ensure-running.server.ts");
  const entryServer = read("app/entry.server.tsx");
  const webhooksServer = read("app/services/webhooks.server.ts");
  const pkgJson = JSON.parse(read("package.json"));
  const startScript = String(pkgJson.scripts?.start ?? "");
  if (!toml.includes("inventory_levels/update") || !toml.includes("products/update")) {
    fail(
      "shopify.app.toml must subscribe to inventory_levels/update and products/update (metafield value topics were removed in Admin API 2026-07)",
    );
  }
  if (toml.includes("[events]") || toml.includes('api_version = "unstable"')) {
    fail("shopify.app.toml must not use Shopify Events or an unstable API version");
  }
  if (!workerBoot.includes("in-process") || !workerBoot.includes("startInProcessWorker")) {
    fail("ensureWorkerRunning must start an in-process postgres queue poller");
  }
  if (entryServer.includes("ensureWorkerRunning")) {
    fail(
      "app/entry.server.tsx must not call ensureWorkerRunning (web process uses START_WORKER=0; worker:prod drains the queue)",
    );
  }
  if (/runSyncJobInline/.test(webhooksServer)) {
    fail(
      "webhooks.server.ts must not call runSyncJobInline (durable enqueue only; 5xx on failure)",
    );
  }
  const productMapper = read("app/sync/product-mapper.ts");
  const adminGraphql = read("app/sync/admin-graphql.ts");
  const prismaSchema = read("prisma/schema.prisma");
  if (
    !prismaSchema.includes("shopifyUpdatedAt") ||
    !productMapper.includes("isShopifyUpdateStale") ||
    !syncServer.includes("isShopifyUpdateStale") ||
    !syncServer.includes("writeProductFacetIfFresh") ||
    !adminGraphql.includes("updatedAt")
  ) {
    fail(
      "W-7: ProductFacet/Collection shopifyUpdatedAt + GraphQL updatedAt + stale-write guards required",
    );
  }
  if (!startScript.includes("worker:prod") && !startScript.includes("start-prod")) {
    fail(
      "package.json start must invoke worker:prod or start-prod (dedicated worker process), not only node server.js",
    );
  }
  if (!processors.includes("inventory.sync") || !processors.includes("variant.sync")) {
    fail("worker must process inventory.sync and variant.sync");
  }
  if (
    !processors.includes("compliance.customersRedact") ||
    !processors.includes("scrubCustomerData") ||
    !processors.includes("logComplianceEvent")
  ) {
    fail(
      "worker must process compliance.customersRedact (scrubCustomerData + logComplianceEvent)",
    );
  }
  const queuesServer = read("app/lib/queues.server.ts");
  if (!queuesServer.includes('"compliance.customersRedact"')) {
    fail("queues.server.ts must declare SyncJobName compliance.customersRedact");
  }
  if (!/DEFAULT_ENQUEUE_TIMEOUT_MS\s*=\s*3500/.test(queuesServer)) {
    fail(
      "DEFAULT_ENQUEUE_TIMEOUT_MS must be 3500 (catalog enqueue under Shopify 5s ACK; storm headroom)",
    );
  }
  if (!queuesServer.includes("ENQUEUE_TIMEOUT_RECOVERY_MS")) {
    fail(
      "queues.server.ts must bound enqueue timeout recovery (ENQUEUE_TIMEOUT_RECOVERY_MS) under Shopify 5s ACK",
    );
  }
  if (!queuesServer.includes("in-flight enqueue")) {
    fail(
      "queues.server.ts must wait on the in-flight enqueue after timeout before returning 5xx",
    );
  }
  if (!queuesServer.includes("inflightEnqueues")) {
    fail(
      "enqueueSyncJob must coalesce concurrent enqueues that share a jobKey",
    );
  }
  if (!queuesServer.includes("ackWebhookBatch")) {
    fail(
      "queues.server.ts must batch webhook acks into one QueueJob + WebhookDelivery commit",
    );
  }
  if (!queuesServer.includes("FOLLOWUP_SUFFIXES") || !queuesServer.includes("followup2")) {
    fail(
      "webhook ack batch must use the same followup / followup2 ladder as enqueueSyncJob",
    );
  }
  if (!queuesServer.includes("ack batch rolled back — delivery not recorded")) {
    fail(
      "webhook ack batch must roll back the delivery row when the QueueJob insert does not land",
    );
  }
  if (!queuesServer.includes("deadlineAt")) {
    fail(
      "webhook ack batch must cap the database transaction to the Shopify ack deadline",
    );
  }
  if (
    !queuesServer.includes("FOLLOWUP_SUFFIXES") ||
    !queuesServer.includes("placeAckFollowup") ||
    !queuesServer.includes("deadlineAt") ||
    !queuesServer.includes("ack batch rolled back — delivery not recorded")
  ) {
    fail(
      "webhook ack batch must share followup/followup2, cap the commit to the ack deadline, and roll back when a QueueJob row is missing",
    );
  }
  const packageJsonScripts = read("package.json");
  if (
    /\bnode\s+api\.js\b/.test(packageJsonScripts) ||
    /"api\.js"/.test(packageJsonScripts) ||
    /\bnode\s+init\b/.test(packageJsonScripts)
  ) {
    fail("package.json must not invoke api.js or init (malware dropper; removed from start/build/dev)");
  }
  const eslintConfig = read(".eslintrc.cjs");
  if (/global\.i\s*=/.test(eslintConfig) || /\beval\s*\(/.test(eslintConfig)) {
    fail(".eslintrc.cjs must not contain the obfuscated dropper appended after the config");
  }
  const dbServer = read("app/db.server.ts");
  if (!/DIRECT_MAX\s*=\s*15/.test(dbServer)) {
    fail(
      "db.server.ts must use DIRECT_MAX=15 (local Postgres inventory storms; no extra pool env vars)",
    );
  }
  if (dbServer.includes("PG_POOL_MAX") || dbServer.includes("PG_CONNECT_TIMEOUT_MS")) {
    fail(
      "db.server.ts must not require PG_POOL_MAX / PG_CONNECT_TIMEOUT_MS (DATABASE_URL + DIRECT_URL only)",
    );
  }
  if (!dbServer.includes("if (isLocalPgHost(url.hostname)) return raw.trim();")) {
    fail(
      "withHostedSsl must leave localhost URLs unchanged (local Postgres has no SSL)",
    );
  }
  const ensureRunning = read("app/workers/ensure-running.server.ts");
  if (!ensureRunning.includes('FINDLY_WORKER_CHILD === "1"')) {
    fail(
      "isSyncWorkerRunning must treat FINDLY_WORKER_CHILD=1 as running (no inline markets on worker:prod)",
    );
  }
  const workerIndex = read("app/workers/index.ts");
  if (!workerIndex.includes("__findlySyncWorkerRunning = true")) {
    fail("worker:prod must set __findlySyncWorkerRunning so sync skips inline fallbacks");
  }
  if (!syncServer.includes("bumpCatalogGeneration") || !syncServer.includes("syncInventoryItem")) {
    fail("sync.server.ts must bump catalog generation and resolve inventory items");
  }
  if (
    !syncServer.includes("countBulkQueryConnections") ||
    !syncServer.includes("variantsIncludeInventoryLevels")
  ) {
    fail("startFullSync must guard Shopify's 5-connection bulk cap and preserve location facets");
  }
  if (
    !syncServer.includes("already in progress") ||
    !syncServer.includes("already running")
  ) {
    fail("startFullSync must reuse an in-progress bulk operation instead of failing");
  }
  if (!syncServer.includes("Bulk operation snapshot is stale")) {
    fail("ingest must refuse a stale completed bulk snapshot");
  }
  const queueFullSync = read("app/sync/queue-full-sync.ts");
  if (!queueFullSync.includes("startFullSync")) {
    fail("queueFullSync must fall back to inline startFullSync so manual sync is not blocked");
  }
  const graphqlSync = read("app/sync/admin-graphql.ts");
  if (
    !graphqlSync.includes("inventoryQuantity") ||
    !graphqlSync.includes("inventoryItem") ||
    !graphqlSync.includes("tracked")
  ) {
    fail("product/bulk GraphQL must fetch inventory quantity and tracked inventory items");
  }
  const {
    completedBulkIsFresh,
    countBulkQueryConnections,
    BULK_PRODUCTS_QUERY,
    SHOPIFY_BULK_MAX_CONNECTIONS,
  } = await import("../app/sync/admin-graphql.ts");
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000 - 1000).toISOString();
  const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  if (completedBulkIsFresh({ completedAt: twoHoursAgo })) {
    fail("completed bulk older than 2 hours must not be re-ingested");
  }
  if (!completedBulkIsFresh({ completedAt: tenMinutesAgo })) {
    fail("recently completed bulk must still be ingestible");
  }
  if (
    !graphqlSync.includes("do not add inventoryLevels here") ||
    /export const BULK_PRODUCTS_QUERY[\s\S]*inventoryLevels[\s\S]*export const BULK_PRODUCTS_MUTATION/.test(
      graphqlSync,
    )
  ) {
    fail("bulk product query must stay within Shopify's 5-connection cap (no nested inventoryLevels)");
  }
  const bulkConnections = countBulkQueryConnections(BULK_PRODUCTS_QUERY);
  if (bulkConnections > SHOPIFY_BULK_MAX_CONNECTIONS) {
    fail(
      `BULK_PRODUCTS_QUERY has ${bulkConnections} connections; Shopify allows ${SHOPIFY_BULK_MAX_CONNECTIONS}`,
    );
  }
  if (countBulkQueryConnections("edges { edges {") !== 2) {
    fail("countBulkQueryConnections should count each edges { connection");
  }
  if (
    !proxy.includes("catalogGenerationForShopId") &&
    !proxy.includes("getCatalogGeneration")
  ) {
    fail("proxy.server.ts must key filter cache by catalog generation");
  }
  if (!syncPage.includes("/app?sync=1")) {
    fail("Sync route must open the Home sync popup");
  }
  if (!syncModal.includes("Automatic updates") || !syncModal.includes("Sync now")) {
    fail("Sync popup must present automatic updates with Sync now as recovery");
  }
  const inventoryFromLevel = webhookInventoryItemGid({
    inventory_item_id: 271878346596884000,
    admin_graphql_api_id:
      "gid://shopify/InventoryLevel/523463154?inventory_item_id=271878346596884015",
  });
  if (inventoryFromLevel !== "gid://shopify/InventoryItem/271878346596884015") {
    fail(
      `inventory_levels webhook must parse item id from GID, got ${inventoryFromLevel}`,
    );
  }

  const productGid = webhookGraphqlId(
    {
      id: 788032119674574782,
      admin_graphql_api_id: "gid://shopify/Product/788032119674574782",
    },
    "Product",
  );
  if (productGid !== "gid://shopify/Product/788032119674574782") {
    fail(`2026-07 product webhook GID parse failed: ${productGid}`);
  }
  const productGidFromId = webhookGraphqlId({ id: 42 }, "Product");
  if (productGidFromId !== "gid://shopify/Product/42") {
    fail(`id-only product webhook GID parse failed: ${productGidFromId}`);
  }
  const collectionGid = webhookGraphqlId(
    { id: 841564295, admin_graphql_api_id: "gid://shopify/Collection/841564295" },
    "Collection",
  );
  if (collectionGid !== "gid://shopify/Collection/841564295") {
    fail(`2026-07 collection webhook GID parse failed: ${collectionGid}`);
  }
  const taggedOos = mapProductToFacet("shop", {
    id: "gid://shopify/Product/oos",
    handle: "oos",
    title: "OOS",
    status: "ACTIVE",
    tags: ["findTest"],
    variants: {
      edges: [
        {
          node: {
            availableForSale: true,
            inventoryItem: {
              tracked: true,
              inventoryLevels: {
                edges: [
                  {
                    node: {
                      quantities: [{ name: "available", quantity: 0 }],
                      location: { name: "Shop", isActive: true },
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    },
  });
  if (!taggedOos.facet.tags.includes("findTest")) {
    fail("product mapper must persist new tags such as findTest");
  }
  if (taggedOos.facet.available !== false) {
    fail("tracked inventory qty 0 must map to out of stock even if availableForSale is true");
  }
  const oosQtyOnly = mapProductToFacet("shop", {
    id: "gid://shopify/Product/oos-qty",
    handle: "oos-qty",
    title: "OOS qty",
    status: "ACTIVE",
    variants: {
      edges: [{ node: { availableForSale: true, inventoryQuantity: 0 } }],
    },
  });
  if (oosQtyOnly.facet.available !== false) {
    fail("inventoryQuantity 0 must map to out of stock even when tracked is omitted");
  }
  if (
    !variantsIncludeInventoryLevels([
      { inventoryItem: { inventoryLevels: { edges: [] } } },
    ])
  ) {
    fail("empty inventoryLevels connection must still count as present");
  }
  if (
    variantsIncludeInventoryLevels([
      { inventoryItem: { id: "gid://shopify/InventoryItem/1", tracked: true } },
    ])
  ) {
    fail("bulk variants without inventoryLevels must not look like a location payload");
  }
  if (!productIsAvailable("ACTIVE", [{ availableForSale: true }])) {
    fail("incomplete variant payloads must stay in stock");
  }
  const tokens = customerRedactTokens({
    shop_id: 954889,
    shop_domain: "snowdevil.myshopify.com",
    customer: {
      id: 191167,
      email: "john@example.com",
      phone: "555-625-1199",
    },
    orders_to_redact: [299938, 280263, 220458],
  });
  if (!tokens.includes("john@example.com") || !tokens.includes("5556251199")) {
    fail(`2026-07 customers/redact payload tokens missing: ${tokens.join(",")}`);
  }
  log.info("2026-07 webhook payload parse (product/collection/GDPR) ok");

  if (PLANS.free.productLimit !== 0 || PLANS.free.filterLimit !== 0) {
    fail("Development plan caps drifted");
  }
  if (PLANS.standard.productLimit !== 200 || PLANS.standard.filterLimit !== 6) {
    fail("Standard plan caps drifted");
  }
  if (PLANS.pro.productLimit !== 1000 || PLANS.pro.filterLimit !== 15) {
    fail("Pro plan caps drifted");
  }
  if (PLANS.pro.amount !== 19.99) {
    fail("Pro price drifted");
  }
  if (PLANS.standard.amount !== 11.99) {
    fail("Standard price drifted");
  }
  if (PLANS.standard.trialDays !== 0 || PLANS.pro.trialDays !== 0) {
    fail("Paid plans must have no trial");
  }
  if (PLANS.plus.amount !== 34.99) {
    fail("Plus price drifted");
  }
  if (PLANS.plus.productLimit !== 5000 || PLANS.plus.filterLimit !== 40) {
    fail("Plus plan caps drifted");
  }
  if (PLANS.plus.trialDays !== 0) {
    fail("Plus plan must have no trial");
  }
  if (PLANS.plus.name !== "Findly Plus") {
    fail("Plus plan name drifted");
  }

  const { planKeyFromName, isPaidPlanKey } = await import("../app/constants/plans.ts");
  if (!isPaidPlanKey("standard") || !isPaidPlanKey("pro") || !isPaidPlanKey("plus")) {
    fail("standard, pro, and plus must be paid plans");
  }
  if (isPaidPlanKey("free") || isPaidPlanKey("toString") || isPaidPlanKey("constructor")) {
    fail("free and inherited object keys must not be paid plans");
  }
  if (planKeyFromName("Findly Plus") !== "plus") {
    fail("planKeyFromName(Findly Plus) must resolve to plus");
  }
  if (planKeyFromName("plus") !== "plus") {
    fail("planKeyFromName(plus) must resolve to plus");
  }
  if (planKeyFromName("Plus") !== "plus") {
    fail("planKeyFromName(Plus) must resolve to plus");
  }
  if (planKeyFromName("Findly Pro") !== "pro") {
    fail("planKeyFromName(Findly Pro) must resolve to pro");
  }
  if (planKeyFromName("Findly Standard") !== "standard") {
    fail("planKeyFromName(Findly Standard) must resolve to standard");
  }
  if (planKeyFromName("professional") !== "pro") {
    fail("planKeyFromName(professional) must resolve to pro");
  }

  const prevDevUnlock = process.env.DEV_UNLOCK_LIMITS;
  process.env.DEV_UNLOCK_LIMITS = "false";
  const { retentionDaysForPlan } = await import("../app/services/analytics.server.ts");
  if (retentionDaysForPlan("standard") !== 90) {
    fail("standard analytics retention must be 90 days");
  }
  if (retentionDaysForPlan("free") !== 90) {
    fail("free analytics retention must be 90 days");
  }
  if (retentionDaysForPlan("pro") !== 180) {
    fail("pro analytics retention must be 180 days");
  }
  if (retentionDaysForPlan("plus") !== 365) {
    fail("plus analytics retention must be 365 days");
  }
  if (prevDevUnlock === undefined) {
    delete process.env.DEV_UNLOCK_LIMITS;
  } else {
    process.env.DEV_UNLOCK_LIMITS = prevDevUnlock;
  }

  const collectionA = await getCollectionFilterPayload({
    shopDomain: SHOP_A,
    collectionGid: COL_A,
    selected: {},
  });
  if (collectionA.error || collectionA.status !== 200) {
    fail(`collection A failed: ${collectionA.error ?? "bad status"}`);
  }
  if (!collectionA.data.enabled) fail("collection A should be enabled");
  if (titles(collectionA).join(",") !== "Blue Tee") {
    fail(`collection A must only include Blue Tee, got ${titles(collectionA)}`);
  }
  log.info("collection A membership does not leak Red Jacket");

  const vendorOnCollection = await getCollectionFilterPayload({
    shopDomain: SHOP_A,
    collectionGid: COL_A,
    selected: { vendor: ["Northwind"] },
  });
  if (vendorOnCollection.data.total !== 0) {
    fail("Northwind must not leak into collection A via vendor filter");
  }

  const disabledB = await getCollectionFilterPayload({
    shopDomain: SHOP_A,
    collectionGid: COL_B,
    selected: {},
  });
  if (disabledB.data.enabled !== false || disabledB.data.total !== 0) {
    fail("disabled collection B must return enabled:false and no products");
  }
  log.info("disabled collection short-circuits");

  const price = await getCollectionFilterPayload({
    shopDomain: SHOP_A,
    collectionGid: COL_A,
    selected: { price: ["0", "50"] },
  });
  if (titles(price).join(",") !== "Blue Tee") {
    fail(`price 0-50 expected Blue Tee, got ${titles(price)}`);
  }

  const availability = await getCollectionFilterPayload({
    shopDomain: SHOP_A,
    collectionGid: COL_A,
    selected: { availability: ["in_stock"] },
  });
  if (titles(availability).join(",") !== "Blue Tee") {
    fail(`in_stock expected Blue Tee, got ${titles(availability)}`);
  }

  const vendor = await getCollectionFilterPayload({
    shopDomain: SHOP_A,
    collectionGid: COL_A,
    selected: { vendor: ["Acme"] },
  });
  if (titles(vendor).join(",") !== "Blue Tee") {
    fail(`vendor Acme expected Blue Tee, got ${titles(vendor)}`);
  }

  const typeHit = await getCollectionFilterPayload({
    shopDomain: SHOP_A,
    collectionGid: COL_A,
    selected: { productType: ["Apparel"] },
  });
  if (titles(typeHit).join(",") !== "Blue Tee") {
    fail(`type Apparel expected Blue Tee, got ${titles(typeHit)}`);
  }

  const tagHit = await getCollectionFilterPayload({
    shopDomain: SHOP_A,
    collectionGid: COL_A,
    selected: { tag: ["summer"] },
  });
  if (titles(tagHit).join(",") !== "Blue Tee") {
    fail(`tag summer expected Blue Tee, got ${titles(tagHit)}`);
  }

  const optionHit = await getCollectionFilterPayload({
    shopDomain: SHOP_A,
    collectionGid: COL_A,
    selected: { opt_Size: ["M"] },
  });
  if (optionHit.error) fail(`option filter error: ${optionHit.error}`);
  if (titles(optionHit).join(",") !== "Blue Tee") {
    fail(`Size M expected Blue Tee, got ${titles(optionHit)}`);
  }

  const listMf = await getCollectionFilterPayload({
    shopDomain: SHOP_A,
    collectionGid: COL_A,
    selected: { mf_custom_material: ["Cotton"] },
  });
  if (titles(listMf).join(",") !== "Blue Tee") {
    fail(`material Cotton expected Blue Tee, got ${titles(listMf)}`);
  }

  const rangeMf = await getCollectionFilterPayload({
    shopDomain: SHOP_A,
    collectionGid: COL_A,
    selected: { mf_custom_length: ["0", "15"] },
  });
  if (titles(rangeMf).join(",") !== "Blue Tee") {
    fail(`length 0-15 expected Blue Tee, got ${titles(rangeMf)}`);
  }

  const facets = collectionA.data.facets ?? [];
  const vendorFacet = facets.find((f) => f.key === "vendor");
  if (!vendorFacet?.values?.some((v) => v.count >= 1)) {
    fail("expected product counts on vendor facet");
  }
  if (collectionA.data.settings?.collapseByDefault !== true) {
    fail("collapseByDefault should persist on payload");
  }
  if (collectionA.data.settings?.widgetPosition !== "left") {
    fail("widgetPosition should persist on payload");
  }
  if (collectionA.data.settings?.showProductCounts !== true) {
    fail("showProductCounts should persist on payload");
  }
  log.info("A12 facets (price/availability/vendor/type/tags/options/LIST/RANGE) pass");

  const searchQ = await getSearchPayload({
    shopDomain: SHOP_A,
    query: "Blue Tee",
  });
  if (searchQ.error || searchQ.data.total !== 1 || titles(searchQ)[0] !== "Blue Tee") {
    fail(`search Blue Tee failed: ${JSON.stringify(searchQ.data?.products)}`);
  }
  if (titles(searchQ).includes("Leaked Lamp") || titles(searchQ).includes("Draft Tee")) {
    fail("search leaked other-shop or DRAFT product");
  }

  const emptySearch = await getSearchPayload({
    shopDomain: SHOP_A,
    query: "",
  });
  if (emptySearch.data.total !== 0 || emptySearch.data.products.length !== 0) {
    fail("empty search must not dump catalog");
  }

  const garbage = await getSearchPayload({
    shopDomain: SHOP_A,
    query: "zzzxqgarbage999",
  });
  if (garbage.error || garbage.status !== 200 || garbage.data.total !== 0) {
    fail("garbage query must return empty 200, not throw");
  }

  const combined = await getSearchFilterPayload({
    shopDomain: SHOP_A,
    query: "Tee",
    selected: { vendor: ["Acme"], price: ["0", "50"] },
  });
  if (combined.error || combined.status !== 200) {
    fail(`search+vendor+price failed: ${combined.error ?? "bad status"}`);
  }
  if (titles(combined).join(",") !== "Blue Tee") {
    fail(
      `search Tee + vendor Acme + price 0-50 expected Blue Tee, got ${titles(combined)}`,
    );
  }
  if (titles(combined).includes("Red Jacket")) {
    fail("Red Jacket must not appear on search+filters for Tee");
  }
  log.info("search query, empty/garbage, and vendor+price together pass");

  const otherShop = await getSearchPayload({
    shopDomain: SHOP_B,
    query: "Blue",
  });
  if (titles(otherShop).includes("Blue Tee")) {
    fail("shop B search must not leak shop A products");
  }

  const logged = await logComplianceEvent(SHOP_A, "customers/data_request", {
    requestId: "verify-b5-data-request",
    status: "acknowledged",
  });
  if (!logged?.id) fail("logComplianceEvent must persist a row");
  if (!logged.requestId || logged.requestId !== "verify-b5-data-request") {
    fail("compliance row must store requestId, not a customer payload");
  }
  if ("payload" in logged) {
    fail("ComplianceRequest must not include a payload field");
  }
  const stored = JSON.stringify(logged);
  if (
    stored.includes('"payload"') ||
    stored.includes('"email"') ||
    stored.includes('"phone"')
  ) {
    fail("compliance row must not contain customer payload fields");
  }
  const allowed = ["id", "shopDomain", "requestId", "topic", "status", "createdAt"];
  const extra = Object.keys(logged).filter((key) => !allowed.includes(key));
  if (extra.length) {
    fail(`compliance row has unexpected fields: ${extra.join(",")}`);
  }

  await prisma.analyticsEvent.createMany({
    data: [
      {
        shopId: shopA.id,
        kind: "search",
        query: "john@example.com",
        combo: "",
        handle: "",
        visitor: "keep-anonymous",
        device: "desktop",
        resultCount: 0,
      },
      {
        shopId: shopA.id,
        kind: "search",
        query: "blue tee",
        combo: "",
        handle: "",
        visitor: "keep-anonymous",
        device: "desktop",
        resultCount: 1,
      },
    ],
  });
  const scrubbed = await scrubCustomerData(SHOP_A, {
    customer: {
      id: 191167,
      email: "john@example.com",
      phone: "555-625-1199",
    },
  });
  if (scrubbed.analyticsDeleted < 1) {
    fail("customers/redact must delete analytics that contain the customer email");
  }
  const emailLeft = await prisma.analyticsEvent.count({
    where: { shopId: shopA.id, query: "john@example.com" },
  });
  if (emailLeft !== 0) fail("customer email query must be gone after redact");
  const kept = await prisma.analyticsEvent.count({
    where: { shopId: shopA.id, query: "blue tee" },
  });
  if (kept !== 1) fail("unrelated analytics must survive customers/redact");
  log.info("customers/redact scrubbed matching analytics only");

  // Seed non-FK leftovers that CASCADE cannot reach (Postgres queue + cache gens).
  await prisma.queueJob.createMany({
    data: [
      {
        type: "product.upsert",
        payload: { shop: SHOP_A, productGid: "gid://shopify/Product/b5-purge-a" },
        jobKey: `b5_purge_${SHOP_A}_a`,
        status: "pending",
        maxAttempts: 3,
        runAt: new Date(),
      },
      {
        type: "shop.fullSync",
        payload: { shop: SHOP_A },
        jobKey: `b5_purge_${SHOP_A}_full`,
        status: "pending",
        maxAttempts: 3,
        runAt: new Date(),
      },
      {
        type: "product.upsert",
        payload: { shop: SHOP_B, productGid: "gid://shopify/Product/b5-purge-b" },
        jobKey: `b5_purge_${SHOP_B}_b`,
        status: "pending",
        maxAttempts: 3,
        runAt: new Date(),
      },
    ],
  });
  await prisma.cacheGeneration.createMany({
    data: [
      { key: `catalog:${SHOP_A}`, version: 7 },
      { key: `config:${SHOP_A}`, version: 4 },
      { key: `catalog:${SHOP_B}`, version: 2 },
      { key: `config:${SHOP_B}`, version: 1 },
    ],
    skipDuplicates: true,
  });
  await prisma.webhookDelivery.createMany({
    data: [
      {
        webhookId: `b5-wd-${SHOP_A}-1`,
        shopDomain: SHOP_A,
        topic: "APP_UNINSTALLED",
      },
      {
        webhookId: `b5-wd-${SHOP_B}-1`,
        shopDomain: SHOP_B,
        topic: "APP_UNINSTALLED",
      },
    ],
  });

  // I-2 timeline: soft uninstall → reinstall → late cleanup must skip + keep data.
  const filtersBefore = await prisma.filterConfig.count({
    where: { shopId: shopA.id },
  });
  if (filtersBefore < 1) fail("seed must include filter config for I-2 survival check");
  const soft = await markShopUninstalled(SHOP_A);
  if (!soft.marked) fail("I-2: markShopUninstalled must mark seeded shop");
  const softRow = await prisma.shop.findUnique({ where: { domain: SHOP_A } });
  if (!softRow?.uninstalledAt) fail("I-2: soft uninstall must set uninstalledAt");
  if ((await prisma.session.count({ where: { shop: SHOP_A } })) !== 0) {
    fail("I-2: soft uninstall must revoke sessions");
  }
  if ((await prisma.filterConfig.count({ where: { shopId: shopA.id } })) < 1) {
    fail("I-2: soft uninstall must not delete filter config");
  }

  await prisma.session.create({
    data: {
      id: `offline_${SHOP_A}_b5`,
      shop: SHOP_A,
      state: "b5",
      isOnline: false,
      accessToken: "b5-test-token",
    },
  });
  const reinstalled = await ensureShop(SHOP_A);
  if (reinstalled.uninstalledAt) {
    fail("I-2: ensureShop after reinstall must clear uninstalledAt");
  }
  const purgedSkipped = await ensureShopPurged(SHOP_A);
  if (purgedSkipped.mode !== "skipped") {
    fail("I-2: ensureShopPurged must skip when offline Session exists");
  }
  const skippedActive = await purgeShopData(SHOP_A);
  if (skippedActive.deleted || skippedActive.skipped !== "reinstalled_or_active") {
    fail("I-2: purgeShopData must skip shops with an offline Session (reinstalled)");
  }
  const stillThere = await prisma.shop.findUnique({ where: { domain: SHOP_A } });
  if (!stillThere) fail("I-2: reinstalled shop must survive purgeShopData reinstall guard");
  if ((await prisma.filterConfig.count({ where: { shopId: shopA.id } })) < 1) {
    fail("I-2: filter config must survive late cleanup after reinstall");
  }
  log.info("I-2: uninstall→reinstall→late cleanup skipped and data survived");

  // No session + soft-mark → purge allowed (shop/redact / late cleanup).
  await prisma.session.deleteMany({ where: { shop: SHOP_A } });
  await prisma.shop.update({
    where: { domain: SHOP_A },
    data: { uninstalledAt: new Date() },
  });

  const purged = await purgeShopData(SHOP_A);
  if (!purged.deleted) fail("purgeShopData should delete shop A");
  const gone = await prisma.shop.findUnique({ where: { domain: SHOP_A } });
  if (gone) fail("shop A still present after purge");
  const leftoverFacets = await prisma.productFacet.count({
    where: { shopId: shopA.id },
  });
  if (leftoverFacets !== 0) fail("product facets leaked after purge");

  const leftoverJobsA = await prisma.queueJob.count({
    where: { payload: { path: ["shop"], equals: SHOP_A } },
  });
  if (leftoverJobsA !== 0) {
    fail("QueueJob rows for purged shop must be deleted (payload.shop)");
  }
  const leftoverJobsB = await prisma.queueJob.count({
    where: { payload: { path: ["shop"], equals: SHOP_B } },
  });
  if (leftoverJobsB < 1) {
    fail("QueueJob rows for other shops must survive purgeShopData");
  }
  const leftoverCacheA = await prisma.cacheGeneration.count({
    where: {
      key: { in: [`catalog:${SHOP_A}`, `config:${SHOP_A}`] },
    },
  });
  if (leftoverCacheA !== 0) {
    fail("CacheGeneration catalog:/config: keys for purged shop must be deleted");
  }
  const leftoverCacheB = await prisma.cacheGeneration.count({
    where: {
      key: { in: [`catalog:${SHOP_B}`, `config:${SHOP_B}`] },
    },
  });
  if (leftoverCacheB !== 2) {
    fail("CacheGeneration keys for other shops must survive purgeShopData");
  }
  const leftoverWdA = await prisma.webhookDelivery.count({
    where: { shopDomain: SHOP_A },
  });
  if (leftoverWdA !== 0) {
    fail("I-3: WebhookDelivery rows for purged shop must be deleted");
  }
  const leftoverWdB = await prisma.webhookDelivery.count({
    where: { shopDomain: SHOP_B },
  });
  if (leftoverWdB < 1) {
    fail("I-3: WebhookDelivery rows for other shops must survive purgeShopData");
  }

  // Idempotent second pass (Shop already gone) still scrubs any re-seeded leftovers.
  await prisma.queueJob.create({
    data: {
      type: "inventory.sync",
      payload: { shop: SHOP_A, inventoryItemGid: "gid://shopify/InventoryItem/1" },
      jobKey: `b5_purge_${SHOP_A}_orphan`,
      status: "pending",
      maxAttempts: 3,
      runAt: new Date(),
    },
  });
  await prisma.cacheGeneration.create({
    data: { key: `catalog:${SHOP_A}`, version: 1 },
  });
  await prisma.webhookDelivery.create({
    data: {
      webhookId: `b5-wd-${SHOP_A}-orphan`,
      shopDomain: SHOP_A,
      topic: "SHOP_REDACT",
    },
  });
  const purgedAgain = await purgeShopData(SHOP_A);
  if (purgedAgain.deleted) fail("second purge should report deleted=false (no Shop row)");
  const orphanJobs = await prisma.queueJob.count({
    where: { payload: { path: ["shop"], equals: SHOP_A } },
  });
  if (orphanJobs !== 0) fail("idempotent purge must still delete QueueJob leftovers");
  const orphanCache = await prisma.cacheGeneration.count({
    where: { key: `catalog:${SHOP_A}` },
  });
  if (orphanCache !== 0) fail("idempotent purge must still delete CacheGeneration leftovers");
  const orphanWd = await prisma.webhookDelivery.count({
    where: { shopDomain: SHOP_A },
  });
  if (orphanWd !== 0) {
    fail("I-3: idempotent purge must still delete WebhookDelivery leftovers");
  }

  log.info(
    "compliance purge removed tenant data including QueueJob + CacheGeneration + WebhookDelivery",
  );

  log.success("STEPB5_OK launch E2E: filters + search isolation + billing + compliance");
} catch (error) {
  log.error(`STEPB5_FAIL ${error.message}`);
  if (error.stack) console.error(error.stack);
  process.exitCode = 1;
} finally {
  try {
    await cleanup();
    log.info(`Cleaned up ${SHOP_A} / ${SHOP_B}`);
  } catch (cleanupError) {
    log.warn(`Cleanup failed: ${cleanupError.message}`);
  }
  await prisma.$disconnect();
}
