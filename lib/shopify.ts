/**
 * Shopify Admin API (server only).
 * Uses the Dev Dashboard app's client ID + secret to get a 24-hour access token
 * (client credentials grant). The app must be installed on the store, belong to the same
 * Shopify organization, and have these scopes on its released version:
 *   read_orders, write_orders, write_fulfillments,
 *   read_merchant_managed_fulfillment_orders, write_merchant_managed_fulfillment_orders
 * (write_orders + write_fulfillments are for marking delivered orders paid/delivered and tagging returns)
 *
 * Env: SHOPIFY_STORE_DOMAIN (e.g. dwatson.myshopify.com), SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET
 * Optional: SHOPIFY_NOTIFY_CUSTOMER=true (send Shopify's shipping email), SHOPIFY_TRACKING_COMPANY
 */

const API_VERSION = "2026-07";

let cached: { token: string; until: number } | null = null;

export function shopifyConfigured() {
  return !!(process.env.SHOPIFY_STORE_DOMAIN && process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET);
}

function shopHost() {
  return (process.env.SHOPIFY_STORE_DOMAIN ?? "").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
}

async function token(): Promise<string> {
  if (cached && Date.now() < cached.until) return cached.token;
  const res = await fetch(`https://${shopHost()}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: process.env.SHOPIFY_CLIENT_ID ?? "",
      client_secret: process.env.SHOPIFY_CLIENT_SECRET ?? "",
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Shopify token request failed (${res.status}): ${text.slice(0, 200)}`);
  const json = JSON.parse(text) as { access_token: string; expires_in?: number };
  cached = { token: json.access_token, until: Date.now() + ((json.expires_in ?? 86399) - 120) * 1000 };
  return json.access_token;
}

async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await fetch(`https://${shopHost()}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": await token() },
    body: JSON.stringify({ query, variables }),
  });
  const json = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[] | string };
  if (!res.ok || json.errors) {
    const msg = Array.isArray(json.errors) ? json.errors.map((e) => e.message).join("; ") : String(json.errors ?? res.status);
    throw new Error(`Shopify API error: ${msg}`);
  }
  return json.data as T;
}

const ORDER_QUERY = `
query ($id: ID!) {
  order(id: $id) {
    displayFulfillmentStatus
    cancelledAt
    fulfillmentOrders(first: 20) { nodes { id status } }
  }
}`;

const FULFILL = `
mutation ($fulfillment: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $fulfillment) {
    fulfillment { id status }
    userErrors { field message }
  }
}`;

export type FulfillResult = { ok: true; status: "fulfilled" | "already" } | { ok: false; message: string };

/** Marks every open item of the order as fulfilled, with the parcel's tracking code. */
export async function fulfillOrder(shopifyOrderId: string, trackingNumber: string): Promise<FulfillResult> {
  try {
    const gid = shopifyOrderId.startsWith("gid://") ? shopifyOrderId : `gid://shopify/Order/${shopifyOrderId}`;
    type O = { order: { displayFulfillmentStatus: string; cancelledAt: string | null; fulfillmentOrders: { nodes: { id: string; status: string }[] } } | null };
    const data = await gql<O>(ORDER_QUERY, { id: gid });
    if (!data.order) return { ok: false, message: "Order not found in Shopify." };
    if (data.order.cancelledAt) return { ok: false, message: "Order is cancelled in Shopify." };
    const open = data.order.fulfillmentOrders.nodes.filter((n) => n.status === "OPEN" || n.status === "IN_PROGRESS");
    if (open.length === 0) {
      return data.order.displayFulfillmentStatus === "FULFILLED"
        ? { ok: true, status: "already" }
        : { ok: false, message: `Nothing to fulfill (Shopify shows ${data.order.displayFulfillmentStatus.toLowerCase()}).` };
    }
    type F = { fulfillmentCreate: { fulfillment: { id: string } | null; userErrors: { message: string }[] } };
    const res = await gql<F>(FULFILL, {
      fulfillment: {
        lineItemsByFulfillmentOrder: open.map((n) => ({ fulfillmentOrderId: n.id })),
        notifyCustomer: process.env.SHOPIFY_NOTIFY_CUSTOMER === "true",
        trackingInfo: { company: process.env.SHOPIFY_TRACKING_COMPANY || "Rider Trace", number: trackingNumber },
      },
    });
    const errs = res.fulfillmentCreate.userErrors;
    if (errs.length) return { ok: false, message: errs.map((e) => e.message).join("; ") };
    return { ok: true, status: "fulfilled" };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

// ── after the rider closes the parcel ───────────────────────────────────────────────

const OUTCOME_QUERY = `
query ($id: ID!) {
  order(id: $id) {
    cancelledAt
    canMarkAsPaid
    displayFinancialStatus
    note
    fulfillments(first: 10) { id displayStatus }
  }
}`;

const MARK_PAID = `
mutation ($input: OrderMarkAsPaidInput!) {
  orderMarkAsPaid(input: $input) { order { displayFinancialStatus } userErrors { field message } }
}`;

