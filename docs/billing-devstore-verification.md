# Billing dev-store verification

Run on a Shopify **development store** with test charges. Watch the web and worker logs (`[billing]` lines). Record each result in the last column. Steps marked **UNCLEAR** answer open audit questions.

Run the local proof first: `npx tsx scripts/verify-billing-plans.ts`. It should end with `ALL PASS`.

| # | Action | Expected | Where to look | Result |
|---|---|---|---|---|
| 1a | Fresh install. Dev stores skip the background Standard charge (`startStandardSubscriptionIfLive` returns early), so create the same state by hand: on Pricing click **Choose Standard**, then go back without approving. | A pending Standard charge exists. | Log: `[billing-audit] ... action=create status=PENDING` | |
| 1b | On Pricing, click **Upgrade to Pro**. | Approval page says **Findly Pro, $19.99 USD every 30 days**. | Shopify approval page | |
| 1c | Go back without approving. Click **Plus**, then **Standard**. | Each page matches the click: Findly Plus $34.99, then Findly Standard $11.99. | Approval page. Log after each click: `declined superseded pending charge (Findly …)` | |
| 2 | **UNCLEAR: can a pending charge be cancelled?** After 1b, open the earlier Standard approval link in another tab. | Shopify shows the charge as cancelled or unavailable, and Approve is not possible. | That tab. Log: `declined superseded pending charge` means Shopify accepted the cancel; `could not decline superseded pending charge … <message>` means it refused (copy the message). | |
| 3 | Approve Pro. Then click **Upgrade to Plus** and approve. Refresh Pricing 3 times during and after. | Pricing shows Pro (1,000 / 15), then Plus (5,000 / 40). It never shows "No paid plan" or 0 products in between. | Pricing "Plan details" and product cap. Log may show `webhook CANCELLED … is the stored ACTIVE charge; deferring to billing.syncFromShopify` or `… ignored: not the current subscription`, then `syncFromShopify ok` | |
| 4 | **UNCLEAR: delayed downgrade, two ACTIVE subscriptions.** On Plus, click **Switch to Pro** and approve. Then **Switch to Standard** and approve. | Record whether Shopify applies each change immediately or at the end of the billing cycle, the plan Pricing shows, and the caps enforced meanwhile. If it is delayed, click the same target again and record whether a second charge page opens. | Pricing. Shopify Admin → Settings → Billing → Subscriptions (count the ACTIVE Findly subscriptions). Log `[billing-audit] action=sync shopifySubscriptionId=…` | |
| 5 | Click **Upgrade** to any plan and close the approval tab. Reopen Findly. | Current plan and caps unchanged. No "Approve your plan" banner for a paid-to-paid switch. | Pricing. Log: no `status=CANCELLED` for the current subscription | |
| 6a | Dev store: **Downgrade to Development** and confirm. | Plan becomes Development (5,000 / 25). The Shopify charge is cancelled. | Pricing toast "You are on the Development plan." Log `action=cancel`, then `action=demote` | |
| 6b | Live (non-partner) store: try the same. | Button is hidden. A forced POST returns "Live stores cannot switch to the Development plan." | Pricing / network response | |

## Log lines added in the hardening pass

- `[billing] declined superseded pending charge (<plan name>) for <shop> id=<gid> status=<status>`: the old plan's approval link was closed.
- `[billing] could not decline superseded pending charge (<plan name>) … : <message>` or `[billing] decline superseded pending charge (<plan name>) failed …`: the cancel failed. Expected to be harmless; the merchant is still sent to the new plan.
- `[billing] webhook <STATUS> for <shop> id=<gid> ignored: not the current subscription (local id=<gid>)`: the webhook was for an older or superseded charge.
- `[billing] webhook <STATUS> for <shop> id=<gid> is the stored ACTIVE charge; deferring to billing.syncFromShopify`: the shop's plan is decided by the queued sync, which reads Shopify's real active subscriptions.
