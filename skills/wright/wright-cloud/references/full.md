# Instrumentation and shop checks

## 1. Track an actual funnel

Inspect existing AnalyticsService calls, tutorial state, profile loading and the authoritative completion conditions. For a tutorial, a first join, first successful craft and first equipped item might be appropriate, but only if the game actually requires them. Keep a stable numeric order. Do not fire on each respawn or on unverified client input. Use LogOnboardingFunnelStepEvent for one-time onboarding. For a repeatable flow use LogFunnelStepEvent with one opaque session ID per attempt, not per step. Do not send names, chat, user IDs or free text as fields.

In a private playtest capture calls at the analytics boundary. Complete the flow, repeat a milestone, exit early, reconnect, and begin another attempt. Check player, funnel, session continuity, deduplication, names and order. Remove temporary instrumentation. Test observations are not proof of live ingestion. The creator publishes separately and checks View Events in Creator Dashboard. Charts can lag by a day. Roblox may infer earlier steps, and user counts are not attempts.

## 2. Verify fulfillment without purchases

For a pass, check ownership on the server on join and after a purchase. Recompute the entitlement rather than multiplying a benefit twice. A failed ownership request is not proof of non-ownership. Check a returning owner, a non-owner, a declined prompt, a duplicate event, and a failed lookup followed by recovery. Use platform product info rather than hardcoded regional prices.

For repeatable products, find the existing server receipt dispatcher. Preserve unrelated routes and its storage contract. Use the product ID returned by the developer product listing, not a pass ID or the receipt's unique purchase ID. Persist the benefit and processed purchase ID together in the game's existing durable transaction. Never grant on a client signal or prompt completion. Do not perform external side effects inside a retryable storage transform.

Exercise the real grant function with fake player, receipt and persistence dependencies. No live prompts, Robux, production data stores or publishing:

| Test | Expected result |
| --- | --- |
| Cancelled prompt, no receipt | No grant |
| Player absent or profile not loaded | NotProcessedYet; no grant |
| Storage fails before commit | NotProcessedYet; retry can grant once |
| Commit succeeds, acknowledgement lost | Replay sees durable marker; PurchaseGranted, no second benefit |
| Two servers process the same purchase ID | One committed benefit; both can acknowledge after commit |
| Same player and product, distinct purchase IDs | Two independent benefits |
| Unrelated product | Existing dispatcher still handles it; never acknowledge an unhandled receipt |

If a listing succeeds but wiring fails, give the creator its ID and what remains off sale. Inspect it with `read_shop` before any further change. Only after the creator confirms the tested server code is live should a separate `change_shop_item` request enable sales.

## 3. Trials, pricing and recurring subscriptions

**Pass trials.** Search the real server scripts for ownership caches, join bonuses, saved unlocks and prompt handlers. A successful prompt and UserOwnsGamePassAsync can both mean a trial. Call MarketplaceService:GetPassOwnershipAsync(player, passId) on the server inside a protected call. Use Active for access and Owned for any permanent grant. Never save temporary ownership. Recheck at use because expiration has no event. On an error, don't issue a permanent reward or erase a previous purchase. Simulate trial start, expiry, rejoin, conversion to paid and duplicate callbacks. A trial can be configured off sale but won't be offered until the pass is on sale.

**Managed pricing.** Before enabling, inspect hardcoded price labels, cached prices, and any gifting or trading rules. Use current player-specific product info on the client. Never multiply a receipt grant by a client-supplied price. The listing's default price is not a quote. If game enrollment is required, point to Monetization > Managed Pricing.

**Monthly subscriptions.** Confirm perks, billing method and cadence. Draft a unique name, description, cover brief, and a product type (durable, consumable or currency). For Robux billing the minimum is 49 Robux with regional pricing; local currency uses a tier. The creator creates the listing in Creator Dashboard > Monetization > Subscriptions and leaves it inactive. Ask for the resulting EXP- ID, not credentials. Roblox sign-in cannot read or edit this catalog. Do not infer a catalog from historical analytics, use player subscription endpoints, or try alternate credentials when access is refused.

- On the server recompute perks on join and Players.UserSubscriptionStatusChanged for the correct player and subscription. Use MarketplaceService:GetUserSubscriptionStatusAsync(player, subscriptionId).IsSubscribed. Protect calls, discard stale responses and retry transient failures. Do not persist a permanent ownership flag. A cancellation can leave the current paid period active.
- Display the localized DisplayPrice and DisplaySubscriptionPeriod from GetSubscriptionProductInfoAsync on the client. Respect IsForSale. PromptSubscriptionPurchaseFinished is not proof of purchase. Do not issue recurring currency on every join or status event. Require a durable, verified per-period grant record for consumables.
- Simulate no membership, activation, renewal, cancellation before period end, expiry, independent overlapping subscriptions, duplicate notifications, and lookup failure. Removing one entitlement must not erase another perk source. Preserve existing pass owners when adding a subscription.
- After the creator confirms deployed fulfillment, activation is a separate Dashboard step. The shortened game name at first activation is permanent. Taking a subscription off sale requires a separate renewal choice; never assume the creator wants cancellations or refunds.
