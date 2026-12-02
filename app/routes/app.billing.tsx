import { useEffect, useRef, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { redirect, useFetcher, useLoaderData } from "react-router";
import {
  Badge,
  Banner,
  BlockStack,
  Button,
  Card,
  InlineGrid,
  InlineStack,
  Layout,
  List,
  Modal,
  Page,
  ProgressBar,
  Text,
} from "@shopify/polaris";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { appUrl, authenticate } from "../shopify.server";
import { authenticateAdminAllowReviewBot } from "../lib/admin-auth.server";
import {
  embeddedAdminAppUrl,
  withEmbeddedParamsFromRequest,
} from "../utils/admin-path";
import {
  PLANS,
  cancelSubscription,
  clearBillingCaches,
  enforcePlanLimits,
  ensureShopAccess,
  isAllowedShopifyConfirmationUrl,
  isBillingTestMode,
  isDevelopmentStoreAccess,
  isDevUnlockLimits,
  isPaidPlanKey,
  pendingChargeMatchesMode,
  refreshPartnerDevelopment,
  startOrReusePaidSubscription,
  subscriptionChargeIsTest,
  syncActiveSubscriptions,
} from "../services/billing.server";
import { planDisplayName, planKeyFromName } from "../constants/plans";

export { BillingPageSkeleton as HydrateFallback } from "../components/admin-skeletons";

const BILLING_SYNC_TTL_MS = 120_000;
const lastBillingSyncAt = new Map<string, number>();

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const auth = await authenticateAdminAllowReviewBot(request);
  if (auth.bot) {
    return {
      plans: PLANS,
      currentPlan: "free" as const,
      testMode: false,
      devUnlockLimits: false,
      partnerDevelopment: false,
      subscription: null,
      pendingConfirmationUrl: null as string | null,
      pendingChargeBlocked: false,
      usage: {
        productCount: 0,
        productLimit: PLANS.free.productLimit,
        filterCount: 0,
        filterLimit: PLANS.free.filterLimit,
        withinLimits: true,
      },
    };
  }

  const { session, admin } = auth;
  let { shop } = await ensureShopAccess(session.shop);

  const lastSync = lastBillingSyncAt.get(shop.id) ?? 0;
  const fromChargeReturn = new URL(request.url).searchParams.has("charge_id");
  if (fromChargeReturn || Date.now() - lastSync > BILLING_SYNC_TTL_MS) {
    try {
      await syncActiveSubscriptions(admin, shop.id);
      lastBillingSyncAt.set(shop.id, Date.now());
      clearBillingCaches({ id: shop.id, domain: session.shop });
      shop = (await ensureShopAccess(session.shop)).shop;
    } catch {
      // ignore refresh errors in loader
    }
  }

  try {
    await refreshPartnerDevelopment(admin, shop.id);
    shop = (await ensureShopAccess(session.shop)).shop;
  } catch {
    // keep last persisted partnerDevelopment
  }

  const limits = await enforcePlanLimits(shop.id);

  // Validate confirmation URL on the server so the client never imports
  // billing.server (React Router strips .server only from loader/action).
  const testCharge = subscriptionChargeIsTest(Boolean(shop.partnerDevelopment));
  const pendingMatches = pendingChargeMatchesMode(
    shop.subscription,
    testCharge,
  );
  const subStatusRaw = String(shop.subscription?.status || "").toUpperCase();
  const pendingStatus =
    subStatusRaw === "PENDING" || subStatusRaw === "ACCEPTED";
  const pendingConfirmationUrl = pendingMatches
    ? shop.subscription?.confirmationUrl ?? null
    : null;
  // Live charge saved for a development store: Shopify rejects Approve and Cancel.
  const pendingChargeBlocked =
    Boolean(shop.partnerDevelopment) && pendingStatus && !pendingMatches;

  return {
    plans: PLANS,
    currentPlan: limits.plan,
    testMode: isBillingTestMode(),
    devUnlockLimits: isDevUnlockLimits(),
    partnerDevelopment: shop.partnerDevelopment,
    subscription: shop.subscription,
    pendingConfirmationUrl,
    pendingChargeBlocked,
    usage: {
      productCount: limits.productCount,
      productLimit: limits.productLimit,
      filterCount: limits.filterCount,
      filterLimit: limits.filterLimit,
      withinLimits: limits.withinLimits,
    },
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session, admin, redirect: shopifyRedirect } =
    await authenticate.admin(request);
  const { shop } = await ensureShopAccess(session.shop);

  const formData = await request.formData();
  const intent = String(formData.get("intent") || "upgrade");

  if (intent === "cancel_to_free") {
    await refreshPartnerDevelopment(admin, shop.id);
    const { shop: latest } = await ensureShopAccess(session.shop);
    if (!isDevelopmentStoreAccess(latest)) {
      return {
        error:
          "Live stores cannot switch to the Development plan. Choose Standard, Pro, or Plus.",
      };
    }
    const result = await cancelSubscription(
      admin,
      shop.id,
      latest.subscription?.shopifySubscriptionId,
    );
    if (!result.ok) {
      return { error: result.error };
    }
    clearBillingCaches({ id: shop.id, domain: session.shop });
    lastBillingSyncAt.delete(shop.id);
    return redirect(
      withEmbeddedParamsFromRequest(request, "/app/billing?notice=downgraded"),
    );
  }

  // Reuse the saved charge when Shopify still has it pending. A closed charge
  // falls through and startOrReusePaidSubscription opens a replacement.
  let requested = String(formData.get("plan") ?? "");
  if (intent === "approve_pending") {
    await refreshPartnerDevelopment(admin, shop.id);
    const { shop: latest } = await ensureShopAccess(session.shop);
    const testCharge = subscriptionChargeIsTest(
      Boolean(latest.partnerDevelopment),
    );
    const url = latest.subscription?.confirmationUrl ?? "";
    if (
      !pendingChargeMatchesMode(latest.subscription, testCharge) ||
      !isAllowedShopifyConfirmationUrl(url)
    ) {
      return {
        error:
          "There is no Shopify charge waiting for approval. Choose a plan to start one.",
      };
    }
    const named = planKeyFromName(latest.subscription?.planName);
    requested = isPaidPlanKey(named) ? named : "standard";
  }

  if (!isPaidPlanKey(requested)) {
    return { error: "Choose Standard, Pro, or Plus to start a Shopify charge." };
  }

  // Top window must stay on admin.shopify.com (not the Hostinger app origin).
  const returnUrl =
    embeddedAdminAppUrl(session.shop, "/app/billing") ??
    `${appUrl.replace(/\/$/, "")}/app/billing?shop=${encodeURIComponent(session.shop)}`;

  const result = await startOrReusePaidSubscription(
    admin,
    shop.id,
    session.shop,
    returnUrl,
    requested,
  );

  lastBillingSyncAt.delete(shop.id);

  if (result.kind === "already_active") {
    return redirect(
      withEmbeddedParamsFromRequest(
        request,
        "/app/billing?notice=already_on_plan",
      ),
    );
  }
  if (result.kind === "error") {
    return { error: result.error };
  }
  if (!isAllowedShopifyConfirmationUrl(result.confirmationUrl)) {
    return { error: "Unexpected billing confirmation URL from Shopify." };
  }

  return shopifyRedirect(result.confirmationUrl, { target: "_top" });
};

