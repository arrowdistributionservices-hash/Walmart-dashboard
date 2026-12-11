import {
  getAllOrdersAllFulfillmentTypes,
  aggregateRevenueByDay,
  aggregateRevenueByOrderId,
  extractAllOrderLineItems,
  getReconDataForDateRange,
  aggregateReconByDay,
  aggregateReconByOrder,
  aggregateUnattributedFeesByDay,
  buildFeeCostBreakdown,
  getOrderDay,
} from "./walmartClient";
import { loadAvgCosts } from "./avgCosts";
import { getAccount, getAccountCredentials } from "./accounts";
import { buildFeeModel, estimateLine } from "./feeEstimator";

const FEE_MODEL_LOOKBACK_DAYS = 45;

/**
 * Computes the full dashboard payload (totals, daily breakdown, order-level
 * breakdown, cost coverage) for a single account over a date range. This is
 * the one place that logic lives - the per-account API route, the
 * all-accounts summary route, and the export routes all call this.
 */
export async function computeAccountData(accountId, { startDate, endDate }) {
  const account = getAccount(accountId);
  const { configured } = getAccountCredentials(accountId);
  if (!configured) {
    return { accountId, accountName: account.name, configured: false };
  }

  // Orders from FEE_MODEL_LOOKBACK_DAYS before the range are fetched only to
  // train the fee estimator - a "last 7 days" view would otherwise learn
  // from almost nothing, since little of that week has settled yet. They
  // never appear in the displayed figures.
  const lookbackStart = new Date(`${startDate}T00:00:00.000Z`);
  lookbackStart.setUTCDate(lookbackStart.getUTCDate() - FEE_MODEL_LOOKBACK_DAYS);
  const ordersWithLookback = await getAllOrdersAllFulfillmentTypes(accountId, {
    createdStartDate: lookbackStart.toISOString(),
    createdEndDate: `${endDate}T23:59:59.999Z`,
  });
  const orders = ordersWithLookback.filter((o) => {
    const day = getOrderDay(o);
    return day && day >= startDate && day <= endDate;
  });
  const ordersByDay = aggregateRevenueByDay(orders);
  const ordersByOrderId = aggregateRevenueByOrderId(orders);

  const rangeOrderIds = new Set();
  for (const o of orders) {
    if (o?.purchaseOrderId) rangeOrderIds.add(String(o.purchaseOrderId));
    if (o?.customerOrderId) rangeOrderIds.add(String(o.customerOrderId));
  }

  const {
    rows: reconRows,
    allRows: allReconRows,
    settledThroughDate,
  } = await getReconDataForDateRange(accountId, {
    startDate,
    endDate,
    orderIds: rangeOrderIds,
    lookbackDays: FEE_MODEL_LOOKBACK_DAYS,
  });
  const reconByDay = aggregateReconByDay(reconRows);
  const reconByOrder = aggregateReconByOrder(reconRows);
  // Only settled rows go into the human-facing breakdown - it names real
  // Walmart-reported categories, so it shouldn't include anything from the
  // fee estimator (which only predicts a blended commission + flat-fee
  // total, not a full category split).
  const settledReconRows = reconRows.filter((row) => {
    const posted = new Date(row["Transaction Posted Timestamp"]);
    if (Number.isNaN(posted.getTime())) return false;
    const postedDate = posted.toISOString().slice(0, 10);
    return !settledThroughDate || postedDate <= settledThroughDate;
  });
  const feeCostBreakdown = buildFeeCostBreakdown(settledReconRows);
  // Blanket account-level charges/reimbursements (no Purchase Order # or
  // Customer Order # - see aggregateUnattributedFeesByDay) can't be attached
  // to any order, so they're added directly into the day they posted rather
  // than through the per-order rollup below.
  const unattributedFeesByDay = aggregateUnattributedFeesByDay(settledReconRows);

  const allLines = extractAllOrderLineItems(orders).filter(
    (line) => line.orderDate && line.orderDate >= startDate && line.orderDate <= endDate
  );

  // --- Item costs (COGS), from the client's Avg cost in the Overage
  // dashboard (see lib/avgCosts.js). If they can't be loaded, every line is
  // left unpriced and costSource.error says why - profit is never computed
  // against a partial or stale cost list without that being visible.
  let pricer = null;
  let costSource = null;
  try {
    const loaded = await loadAvgCosts(account, allLines);
    pricer = loaded.priceLine;
    costSource = loaded.meta;
  } catch (err) {
    costSource = { source: "overage", error: err.message };
  }

  // --- Estimate fees/incentives for orders whose settlement hasn't posted ---
  // An order is only "settled" if BOTH of these hold:
  //  1. its date is on/before settledThroughDate, and
  //  2. it actually has a matching row in the Recon Report (reconByOrder).
  // (1) alone is not reliable: settledThroughDate is a MAX across every row
  // Walmart has published, but individual orders inside that window can
  // still have zero rows reported - the recon pipeline doesn't process every
  // order in strict date order, so a same-day order can simply fall through
  // to the next report cycle. Checking (2) directly catches those orders
  // that a pure date cutoff misses (confirmed via a live diagnostic: an
  // order dated one day before the watermark had zero matching rows
  // anywhere in ~375 recon rows for the account). Rather than show $0 for
  // anything unsettled, learn each SKU's referral rate, WFS fee and
  // incentive pattern (see feeEstimator.js) from orders that HAVE settled -
  // including the lookback window before the range - and apply it to the
  // rest. Callers keep using the existing `feesPending` flag to mark these
  // provisional (the "*" in the UI).
  const isSettledIn = (byOrder) => (orderId, orderDate) => {
    if (!byOrder[orderId]) return false;
    if (settledThroughDate && orderDate && orderDate > settledThroughDate) return false;
    return true;
  };
  const orderIsSettled = isSettledIn(reconByOrder);

  const allReconByOrder = aggregateReconByOrder(allReconRows);
  const isTrainingSettled = isSettledIn(allReconByOrder);
  const settledLinesForModel = extractAllOrderLineItems(ordersWithLookback).filter((line) =>
    isTrainingSettled(line.purchaseOrderId, line.orderDate)
  );
  const pendingLines = allLines.filter((line) => !orderIsSettled(line.purchaseOrderId, line.orderDate));
  const feeModel = buildFeeModel(settledLinesForModel, allReconByOrder);

  const estFeeByOrderId = {};
  const estIncentiveByOrderId = {};
  for (const line of pendingLines) {
    const { estimatedFee, estimatedIncentive } = estimateLine(line, feeModel);
    if (line.purchaseOrderId) {
      estFeeByOrderId[line.purchaseOrderId] = (estFeeByOrderId[line.purchaseOrderId] || 0) + estimatedFee;
      estIncentiveByOrderId[line.purchaseOrderId] =
        (estIncentiveByOrderId[line.purchaseOrderId] || 0) + estimatedIncentive;
    }
  }

  // --- Price each sold line at the client's cost per unit for that item ---
  const itemCostByDay = {};
  const itemCostByOrderId = {};
  const unmatchedLinesByOrderId = {};
  const latestCostLinesByOrderId = {}; // priced at the latest tab's cost (see LATEST_TAB_COST_UPCS)
  let matchedLineCount = 0;
  let unmatchedLineCount = 0;
  let matchedRevenue = 0;
  let unmatchedRevenue = 0;
  const unmatchedSkuCounts = {};
  const costByLine = new Map(); // order line object -> pricing result

  for (const line of allLines) {
    const result = pricer ? pricer({ sku: line.sku, upc: line.upc }) : null;

    if (result) {
      const totalCost = result.costPerUnit * (line.quantity || 1);
      matchedLineCount++;
      costByLine.set(line, result);
      matchedRevenue += line.revenue;
      itemCostByDay[line.orderDate] = (itemCostByDay[line.orderDate] || 0) + totalCost;
      if (line.purchaseOrderId) {
        itemCostByOrderId[line.purchaseOrderId] = (itemCostByOrderId[line.purchaseOrderId] || 0) + totalCost;
        if (result.basis === "latest") {
          latestCostLinesByOrderId[line.purchaseOrderId] = (latestCostLinesByOrderId[line.purchaseOrderId] || 0) + 1;
        }
      }
    } else {
      unmatchedLineCount++;
      unmatchedRevenue += line.revenue;
      if (line.purchaseOrderId) {
        unmatchedLinesByOrderId[line.purchaseOrderId] = (unmatchedLinesByOrderId[line.purchaseOrderId] || 0) + 1;
      }
      const label = line.sku || line.title || "(no SKU)";
      if (!unmatchedSkuCounts[label]) unmatchedSkuCounts[label] = { count: 0, revenue: 0, title: line.title };
      unmatchedSkuCounts[label].count++;
      unmatchedSkuCounts[label].revenue += line.revenue;
    }
  }

  const topUnmatchedSkus = Object.entries(unmatchedSkuCounts)
    .map(([sku, v]) => ({ sku, ...v }))
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 15);

  const costCoverage = {
    totalLines: allLines.length,
    matchedLines: matchedLineCount,
    unmatchedLines: unmatchedLineCount,
    matchedRevenue,
    unmatchedRevenue,
    topUnmatchedSkus,
  };

  // --- Group line items by order so each order row can show what was
  // actually sold (title, SKU, quantity, unit price), not just a revenue
  // total. Most orders in this business are single-item; multi-item orders
  // get every line listed. ---
  const itemsByOrderId = {};
  for (const line of allLines) {
    if (!line.purchaseOrderId) continue;
    (itemsByOrderId[line.purchaseOrderId] ||= []).push({
      title: line.title,
      sku: line.sku,
      quantity: line.quantity,
      unitPrice: line.revenue / (line.quantity || 1),
      unitCost: costByLine.get(line)?.costPerUnit ?? null,
      costBasis: costByLine.get(line)?.basis ?? null,
    });
  }

  function formatItemTitle(items) {
    if (!items || !items.length) return "";
    const parts = items.map((it) => {
      const label = it.title || it.sku || "(unknown item)";
      return it.quantity > 1 ? `${it.quantity}x ${label}` : label;
    });
    return parts.length === 1 ? parts[0] : `${parts[0]} +${parts.length - 1} more`;
  }

  function formatItemSku(items) {
    if (!items || !items.length) return "";
    const skus = items.map((it) => it.sku || "(no SKU)");
    return skus.length === 1 ? skus[0] : `${skus[0]} +${skus.length - 1} more`;
  }

  // --- Build order-level breakdown first (daily is derived from this, so
  // the two views can never disagree about which orders are settled) ---
  const allOrderIds = new Set([
    ...Object.keys(ordersByOrderId),
    ...Object.keys(reconByOrder),
    ...Object.keys(itemCostByOrderId),
  ]);
  const orderLevel = [...allOrderIds].map((orderId) => {
    const walmartOrdersRev = ordersByOrderId[orderId]?.revenue || 0;
    // Orders API only returns orders CREATED within the queried range, so an
    // order created earlier (outside the range) whose refund/adjustment
    // SETTLES within it has no entry here and no orderDate. Without a
    // fallback, this row has no date to be bucketed into daily/totals by and
    // gets silently dropped from every aggregate figure below, even though
    // it's computed correctly - use the date its recon activity posted.
    const orderDate = ordersByOrderId[orderId]?.orderDate || reconByOrder[orderId]?.postedDate || null;
    const feesPending = !orderIsSettled(orderId, orderDate);
    const incentive = feesPending ? estIncentiveByOrderId[orderId] || 0 : reconByOrder[orderId]?.incentive || 0;
    const fees = feesPending ? estFeeByOrderId[orderId] || 0 : reconByOrder[orderId]?.fees || 0;
    // refundAmount is the customer-refunded portion of the sale (a negative
    // "Product Price" amount from the recon report - see isRefundRow in
    // walmartClient.js). It's sourced from the ORDERS API for walmartOrdersRev
    // above, which doesn't know about refunds issued later, so it must be
    // folded in here or a returned order keeps showing its full original-sale
    // profit as if the customer had kept the item. refundProcessingFee is
    // NOT added again here - it already lands inside `fees` (its Amount Type
    // is "Fee/Reimbursement", one of FLAT_FEE_AMOUNT_TYPES), it's only broken
    // out separately for display.
    const refundAmount = feesPending ? 0 : reconByOrder[orderId]?.refundAmount || 0;
    const refundProcessingFee = feesPending ? 0 : reconByOrder[orderId]?.refundProcessingFee || 0;
    const walmartTotal = walmartOrdersRev + incentive + refundAmount;
    const netAfterFees = walmartTotal + fees;
    // A refunded unit comes back to inventory, so its cost isn't lost - the
    // same "Value of returned items" credit Sellerboard applies. The refund
    // rows don't say which line or how many units came back, so credit the
    // order's cost in proportion to how much of its product revenue was
    // refunded (capped at all of it). Orders created before the range have
    // no cost here, so their refunds get no credit.
    const cogsSold = itemCostByOrderId[orderId] || 0;
    const refundedShare =
      walmartOrdersRev > 0 && refundAmount < 0 ? Math.min(1, -refundAmount / walmartOrdersRev) : 0;
    const returnedItemCost = cogsSold * refundedShare;
    const itemCost = cogsSold - returnedItemCost;
    const profit = netAfterFees - itemCost;
    const unmatchedLineItems = unmatchedLinesByOrderId[orderId] || 0;
    const items = itemsByOrderId[orderId] || [];
    return {
      orderId,
      date: orderDate,
      itemTitle: formatItemTitle(items),
      itemSku: formatItemSku(items),
      items,
      walmartOrdersRev,
      incentive,
      fees,
      walmartTotal,
      netAfterFees,
      cogsSold,
      returnedItemCost,
      itemCost,
      profit,
      costMatched: cogsSold > 0 && unmatchedLineItems === 0,
      unmatchedLineItems,
      costBasis: latestCostLinesByOrderId[orderId] ? "latest" : itemCostByOrderId[orderId] ? "avg" : null,
      feesPending,
      status: feesPending ? "Pending" : "Settled",
      refundAmount,
      refundProcessingFee,
    };
  });
  orderLevel.sort((a, b) => (b.date || "").localeCompare(a.date || ""));

  // --- Build daily breakdown by summing the order-level fees/incentive
  // above, instead of a separately-aggregated day-level recon rollup - keeps
  // daily and order-level numbers consistent, and a day is only marked
  // "pending" (*) if at least one of its orders actually is. ---
  const feesByDay = {};
  const incentiveByDay = {};
  const pendingByDay = {};
  const refundAmountByDay = {};
  const refundProcessingFeeByDay = {};
  const returnedItemCostByDay = {};
  for (const o of orderLevel) {
    if (!o.date) continue;
    returnedItemCostByDay[o.date] = (returnedItemCostByDay[o.date] || 0) + o.returnedItemCost;
    feesByDay[o.date] = (feesByDay[o.date] || 0) + o.fees;
    incentiveByDay[o.date] = (incentiveByDay[o.date] || 0) + o.incentive;
    refundAmountByDay[o.date] = (refundAmountByDay[o.date] || 0) + o.refundAmount;
    refundProcessingFeeByDay[o.date] = (refundProcessingFeeByDay[o.date] || 0) + o.refundProcessingFee;
    if (o.feesPending) pendingByDay[o.date] = true;
  }

  const allDays = new Set([
    ...Object.keys(ordersByDay),
    ...Object.keys(reconByDay),
    ...Object.keys(itemCostByDay),
    ...Object.keys(unattributedFeesByDay),
    ...orderLevel.map((o) => o.date).filter(Boolean),
  ]);
  const daily = [...allDays].sort().map((date) => {
    const ordersRev = ordersByDay[date] || 0;
    const incentive = incentiveByDay[date] || 0;
    const fees = (feesByDay[date] || 0) + (unattributedFeesByDay[date] || 0);
    const refundAmount = refundAmountByDay[date] || 0;
    const refundProcessingFee = refundProcessingFeeByDay[date] || 0;
    const walmartTotal = ordersRev + incentive + refundAmount;
    const netAfterFees = walmartTotal + fees;
    const cogsSold = itemCostByDay[date] || 0;
    const returnedItemCost = returnedItemCostByDay[date] || 0;
    const itemCost = cogsSold - returnedItemCost;
    const profit = netAfterFees - itemCost;
    const feesPending = !!pendingByDay[date];
    return {
      date,
      ordersRev,
      incentive,
      fees,
      walmartTotal,
      netAfterFees,
      cogsSold,
      returnedItemCost,
      itemCost,
      profit,
      feesPending,
      status: feesPending ? "Pending" : "Settled",
      refundAmount,
      refundProcessingFee,
    };
  });

  const totals = daily.reduce(
    (acc, d) => ({
      ordersRev: acc.ordersRev + d.ordersRev,
      incentive: acc.incentive + d.incentive,
      fees: acc.fees + d.fees,
      walmartTotal: acc.walmartTotal + d.walmartTotal,
      netAfterFees: acc.netAfterFees + d.netAfterFees,
      cogsSold: acc.cogsSold + d.cogsSold,
      returnedItemCost: acc.returnedItemCost + d.returnedItemCost,
      itemCost: acc.itemCost + d.itemCost,
      profit: acc.profit + d.profit,
    }),
    {
      ordersRev: 0,
      incentive: 0,
      fees: 0,
      walmartTotal: 0,
      netAfterFees: 0,
      cogsSold: 0,
      returnedItemCost: 0,
      itemCost: 0,
      profit: 0,
    }
  );

  return {
    accountId,
    accountName: account.name,
    configured: true,
    range: { startDate, endDate },
    totals,
    daily,
    orderLevel,
    costSource,
    settledThroughDate,
    costCoverage,
    feeCostBreakdown,
    feeEstimation: {
      trainedOnLines: feeModel.trainedOnLines,
      trainedOnRevenue: feeModel.trainedOnRevenue,
      pendingLinesEstimated: pendingLines.length,
    },
    generatedAt: new Date().toISOString(),
  };
}
