"use client";

import { useState, useEffect, useCallback } from "react";

function fmt(n) {
  const v = n ?? 0;
  const s = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v < 0 ? `-$${s}` : `$${s}`;
}

function pct(n) {
  return `${(n ?? 0).toFixed(1)}%`;
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function daysAgoIso(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

export default function Dashboard() {
  const [startDate, setStartDate] = useState(daysAgoIso(21));
  const [endDate, setEndDate] = useState(todayIso());

  const [accounts, setAccounts] = useState([]); // [{id, name, configured}]
  const [activeAccount, setActiveAccount] = useState(null);

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const [allData, setAllData] = useState(null); // /api/walmart-data-all response
  const [allLoading, setAllLoading] = useState(false);


  const [orderSearch, setOrderSearch] = useState("");

  const [shipData, setShipData] = useState(null); // /api/wfs-shipments response
  const [shipLoading, setShipLoading] = useState(false);
  const [shipError, setShipError] = useState(null);
  const [shipSearch, setShipSearch] = useState("");
  const [shippingExpanded, setShippingExpanded] = useState(true);
  const [feesExpanded, setFeesExpanded] = useState(true);

  // Load the account list once, then default to the first one.
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/accounts", { cache: "no-store" });
        const json = await res.json();
        setAccounts(json.accounts || []);
        if (json.accounts?.length) setActiveAccount(json.accounts[0].id);
      } catch (err) {
        setError(err.message);
      }
    })();
  }, []);

  const loadData = useCallback(async () => {
    if (!activeAccount) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/walmart-data?account=${activeAccount}&start=${startDate}&end=${endDate}`,
        { cache: "no-store" }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to load data");
      setData(json);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [activeAccount, startDate, endDate]);

  const loadAllData = useCallback(async () => {
    setAllLoading(true);
    try {
      const res = await fetch(`/api/walmart-data-all?start=${startDate}&end=${endDate}`, {
        cache: "no-store",
      });
      const json = await res.json();
      if (res.ok) setAllData(json);
    } catch {
      // Global tile just stays empty on failure - the per-account view still works.
    } finally {
      setAllLoading(false);
    }
  }, [startDate, endDate]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    loadAllData();
  }, [loadAllData]);

  // WFS inbound shipments are all-time, so they reload on account change only.
  useEffect(() => {
    if (!activeAccount) return;
    let cancelled = false;
    (async () => {
      setShipLoading(true);
      setShipError(null);
      setShipData(null);
      try {
        const res = await fetch(`/api/wfs-shipments?account=${activeAccount}`, { cache: "no-store" });
        const json = await res.json();
        if (!res.ok || json.error) throw new Error(json.error || "Failed to load shipments");
        if (!cancelled) setShipData(json);
      } catch (err) {
        if (!cancelled) setShipError(err.message);
      } finally {
        if (!cancelled) setShipLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeAccount]);

  const totals = data?.totals;
  const totalMarginPct = totals && totals.netAfterFees !== 0 ? (totals.profit / totals.netAfterFees) * 100 : null;

  const coverage = data?.costCoverage;
  const coverageRevenueTotal = coverage ? coverage.matchedRevenue + coverage.unmatchedRevenue : 0;
  const coveragePct = coverage && coverageRevenueTotal !== 0 ? (coverage.matchedRevenue / coverageRevenueTotal) * 100 : null;

  const activeAccountMeta = accounts.find((a) => a.id === activeAccount);

  const orderSearchNormalized = orderSearch.trim().toLowerCase();
  const filteredOrderLevel = !orderSearchNormalized
    ? data?.orderLevel
    : data?.orderLevel?.filter((o) => {
        if (o.orderId && String(o.orderId).toLowerCase().includes(orderSearchNormalized)) return true;
        if (o.itemTitle && o.itemTitle.toLowerCase().includes(orderSearchNormalized)) return true;
        if (o.itemSku && o.itemSku.toLowerCase().includes(orderSearchNormalized)) return true;
        const amountFields = [o.walmartOrdersRev, o.incentive, o.fees, o.walmartTotal, o.netAfterFees, o.itemCost, o.profit];
        return amountFields.some((amt) => {
          if (amt === undefined || amt === null) return false;
          const plain = Math.abs(amt).toFixed(2);
          const withDollar = fmt(amt).toLowerCase();
          return plain.includes(orderSearchNormalized) || withDollar.includes(orderSearchNormalized);
        });
      });

  const shipQ = shipSearch.trim().toLowerCase();
  const shipQDigits = /^\d+$/.test(shipQ) ? shipQ.replace(/^0+/, "") : null;
  const shipLineMatches = (l) =>
    !shipQ ||
    (l.sku &&
      (shipQDigits && /^\d+$/.test(l.sku) ? l.sku.replace(/^0+/, "") === shipQDigits : l.sku.toLowerCase().includes(shipQ))) ||
    (l.itemDesc && l.itemDesc.toLowerCase().includes(shipQ)) ||
    (l.shipmentId && String(l.shipmentId).toLowerCase().includes(shipQ));
  const shipLines = shipData?.lines?.filter(shipLineMatches) || [];
  const shipBySku = Object.values(
    shipLines.reduce((acc, l) => {
      const k = l.sku || "(no SKU)";
      const r = (acc[k] ||= { sku: k, itemDesc: l.itemDesc, shipped: 0, received: 0, damaged: 0, ids: new Set() });
      r.shipped += l.itemQty;
      r.received += l.receivedQty;
      r.damaged += l.damagedQty;
      r.ids.add(l.shipmentId);
      if (!r.itemDesc) r.itemDesc = l.itemDesc;
      return acc;
    }, {})
  ).sort((a, b) => b.shipped - a.shipped);
  const shipTotals = shipLines.reduce(
    (a, l) => ({ shipped: a.shipped + l.itemQty, received: a.received + l.receivedQty, damaged: a.damaged + l.damagedQty }),
    { shipped: 0, received: 0, damaged: 0 }
  );

  const grandMarginPct =
    allData && allData.grandTotals.walmartTotal ? (allData.grandTotals.profit / allData.grandTotals.walmartTotal) * 100 : null;

  return (
    <>
      <header className="gnav">
        <div className="gnav-inner">
          <a href="#overview" className="gnav-brand" aria-label="Arrow Distribution, Walmart Profit dashboard home">
            <img src="/arrow-logo.png" alt="Arrow Distribution" className="gnav-logo" />
            <span className="gnav-divider" aria-hidden="true" />
            <span>Walmart Profit</span>
          </a>
          <nav className="gnav-links">
            <a href="#overview">Overview</a>
            <a href="#detail">Account detail</a>
            <a href="#daily">Daily</a>
            <a href="#orders">Orders</a>
            <a href="#shipments">Shipments</a>
          </nav>
          <div className="gnav-status">
            {data?.settledThroughDate && <span>Fees settled through {data.settledThroughDate}</span>}
            {(loading || allLoading) && <span className="pill-warn">Refreshing</span>}
          </div>
        </div>
      </header>

      {/* --- Global overview: total across every account --- */}
      <section id="overview" className="gsection">
        <div>
          <div className="page-head">
            <h1>Overview</h1>
            <div className="controls push" style={{ marginLeft: "auto" }}>
              <label className="date-range">
                From <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
              </label>
              <label className="date-range">
                To <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
              </label>
            </div>
          </div>
          <p className="page-sub">
            Live from the Walmart Marketplace API. Profit uses each client's Avg cost per item from the Overage
            dashboard (their Profit Analysis sheet), after Walmart's fees and commission.
          </p>
        </div>

        <div className="kpis">
          <div className="kpi hero">
            <div className="kpi-label">Total profit, all accounts</div>
            <div className={`kpi-value ${(allData?.grandTotals?.profit ?? 0) < 0 ? "bad" : ""}`}>
              {allData ? fmt(allData.grandTotals.profit) : "-"}
            </div>
            <div className="kpi-sub">{grandMarginPct !== null ? `${pct(grandMarginPct)} of revenue` : allLoading ? "Loading..." : ""}</div>
          </div>
          <div className="kpi">
            <div className="kpi-label">Total revenue, all accounts</div>
            <div className="kpi-value">{allData ? fmt(allData.grandTotals.walmartTotal) : "-"}</div>
          </div>
          <div className="kpi">
            <div className="kpi-label">Total item cost, all accounts</div>
            <div className="kpi-value">{allData ? fmt(allData.grandTotals.itemCost) : "-"}</div>
          </div>
        </div>

        {/* --- Account selector, one tile per client, doubles as net-profit-per-client view --- */}
        <div>
          <div className="section-head">
            <h2>Profit by client</h2>
            <span className="meta-note">Pick a client to see their detail</span>
          </div>
          <div className="account-grid">
            {accounts.map((acct) => {
              const acctData = allData?.accounts?.find((a) => a.accountId === acct.id);
              const profit = acctData?.totals?.profit;
              return (
                <button
                  key={acct.id}
                  className={`account-tile ${activeAccount === acct.id ? "active" : ""} ${!acct.configured ? "not-configured" : ""}`}
                  aria-pressed={activeAccount === acct.id}
                  onClick={() => {
                    setActiveAccount(acct.id);
                    setOrderSearch("");
                  }}
                  title={!acct.configured ? "Walmart API credentials not yet added for this account" : ""}
                >
                  <div className="account-tile-name">{acct.name}</div>
                  {!acct.configured ? (
                    <div className="account-tile-status">Not connected</div>
                  ) : (
                    <div className={`account-tile-profit ${profit < 0 ? "bad" : ""}`}>
                      {profit !== undefined && profit !== null ? fmt(profit) : "..."}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <section id="detail" className="gsection">
        <div className="page-head">
          <h1>{activeAccountMeta?.name || "Account"}</h1>
          <span className="account-tag">Account detail</span>
          <div className="controls push" style={{ marginLeft: "auto" }}>
            <button className="btn" onClick={loadData} disabled={loading}>
              {loading ? "Refreshing..." : "Refresh Walmart data"}
            </button>
          </div>
        </div>

        <div className="controls">
          <a className="btn-ghost" href={`/api/export?account=${activeAccount}&format=csv&start=${startDate}&end=${endDate}`}>
            Download CSV
          </a>
          <a className="btn-ghost" href={`/api/export?account=${activeAccount}&format=xlsx&start=${startDate}&end=${endDate}`}>
            Download Excel
          </a>
          <a className="btn-ghost" href={`/api/export?account=all&format=csv&start=${startDate}&end=${endDate}`}>
            CSV, all accounts
          </a>
          <a className="btn-ghost" href={`/api/export?account=all&format=xlsx&start=${startDate}&end=${endDate}`}>
            Excel, all accounts
          </a>
        </div>

        {data?.costSource && !data.costSource.error && (
          <p className="meta-note" style={{ margin: 0 }}>
            Item costs: Avg cost from{" "}
            <a href={data.costSource.sheetUrl} target="_blank" rel="noreferrer">
              {data.costSource.client}'s Profit Analysis sheet
            </a>{" "}
            via the Overage dashboard ({data.costSource.itemCount} items, read{" "}
            {new Date(data.costSource.generatedAt).toLocaleString()}). Cronus Zen uses its latest tab's cost.
          </p>
        )}

        {data?.settledThroughDate !== undefined && (
          <div className="notice info">
            Walmart publishes fee and commission data about every 2 weeks.
            {data?.settledThroughDate
              ? ` Fees are settled through ${data.settledThroughDate}. Rows marked * are after that, so their fees and
              incentives are estimated from each SKU's recent settlements until Walmart's real numbers post.`
              : " Rows marked * have fees that aren't published yet, so the fees and incentives shown are estimates, not final."}
          </div>
        )}

        {error && <div className="notice error">{error}</div>}

        {activeAccountMeta && !activeAccountMeta.configured && (
          <div className="notice">
            {activeAccountMeta.name}'s Walmart API credentials haven't been added to Vercel yet. Add
            them as environment variables, then refresh.
          </div>
        )}

        {data?.costSource?.error && !loading && (
          <div className="notice error">
            Item costs couldn't be loaded from the Overage dashboard, so no item costs are applied and
            profit below is overstated: {data.costSource.error}
          </div>
        )}
        {data?.costSource?.lookupErrorCount > 0 && !loading && (
          <div className="notice">
            {data.costSource.lookupErrorCount} item lookup(s) against Walmart failed this load, so some sales may
            show no cost until the next refresh. ({data.costSource.lookupErrors[0]})
          </div>
        )}

        {coverage && !loading && coverage.unmatchedLines > 0 && (
          <div className="notice error">
            Cost data only covers {pct(coveragePct)} of revenue in this range ({coverage.unmatchedLines} of{" "}
            {coverage.totalLines} order line items have no matching cost - {fmt(coverage.unmatchedRevenue)} in
            unmatched revenue). These items aren't on {activeAccountMeta?.name}'s Profit Analysis sheet, so they carry no
            cost and profit below is overstated until they're added there.
            {coverage.topUnmatchedSkus?.length > 0 && (
              <div style={{ marginTop: 8, fontSize: 13 }}>
                Top unmatched items:{" "}
                {coverage.topUnmatchedSkus
                  .slice(0, 5)
                  .map((s) => `${s.title || s.sku} (${fmt(s.revenue)})`)
                  .join(", ")}
              </div>
            )}
          </div>
        )}

        {totals && (
          <div className="kpis compact">
            <div className="kpi">
              <div className="kpi-label">Orders revenue</div>
              <div className="kpi-value">{fmt(totals.ordersRev)}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Incentives</div>
              <div className="kpi-value">{fmt(totals.incentive)}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Walmart total</div>
              <div className="kpi-value">{fmt(totals.walmartTotal)}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Walmart fees</div>
              <div className={`kpi-value ${totals.fees < 0 ? "bad" : ""}`}>{fmt(totals.fees)}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Net after fees</div>
              <div className="kpi-value">{fmt(totals.netAfterFees)}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Item cost (COGS)</div>
              <div className="kpi-value">{fmt(totals.itemCost)}</div>
              {totals.returnedItemCost > 0 && (
                <div className="kpi-sub">after {fmt(totals.returnedItemCost)} of returned items</div>
              )}
            </div>
            <div className="kpi hero">
              <div className="kpi-label">Net profit</div>
              <div className={`kpi-value ${totals.profit < 0 ? "bad" : "good"}`}>{fmt(totals.profit)}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Margin</div>
              <div className={`kpi-value ${(totalMarginPct ?? 0) < 0 ? "bad" : ""}`}>
                {totalMarginPct !== null ? pct(totalMarginPct) : "-"}
              </div>
            </div>
          </div>
        )}

        {data?.feeCostBreakdown && (
          <div className="card" style={{ padding: 0 }}>
            <div className="section-head" style={{ padding: "18px 20px 0", marginBottom: 6 }}>
              <h2>Fee &amp; cost breakdown</h2>
              <span className="meta-note">From Walmart's settled transactions, in Sellerboard's categories</span>
            </div>
            <div className="breakdown">
              {[
                { key: "shippingCosts", title: "Shipping costs", expanded: shippingExpanded, setExpanded: setShippingExpanded },
                { key: "fees", title: "Fees", expanded: feesExpanded, setExpanded: setFeesExpanded },
              ].map(({ key, title, expanded, setExpanded }) => {
                const section = data.feeCostBreakdown[key];
                if (!section) return null;
                return (
                  <div key={key} className="bd-group">
                    <button className="bd-head" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
                      <span>
                        <span className="bd-caret">{expanded ? "▾" : "▸"}</span>
                        {title}
                      </span>
                      <span className={`amount ${section.total < 0 ? "bad" : "good"}`}>{fmt(section.total)}</span>
                    </button>
                    {expanded &&
                      section.items.map((item) => (
                        <div key={item.label} className="bd-line">
                          <span>{item.label}</span>
                          <span className={`amount ${item.total < 0 ? "bad" : "good"}`}>{fmt(item.total)}</span>
                        </div>
                      ))}
                    {expanded && !section.items.length && (
                      <div className="bd-line meta-note">No transactions in this category for the selected range.</div>
                    )}
                  </div>
                );
              })}
              <div className="bd-foot">
                <span>Item cost (COGS)</span>
                <span
                  className="amount"
                  title="From the client's Avg cost in the Overage dashboard, not Walmart's settlement data - shown here for comparison, not part of the total above"
                >
                  {fmt(totals?.itemCost)}
                </span>
              </div>
              <div className="bd-line">
                <span>Cost of goods sold</span>
                <span className="amount">{fmt(totals?.cogsSold)}</span>
              </div>
              <div className="bd-line">
                <span title="Cost of refunded units, credited back because they return to inventory">Value of returned items</span>
                <span className="amount good">-{fmt(totals?.returnedItemCost)}</span>
              </div>
            </div>
          </div>
        )}
      </section>

      <section id="daily" className="gsection">
        <div className="page-head">
          <h1>Daily breakdown</h1>
          <span className="meta-note">{startDate} to {endDate}</span>
        </div>
        <div className="card table-card">
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Orders rev</th>
                  <th>Incentive</th>
                  <th>Walmart total</th>
                  <th>Fees</th>
                  <th>Net after fees</th>
                  <th>Item cost</th>
                  <th>Profit</th>
                </tr>
              </thead>
              <tbody>
                {data?.daily?.map((d) => (
                  <tr key={d.date} className={d.feesPending ? "pending-row" : ""}>
                    <td>{d.date}</td>
                    <td>{fmt(d.ordersRev)}</td>
                    <td>{fmt(d.incentive)}</td>
                    <td>{fmt(d.walmartTotal)}</td>
                    <td className={d.fees < 0 ? "bad" : ""}>
                      {fmt(d.fees)}
                      {d.feesPending && <span title="Estimated from historical trends - not yet settled by Walmart">*</span>}
                    </td>
                    <td>{fmt(d.netAfterFees)}</td>
                    <td>{fmt(d.itemCost)}</td>
                    <td className={d.profit < 0 ? "bad" : "strong"}>
                      {fmt(d.profit)}
                      {d.feesPending && <span title="Provisional - based on estimated fees, not yet settled">*</span>}
                    </td>
                  </tr>
                ))}
                {!data?.daily?.length && (
                  <tr>
                    <td colSpan={8} className="empty">
                      {loading ? "Loading..." : "No data for this range."}
                    </td>
                  </tr>
                )}
                {data?.daily?.some((d) => d.feesPending) && (
                  <tr>
                    <td colSpan={8} className="note">
                      * Walmart hasn't published fees for this day yet. Values are estimated from past per-SKU and price
                      trends and will be replaced once settled.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section id="orders" className="gsection">
        <div className="page-head">
          <h1>Orders</h1>
          <span className="meta-note">
            {filteredOrderLevel?.length || 0}
            {orderSearchNormalized ? ` of ${data?.orderLevel?.length || 0}` : ""} orders
          </span>
        </div>
        <div className="controls">
          <input
            type="text"
            className="search"
            placeholder="Search by order ID, item name, SKU, or amount (e.g. 45.20)"
            value={orderSearch}
            onChange={(e) => setOrderSearch(e.target.value)}
          />
          {orderSearch && (
            <button className="btn-ghost" onClick={() => setOrderSearch("")}>
              Clear
            </button>
          )}
        </div>
        <div className="card table-card">
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Order ID</th>
                  <th className="left">Item</th>
                  <th className="left">SKU</th>
                  <th className="left">Date</th>
                  <th>Orders rev</th>
                  <th>Incentive</th>
                  <th>Walmart total</th>
                  <th>Fees</th>
                  <th>Net after fees</th>
                  <th>Item cost</th>
                  <th>Profit</th>
                </tr>
              </thead>
              <tbody>
                {filteredOrderLevel?.slice(0, 300).map((o) => (
                  <tr key={o.orderId} className={o.feesPending ? "pending-row" : ""}>
                    <td>{o.orderId}</td>
                    <td
                      className="left"
                      style={{ maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis" }}
                      title={o.items?.map((it) => `${it.quantity > 1 ? `${it.quantity}x ` : ""}${it.title || it.sku || "(unknown item)"} @ ${fmt(it.unitPrice)}`).join("\n") || ""}
                    >
                      {o.itemTitle || <span className="meta-note">(no line items)</span>}
                    </td>
                    <td
                      className="left"
                      style={{ maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis" }}
                      title={o.items?.map((it) => it.sku || "(no SKU)").join("\n") || ""}
                    >
                      {o.itemSku || <span className="meta-note">-</span>}
                    </td>
                    <td className="left">{o.date || "-"}</td>
                    <td>{fmt(o.walmartOrdersRev)}</td>
                    <td>{fmt(o.incentive)}</td>
                    <td>{fmt(o.walmartTotal)}</td>
                    <td className={o.fees < 0 ? "bad" : ""}>
                      {fmt(o.fees)}
                      {o.feesPending && <span title="Estimated from historical trends - not yet settled by Walmart">*</span>}
                    </td>
                    <td>{fmt(o.netAfterFees)}</td>
                    <td>
                      {fmt(o.itemCost)}
                      {!o.costMatched && o.unmatchedLineItems > 0 && (
                        <span className="meta-note" style={{ marginLeft: 4 }}>
                          (partial)
                        </span>
                      )}
                      {o.costBasis === "latest" && (
                        <span
                          className="meta-note"
                          style={{ marginLeft: 4 }}
                          title="Priced at the latest order tab's cost rather than the Avg cost"
                        >
                          (latest)
                        </span>
                      )}
                    </td>
                    <td className={o.profit < 0 ? "bad" : ""}>
                      {fmt(o.profit)}
                      {o.feesPending && <span title="Provisional - based on estimated fees, not yet settled">*</span>}
                    </td>
                  </tr>
                ))}
                {!filteredOrderLevel?.length && (
                  <tr>
                    <td colSpan={11} className="empty">
                      {loading
                        ? "Loading..."
                        : orderSearchNormalized
                        ? `No orders match "${orderSearch}".`
                        : "No orders for this range."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
        {filteredOrderLevel?.length > 300 && (
          <p className="meta-note" style={{ margin: 0 }}>
            Showing the first 300 of {filteredOrderLevel.length} orders. Narrow the date range or search to see fewer.
          </p>
        )}
      </section>

      <section id="shipments" className="gsection">
        <div className="page-head">
          <h1>WFS inbound shipments</h1>
          <span className="meta-note">
            {shipData
              ? `${shipData.shipmentCount} shipments, all time${shipQ ? `; ${new Set(shipLines.map((l) => l.shipmentId)).size} contain a match` : ""}`
              : shipLoading
              ? "Loading..."
              : ""}
          </span>
        </div>
        <div className="controls">
          <input
            type="text"
            className="search"
            placeholder="Search by SKU / UPC, item name, or shipment ID"
            value={shipSearch}
            onChange={(e) => setShipSearch(e.target.value)}
          />
          {shipSearch && (
            <button className="btn-ghost" onClick={() => setShipSearch("")}>
              Clear
            </button>
          )}
        </div>
        {shipError && <p className="bad">Couldn't load shipments: {shipError}</p>}
        {shipData && !shipData.complete && (
          <p className="meta-note">
            Item lines still missing for {(shipData.itemErrors?.length || 0) + (shipData.pendingShipments?.length || 0)} of{" "}
            {shipData.shipmentCount} shipments (Walmart limits how fast these load). Totals below are incomplete; reload
            the page in a minute to load the rest.
          </p>
        )}
        <div className="card table-card">
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th className="left">SKU</th>
                  <th className="left">Item</th>
                  <th>Shipments</th>
                  <th className="left">Shipment IDs</th>
                  <th>Units shipped</th>
                  <th>Units received</th>
                  <th>Damaged</th>
                </tr>
              </thead>
              <tbody>
                {shipBySku.slice(0, 300).map((r) => (
                  <tr key={r.sku}>
                    <td className="left">{r.sku}</td>
                    <td className="left" style={{ maxWidth: 360, overflow: "hidden", textOverflow: "ellipsis" }} title={r.itemDesc || ""}>
                      {r.itemDesc || "-"}
                    </td>
                    <td>{r.ids.size}</td>
                    <td className="left" style={{ whiteSpace: "nowrap" }}>
                      {[...r.ids].filter(Boolean).map((id) => (
                        <div key={id}>{id}</div>
                      ))}
                    </td>
                    <td>{r.shipped}</td>
                    <td>{r.received}</td>
                    <td className={r.damaged ? "bad" : ""}>{r.damaged}</td>
                  </tr>
                ))}
                {shipBySku.length > 0 && (
                  <tr>
                    <td className="left"><strong>Total</strong></td>
                    <td className="left">{shipBySku.length} SKUs</td>
                    <td>{new Set(shipLines.map((l) => l.shipmentId)).size}</td>
                    <td className="left"></td>
                    <td><strong>{shipTotals.shipped}</strong></td>
                    <td><strong>{shipTotals.received}</strong></td>
                    <td>{shipTotals.damaged}</td>
                  </tr>
                )}
                {!shipBySku.length && (
                  <tr>
                    <td colSpan={7} className="empty">
                      {shipLoading ? "Loading..." : shipQ ? `No shipment lines match "${shipSearch}".` : "No inbound shipments."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
        {shipQ && shipLines.length > 0 && (
          <div className="card table-card">
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th className="left">Shipment ID</th>
                    <th className="left">Created</th>
                    <th className="left">Status</th>
                    <th className="left">FC</th>
                    <th className="left">SKU</th>
                    <th>Shipped</th>
                    <th>Received</th>
                    <th>Damaged</th>
                  </tr>
                </thead>
                <tbody>
                  {shipLines.slice(0, 300).map((l, i) => (
                    <tr key={`${l.shipmentId}-${l.sku}-${i}`}>
                      <td className="left">{l.shipmentId}</td>
                      <td className="left">{l.createdDate ? String(l.createdDate).slice(0, 10) : "-"}</td>
                      <td className="left">{l.status || "-"}</td>
                      <td className="left">{l.fcName || "-"}</td>
                      <td className="left">{l.sku}</td>
                      <td>{l.itemQty}</td>
                      <td>{l.receivedQty}</td>
                      <td className={l.damagedQty ? "bad" : ""}>{l.damagedQty}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
