// Quantity limits along the purchase chain, per project:
//
//   sample  → PR : all PRs of a sample together ≤ the sample quantity of each item
//   PR      → comparison : all vendor comparisons of a PR together ≤ the PR quantity
//   comparison → PO : all POs made from a vendor comparison ≤ the comparison quantity
//   PO      → DC : all challans of a PO together ≤ the PO quantity
//
// Items are matched by item no + description, ignoring case and spaces. Item numbers
// alone are not enough: "UB 1" is reused for different materials, and one BOQ number
// such as (262) covers several pipe sizes. When the parent lists the same item more
// than once, those lines are added together into one limit.
//
// Items of the new document that do not appear in the parent are not limited.
//
// When a document is edited, only items whose quantity goes up are checked, so a
// document that is already over (saved before these checks existed) can still be
// edited as long as the edit does not make it worse. If the edit moves the document
// to a different parent (same_parent: false), every item is checked.
//
// Every check takes a transaction-scoped advisory lock on the parent, so two saves
// against the same parent at the same moment are checked one after the other.

class QuantityLimitError extends Error {
  constructor(message, details) {
    super(message);
    this.code = "quantity_limit_exceeded";
    this.details = details;
  }
}

const norm = (value) => String(value ?? "").replace(/ /g, " ").trim().replace(/\s+/g, " ").toLowerCase();
const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
const firstNumber = (...values) => {
  for (const value of values) {
    if (value !== null && value !== undefined && value !== "") return num(value);
  }
  return 0;
};

function itemKey(item) {
  const itemNo = norm(item?.item_no ?? item?.itemNo);
  let description = norm(item?.description ?? item?.item_description ?? item?.material_description ?? item?.item_name);
  if (description === "-") description = "";
  if (!itemNo && !description) return "";
  return `${itemNo}|${description}`;
}

function itemLabel(item) {
  return [item?.item_no ?? item?.itemNo, item?.description ?? item?.item_description ?? item?.material_description ?? item?.item_name]
    .map((v) => String(v ?? "").trim())
    .filter((v) => v && v !== "-")
    .join(" ") || "Item";
}

const fmt = (n) => String(Math.round(n * 1000) / 1000);

// Sum quantities per key. getQty reads one line's quantity; resolveKey maps a line to its key.
function sumByKey(items, getQty, resolveKey = itemKey) {
  const totals = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const key = resolveKey(item);
    if (!key) continue;
    totals.set(key, (totals.get(key) || 0) + getQty(item));
  }
  return totals;
}

async function lock(client, name) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [name]);
}

// Core check: limits per key, quantity used by the other documents, this document's new
// and old quantities. Throws on the first item that would go over.
function enforce({ limits, labels, usedByOthers, next, previous, parentLabel, docLabel }) {
  for (const [key, nextQty] of next.entries()) {
    if (!limits.has(key)) continue;
    const prevQty = previous.get(key) || 0;
    if (nextQty <= prevQty + 1e-9) continue; // not increased by this save
    const limit = limits.get(key);
    const used = usedByOthers.get(key) || 0;
    if (used + nextQty > limit + 1e-9) {
      const remaining = Math.max(0, limit - used);
      throw new QuantityLimitError(
        `${labels.get(key)} exceeds the ${parentLabel} quantity. Allowed total is ${fmt(limit)}, ` +
        `already used in other ${docLabel}s is ${fmt(used)}, so at most ${fmt(remaining)} can be used here, ` +
        `but this ${docLabel} has ${fmt(nextQty)}.`,
        { item: labels.get(key), limit, used, remaining, requested: nextQty }
      );
    }
  }
}

// ─── sample → PR ────────────────────────────────────────────────────────────
const sampleLineQty = (item) => firstNumber(item?.issued_qty, item?.boq_issued_qty, item?.quantity);
const prLineQty = (item) => firstNumber(item?.req_qty, item?.["req.qty"], item?.reqQty, item?.issued_qty, item?.quantity);