export default function BillingPage() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const [downgradeOpen, setDowngradeOpen] = useState(false);
  const downgradeToastShown = useRef(false);
  const [seenFetcherData, setSeenFetcherData] = useState(fetcher.data);

  if (fetcher.data !== seenFetcherData) {
    setSeenFetcherData(fetcher.data);
    if (fetcher.data && "error" in fetcher.data && fetcher.data.error) {
      setDowngradeOpen(false);
    }
  }

  useEffect(() => {
    if (fetcher.data && "error" in fetcher.data && fetcher.data.error) {
      shopify.toast.show(String(fetcher.data.error), { isError: true });
    }
  }, [fetcher.data, shopify]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (
      params.get("notice") === "downgraded" &&
      !downgradeToastShown.current
    ) {
      downgradeToastShown.current = true;
      setDowngradeOpen(false);
      shopify.toast.show("You are on the Development plan.");
    }
    if (params.get("notice") === "already_on_plan") {
      shopify.toast.show("You are already on this plan.");
    }
  }, [shopify, data.currentPlan]);

  const submitting = ["loading", "submitting"].includes(fetcher.state);
  const upgradingPlan =
    submitting && fetcher.formMethod === "POST"
      ? String(fetcher.formData?.get("plan") ?? "")
      : "";
  const cancelling =
    submitting &&
    String(fetcher.formData?.get("intent") ?? "") === "cancel_to_free";
  const approving =
    submitting &&
    String(fetcher.formData?.get("intent") ?? "") === "approve_pending";

  // Cancel redirects back to this same route, so React keeps the modal open.
  // Hide it as soon as the loader shows Development, then clear the flag.
  useEffect(() => {
    if (!downgradeOpen || cancelling || data.currentPlan !== "free") return;
    if (fetcher.data && "error" in fetcher.data && fetcher.data.error) return;
    setDowngradeOpen(false);
    if (!downgradeToastShown.current) {
      downgradeToastShown.current = true;
      shopify.toast.show("You are on the Development plan.");
    }
  }, [downgradeOpen, cancelling, data.currentPlan, fetcher.data, shopify]);

  const free = data.plans.free;
  const standard = data.plans.standard;
  const pro = data.plans.pro;
  const plus = data.plans.plus;
  const currentPlan = data.plans[data.currentPlan];
  const onPaid = data.currentPlan !== "free";
  const showFreePlan = data.partnerDevelopment || data.devUnlockLimits;
  const liveUnpaid = !data.partnerDevelopment && data.currentPlan === "free";
  const planRank: Record<string, number> = {
    free: 0,
    standard: 1,
    pro: 2,
    plus: 3,
  };
  const paidPlanButtonLabel = (
    target: "standard" | "pro" | "plus",
    upgrading: boolean,
  ) => {
    if (upgrading) return "Redirecting to Shopify…";
    const label =
      target === "standard" ? "Standard" : target === "pro" ? "Pro" : "Plus";
    const currentRank = planRank[data.currentPlan] ?? 0;
    const targetRank = planRank[target] ?? 0;
    if (liveUnpaid) return `Choose ${label}`;
    if (currentRank > targetRank) return `Switch to ${label}`;
    return `Upgrade to ${label}`;
  };
  const pendingConfirmationUrl = data.pendingConfirmationUrl;
  const rawSubStatus = String(data.subscription?.status || "").toUpperCase();
  const subStatus =
    liveUnpaid && !data.devUnlockLimits
      ? "Choose Standard, Pro, or Plus"
      : data.currentPlan === "free"
        ? rawSubStatus === "PENDING" || rawSubStatus === "ACCEPTED"
          ? "Pending approval"
          : "No active charge"
        : data.subscription?.status || "Active";
  const freePlanLabel = planDisplayName("free", {
    partnerDevelopment: data.partnerDevelopment,
    unlocked: data.devUnlockLimits,
  });
  const productPct =
    data.usage.productLimit > 0
      ? Math.min(
          100,
          Math.round(
            (data.usage.productCount / data.usage.productLimit) * 100,
          ),
        )
      : 0;

  return (
    <Page title="Pricing">
      <Layout>
        <Layout.Section>
          <BlockStack gap="400">
            {data.testMode && (
              <Banner tone="info">
                <p>Test mode is on (no real charges).</p>
              </Banner>
            )}

            {data.devUnlockLimits && (
              <Banner tone="info">
                <p>
                  Dev unlock is on: Development uses the development-store caps for
                  local testing ({data.usage.productLimit} products /{" "}
                  {data.usage.filterLimit} metafield filters).
                </p>
              </Banner>
            )}

            {data.partnerDevelopment &&
              data.currentPlan === "free" &&
              !data.devUnlockLimits &&
              !data.pendingChargeBlocked && (
                <Banner tone="info">
                  <p>
                    This is a Shopify development store. Caps here are 5,000
                    products, 25 metafield filters, and 90-day analytics.
                    Choosing Standard, Pro, or Plus opens a Shopify test
                    charge you can approve or cancel without a payment method.
                  </p>
                </Banner>
              )}

            {data.pendingChargeBlocked ? (
              <Banner tone="warning" title="Close the approval page and choose a plan again">
                <p>
                  Shopify shows “The shop cannot accept the provided charge” on
                  Cancel because this development store was sent a live charge.
                  Close that tab, then choose Standard, Pro, or Plus below. The next
                  page is a test charge, so Approve and Cancel both work, and
                  the store is not billed.
                </p>
              </Banner>
            ) : pendingConfirmationUrl ? (
              <Banner tone="warning" title="Approve your plan">
                <BlockStack gap="200">
                  <p>
                    Shopify is waiting for you to approve the Findly
                    subscription charge. Use Approve plan to open the saved
                    confirmation page — a new charge is not created.
                  </p>
                  <Button
                    variant="primary"
                    loading={approving}
                    disabled={Boolean(upgradingPlan) || cancelling}
                    onClick={() =>
                      fetcher.submit(
                        { intent: "approve_pending" },
                        { method: "POST" },
                      )
                    }
                  >
                    {approving ? "Redirecting to Shopify…" : "Approve plan"}
                  </Button>
                </BlockStack>
              </Banner>
            ) : liveUnpaid && !data.devUnlockLimits ? (
              <Banner tone="warning">
                <p>
                  Live stores use Standard, Pro, or Plus. Choose a plan below to
                  index your catalog. Standard is ${standard.amount.toFixed(2)}{" "}
                  every 30 days; Pro is ${pro.amount.toFixed(2)} every 30 days;
                  Plus is ${plus.amount.toFixed(2)} every 30 days. No trial.
                </p>
              </Banner>
            ) : null}

            {!data.usage.withinLimits && (
              <Banner tone="warning">
                <p>
                  You are over plan limits ({data.usage.productCount}/
                  {data.usage.productLimit} products, {data.usage.filterCount}/
                  {data.usage.filterLimit} metafield filters). Upgrade to Standard,
                  Pro, or Plus, or reduce usage.
                </p>
              </Banner>
            )}

            <InlineGrid columns={{ xs: 1, md: 2 }} gap="400">
              <Card>
                <BlockStack gap="200">
                  <Text as="h2" variant="headingMd">
                    Plan details
                  </Text>
                  <Text as="p">
                    {data.currentPlan === "free" ? freePlanLabel : currentPlan.name}
                  </Text>
                  {liveUnpaid && !data.devUnlockLimits ? (
                    <Text as="p" tone="subdued">
                      Status: {subStatus}. There is no free plan on live stores.
                    </Text>
                  ) : data.currentPlan === "free" ? (
                    <Text as="p" tone="subdued">
                      Status: {subStatus}. ${free.amount.toFixed(2)}/month — no
                      Shopify charge.
                    </Text>
                  ) : (
                    <Text as="p" tone="subdued">
                      Status: {subStatus}. $
                      {currentPlan.amount.toFixed(2)}{" "}
                      {currentPlan.currencyCode} every 30 days. No trial.
                    </Text>
                  )}
                </BlockStack>
              </Card>
              <Card>
                <BlockStack gap="200">
                  <Text as="h2" variant="headingMd">
                    Currently active products
                  </Text>
                  <Text as="p">
                    {data.usage.productCount} of {data.usage.productLimit}{" "}
                    products on this plan
                  </Text>
                  <ProgressBar progress={productPct} size="small" />
                  <Text as="p" tone="subdued">
                    Product cap: {data.usage.productLimit}. Metafield filters:{" "}
                    {data.usage.filterCount}/{data.usage.filterLimit}.
                  </Text>
                </BlockStack>
              </Card>
            </InlineGrid>

            <InlineGrid
              columns={{ xs: 1, md: 2, lg: showFreePlan ? 4 : 3 }}
              gap="400"
            >
              {showFreePlan ? (
              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    {free.name}
                  </Text>
                  <Text as="p" variant="headingLg">
                    Free
                  </Text>
                  <Text as="p" tone="subdued">
                    Development stores only — nothing for live shops
                  </Text>
                  <List>
                    <List.Item>Up to 5,000 products, 25 metafield filters, and 90-day analytics</List.Item>
                    <List.Item>Configure filters and search before going live</List.Item>
                    <List.Item>For development and partner test stores</List.Item>
                    <List.Item>Live shops start Standard on install</List.Item>
                  </List>
                  {data.currentPlan === "free" ? (
                    <Button disabled>Current plan</Button>
                  ) : (
                    <Button
                      tone="critical"
                      loading={cancelling}
                      disabled={Boolean(upgradingPlan) || cancelling || approving}
                      onClick={() => setDowngradeOpen(true)}
                    >
                      Downgrade to Development
                    </Button>
                  )}
                </BlockStack>
              </Card>
              ) : null}

              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    Standard
                  </Text>
                  <Text as="p" variant="headingLg">
                    ${standard.amount.toFixed(2)} / 30 days
                  </Text>
                  <Text as="p" tone="subdued">
                    Live store plan — billed from install
                  </Text>
                  <List>
                    <List.Item>
                      Collection filters, storefront search, theme app block
                    </List.Item>
                    <List.Item>
                      Up to {standard.productLimit} products and{" "}
                      {standard.filterLimit} metafield filters
                    </List.Item>
                    <List.Item>Starts on install. No trial.</List.Item>
                    <List.Item>Analytics kept for 90 days</List.Item>
                  </List>
                  {data.currentPlan === "standard" ? (
                    <Button disabled>Current plan</Button>
                  ) : (
                    <Button
                      loading={upgradingPlan === "standard"}
                      disabled={Boolean(upgradingPlan) || cancelling || approving}
                      onClick={() =>
                        fetcher.submit({ plan: "standard" }, { method: "POST" })
                      }
                    >
                      {paidPlanButtonLabel(
                        "standard",
                        upgradingPlan === "standard",
                      )}
                    </Button>
                  )}
                </BlockStack>
              </Card>

              <Card>
                <BlockStack gap="300">
                  <InlineStack gap="200" blockAlign="center">
                    <Text as="h2" variant="headingMd">
                      Pro
                    </Text>
                    <Badge tone="success">Recommended</Badge>
                  </InlineStack>
                  <Text as="p" variant="headingLg">
                    ${pro.amount.toFixed(2)} / 30 days
                  </Text>
                  <Text as="p" tone="subdued">
                    Larger live catalogs
                  </Text>
                  <List>
                    <List.Item>Everything in Standard</List.Item>
                    <List.Item>
                      Up to {pro.productLimit} products and {pro.filterLimit}{" "}
                      metafield filters
                    </List.Item>
                    <List.Item>Billed every 30 days. No trial.</List.Item>
                    <List.Item>Analytics kept for 180 days</List.Item>
                  </List>
                  {data.currentPlan === "pro" ? (
                    <Button disabled>Current plan</Button>
                  ) : (
                    <Button
                      variant="primary"
                      loading={upgradingPlan === "pro"}
                      disabled={Boolean(upgradingPlan) || cancelling || approving}
                      onClick={() =>
                        fetcher.submit({ plan: "pro" }, { method: "POST" })
                      }
                    >
                      {paidPlanButtonLabel("pro", upgradingPlan === "pro")}
                    </Button>
                  )}
                </BlockStack>
              </Card>

              <Card>
                <BlockStack gap="300">
                  <Text as="h2" variant="headingMd">
                    Plus
                  </Text>
                  <Text as="p" variant="headingLg">
                    ${plus.amount.toFixed(2)} / 30 days
                  </Text>
                  <Text as="p" tone="subdued">
                    Large catalogs
                  </Text>
                  <List>
                    <List.Item>Everything in Pro</List.Item>
                    <List.Item>
                      Up to {plus.productLimit} products and {plus.filterLimit}{" "}
                      metafield filters
                    </List.Item>
                    <List.Item>Analytics kept for 365 days</List.Item>
                    <List.Item>Billed every 30 days. No trial.</List.Item>
                  </List>
                  {data.currentPlan === "plus" ? (
                    <Button disabled>Current plan</Button>
                  ) : (
                    <Button
                      loading={upgradingPlan === "plus"}
                      disabled={Boolean(upgradingPlan) || cancelling || approving}
                      onClick={() =>
                        fetcher.submit({ plan: "plus" }, { method: "POST" })
                      }
                    >
                      {paidPlanButtonLabel("plus", upgradingPlan === "plus")}
                    </Button>
                  )}
                </BlockStack>
              </Card>
            </InlineGrid>

            <Banner tone="info">
              <p>
                {showFreePlan
                  ? "Compare plans in the cards above. "
                  : "Choose Standard, Pro, or Plus above. "}
                Paid plans bill immediately through Shopify — there is no trial
                and no 30-day money-back guarantee in Findly billing.
              </p>
            </Banner>
          </BlockStack>
        </Layout.Section>
      </Layout>

      <Modal
        open={showFreePlan && downgradeOpen && data.currentPlan !== "free"}
        onClose={() => setDowngradeOpen(false)}
        title="Downgrade to Development?"
        primaryAction={{
          content: "Downgrade to Development",
          destructive: true,
          loading: cancelling,
          onAction: () =>
            fetcher.submit(
              { intent: "cancel_to_free" },
              { method: "POST" },
            ),
        }}
        secondaryActions={[
          {
            content: "Keep current plan",
            onAction: () => setDowngradeOpen(false),
          },
        ]}
      >
        <Modal.Section>
          <BlockStack gap="200">
            <Text as="p">
              This cancels your Shopify app subscription. Live stores are not
              included on Development.
            </Text>
            {onPaid ? (
              <Text as="p">
                Development caps are {free.productLimit} products and{" "}
                {free.filterLimit} metafield filters on live shops. You
                currently have {data.usage.productCount} products and{" "}
                {data.usage.filterCount} metafield filters on {currentPlan.name}{" "}
                (limits {data.usage.productLimit} / {data.usage.filterLimit}).
                Features stay available; anything over Development caps is
                limited until you upgrade again or reduce usage.
              </Text>
            ) : null}
          </BlockStack>
        </Modal.Section>
      </Modal>
    </Page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
