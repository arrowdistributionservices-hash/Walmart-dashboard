import { NextResponse } from "next/server";
import { ACCOUNTS, getAccount, getAccountCredentials } from "../../../lib/accounts";
import { getInboundShipments, getInboundShipmentItems } from "../../../lib/walmartClient";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CORS_HEADERS = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store, max-age=0" };

export async function OPTIONS() {
  return new Response(null, { headers: { ...CORS_HEADERS, "Access-Control-Allow-Methods": "GET, OPTIONS" } });
}

// A SKU or UPC typed with or without leading zeros (12-digit UPC vs 14-digit
// GTIN) should still match, so digit-only values are compared without them.
function normalize(v) {
  const s = String(v || "").trim().toLowerCase();
  return /^\d+$/.test(s) ? s.replace(/^0+/, "") : s;
}

// Every WFS inbound shipment for one account, with its per-SKU lines, plus
// totals per SKU. ?q= filters to lines whose SKU matches or whose item
// description contains the text.
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const accountId = searchParams.get("account") || ACCOUNTS[0].id;
    const q = (searchParams.get("q") || "").trim();
    const acct = getAccount(accountId);
    if (!getAccountCredentials(accountId).configured) {
      return NextResponse.json(
        { accountId, accountName: acct.name, configured: false, error: `Walmart API credentials for ${acct.name} haven't been added yet.` },
        { headers: CORS_HEADERS }
      );
    }

    const shipments = await getInboundShipments(accountId, { since: searchParams.get("since") || "2025-01-01" });
    const { mode, items, errors, pending, fromCache } = await getInboundShipmentItems(accountId, shipments);
    const byShipment = new Map(shipments.map((s) => [s.shipmentId, s]));

    const qNorm = normalize(q);
    const qLower = q.toLowerCase();
    const matched = !q
      ? items
      : items.filter(
          (it) => normalize(it.sku) === qNorm || (it.itemDesc && it.itemDesc.toLowerCase().includes(qLower))
        );

    const lines = matched
      .map((it) => {
        const s = byShipment.get(it.shipmentId) || {};
        return {
          ...it,
          status: s.status || null,
          fcName: s.fcName || null,
          createdDate: s.createdDate || null,
          actualDeliveryDate: s.actualDeliveryDate || null,
        };
      })
      .sort((a, b) => String(b.createdDate || "").localeCompare(String(a.createdDate || "")));

    const skuMap = new Map();
    for (const l of lines) {
      const key = l.sku || "(no SKU)";
      const row = skuMap.get(key) || { sku: key, itemDesc: l.itemDesc, shippedUnits: 0, receivedUnits: 0, damagedUnits: 0, shipments: new Set() };
      row.shippedUnits += l.itemQty;
      row.receivedUnits += l.receivedQty;
      row.damagedUnits += l.damagedQty;
      row.shipments.add(l.shipmentId);
      if (!row.itemDesc && l.itemDesc) row.itemDesc = l.itemDesc;
      skuMap.set(key, row);
    }
    const bySku = [...skuMap.values()]
      .map((r) => ({ ...r, shipments: r.shipments.size }))
      .sort((a, b) => b.shippedUnits - a.shippedUnits);

    const totals = lines.reduce(
      (acc, l) => ({
        shippedUnits: acc.shippedUnits + l.itemQty,
        receivedUnits: acc.receivedUnits + l.receivedQty,
        damagedUnits: acc.damagedUnits + l.damagedQty,
      }),
      { shippedUnits: 0, receivedUnits: 0, damagedUnits: 0 }
    );

    return NextResponse.json(
      {
        accountId,
        accountName: acct.name,
        configured: true,
        generatedAt: new Date().toISOString(),
        query: q || null,
        itemSource: mode,
        shipmentCount: shipments.length,
        shipmentsWithMatches: new Set(lines.map((l) => l.shipmentId)).size,
        totals,
        bySku,
        lines,
        itemErrors: errors,
        shipments,
        pendingShipments: pending,
        shipmentsFromCache: fromCache,
        complete: errors.length === 0 && pending.length === 0,
      },
      { headers: CORS_HEADERS }
    );
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500, headers: CORS_HEADERS });
  }
}