const DELIVERED_EVENT = `
mutation ($fulfillmentEvent: FulfillmentEventInput!) {
  fulfillmentEventCreate(fulfillmentEvent: $fulfillmentEvent) { fulfillmentEvent { id status } userErrors { field message } }
}`;

const TAGS_ADD = `
mutation ($id: ID!, $tags: [String!]!) {
  tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
}`;

const SET_NOTE = `
mutation ($input: OrderInput!) {
  orderUpdate(input: $input) { order { id } userErrors { field message } }
}`;

export const RETURN_TAG = "rider_returned";

type OutcomeOrder = {
  order: { cancelledAt: string | null; canMarkAsPaid: boolean; displayFinancialStatus: string | null; note: string | null; fulfillments: { id: string; displayStatus: string | null }[] } | null;
};
type Errs = { userErrors: { message: string }[] };
const errs = (r: Errs) => (r.userErrors.length ? r.userErrors.map((e) => e.message).join("; ") : null);

export type OutcomeResult = { ok: true; done: string[] } | { ok: false; message: string };

/**
 * Delivered: marks the COD order paid (cash collected) and sets its shipment to Delivered.
 * Returned: adds the tag rider_returned and a note with the reason, so the team can cancel or restock.
 * Safe to run twice: steps already done in Shopify are skipped.
 */
export async function closeOrder(
  shopifyOrderId: string,
  outcome: "delivered" | "returned",
  info: { trk: string; at: number; rider: string; reason?: string; cod: number }
): Promise<OutcomeResult> {
  try {
    const gid = shopifyOrderId.startsWith("gid://") ? shopifyOrderId : `gid://shopify/Order/${shopifyOrderId}`;
    const read = () => gql<OutcomeOrder>(OUTCOME_QUERY, { id: gid });
    let data = await read();
    if (!data.order) return { ok: false, message: "Order not found in Shopify." };
    if (data.order.cancelledAt) return { ok: false, message: "Order is cancelled in Shopify." };
    const done: string[] = [];
    const when = new Date(info.at);
    const stamp = when.toLocaleString("en-GB", { timeZone: "Asia/Karachi", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

    if (outcome === "delivered") {
      // 1. the shipment must exist before it can be marked delivered (handover sync may have failed)
      if (data.order.fulfillments.length === 0) {
        const f = await fulfillOrder(shopifyOrderId, info.trk);
        if (!f.ok) return { ok: false, message: `Could not fulfil first: ${f.message}` };
        data = await read();
        if (!data.order) return { ok: false, message: "Order not found in Shopify." };
        done.push("fulfilled");
      }
      // 2. cash on delivery collected → paid (skipped for prepaid or already paid orders)
      if (data.order.canMarkAsPaid && info.cod > 0) {
        const r = await gql<{ orderMarkAsPaid: Errs }>(MARK_PAID, { input: { id: gid } });
        const e = errs(r.orderMarkAsPaid);
        if (e) return { ok: false, message: `Could not mark paid: ${e}` };
        done.push("marked paid");
      }
      // 3. shipment status → Delivered
      for (const f of data.order.fulfillments) {
        if ((f.displayStatus ?? "").toUpperCase() === "DELIVERED") continue;
        const r = await gql<{ fulfillmentEventCreate: Errs }>(DELIVERED_EVENT, {
          fulfillmentEvent: { fulfillmentId: f.id, status: "DELIVERED", happenedAt: when.toISOString(), message: `Delivered by ${info.rider} (Rider Trace)` },
        });
        const e = errs(r.fulfillmentEventCreate);
        if (e) return { ok: false, message: `Could not set Delivered: ${e}` };
        done.push("shipment delivered");
      }
      return { ok: true, done };
    }

    // returned
    const r1 = await gql<{ tagsAdd: Errs }>(TAGS_ADD, { id: gid, tags: [RETURN_TAG] });
    const e1 = errs(r1.tagsAdd);
    if (e1) return { ok: false, message: `Could not add tag: ${e1}` };
    done.push(`tagged ${RETURN_TAG}`);
    const line = `Rider Trace: returned by ${info.rider} on ${stamp}. Reason: ${info.reason ?? "not given"}.`;
    const note = data.order.note ?? "";
    if (!note.includes(line)) {
      const r2 = await gql<{ orderUpdate: Errs }>(SET_NOTE, { input: { id: gid, note: note ? `${note}\n${line}` : line } });
      const e2 = errs(r2.orderUpdate);
      if (e2) return { ok: false, message: `Could not add note: ${e2}` };
      done.push("note added");
    }
    return { ok: true, done };
  } catch (e) {
    const msg = (e as Error).message;
    // the app version lacks the new permissions
    if (/access denied|access scope|not approved|ACCESS_DENIED/i.test(msg)) {
      return { ok: false, message: "The Shopify app needs the write_orders and write_fulfillments permissions. Add them in the Dev Dashboard, release, and approve the update on the store." };
    }
    return { ok: false, message: msg };
  }
}