async function checkPrAgainstSample(client, { project_id, sample_id, items, exclude_pr_id = null, same_parent = true }) {
  if (!sample_id || !Array.isArray(items)) return;
  await lock(client, `qty-limit:sample:${project_id}:${sample_id}`);

  const sampleRes = await client.query(
    `SELECT item_description FROM samples
      WHERE sample_id::text = $1::text
        AND ($2::int IS NULL OR project_id = $2::int)
      LIMIT 1`,
    [sample_id, project_id || null]
  );
  if (!sampleRes.rows.length) return;
  const sampleItems = Array.isArray(sampleRes.rows[0].item_description) ? sampleRes.rows[0].item_description : [];

  const limits = sumByKey(sampleItems, sampleLineQty);
  const labels = new Map(sampleItems.map((item) => [itemKey(item), itemLabel(item)]));

  const othersRes = await client.query(
    `SELECT pri.item_no, pri.material_description, pri.req_qty, pri.issued_qty, pri.quantity
       FROM purchase_requisition_items pri
       JOIN purchase_requisitions pr ON pr.pr_id = pri.pr_id
      WHERE pr.sample_id::text = $1::text
        AND ($2::int IS NULL OR pr.project_id = $2::int)
        AND ($3::int IS NULL OR pr.pr_id <> $3::int)`,
    [sample_id, project_id || null, exclude_pr_id]
  );
  const usedByOthers = sumByKey(othersRes.rows, prLineQty);

  let previous = new Map();
  if (exclude_pr_id && same_parent) {
    const prevRes = await client.query(
      `SELECT pri.item_no, pri.material_description, pri.req_qty, pri.issued_qty, pri.quantity
         FROM purchase_requisition_items pri
         JOIN purchase_requisitions pr ON pr.pr_id = pri.pr_id
        WHERE pri.pr_id = $1 AND pr.sample_id::text = $2::text`,
      [exclude_pr_id, sample_id]
    );
    previous = sumByKey(prevRes.rows, prLineQty);
  }

  enforce({
    limits, labels, usedByOthers, previous,
    next: sumByKey(items, prLineQty),
    parentLabel: "sample", docLabel: "PR",
  });
}

// ─── vendor comparison → PO ─────────────────────────────────────────────────
const comparisonLineQty = (item) => firstNumber(item?.total_qty, item?.quantity, item?.qty);
const poLineQty = (item) => firstNumber(item?.qty, item?.quantity);

// The comparison holds one set of lines per vendor; the approved vendor's lines are the
// quantities that were selected. Without an approved vendor, the first vendor's lines.
function selectedComparisonLines(comparison) {
  const pricelist = Array.isArray(comparison?.pricelist) ? comparison.pricelist : [];
  const byVendor = new Map();
  for (const line of pricelist) {
    const vendor = String(line?.vendor_id ?? line?.vendor_name ?? "");
    if (!byVendor.has(vendor)) byVendor.set(vendor, []);
    byVendor.get(vendor).push(line);
  }
  if (comparison?.approved_vendor != null && byVendor.has(String(comparison.approved_vendor))) {
    return byVendor.get(String(comparison.approved_vendor));
  }
  return byVendor.values().next().value || [];
}

async function checkPoAgainstComparison(client, { comparison_id, items, exclude_po_id = null, same_parent = true }) {
  if (!comparison_id || !Array.isArray(items)) return;
  await lock(client, `qty-limit:comparison:${comparison_id}`);

  const vcRes = await client.query(
    "SELECT pricelist, approved_vendor FROM vendor_comparisons WHERE comparison_id = $1",
    [comparison_id]
  );
  if (!vcRes.rows.length) return;
  const lines = selectedComparisonLines(vcRes.rows[0]);

  const limits = sumByKey(lines, comparisonLineQty);
  const labels = new Map(lines.map((item) => [itemKey(item), itemLabel(item)]));

  const othersRes = await client.query(
    `SELECT items FROM pos
      WHERE comparison_id = $1
        AND ($2::int IS NULL OR po_id <> $2::int)`,
    [comparison_id, exclude_po_id]
  );
  const otherItems = othersRes.rows.flatMap((row) => (Array.isArray(row.items) ? row.items : []));
  const usedByOthers = sumByKey(otherItems, poLineQty);

  let previous = new Map();
  if (exclude_po_id && same_parent) {
    const prevRes = await client.query(
      "SELECT items FROM pos WHERE po_id = $1 AND comparison_id = $2",
      [exclude_po_id, comparison_id]
    );
    previous = sumByKey(prevRes.rows[0]?.items || [], poLineQty);
  }

  enforce({
    limits, labels, usedByOthers, previous,
    next: sumByKey(items, poLineQty),
    parentLabel: "vendor comparison", docLabel: "PO",
  });
}

// ─── PR → vendor comparison ─────────────────────────────────────────────────
// One PR can be split over several comparisons (part of an item from one vendor, the
// rest from another), so all comparisons of a PR together may not go over the PR.
//
// What a comparison takes from the PR, per item:
//   - finalized (approved vendor with a pricelist): the approved vendor's lines;
//   - approved vendor but no pricelist yet: that vendor's lines in vendorlist;
//   - not approved: the largest quantity any vendor quoted, since any of them can win.
function vendorlistUsage(vendorlist) {
  const usage = new Map();
  for (const vendor of Array.isArray(vendorlist) ? vendorlist : []) {
    const totals = sumByKey(vendor?.pricelist, comparisonLineQty);
    for (const [key, qty] of totals.entries()) usage.set(key, Math.max(usage.get(key) || 0, qty));
  }
  return usage;
}

