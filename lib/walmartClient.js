// Server-side only. Reads credentials from environment variables set in
// your hosting platform (e.g. Vercel Project Settings > Environment
// Variables). NEVER exposed to the browser.
//
// Every exported function here takes an `accountId` as its first argument
// (see lib/accounts.js for the registry) so the same client code can talk
// to any number of separate Walmart seller accounts. Access tokens are
// cached per-account, since each account has its own credentials/token.

import { getAccountCredentials } from "./accounts";

const BASE_URLS = {
  sandbox: "https://sandbox.walmartapis.com",
  production: "https://marketplace.walmartapis.com",
};

// accountId -> { token, expiresAt }
const tokenCache = new Map();

function getConfig(accountId) {
  const { clientId, clientSecret, configured } = getAccountCredentials(accountId);
  const env = process.env.WALMART_ENV || "production";
  if (!configured) {
    throw new Error(`Missing Walmart API credentials for account "${accountId}".`);
  }
  const baseUrl = BASE_URLS[env];
  if (!baseUrl) throw new Error(`Unknown WALMART_ENV "${env}".`);
  return { clientId, clientSecret, baseUrl };
}

async function getAccessToken(accountId) {
  const now = Date.now();
  const cached = tokenCache.get(accountId);
  if (cached && now < cached.expiresAt - 60_000) return cached.token;

  const { clientId, clientSecret, baseUrl } = getConfig(accountId);
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  const res = await fetch(`${baseUrl}/v3/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "WM_SVC.NAME": "Walmart Marketplace",
      "WM_QOS.CORRELATION_ID": crypto.randomUUID(),
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) throw new Error(`Walmart token request failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  tokenCache.set(accountId, {
    token: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  });
  return data.access_token;
}

async function walmartRequest(accountId, path, query = {}) {
  const { baseUrl } = getConfig(accountId);
  const token = await getAccessToken(accountId);
  const url = new URL(`${baseUrl}${path}`);
  Object.entries(query).forEach(([k, v]) => {
    if (v !== undefined) url.searchParams.set(k, v);
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  let res;
  try {
    res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        "WM_SVC.NAME": "Walmart Marketplace",
        "WM_QOS.CORRELATION_ID": crypto.randomUUID(),
        "WM_SEC.ACCESS_TOKEN": token,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`Walmart API ${path} failed: ${res.status} ${await res.text()}`);
  // Some endpoints answer an empty result with an empty body.
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

function parseWalmartDate(raw) {
  if (!raw) return null;
  const isNumeric = typeof raw === "string" && /^\d+$/.test(raw);
  const d = isNumeric ? new Date(Number(raw)) : new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Debug-only: exposes the authenticated request helper to probe routes. */
export const walmartRequestRaw = (accountId, path, query) => walmartRequest(accountId, path, query);

/** An order's creation day as YYYY-MM-DD (UTC), or null. */
export function getOrderDay(order) {
  const d = parseWalmartDate(order?.orderDate);
  return d ? d.toISOString().slice(0, 10) : null;
}

// Walmart's Orders API returns every line regardless of fulfillment
// outcome, INCLUDING fully or partially cancelled ones - confirmed via a
// live diagnostic showing 11 "Cancelled" line-statuses worth $632.93 in an
// account's July data, none of which should count as revenue, cost, or
// order/unit volume (this is exactly why Sellerboard's order/unit counts
// ran lower than ours for the same period). This computes what fraction of
// a line's ordered quantity is still "live" (not cancelled), so revenue,
// quantity, and downstream COGS matching can all be scaled down together
// for partial cancellations, and skipped entirely for full ones.
function nonCancelledQuantityRatio(line) {
  const orderedQty = Number(line?.orderLineQuantity?.amount || line?.orderLineQuantity || 0) || 1;
  const statuses = line?.orderLineStatuses?.orderLineStatus || [];
  let cancelledQty = 0;
  for (const s of statuses) {
    if (s?.status === "Cancelled") cancelledQty += Number(s?.statusQuantity?.amount || 0);
  }
  if (cancelledQty <= 0) return 1;
  return Math.max(orderedQty - cancelledQty, 0) / orderedQty;
}

function extractOrderRevenue(order) {
  const orderDate = parseWalmartDate(order?.orderDate);
  let revenue = 0;
  const lines = order?.orderLines?.orderLine || [];
  for (const line of lines) {
    const ratio = nonCancelledQuantityRatio(line);
    if (ratio <= 0) continue;
    const charges = line?.charges?.charge || [];
    for (const charge of charges) {
      if (charge?.chargeType === "PRODUCT") revenue += Number(charge?.chargeAmount?.amount || 0) * ratio;
    }
  }
  return { orderDate, revenue, purchaseOrderId: order?.purchaseOrderId };
}

/**
 * Extracts per-line-item detail from a single order: sku, title, quantity,
 * and the PRODUCT revenue attributed to that line. Used for cost-of-goods
 * matching (see lib/avgCosts.js) since aggregate order totals alone
 * can't be tied back to a per-SKU cost. Cancelled units are excluded (see
 * nonCancelledQuantityRatio above) so a cancelled sale doesn't consume real
 * inventory cost or count toward unit/order volume.
 */
function extractOrderLineItems(order) {
  const orderDate = parseWalmartDate(order?.orderDate);
  const purchaseOrderId = order?.purchaseOrderId;
  const lines = order?.orderLines?.orderLine || [];
  const items = [];
  for (const line of lines) {
    const ratio = nonCancelledQuantityRatio(line);
    if (ratio <= 0) continue; // fully cancelled - never happened, don't count it anywhere
    const charges = line?.charges?.charge || [];
    let lineRevenue = 0;
    for (const charge of charges) {
      if (charge?.chargeType === "PRODUCT") lineRevenue += Number(charge?.chargeAmount?.amount || 0);
    }
    const orderedQuantity = Number(line?.orderLineQuantity?.amount || line?.orderLineQuantity || 0) || 1;
    const quantity = Math.round(orderedQuantity * ratio);
    items.push({
      purchaseOrderId,
      orderDate: orderDate ? orderDate.toISOString().slice(0, 10) : null,
      lineNumber: line?.lineNumber || null,
      sku: line?.item?.sku || null,
      upc: line?.item?.upc || line?.item?.gtin || null,
      title: line?.item?.productName || null,
      quantity,
      revenue: lineRevenue * ratio,
    });
  }
  return items;
}

/**
 * Flattens every order line across a list of orders - one entry per SKU per
 * order - for cost-of-goods matching against the client's item costs.
 */
export function extractAllOrderLineItems(orders) {
  const all = [];
  for (const order of orders) {
    all.push(...extractOrderLineItems(order));
  }
  return all;
}

async function getAllOrders(accountId, { createdStartDate, createdEndDate, shipNodeType, limit = 200 }) {
  const allOrders = [];
  let query = { createdStartDate, createdEndDate, limit, shipNodeType };
  let nextCursor = null;
  const MAX_PAGES = 50;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = nextCursor
      ? await walmartRequest(accountId, `/v3/orders${nextCursor}`, {})
      : await walmartRequest(accountId, "/v3/orders", query);
    const list = data?.list;
    if (list?.elements?.order) allOrders.push(...list.elements.order);
    nextCursor = list?.meta?.nextCursor;
    if (!nextCursor) break;
  }
  return allOrders;
}

export async function getAllOrdersAllFulfillmentTypes(accountId, { createdStartDate, createdEndDate }) {
  const seen = new Map();
  for (const shipNodeType of ["SellerFulfilled", "WFSFulfilled"]) {
    const orders = await getAllOrders(accountId, { createdStartDate, createdEndDate, shipNodeType });
    for (const order of orders) {
      const key = order?.purchaseOrderId || JSON.stringify(order).slice(0, 100);
      if (!seen.has(key)) seen.set(key, order);
    }
  }
  return [...seen.values()];
}

export function aggregateRevenueByOrderId(orders) {
  const byOrderId = {};
  for (const order of orders) {
    const { orderDate, revenue, purchaseOrderId } = extractOrderRevenue(order);
    if (!purchaseOrderId) continue;
    byOrderId[purchaseOrderId] = {
      orderDate: orderDate ? orderDate.toISOString().slice(0, 10) : null,
      revenue: (byOrderId[purchaseOrderId]?.revenue || 0) + revenue,
    };
  }
  return byOrderId;
}

export function aggregateRevenueByDay(orders) {
  const byDay = {};
  for (const order of orders) {
    const { orderDate, revenue } = extractOrderRevenue(order);
    if (!orderDate) continue;
    const key = orderDate.toISOString().slice(0, 10);
    byDay[key] = (byDay[key] || 0) + revenue;
  }
  return byDay;
}

// --- Recon (payments/settlement) data ---

function parseReconSettlementDate(mmddyyyy) {
  if (!mmddyyyy || mmddyyyy.length !== 8) return null;
  const mm = mmddyyyy.slice(0, 2);
  const dd = mmddyyyy.slice(2, 4);
  const yyyy = mmddyyyy.slice(4, 8);
  const d = new Date(`${yyyy}-${mm}-${dd}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Pages are walked with the `nextOffset` Walmart returns (a file position,
// -1 at the end), not offset += page size: an offset of 200 is rejected with 400
// INVALID_OFFSET, and swallowing that error silently capped every report
// at its first 200 rows - most of a busy account's settlements were never
// read, so their orders sat on estimates for good. Errors after page 1 now
// throw instead of quietly truncating.
async function getAllReconReportJson(accountId, reportDate) {
  const allRows = [];
  let offset = 0;
  const noOfRecords = 200;
  const MAX_PAGES = 100;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await walmartRequest(accountId, "/v3/report/reconreport/reconFileJson", {
      reportVersion: "v1",
      reportDate,
      offset,
      noOfRecords,
    });
    const rows = data?.reportData || [];
    allRows.push(...rows);
    // nextOffset is a position in Walmart's file (e.g. 76397), -1 at the
    // end. totalRecords is only the count on THIS page, not the report.
    const next = Number(data?.nextOffset);
    if (!rows.length || !Number.isFinite(next) || next < 0 || next === offset) break;
    offset = next;
  }
  return allRows;
}

/** Debug-only twin of getAllReconReportJson that reports what each page returned. */
export async function debugReconReportPages(accountId, reportDate) {
  const pages = [];
  const orderIds = new Set();
  let minPosted = null;
  let maxPosted = null;
  let offset = 0;
  for (let page = 1; page <= 100; page++) {
    let rows;
    let next;
    try {
      const data = await walmartRequest(accountId, "/v3/report/reconreport/reconFileJson", {
        reportVersion: "v1",
        reportDate,
        offset,
        noOfRecords: 200,
      });
      rows = data?.reportData || [];
      pages.push({ page, offset, rows: rows.length, nextOffset: data?.nextOffset, totalRecords: data?.totalRecords });
      next = data?.nextOffset;
    } catch (err) {
      pages.push({ page, offset, error: String(err.message).slice(0, 300) });
      break;
    }
    for (const row of rows) {
      const id = row["Purchase Order #"] || row["Customer Order #"];
      if (id) orderIds.add(id);
      const posted = String(row["Transaction Posted Timestamp"] || "").slice(0, 10);
      if (posted && (!minPosted || posted < minPosted)) minPosted = posted;
      if (posted && (!maxPosted || posted > maxPosted)) maxPosted = posted;
    }
    next = Number(next);
    if (!rows.length || !Number.isFinite(next) || next < 0 || next === offset) break;
    offset = next;
  }
  return { pages, distinctOrders: orderIds.size, minPosted, maxPosted };
}

export async function getAvailableReconReportDates(accountId) {
  const available = await walmartRequest(accountId, "/v3/report/reconreport/availableReconFiles", {
    reportVersion: "v1",
  });
  return available?.availableApReportDates || [];
}

/**
 * Fetches settlement rows for a date range.
 *
 * Returns:
 *  - rows: the rows that belong to the range. A row tied to an order
 *    (Purchase Order # / Customer Order #) belongs to that ORDER's range,
 *    whenever it posted - an order placed Aug 17 typically settles in
 *    September, and filtering by posted date alone threw those fees away
 *    (leaving the order stuck on an estimate) while pulling the prior
 *    month's late settlements into this range with no revenue to match.
 *    Pass `orderIds` (the orders created in the range) to enable this.
 *    Rows with no order reference (account-level charges) still belong to
 *    the day they posted.
 *  - allRows: everything fetched, including the lookback window - used to
 *    train the fee estimator on more history than the displayed range.
 */
export async function getReconDataForDateRange(accountId, { startDate, endDate, orderIds = null, lookbackDays = 0 }) {
  const available = await walmartRequest(accountId, "/v3/report/reconreport/availableReconFiles", {
    reportVersion: "v1",
  });
  const allDates = available?.availableApReportDates || [];
  const start = new Date(startDate);
  const end = new Date(endDate);

  // A settlement report's *publish* date lags behind the transactions it
  // covers - Walmart publishes these roughly every two weeks, and an order
  // near the end of our query range might not be reported until a report
  // published well after our endDate. Cast a wide net on which reports to
  // fetch (45 days after the range, plus any training lookback before it),
  // then pick the individual ROWS that belong below - which report a row
  // happened to arrive in doesn't matter.
  const dayMs = 24 * 60 * 60 * 1000;
  const searchStart = new Date(start.getTime() - Math.max(30, lookbackDays) * dayMs);
  const searchEnd = new Date(end.getTime() + 45 * dayMs);
  const candidateDates = allDates.filter((d) => {
    const parsed = parseReconSettlementDate(d);
    return parsed && parsed >= searchStart && parsed <= searchEnd;
  });

  const allRows = [];
  for (const reportDate of candidateDates) {
    const rows = await getAllReconReportJson(accountId, reportDate);
    allRows.push(...rows);
  }

  // The latest transaction date actually present across everything we
  // fetched - this is the real "settled through" cutoff. Any day after
  // this genuinely has no fee/commission data available from Walmart yet
  // (not because there were no fees, but because they haven't published
  // it), which is different from a day that settled with $0 in fees.
  let settledThroughDate = null;
  for (const row of allRows) {
    const posted = new Date(row["Transaction Posted Timestamp"]);
    if (Number.isNaN(posted.getTime())) continue;
    if (!settledThroughDate || posted > settledThroughDate) settledThroughDate = posted;
  }

  // endDate should include the entire day, not just midnight.
  const endInclusive = new Date(end.getTime() + 24 * 60 * 60 * 1000 - 1);
  const rows = allRows.filter((row) => {
    const orderId = row["Purchase Order #"] || row["Customer Order #"];
    if (orderIds && orderId) return orderIds.has(String(orderId));
    const posted = new Date(row["Transaction Posted Timestamp"]);
    if (Number.isNaN(posted.getTime())) return false;
    return posted >= start && posted <= endInclusive;
  });

  return {
    rows,
    allRows,
    settledThroughDate: settledThroughDate ? settledThroughDate.toISOString().slice(0, 10) : null,
  };
}

const REVENUE_AMOUNT_TYPES = new Set(["Product Price", "Total Walmart Funded Savings", "Promo Code"]);
const INCENTIVE_AMOUNT_TYPES = new Set(["Total Walmart Funded Savings", "Promo Code"]);
// Real category names confirmed against this account's actual settlement
// report (see app/api/debug-recon). "Product tax" / "Product tax withheld"
// are deliberately excluded - they net to $0 (collected then remitted) and
// aren't part of the seller's revenue or cost.
//
// Fees are split into two economically different pieces rather than one
// blended total, because they behave differently as price changes:
//  - COMMISSION: Walmart's marketplace commission, a percentage of item
//    price (varies by category, confirmed ~13.5% for Toys & Games on this
//    account) - scales with revenue.
//  - FLAT_FEE: WFS fulfillment fees, driven by package weight/size tier,
//    not price - roughly constant per unit regardless of what the item
//    sells for (confirmed via a live diagnostic: a $5.75 "WFS Fulfillment
//    fee" line item on a $12.81 sale). Lumping this into a single "% of
//    revenue" rate badly overstates fees on any unit of a SKU priced above
//    its typical average, and understates them below it.
const COMMISSION_AMOUNT_TYPES = new Set(["Commission on Product"]);
const FLAT_FEE_AMOUNT_TYPES = new Set(["Fee/Reimbursement", "WFS Inventory Fee/Reimbursement"]);
const FEE_AMOUNT_TYPES = new Set([...COMMISSION_AMOUNT_TYPES, ...FLAT_FEE_AMOUNT_TYPES]);
// These Amount Types were already being captured for the "Fee & Cost
// Breakdown" display panel (see BREAKDOWN_FEE_LIKE_TYPES below) - things like
// a one-off WFS lost-inventory or damaged-inventory reimbursement, or an
// inbound-shipment fee - but were never actually added to `fees`, so they
// never affected profit even though real money moved. Kept as a separate set
// (not merged into FLAT_FEE_AMOUNT_TYPES) because these are lumpy one-off
// events, not per-unit fulfillment costs - mixing them into the commission/
// flat-fee split would corrupt feeEstimator's per-unit rate model for
// pending orders.
const EXTRA_FEE_AMOUNT_TYPES = new Set(["WFS Inbound Fee", "WFS Fee/Reimbursement", "Other tax (Fees)"]);
const ALL_FEE_AMOUNT_TYPES = new Set([...FEE_AMOUNT_TYPES, ...EXTRA_FEE_AMOUNT_TYPES]);
// Some real WFS operational charges/reimbursements (e.g. "WFS
// RC_InventoryDisposalFee", "WFS RC_InventoryRTVFee") post with a BLANK
// Amount Type and are only identifiable by this description prefix - same
// distinction buildFeeCostBreakdown already draws for the display panel.
const BLANK_TYPE_FEE_DESC_PATTERN = /^WFS[_ ]/i;
function isBlankTypeFeeRow(row) {
  return (row["Amount Type"] || "") === "" && BLANK_TYPE_FEE_DESC_PATTERN.test(row["Transaction Description"] || "");
}

function toNumber(value) {
  if (value === undefined || value === null || value === "") return 0;
  const num = Number(String(value).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(num) ? num : 0;
}

// A row is the customer-refunded portion of a sale when Transaction Type
// is "Refund" and its Amount Type is "Product Price" (confirmed via a live
// diagnostic: refunds post a full mirror-image set of rows - negative
// Product Price/tax, positive Commission/incentive reversal - all sharing
// the original order's Purchase Order #, with Transaction Description
// "Return Refund"). The separate return-shipping cost Walmart charges for
// processing that return posts under Transaction Type "Adjustment" with
// Amount Type "Fee/Reimbursement" and description "WFS Return Processing
// Fee" - only identifiable by that description, not by Amount Type/Transaction
// Type, since "Fee/Reimbursement" also covers unrelated fees like WFS
// Fulfillment fee.
function isRefundRow(row) {
  return row["Transaction Type"] === "Refund" && row["Amount Type"] === "Product Price";
}
function isRefundProcessingFeeRow(row) {
  return /return processing fee/i.test(row["Transaction Description"] || "");
}

// Some settlement rows (e.g. a blanket WFS lost/damaged-inventory
// reimbursement - "WFS Refund" / Amount Type "WFS Inventory
// Fee/Reimbursement", Transaction Type "Adjustment") post with NEITHER a
// Purchase Order # NOR a Customer Order #, since they're an account-level
// credit/charge, not tied to a specific sale. aggregateReconByOrder skips
// these entirely (nothing to key them by), and daily/totals in
// computeAccountData.js are built by summing per-order fees - so these rows
// have no path into either the order table or the daily/totals aggregate,
// even though buildFeeCostBreakdown (the display-only panel) already shows
// them. This aggregates real money by day for exactly the rows that would
// otherwise be invisible to profit - callers add this on top of the
// order-summed daily fees.
export function aggregateUnattributedFeesByDay(rows) {
  const byDay = {};
  for (const row of rows) {
    if (row["Purchase Order #"] || row["Customer Order #"]) continue;
    const d = new Date(row["Transaction Posted Timestamp"]);
    if (Number.isNaN(d.getTime())) continue;
    const key = d.toISOString().slice(0, 10);
    const amountType = row["Amount Type"];
    const amount = toNumber(row["Amount"]);
    if (ALL_FEE_AMOUNT_TYPES.has(amountType) || isBlankTypeFeeRow(row)) {
      byDay[key] = (byDay[key] || 0) + amount;
    }
  }
  return byDay;
}

export function aggregateReconByDay(rows) {
  const byDay = {};
  for (const row of rows) {
    const d = new Date(row["Transaction Posted Timestamp"]);
    if (Number.isNaN(d.getTime())) continue;
    const key = d.toISOString().slice(0, 10);
    const amountType = row["Amount Type"];
    const amount = toNumber(row["Amount"]);
    if (!byDay[key]) byDay[key] = { revenue: 0, incentive: 0, fees: 0, refundAmount: 0, refundProcessingFee: 0 };
    if (REVENUE_AMOUNT_TYPES.has(amountType)) byDay[key].revenue += amount;
    if (INCENTIVE_AMOUNT_TYPES.has(amountType)) byDay[key].incentive += amount;
    if (ALL_FEE_AMOUNT_TYPES.has(amountType) || isBlankTypeFeeRow(row)) byDay[key].fees += amount;
    if (isRefundRow(row)) byDay[key].refundAmount += amount;
    if (isRefundProcessingFeeRow(row)) byDay[key].refundProcessingFee += amount;
  }
  return byDay;
}

export function aggregateReconByOrder(rows) {
  const byOrder = {};
  for (const row of rows) {
    const orderId = row["Purchase Order #"] || row["Customer Order #"];
    if (!orderId) continue;
    const amountType = row["Amount Type"];
    const amount = toNumber(row["Amount"]);
    if (!byOrder[orderId])
      byOrder[orderId] = { revenue: 0, incentive: 0, fees: 0, commissionFees: 0, flatFees: 0, refundAmount: 0, refundProcessingFee: 0, postedDate: null };
    if (REVENUE_AMOUNT_TYPES.has(amountType)) byOrder[orderId].revenue += amount;
    if (INCENTIVE_AMOUNT_TYPES.has(amountType)) byOrder[orderId].incentive += amount;
    if (ALL_FEE_AMOUNT_TYPES.has(amountType) || isBlankTypeFeeRow(row)) byOrder[orderId].fees += amount;
    if (COMMISSION_AMOUNT_TYPES.has(amountType)) byOrder[orderId].commissionFees += amount;
    if (FLAT_FEE_AMOUNT_TYPES.has(amountType)) byOrder[orderId].flatFees += amount;
    if (isRefundRow(row)) byOrder[orderId].refundAmount += amount;
    if (isRefundProcessingFeeRow(row)) byOrder[orderId].refundProcessingFee += amount;
    // Fallback date for orders the Orders API doesn't return in this range
    // (it filters by order-CREATION date; an order created before the
    // queried window whose refund/adjustment SETTLES within it - e.g. a
    // return posted weeks after the original sale - has no Orders API
    // record here at all). Without this, computeAccountData has no date to
    // bucket the row under and silently drops it from daily/totals, even
    // though it's a real settled amount. Use the day this row posted.
    const posted = new Date(row["Transaction Posted Timestamp"]);
    if (!Number.isNaN(posted.getTime())) {
      const postedDay = posted.toISOString().slice(0, 10);
      if (!byOrder[orderId].postedDate || postedDay > byOrder[orderId].postedDate) {
        byOrder[orderId].postedDate = postedDay;
      }
    }
  }
  return byOrder;
}

// --- Detailed fee/cost breakdown, for a "Fee & Cost Breakdown" panel ---
// This mirrors the category tree Sellerboard shows (Shipping costs / Fees,
// with named sub-lines like "WFS Fulfillment fee", "Storage fee", "RC
// inventory disposal fee") so sellers can visually reconcile our numbers
// against Sellerboard's. It's intentionally a SEPARATE, finer-grained
// classification from the revenue/incentive/commission/flatFee split above
// (which only needs enough detail to drive the fee estimator) - this one
// exists purely for human review and names every dollar, including small
// categories the estimator doesn't need individually (storage, lost
// inventory, disposal fees, etc). It does not feed into any profit
// calculation elsewhere, so it can't regress existing totals.
//
// Rules matched confirmed against real settlement rows for this account
// (via a live diagnostic): "WFS RC_InventoryDisposalFee" and
// "WFS RC_InventoryRTVFee" post with a BLANK "Amount Type" - they're only
// identifiable by their Transaction Description, and are silently dropped
// by the coarser REVENUE/FEE_AMOUNT_TYPES sets above since those only key
// off Amount Type. This breakdown catches them by description instead.
const BREAKDOWN_RULES = [
  { section: "shippingCosts", label: "WFS Fulfillment fee", test: (d) => /fulfillment/i.test(d) },
  { section: "shippingCosts", label: "WFS Shipping Reversal fee", test: (d) => /shipping/i.test(d) && /revers/i.test(d) },
  { section: "shippingCosts", label: "WFS Inbound Transportation fee", test: (d) => /inbound/i.test(d) && /transport/i.test(d) },
  { section: "fees", label: "Commission on product", test: (d, t) => t === "Commission on Product" },
  { section: "fees", label: "Storage fee", test: (d) => /storage/i.test(d) },
  { section: "fees", label: "RC inventory disposal fee", test: (d) => /disposal/i.test(d) },
  { section: "fees", label: "RC inventory return-to-vendor fee", test: (d) => /rtv/i.test(d) },
  { section: "fees", label: "Lost inventory", test: (d) => /lostinventory|lost inventory/i.test(d) },
  { section: "fees", label: "Total Walmart funded savings", test: (d, t) => t === "Total Walmart Funded Savings" },
  { section: "fees", label: "WFS refund", test: (d) => /^wfs refund$/i.test(d.trim()) },
  { section: "fees", label: "WFS return processing fee", test: (d) => /return processing/i.test(d) },
  { section: "fees", label: "WFS returned item removal fee", test: (d) => /returned item removal/i.test(d) },
];

// Amount Types that represent real deductions/reimbursements worth showing
// even when no specific rule above matches (caught as "Other fees" instead
// of silently dropped). Product Price/tax/tax-withheld are excluded - pure
// revenue and passthrough tax aren't costs.
const BREAKDOWN_FEE_LIKE_TYPES = new Set([
  "Fee/Reimbursement",
  "WFS Inventory Fee/Reimbursement",
  "WFS Inbound Fee",
  "WFS Fee/Reimbursement",
  "Commission on Product",
  "Total Walmart Funded Savings",
  "Promo Code",
  "Other tax (Fees)",
]);
// Blank-Amount-Type rows are only worth keeping if they look like a real
// WFS operational charge by description (matches the RC_* fee pattern
// confirmed above) - otherwise they're informational rows like "Deposited
// in HYPERWALLET account" with no dollar impact.
const BREAKDOWN_BLANK_TYPE_DESC_PATTERN = /^WFS[_ ]/i;

/**
 * Builds a { shippingCosts: {items, total}, fees: {items, total} } tree
 * from raw recon rows, for display in the account detail view. Only
 * intended for settled rows (the same ones real fee/incentive numbers
 * already come from) - this doesn't attempt to break pending/estimated
 * fees into sub-categories.
 */
export function buildFeeCostBreakdown(rows) {
  const buckets = { shippingCosts: {}, fees: {} };

  for (const row of rows) {
    const amountType = row["Amount Type"] || "";
    if (amountType === "Product Price" || amountType === "Product tax" || amountType === "Product tax withheld") continue;

    const desc = row["Transaction Description"] || "";
    const amount = toNumber(row["Amount"]);
    if (amount === 0) continue;

    const isBlankTypeButRealFee = amountType === "" && BREAKDOWN_BLANK_TYPE_DESC_PATTERN.test(desc);
    if (amountType !== "" && !BREAKDOWN_FEE_LIKE_TYPES.has(amountType) && !isBlankTypeButRealFee) continue;

    let matched = null;
    for (const rule of BREAKDOWN_RULES) {
      if (rule.test(desc, amountType)) {
        matched = rule;
        break;
      }
    }

    const section = matched ? matched.section : "fees";
    const label = matched ? matched.label : `Other (${desc || amountType})`;
    buckets[section][label] = (buckets[section][label] || 0) + amount;
  }

  function toSortedList(obj) {
    return Object.entries(obj)
      .map(([label, total]) => ({ label, total: Math.round(total * 100) / 100 }))
      .sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
  }

  const shippingCosts = toSortedList(buckets.shippingCosts);
  const fees = toSortedList(buckets.fees);
  const sum = (list) => Math.round(list.reduce((s, x) => s + x.total, 0) * 100) / 100;

  return {
    shippingCosts: { items: shippingCosts, total: sum(shippingCosts) },
    fees: { items: fees, total: sum(fees) },
  };
}

// ---------------- WFS inbound shipments & inventory ----------------
// Confirmed working endpoints via a live probe against a real account
// (app/api/debug-wfs) - several other plausible paths 404. Both use
// offset/limit pagination via `headers.{offset,limit,totalCount}`, not the
// cursor style the Orders API uses.
async function walmartRequestAllPages(accountId, path, pageSize = 50, extraQuery = {}) {
  const all = [];
  let offset = 0;
  for (let guard = 0; guard < 50; guard++) {
    const data = await walmartRequest(accountId, path, { ...extraQuery, limit: pageSize, offset });
    const page = data?.payload?.inventory || data?.payload || [];
    all.push(...(Array.isArray(page) ? page : []));
    const totalCount = data?.headers?.totalCount ?? all.length;
    offset += pageSize;
    if (offset >= totalCount || page.length === 0) break;
  }
  return all;
}

// Shipments we have voided on our side. They stay open in Walmart, but they
// are not counted as shipped, planned or inbound anywhere on the dashboard.
// 5578336WFB (10 units) and 5659106WFB (5 units): LEGO Ideas The X-Files drafts.
export const VOIDED_SHIPMENTS = new Set(["5578336WFB", "5659106WFB"]);

/**
 * Every inbound shipment Walmart has on record for this account (any
 * status - not just currently in transit), with shipmentUnits/
 * receivedUnits so "still inbound" can be computed as the difference
 * rather than trusting a specific status string (Walmart's exact status
 * vocabulary isn't documented anywhere we have access to, and inferring
 * "not yet fully received" from the unit counts is more robust than
 * matching against a guessed set of status strings).
 */
export async function getInboundShipments(accountId, { since = null } = {}) {
  let shipments;
  if (!since) {
    shipments = await walmartRequestAllPages(accountId, "/v3/fulfillment/inbound-shipments");
  } else {
    // Without dates Walmart returns only about the last 90 days of
    // shipments, so older history is read in 90-day windows by create date.
    const seen = new Map();
    const day = 24 * 60 * 60 * 1000;
    const end = Date.now() + day;
    for (let from = new Date(since).getTime(); from < end; from += 90 * day) {
      const to = Math.min(from + 90 * day, end);
      const page = await walmartRequestAllPages(accountId, "/v3/fulfillment/inbound-shipments", 50, {
        fromCreateDate: new Date(from).toISOString().slice(0, 10),
        toCreateDate: new Date(to).toISOString().slice(0, 10),
      });
      for (const s of page) if (s.shipmentId) seen.set(s.shipmentId, s);
    }
    // Shipments the windowed calls missed (if Walmart ignored the dates) are
    // still picked up from the default list.
    for (const s of await walmartRequestAllPages(accountId, "/v3/fulfillment/inbound-shipments")) {
      if (s.shipmentId && !seen.has(s.shipmentId)) seen.set(s.shipmentId, s);
    }
    shipments = [...seen.values()];
  }
  return shipments.filter((s) => !VOIDED_SHIPMENTS.has(s.shipmentId)).map((s) => ({
    shipmentId: s.shipmentId,
    inboundOrderId: s.inboundOrderId,
    status: s.status,
    fcName: s.shipToAddress?.fcName || null,
    shipmentUnits: Number(s.shipmentUnits) || 0,
    receivedUnits: Number(s.receivedUnits) || 0,
    createdDate: s.createdDate || null,
    expectedDeliveryDate: s.updatedExpectedDeliveryDate || s.expectedDeliveryDate || null,
    actualDeliveryDate: s.actualDeliveryDate || null,
  }));
}

function mapShipmentItem(it) {
  return {
    shipmentId: it.shipmentId || null,
    inboundOrderId: it.inboundOrderId || null,
    sku: it.sku || null,
    itemDesc: it.itemDesc || it.productName || null,
    itemQty: Number(it.itemQty ?? it.qty ?? it.quantity) || 0,
    receivedQty: Number(it.receivedQty) || 0,
    damagedQty: Number(it.damagedQty) || 0,
    expectedDeliveryDate: it.updatedExpectedDeliveryDate || it.expectedDeliveryDate || null,
  };
}

// Walmart ignores limit/offset on this endpoint (checked live 2026-12-10:
// a 136-line shipment came back whole on every call), so repeated rows are
// dropped and paging stops as soon as a call adds nothing new.
async function getShipmentItemPages(accountId, query) {
  const all = [];
  const seen = new Set();
  let offset = 0;
  const limit = 50;
  for (let guard = 0; guard < 200; guard++) {
    const data = await walmartRequest(accountId, "/v3/fulfillment/inbound-shipment-items", { ...query, limit, offset });
    const page = Array.isArray(data?.payload) ? data.payload : data?.payload?.items || [];
    let added = 0;
    for (const row of page) {
      const key = JSON.stringify(row);
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(row);
      added++;
    }
    const totalCount = data?.headers?.totalCount ?? all.length;
    offset += limit;
    if (added === 0 || all.length >= totalCount || offset >= totalCount) break;
  }
  return all;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shipItemsKey = (accountId, shipmentId) => `wfs:shipment-items:v2:${accountId}:${shipmentId}`;
// Lines of a shipment that is fully received no longer change; others can.
const OPEN_SHIPMENT_TTL_SEC = 6 * 60 * 60;

/**
 * Per-SKU lines of WFS inbound shipments, from Walmart's "Get inbound
 * shipment items" endpoint, which needs one call per shipmentId and is
 * rate-limited hard (parallel calls get 429). So shipments are fetched one
 * at a time, retrying after a 429, and each result is cached in KV: fully
 * received shipments for good, others for 6 hours. Work stops at
 * `deadlineMs`; shipments not reached yet are returned in `pending`, and
 * the next call picks them up from where this one left off.
 */
export async function getInboundShipmentItems(accountId, shipments, { deadlineMs = Date.now() + 45000 } = {}) {
  const { kv } = await import("@vercel/kv");
  const items = [];
  const errors = [];
  const pending = [];
  let fromCache = 0;

  const todo = [];
  for (const s of shipments) {
    if (!s.shipmentId) continue;
    let cached = null;
    try {
      cached = await kv.get(shipItemsKey(accountId, s.shipmentId));
    } catch {
      // KV unavailable: just fetch live
    }
    if (cached) {
      items.push(...cached);
      fromCache++;
    } else {
      todo.push(s);
    }
  }

  for (const s of todo) {
    if (Date.now() > deadlineMs) {
      pending.push(s.shipmentId);
      continue;
    }
    let rows = null;
    for (let attempt = 0; attempt < 4 && rows === null; attempt++) {
      try {
        rows = (await getShipmentItemPages(accountId, { shipmentId: s.shipmentId })).map((r) =>
          mapShipmentItem({ shipmentId: s.shipmentId, ...r })
        );
      } catch (err) {
        if (/ 429 /.test(err.message) && attempt < 3 && Date.now() + 4000 < deadlineMs) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        errors.push({ shipmentId: s.shipmentId, error: err.message });
        break;
      }
    }
    if (rows === null) continue;
    items.push(...rows);
    const done = s.shipmentUnits > 0 && s.receivedUnits >= s.shipmentUnits;
    try {
      await kv.set(shipItemsKey(accountId, s.shipmentId), rows, done ? {} : { ex: OPEN_SHIPMENT_TTL_SEC });
    } catch {
      // cache write failure is not fatal
    }
    await sleep(300);
  }

  return { mode: "perShipment", items, errors, pending, fromCache };
}

/** Current WFS on-hand/available inventory, per SKU. */
export async function getWfsInventory(accountId) {
  const items = await walmartRequestAllPages(accountId, "/v3/fulfillment/inventory");
  return items.map((it) => {
    const node = (it.shipNodes || [])[0] || {};
    return {
      sku: it.sku,
      offerId: it.offerId,
      onHandQty: Number(node.onHandQty) || 0,
      availToSellQty: Number(node.availToSellQty) || 0,
    };
  });
}

/**
 * Summed totals across every inbound shipment / inventory line for one
 * account. If `loadPricer` is given (async (lines) => priceLine, see
 * lib/avgCosts.js), on-hand units are also priced with the client's Avg
 * cost - Walmart's own WFS API has no price/cost field on either endpoint,
 * so dollar value can only come from the client's own costs, matched by
 * SKU/UPC. Units that match no item are reported separately rather than
 * silently valued at $0, since that would understate the real total.
 *
 * Note: inbound shipments have no per-SKU breakdown in Walmart's API (only
 * shipment-level unit totals), so a dollar value for "inbound" units isn't
 * computable from this data at all - confirmed via a live probe against
 * every candidate item-detail endpoint, all 404.
 */
export async function getWfsSummary(accountId, loadPricer = null) {
  const [shipments, inventory] = await Promise.all([
    getInboundShipments(accountId),
    getWfsInventory(accountId),
  ]);

  const stillInbound = shipments.filter((s) => s.receivedUnits < s.shipmentUnits);
  const inboundUnits = stillInbound.reduce((a, s) => a + (s.shipmentUnits - s.receivedUnits), 0);

  const onHandUnits = inventory.reduce((a, it) => a + it.onHandQty, 0);
  const availableUnits = inventory.reduce((a, it) => a + it.availToSellQty, 0);

  const onHand = {
    units: onHandUnits,
    availableUnits,
    skusTracked: inventory.length,
  };

  let priceLine = null;
  if (loadPricer) {
    try {
      priceLine = await loadPricer(inventory.filter((it) => it.onHandQty).map((it) => ({ sku: it.sku })));
    } catch (err) {
      onHand.costError = err.message;
    }
  }
  if (loadPricer && !onHand.costError) {
    let value = 0;
    let matchedUnits = 0;
    let unmatchedUnits = 0;
    for (const it of inventory) {
      if (!it.onHandQty) continue;
      const match = priceLine({ sku: it.sku });
      if (match) {
        value += it.onHandQty * match.costPerUnit;
        matchedUnits += it.onHandQty;
      } else {
        unmatchedUnits += it.onHandQty;
      }
    }
    onHand.value = value;
    onHand.matchedUnits = matchedUnits;
    onHand.unmatchedUnits = unmatchedUnits;
  }

  return {
    inbound: {
      units: inboundUnits,
      shipments: stillInbound.length,
      totalShipmentsAllTime: shipments.length,
    },
    onHand,
  };
}