function comparisonUsage(comparison) {
  const approved = comparison?.approved_vendor;
  const pricelist = Array.isArray(comparison?.pricelist) ? comparison.pricelist : [];
  if (approved != null && pricelist.length) return sumByKey(selectedComparisonLines(comparison), comparisonLineQty);
  const vendorlist = Array.isArray(comparison?.vendorlist) ? comparison.vendorlist : [];
  if (approved != null) {
    const chosen = vendorlist.find((vendor) => String(vendor?.vendor_id ?? "") === String(approved));
    if (chosen) return sumByKey(chosen.pricelist, comparisonLineQty);
  }
  if (vendorlist.length) return vendorlistUsage(vendorlist);
  return sumByKey(pricelist, comparisonLineQty);
}

// `comparison` is the comparison as it will be saved ({ approved_vendor, pricelist, vendorlist }).
async function checkComparisonAgainstPr(client, { pr_id, comparison, exclude_comparison_id = null, previous_comparison = null }) {
  if (!pr_id || !comparison) return;
  await lock(client, `qty-limit:pr:${pr_id}`);

  const prRes = await client.query(
    "SELECT item_no, material_description, req_qty, issued_qty, quantity FROM purchase_requisition_items WHERE pr_id = $1",
    [pr_id]
  );
  if (!prRes.rows.length) return;
  const limits = sumByKey(prRes.rows, prLineQty);
  const labels = new Map(prRes.rows.map((item) => [itemKey(item), itemLabel(item)]));

  const othersRes = await client.query(
    `SELECT approved_vendor, pricelist, vendorlist FROM vendor_comparisons
      WHERE pr_no = $1
        AND ($2::int IS NULL OR comparison_id <> $2::int)`,
    [pr_id, exclude_comparison_id]
  );
  const usedByOthers = new Map();
  for (const row of othersRes.rows) {
    for (const [key, qty] of comparisonUsage(row).entries()) usedByOthers.set(key, (usedByOthers.get(key) || 0) + qty);
  }

  enforce({
    limits, labels, usedByOthers,
    previous: previous_comparison ? comparisonUsage(previous_comparison) : new Map(),
    next: comparisonUsage(comparison),
    parentLabel: "PR", docLabel: "vendor comparison",
  });
}

// ─── PO → DC ────────────────────────────────────────────────────────────────
const dcLineQty = (item) => firstNumber(item?.quantity, item?.qty, item?.issued_qty);

// The challan screen links each challan row to its PO line through po_item_id, using the
// same id rule as here. Rows without a usable po_item_id fall back to item no + description.
function poLineId(item, index) {
  return String(item?.id || item?.po_item_id || item?.srno || index + 1);
}

function dcKeyResolver(poItems) {
  const keyById = new Map(poItems.map((item, index) => [poLineId(item, index), itemKey(item)]));
  return (dcItem) => {
    const id = String(dcItem?.po_item_id ?? dcItem?.poItemId ?? "").trim();
    if (id && id !== "0" && keyById.has(id)) return keyById.get(id);
    return itemKey(dcItem);
  };
}

async function checkDcAgainstPo(client, { po_id, items, exclude_dc_id = null, same_parent = true }) {
  if (!po_id || !Array.isArray(items)) return;
  await lock(client, `qty-limit:po:${po_id}`);

  const poRes = await client.query("SELECT items FROM pos WHERE po_id = $1", [po_id]);
  if (!poRes.rows.length) return;
  const poItems = Array.isArray(poRes.rows[0].items) ? poRes.rows[0].items : [];

  const limits = sumByKey(poItems, poLineQty);
  const labels = new Map(poItems.map((item) => [itemKey(item), itemLabel(item)]));
  const resolveKey = dcKeyResolver(poItems);

  const othersRes = await client.query(
    `SELECT items FROM delivery_challans
      WHERE po_id = $1
        AND ($2::int IS NULL OR dc_id <> $2::int)`,
    [po_id, exclude_dc_id]
  );
  const otherItems = othersRes.rows.flatMap((row) => (Array.isArray(row.items) ? row.items : []));
  const usedByOthers = sumByKey(otherItems, dcLineQty, resolveKey);

  let previous = new Map();
  if (exclude_dc_id && same_parent) {
    const prevRes = await client.query(
      "SELECT items FROM delivery_challans WHERE dc_id = $1 AND po_id = $2",
      [exclude_dc_id, po_id]
    );
    previous = sumByKey(prevRes.rows[0]?.items || [], dcLineQty, resolveKey);
  }

  enforce({
    limits, labels, usedByOthers, previous,
    next: sumByKey(items, dcLineQty, resolveKey),
    parentLabel: "PO", docLabel: "challan",
  });
}

module.exports = {
  QuantityLimitError,
  checkPrAgainstSample,
  checkComparisonAgainstPr,
  checkPoAgainstComparison,
  checkDcAgainstPo,
  // exported for tests
  itemKey,
  selectedComparisonLines,
  comparisonUsage,
};
