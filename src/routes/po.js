const express = require("express");
const { QuantityLimitError, checkPoAgainstComparison } = require("../utils/quantityLimits");
const router = express.Router();
const { pool } = require("../db");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const nodemailer = require("nodemailer");
const { generatePOPdf } = require("../utils/po_pdf");
const { logActivity, getEntityHistory, attachCreatedUpdatedBy } = require("./dashboard");
const { generateEmailTemplate, formatCurrency, formatDate } = require("../utils/emailHelper");
const { recordMovement } = require("./inventory"); // ← NEW: needed for inventory restore on delete

// Ensure upload directory exists
const uploadDir = path.join(__dirname, "../../uploads/po");
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Configure Multer
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  },
});

const upload = multer({ storage: storage });

// ─────────────────────────────────────────────────────────────────────────────
// HELPER: detect per-item price overrides vs. the selected vendor's finalized
// pricelist (vendor_comparisons.pricelist, set by POST /api/vendor-comparison-
// finalize). Matches PO items to pricelist lines by item_no (falling back to
// item_code/boq_item_code) and flags any line where the Rate used on the PO
// differs from the vendor's quoted rate.
// ─────────────────────────────────────────────────────────────────────────────
function detectPriceOverrides(poItems, pricelist) {
  if (!Array.isArray(poItems) || !Array.isArray(pricelist) || pricelist.length === 0) return [];

  const byKey = new Map();
  for (const p of pricelist) {
    const key = String(p.item_no || p.item_code || "").trim().toLowerCase();
    if (key) byKey.set(key, p);
  }
  if (byKey.size === 0) return [];

  const changes = [];
  for (const item of poItems) {
    const key = String(item.item_no || item.boq_item_code || "").trim().toLowerCase();
    if (!key) continue;

    const vendorItem = byKey.get(key);
    if (!vendorItem) continue;

    const vendorRate = vendorItem.rate !== undefined && vendorItem.rate !== null ? Number(vendorItem.rate) : null;
    const poRate = item.Rate !== undefined && item.Rate !== null ? Number(item.Rate) : null;

    if (vendorRate !== null && poRate !== null && !Number.isNaN(vendorRate) && !Number.isNaN(poRate) && vendorRate !== poRate) {
      changes.push({
        item_no: item.item_no || item.boq_item_code || null,
        description: item.description || vendorItem.item_description || null,
        vendor_name: vendorItem.vendor_name || null,
        vendor_rate: vendorRate,
        po_rate: poRate,
        difference: Number((poRate - vendorRate).toFixed(2)),
      });
    }
  }
  return changes;
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPER: if a PO is linked to a vendor comparison (comparison_id), compare
// its item rates against that comparison's finalized pricelist and log an
// activity entry (action: "price_overridden") for admins when they differ.
// Fire-and-forget — never blocks or fails the PO create/update response.
// ─────────────────────────────────────────────────────────────────────────────
async function logPriceOverridesIfAny(po, userId, userName) {
  if (!po || !po.comparison_id) return;
  try {
    const vc = await pool.query(
      `SELECT pricelist, approved_vendor FROM vendor_comparisons WHERE comparison_id = $1`,
      [po.comparison_id]
    );
    if (vc.rows.length === 0) return;

    const pricelist = Array.isArray(vc.rows[0].pricelist) ? vc.rows[0].pricelist : [];
    const poItems = Array.isArray(po.items) ? po.items : [];
    const changes = detectPriceOverrides(poItems, pricelist);

    if (changes.length === 0) return;

    logActivity({
      action: "price_overridden",
      entity_type: "po",
      entity_id: po.po_id,
      entity_name: `PO #${po.po_id}${po.order_no ? ` (${po.order_no})` : ""}`,
      performed_by: userId || null,
      performed_by_name: userName || null,
      project_id: po.project_id,
      meta: {
        comparison_id: po.comparison_id,
        vendor_id: vc.rows[0].approved_vendor,
        order_no: po.order_no,
        changes,
      },
    });
  } catch (err) {
    console.error("Error checking PO price overrides:", err.message);
  }
}

/**
 * @swagger
 * tags:
 *   name: PO
 *   description: |
 *     Purchase Order management. Every GET (list/by-id) response also
 *     includes created_by/created_by_name/updated_by/updated_by_name — see
 *     the CreatedUpdatedBy schema.
 */

/**
 * @swagger
 * /api/po/upload:
 *   post:
 *     summary: Upload a file for PO
 *     tags: [PO]
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *     responses:
 *       200:
 *         description: File uploaded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 filePath:
 *                   type: string
 *                   description: The path to the uploaded file
 *       400:
 *         description: No file uploaded
 */
router.post("/upload", upload.single("file"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded" });
  }
  const filePath = `/uploads/po/${req.file.filename}`;
  res.json({ filePath });

  if (req.body.user_id) {
    logActivity({
      action: "uploaded",
      entity_type: "po_file",
      entity_id: null,
      entity_name: req.file.originalname,
      performed_by: req.body.user_id,
      performed_by_name: req.body.user_name || null,
      meta: { filePath }
    });
  }
});

/**
 * @swagger
 * /api/po:
 *   post:
 *     summary: Create a new Purchase Order (PO)
 *     tags: [PO]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               project_id:
 *                 type: integer
 *               sample_id:
 *                 type: string
 *               comparison_id:
 *                 type: integer
 *                 description: Link to the vendor comparison this PO was created from (vendor_comparisons.comparison_id)
 *               company_name:
 *                 type: string
 *               company_subtitle:
 *                 type: string
 *               company_email:
 *                 type: string
 *               company_gst:
 *                 type: string
 *               indent_no:
 *                 type: string
 *               indent_date:
 *                 type: string
 *                 format: date
 *               order_no:
 *                 type: string
 *               po_date:
 *                 type: string
 *                 format: date
 *               vendor_name:
 *                 type: string
 *               site:
 *                 type: string
 *               site_address:
 *                 type: string
 *               contact_person:
 *                 type: string
 *               vendor_address:
 *                 type: string
 *               primary_contact_name:
 *                 type: string
 *               primary_contact_number:
 *                 type: string
 *               secondary_contact_number:
 *                 type: string
 *               secondary_contact_name:
 *                 type: string
 *               items:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     srno:
 *                       type: integer
 *                     hsn:
 *                       type: string
 *                     description:
 *                       type: string
 *                     qty:
 *                       type: number
 *                     UOM:
 *                       type: string
 *                     Rate:
 *                       type: number
 *                     Amount:
 *                       type: number
 *                     remark:
 *                       type: string
 *                     brand_name:
 *                       type: string
 *                     specification:
 *                       type: string
 *                     inventory_id:
 *                       type: integer
 *                       description: Link to inventories table (optional)
 *                     issued_qty:
 *                       type: number
 *                       description: Qty deducted from inventory when PO was saved
 *                     boq_id:
 *                       type: integer
 *                       description: Link to a BOQ item (boqs.boq_id) — informational only, does not deduct BOQ quantity
 *                     boq_qty:
 *                       type: number
 *                       description: Qty being ordered against that BOQ item
 *                     boq_item_code:
 *                       type: string
 *                       description: Code for the BOQ item
 *                     item_no:
 *                       type: string
 *                       description: BOQ item number for this line (same as boq_item_code, boqs.item_code)
 *                     discount:
 *                       type: number
 *                       description: Discount for this line item
 *                     sgst:
 *                       type: number
 *                       description: SGST % for this line item
 *                     cgst:
 *                       type: number
 *                       description: CGST % for this line item
 *               discount:
 *                 type: number
 *               discount_amount:
 *                 type: number
 *               after_discount:
 *                 type: number
 *               cgst:
 *                 type: number
 *               cgst_amount:
 *                 type: number
 *               sgst:
 *                 type: number
 *               sgst_amount:
 *                 type: number
 *               total_amount:
 *                 type: number
 *               delivery:
 *                 type: string
 *               payment:
 *                 type: string
 *               notes:
 *                 type: string
 *               used_for_mir:
 *                 type: boolean
 *                 description: Whether this PO can be picked when creating an MIR. Defaults to true.
 *               status:
 *                 type: string
 *                 default: created
 *               user_id:
 *                 type: string
 *                 description: Who is creating this PO (recorded as created_by)
 *               user_name:
 *                 type: string
 *     responses:
 *       201:
 *         description: PO created successfully
 *       500:
 *         description: Internal server error
 */
router.post("/", async (req, res) => {
  const {
    project_id,
    sample_id,
    comparison_id,
    company_name,
    company_subtitle,
    company_email,
    company_gst,
    indent_no,
    indent_date,
    order_no,
    po_date,
    vendor_name,
    site,
    site_address,
    contact_person,
    vendor_address,
    primary_contact_name,
    primary_contact_number,
    secondary_contact_number,
    secondary_contact_name,
    items,
    discount,
    discount_amount,
    after_discount,
    cgst,
    cgst_amount,
    sgst,
    sgst_amount,
    total_amount,
    delivery,
    payment,
    notes,
    status,
    used_for_mir,
  } = req.body;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // All POs made from this vendor comparison together may not exceed its quantities.
    await checkPoAgainstComparison(client, { comparison_id, items });

    const result = await client.query(
      `INSERT INTO pos (
        project_id, sample_id, comparison_id, company_name, company_subtitle, company_email, company_gst,
        indent_no, indent_date, order_no, po_date, vendor_name, site,
        site_address, contact_person, vendor_address, primary_contact_name, primary_contact_number,
        secondary_contact_number, secondary_contact_name, items, discount,
        discount_amount, after_discount, cgst, cgst_amount, sgst, sgst_amount,
        total_amount, delivery, payment, notes, status, used_for_mir
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34) RETURNING *`,
      [
        project_id,
        sample_id || null,
        comparison_id || null,
        company_name,
        company_subtitle,
        company_email,
        company_gst,
        indent_no,
        indent_date,
        order_no,
        po_date,
        vendor_name,
        site,
        site_address,
        contact_person,
        vendor_address,
        primary_contact_name,
        primary_contact_number,
        secondary_contact_number,
        secondary_contact_name,
        JSON.stringify(items || []),
        discount,
        discount_amount,
        after_discount,
        cgst,
        cgst_amount,
        sgst,
        sgst_amount,
        total_amount,
        delivery,
        payment,
        notes,
        status || 'created',
        used_for_mir === undefined || used_for_mir === null ? true : used_for_mir === true || used_for_mir === "true",
      ]
    );
    await client.query("COMMIT");
    res.status(201).json(result.rows[0]);
    logActivity({
      action: "created",
      entity_type: "po",
      entity_id: result.rows[0].po_id,
      entity_name: `PO #${result.rows[0].po_id}`,
      performed_by: req.body.user_id || req.body.created_by || null,
      performed_by_name: req.body.user_name || req.body.created_by_name || null,
      meta: {
        project_id: result.rows[0].project_id,
        sample_id: result.rows[0].sample_id,
        comparison_id: result.rows[0].comparison_id,
        company_name: result.rows[0].company_name,
      },
    });

    logPriceOverridesIfAny(
      result.rows[0],
      req.body.user_id || req.body.created_by,
      req.body.user_name || req.body.created_by_name
    );
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error instanceof QuantityLimitError) {
      return res.status(409).json({ error: error.message, code: error.code, details: error.details });
    }
    console.error("Error creating PO:", error);
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

/**
 * @swagger
 * /api/po/project/{projectId}:
 *   get:
 *     summary: Get all POs for a specific project
 *     tags: [PO]
 *     parameters:
 *       - in: path
 *         name: projectId
 *         required: true
 *         schema:
 *           type: integer
 *         description: Project ID
 *     responses:
 *       200:
 *         description: List of POs
 *       500:
 *         description: Internal server error
 */
router.get("/project/:projectId", async (req, res) => {
  const { projectId } = req.params;
  try {
    const result = await pool.query("SELECT * FROM pos WHERE project_id = $1 ORDER BY created_at DESC", [projectId]);
    const pos = await attachCreatedUpdatedBy(result.rows.map(po => {
      const items = Array.isArray(po.items) ? po.items : [];
      const linked = items.length > 0 && items.every(i => i.inventory_id);
      return { ...po, linked };
    }), "po", (r) => r.po_id);
    res.json(pos);
  } catch (error) {
    console.error("Error fetching POs:", error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * @swagger
 * /api/po/sample/{sampleId}:
 *   get:
 *     summary: Get all POs for a specific sample
 *     tags: [PO]
 *     parameters:
 *       - in: path
 *         name: sampleId
 *         required: true
 *         schema:
 *           type: string
 *         description: Sample ID
 *     responses:
 *       200:
 *         description: List of POs for the sample
 *       500:
 *         description: Internal server error
 */
router.get("/sample/:sampleId", async (req, res) => {
  const { sampleId } = req.params;
  try {
    const result = await pool.query("SELECT * FROM pos WHERE sample_id = $1 ORDER BY created_at DESC", [sampleId]);
    const pos = await attachCreatedUpdatedBy(result.rows.map(po => {
      const items = Array.isArray(po.items) ? po.items : [];
      const linked = items.length > 0 && items.every(i => i.inventory_id);
      return { ...po, linked };
    }), "po", (r) => r.po_id);
    res.json(pos);
  } catch (error) {
    console.error("Error fetching POs by sample:", error);
    res.status(500).json({ error: error.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/po/price-change-logs — admin view: every PO whose item rates were
// overridden away from the selected vendor's finalized comparison pricelist.
// Registered ahead of GET /:id so "price-change-logs" is never swallowed as
// an :id value.
// ─────────────────────────────────────────────────────────────────────────────
/**
 * @swagger
 * /api/po/price-change-logs:
 *   get:
 *     summary: Get the log of PO item price overrides vs. the selected vendor's finalized pricelist
 *     description: |
 *       Whenever a PO is created or updated with a `comparison_id`, every item's
 *       `Rate` is compared against the matching line (by item_no) in that vendor
 *       comparison's finalized pricelist (set by POST /api/vendor-comparison-finalize).
 *       If the rate actually used differs from what the selected vendor quoted,
 *       an entry is recorded here so admins can see what price changed, on which
 *       PO, and by how much.
 *     tags: [PO]
 *     parameters:
 *       - in: query
 *         name: project_id
 *         schema: { type: integer }
 *       - in: query
 *         name: po_id
 *         schema: { type: integer }
 *       - in: query
 *         name: limit
 *         schema: { type: integer }
 *       - in: query
 *         name: offset
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: Price override log entries, newest first
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total: { type: integer }
 *                 limit: { type: integer }
 *                 offset: { type: integer }
 *                 logs:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:                { type: integer, description: "activity_log row id" }
 *                       po_id:             { type: integer }
 *                       order_no:          { type: string, nullable: true }
 *                       vendor_name:       { type: string, nullable: true }
 *                       project_id:        { type: integer, nullable: true }
 *                       performed_by:      { type: string, nullable: true }
 *                       performed_by_name: { type: string, nullable: true }
 *                       created_at:        { type: string, format: date-time }
 *                       meta:
 *                         type: object
 *                         properties:
 *                           comparison_id: { type: integer }
 *                           vendor_id:     { type: integer, nullable: true }
 *                           order_no:      { type: string, nullable: true }
 *                           changes:
 *                             type: array
 *                             items:
 *                               type: object
 *                               properties:
 *                                 item_no:      { type: string, nullable: true }
 *                                 description:  { type: string, nullable: true }
 *                                 vendor_name:  { type: string, nullable: true }
 *                                 vendor_rate:  { type: number, description: "Rate quoted by the selected vendor in the comparison" }
 *                                 po_rate:      { type: number, description: "Rate actually used on the PO" }
 *                                 difference:   { type: number, description: "po_rate - vendor_rate" }
 *       500:
 *         description: Server error
 */
router.get("/price-change-logs", async (req, res) => {
  try {
    const limit  = Math.min(parseInt(req.query.limit)  || 50, 200);
    const offset = Math.max(parseInt(req.query.offset) || 0, 0);

    const conditions = [`al.entity_type = 'po'`, `al.action = 'price_overridden'`];
    const values = [];

    if (req.query.project_id) {
      values.push(req.query.project_id);
      conditions.push(`al.project_id = $${values.length}`);
    }
    if (req.query.po_id) {
      values.push(String(req.query.po_id));
      conditions.push(`al.entity_id = $${values.length}`);
    }

    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const [rows, countResult] = await Promise.all([
      pool.query(
        `SELECT al.id, al.entity_id AS po_id, p.order_no, p.vendor_name,
                al.project_id, al.performed_by, al.performed_by_name,
                al.created_at, al.meta
           FROM activity_log al
           LEFT JOIN pos p ON p.po_id::text = al.entity_id::text
           ${whereClause}
          ORDER BY al.created_at DESC
          LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, limit, offset]
      ),
      pool.query(
        `SELECT COUNT(*) FROM activity_log al ${whereClause}`,
        values
      ),
    ]);

    res.json({
      total: parseInt(countResult.rows[0].count),
      limit,
      offset,
      logs: rows.rows,
    });
  } catch (error) {
    console.error("Error fetching PO price-change logs:", error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * @swagger
 * /api/po/{id}:
 *   get:
 *     summary: Get a single PO by ID
 *     tags: [PO]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: PO ID
 *     responses:
 *       200:
 *         description: PO details
 *       404:
 *         description: PO not found
 *       500:
 *         description: Internal server error
 */
router.get("/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query("SELECT * FROM pos WHERE po_id = $1", [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "PO not found" });
    }
    res.json(await attachCreatedUpdatedBy(result.rows[0], "po", (r) => r.po_id));
  } catch (error) {
    console.error("Error fetching PO:", error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * @swagger
 * /api/po/{id}:
 *   put:
 *     summary: Update an existing PO
 *     tags: [PO]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: PO ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               sample_id:
 *                 type: string
 *               comparison_id:
 *                 type: integer
 *                 description: Link to the vendor comparison this PO was created from (vendor_comparisons.comparison_id)
 *               company_name:
 *                 type: string
 *               company_subtitle:
 *                 type: string
 *               company_email:
 *                 type: string
 *               company_gst:
 *                 type: string
 *               indent_no:
 *                 type: string
 *               indent_date:
 *                 type: string
 *                 format: date
 *               order_no:
 *                 type: string
 *               po_date:
 *                 type: string
 *                 format: date
 *               vendor_name:
 *                 type: string
 *               site:
 *                 type: string
 *               site_address:
 *                 type: string
 *               contact_person:
 *                 type: string
 *               vendor_address:
 *                 type: string
 *               primary_contact_name:
 *                 type: string
 *               primary_contact_number:
 *                 type: string
 *               secondary_contact_number:
 *                 type: string
 *               secondary_contact_name:
 *                 type: string
 *               items:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     srno:
 *                       type: integer
 *                     hsn:
 *                       type: string
 *                     description:
 *                       type: string
 *                     qty:
 *                       type: number
 *                     UOM:
 *                       type: string
 *                     Rate:
 *                       type: number
 *                     Amount:
 *                       type: number
 *                     remark:
 *                       type: string
 *                     brand_name:
 *                       type: string
 *                     specification:
 *                       type: string
 *                     inventory_id:
 *                       type: integer
 *                     issued_qty:
 *                       type: number
 *                     boq_id:
 *                       type: integer
 *                       description: Link to a BOQ item (boqs.boq_id) — informational only
 *                     boq_qty:
 *                       type: number
 *                     boq_item_code:
 *                       type: string
 *                       description: Code for the BOQ item
 *                     item_no:
 *                       type: string
 *                       description: BOQ item number for this line (same as boq_item_code, boqs.item_code)
 *                     discount:
 *                       type: number
 *                       description: Discount for this line item
 *                     sgst:
 *                       type: number
 *                       description: SGST % for this line item
 *                     cgst:
 *                       type: number
 *                       description: CGST % for this line item
 *               discount:
 *                 type: number
 *               discount_amount:
 *                 type: number
 *               after_discount:
 *                 type: number
 *               cgst:
 *                 type: number
 *               cgst_amount:
 *                 type: number
 *               sgst:
 *                 type: number
 *               sgst_amount:
 *                 type: number
 *               total_amount:
 *                 type: number
 *               delivery:
 *                 type: string
 *               payment:
 *                 type: string
 *               notes:
 *                 type: string
 *               used_for_mir:
 *                 type: boolean
 *                 description: Whether this PO can be picked when creating an MIR. Defaults to true.
 *               status:
 *                 type: string
 *               user_id:
 *                 type: string
 *                 description: Who is making this update (recorded as updated_by)
 *               user_name:
 *                 type: string
 *     responses:
 *       200:
 *         description: PO updated successfully
 *       404:
 *         description: PO not found
 *       500:
 *         description: Internal server error
 */
router.put("/:id", async (req, res) => {
  const { id } = req.params;
  const {
    sample_id,
    comparison_id,
    company_name,
    company_subtitle,
    company_email,
    company_gst,
    indent_no,
    indent_date,
    order_no,
    po_date,
    vendor_name,
    site,
    site_address,
    contact_person,
    vendor_address,
    primary_contact_name,
    primary_contact_number,
    secondary_contact_number,
    secondary_contact_name,
    items,
    discount,
    discount_amount,
    after_discount,
    cgst,
    cgst_amount,
    sgst,
    sgst_amount,
    total_amount,
    delivery,
    payment,
    notes,
    status,
    used_for_mir,
  } = req.body;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const curRes = await client.query("SELECT comparison_id, items FROM pos WHERE po_id = $1 FOR UPDATE", [id]);
    if (curRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "PO not found" });
    }
    const cur = curRes.rows[0];
    const nextComparisonId = comparison_id || cur.comparison_id;
    const sameComparison = String(nextComparisonId ?? "") === String(cur.comparison_id ?? "");
    if (nextComparisonId && (items || !sameComparison)) {
      await checkPoAgainstComparison(client, {
        comparison_id: nextComparisonId,
        items: items || cur.items || [],
        exclude_po_id: Number(id),
        same_parent: sameComparison,
      });
    }

    const result = await client.query(
      `UPDATE pos SET
        sample_id = COALESCE($1, sample_id),
        comparison_id = COALESCE($2, comparison_id),
        company_name = COALESCE($3, company_name),
        company_subtitle = COALESCE($4, company_subtitle),
        company_email = COALESCE($5, company_email),
        company_gst = COALESCE($6, company_gst),
        indent_no = COALESCE($7, indent_no),
        indent_date = COALESCE($8, indent_date),
        order_no = COALESCE($9, order_no),
        po_date = COALESCE($10, po_date),
        vendor_name = COALESCE($11, vendor_name),
        site = COALESCE($12, site),
        site_address = COALESCE($13, site_address),
        contact_person = COALESCE($14, contact_person),
        vendor_address = COALESCE($15, vendor_address),
        primary_contact_name = COALESCE($16, primary_contact_name),
        primary_contact_number = COALESCE($17, primary_contact_number),
        secondary_contact_number = COALESCE($18, secondary_contact_number),
        secondary_contact_name = COALESCE($19, secondary_contact_name),
        items = COALESCE($20, items),
        discount = COALESCE($21, discount),
        discount_amount = COALESCE($22, discount_amount),
        after_discount = COALESCE($23, after_discount),
        cgst = COALESCE($24, cgst),
        cgst_amount = COALESCE($25, cgst_amount),
        sgst = COALESCE($26, sgst),
        sgst_amount = COALESCE($27, sgst_amount),
        total_amount = COALESCE($28, total_amount),
        delivery = COALESCE($29, delivery),
        payment = COALESCE($30, payment),
        notes = COALESCE($31, notes),
        status = COALESCE($32, status),
        used_for_mir = COALESCE($34, used_for_mir),
        updated_at = CURRENT_TIMESTAMP
      WHERE po_id = $33 RETURNING *`,
      [
        sample_id,
        comparison_id,
        company_name,
        company_subtitle,
        company_email,
        company_gst,
        indent_no,
        indent_date,
        order_no,
        po_date,
        vendor_name,
        site,
        site_address,
        contact_person,
        vendor_address,
        primary_contact_name,
        primary_contact_number,
        secondary_contact_number,
        secondary_contact_name,
        items ? JSON.stringify(items) : null,
        discount,
        discount_amount,
        after_discount,
        cgst,
        cgst_amount,
        sgst,
        sgst_amount,
        total_amount,
        delivery,
        payment,
        notes,
        status,
        id,
        used_for_mir === undefined || used_for_mir === null ? null : used_for_mir === true || used_for_mir === "true",
      ]
    );

    await client.query("COMMIT");
    res.json(result.rows[0]);

    logActivity({
      action: "updated",
      entity_type: "po",
      entity_id: id,
      entity_name: `PO #${result.rows[0].po_id}`,
      performed_by: req.body.user_id || null,
      performed_by_name: req.body.user_name || null,
      project_id: result.rows[0].project_id,
      meta: { updates: req.body }
    });

    logPriceOverridesIfAny(result.rows[0], req.body.user_id, req.body.user_name);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error instanceof QuantityLimitError) {
      return res.status(409).json({ error: error.message, code: error.code, details: error.details });
    }
    console.error("Error updating PO:", error);
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

/**
 * @swagger
 * /api/po/{id}:
 *   delete:
 *     summary: Delete a PO (restores any linked inventory items back to stock)
 *     tags: [PO]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: PO ID
 *     responses:
 *       200:
 *         description: PO deleted successfully; inventory restored
 *       404:
 *         description: PO not found
 *       500:
 *         description: Internal server error
 */
router.delete("/:id", async (req, res) => {
  const { id } = req.params;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // ── Step 1: fetch the PO so we have items and project info ──────────────
    const poRes = await client.query("SELECT * FROM pos WHERE po_id = $1", [id]);
    if (poRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "PO not found" });
    }
    const po = poRes.rows[0];

    // ── Step 2: restore inventory for any items that have inventory_id ───────
    // PO items are stored as JSONB in pos.items column.
    // Each item may optionally carry { inventory_id, issued_qty, inventory_issued }.
    const poItems = Array.isArray(po.items) ? po.items : [];
    const restoredItems = [];

    for (const item of poItems) {
      if (!item.inventory_id) continue; // item not linked to inventory → skip
      if (!item.inventory_issued) continue; // never actually deducted → skip

      const qty = Number(item.issued_qty ?? item.qty ?? 0);
      if (qty <= 0) continue;

      await recordMovement(client, {
        inventory_id:      item.inventory_id,
        movement_type:     "in",                       // stock back IN
        quantity:          qty,
        source_type:       "po",
        source_id:         Number(id),
        source_ref:        po.order_no || `PO #${id}`,
        project_id:        po.project_id,
        project_name:      req.body.project_name || null,
        notes:             `Reversed: PO #${id} (${po.order_no || ""}) deleted`,
        performed_by:      req.body.user_id || null,
        performed_by_name: req.body.user_name || null,
      });

      restoredItems.push({ inventory_id: item.inventory_id, qty_restored: qty });
    }

    // ── Step 3: delete the PO ─────────────────────────────────────────────────
    await client.query("DELETE FROM pos WHERE po_id = $1", [id]);

    await client.query("COMMIT");

    res.json({
      message: "PO deleted successfully",
      inventory_restored: restoredItems.length > 0,
      restored_items: restoredItems,
    });

    logActivity({
      action: "deleted",
      entity_type: "po",
      entity_id: id,
      entity_name: `PO #${id}`,
      performed_by: req.body.user_id || null,
      performed_by_name: req.body.user_name || null,
      project_id: po.project_id,
      meta: {
        order_no: po.order_no,
        inventory_restored: restoredItems,
      },
    });

  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error deleting PO:", error);
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 1: Generate PO PDF from DB and return as download
// GET /api/po/:id/pdf
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/po/{id}/pdf:
 *   get:
 *     summary: Generate and download a PDF for a PO
 *     tags: [PO]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: PO ID
 *     responses:
 *       200:
 *         description: PDF file stream
 *         content:
 *           application/pdf:
 *             schema:
 *               type: string
 *               format: binary
 *       404:
 *         description: PO not found
 *       500:
 *         description: Internal server error
 */
router.get("/:id/pdf", async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query("SELECT * FROM pos WHERE po_id = $1", [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "PO not found" });
    }

    const po = result.rows[0];
    const pdfBuffer = await generatePOPdf(po);

    const filename = `PO_${po.order_no || id}_${Date.now()}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Length", pdfBuffer.length);
    res.send(pdfBuffer);

  } catch (error) {
    console.error("Error generating PO PDF:", error);
    res.status(500).json({ error: error.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: Upload email attachments for a PO
// POST /api/po/:id/upload-email-attachment
// ─────────────────────────────────────────────────────────────────────────────

const emailAttachmentDir = path.join(__dirname, "../../uploads/po_email_attachments");
if (!fs.existsSync(emailAttachmentDir)) {
  fs.mkdirSync(emailAttachmentDir, { recursive: true });
}

const emailAttachmentStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, emailAttachmentDir),
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  },
});

const uploadEmailAttachment = multer({ storage: emailAttachmentStorage });

/**
 * @swagger
 * /api/po/{id}/upload-email-attachment:
 *   post:
 *     summary: Upload one or more attachments to be sent with the PO email
 *     tags: [PO]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: PO ID
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               files:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: binary
 *     responses:
 *       200:
 *         description: Files uploaded successfully
 */
router.post(
  "/:id/upload-email-attachment",
  uploadEmailAttachment.array("files", 10),
  async (req, res) => {
    const { id } = req.params;
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: "No files uploaded." });
    }
    try {
      const attachments = [];
      for (const file of req.files) {
        const filePath = `/uploads/po_email_attachments/${file.filename}`;
        await pool.query(
          `INSERT INTO po_email_attachments
             (po_id, file_path, original_name, mime_type, size_bytes, uploaded_by_user_id, uploaded_by_name)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [id, filePath, file.originalname, file.mimetype, file.size, req.body.user_id || null, req.body.user_name || null]
        );
        attachments.push({ filePath, originalName: file.originalname });
      }
      return res.status(200).json({ message: `${attachments.length} file(s) uploaded successfully.`, attachments });
    } catch (error) {
      console.error("Error saving email attachment record:", error);
      res.status(500).json({ error: error.message });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: Send PO Email
// POST /api/po/:id/send-email
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/po/{id}/send-email:
 *   post:
 *     summary: Send PO details via email
 *     tags: [PO]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: PO ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [to]
 *             properties:
 *               to: { type: string }
 *               cc: { type: array, items: { type: string } }
 *               message: { type: string }
 *               attachments:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     filePath: { type: string }
 *                     originalName: { type: string }
 *               user_id: { type: string }
 *               user_name: { type: string }
 *     responses:
 *       200: { description: Email sent successfully }
 */
router.post("/:id/send-email", async (req, res) => {
  const { id } = req.params;
  const { to, cc, message, attachments, user_id, user_name } = req.body;

  if (!to) return res.status(400).json({ error: "Recipient email is required." });

  try {
    const result = await pool.query(
      `SELECT po.*, p.project_name 
       FROM pos po 
       LEFT JOIN projects p ON p.project_id = po.project_id
       WHERE po.po_id = $1`, 
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: "PO not found" });
    const po = result.rows[0];

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === "true",
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });

    const infoItems = [
      { label: "Order No", value: po.order_no || id },
      { label: "PO Date", value: formatDate(po.po_date) },
      { label: "Vendor", value: po.vendor_name },
      { label: "Project", value: po.project_name },
      { label: "Site", value: po.site },
      { label: "Site Address", value: po.site_address },
      { label: "Contact Person", value: po.contact_person },
      { label: "Indent No", value: po.indent_no },
      { label: "Indent Date", value: formatDate(po.indent_date) },
      { label: "Vendor Address", value: po.vendor_address },
      { label: "Delivery", value: po.delivery },
      { label: "Payment", value: po.payment }
    ].filter(i => i.value);

    const tableHeaders = ["Sr No", "Description", "Qty", "UOM", "Rate", "Amount"];
    const poItems = Array.isArray(po.items) ? po.items : [];

    let totalSection = `
      <div class="total-row">
        <div class="total-label">Subtotal:</div>
        <div class="total-value">${formatCurrency(po.after_discount || 0)}</div>
      </div>
    `;

    if (po.discount_amount > 0) {
      totalSection = `
        <div class="total-row">
          <div class="total-label">Discount:</div>
          <div class="total-value">-${formatCurrency(po.discount_amount)}</div>
        </div>
        ${totalSection}
      `;
    }

    if (po.cgst_amount > 0 || po.sgst_amount > 0) {
      totalSection += `
        <div class="total-row">
          <div class="total-label">CGST (${po.cgst}%):</div>
          <div class="total-value">${formatCurrency(po.cgst_amount)}</div>
        </div>
        <div class="total-row">
          <div class="total-label">SGST (${po.sgst}%):</div>
          <div class="total-value">${formatCurrency(po.sgst_amount)}</div>
        </div>
      `;
    }

    totalSection += `
      <div class="total-row grand-total">
        <div class="total-label">Total Amount:</div>
        <div class="total-value">${formatCurrency(po.total_amount)}</div>
      </div>
    `;

    if (po.notes) {
      totalSection += `
        <div style="margin-top: 20px; padding-top: 15px; border-top: 1px dashed #ddd; font-size: 13px; color: #666;">
          <strong>Notes:</strong><br/>
          ${po.notes}
        </div>
      `;
    }

    const htmlBody = generateEmailTemplate({
      title: `Purchase Order PO #${po.order_no || id}`,
      message: message || "Please find the details of the Purchase Order below and in the attachment.",
      infoItems,
      items: poItems,
      tableHeaders,
      totalSection,
      accentColor: "#4c8ac7"
    });

    const nodemailerAttachments = [];
    if (Array.isArray(attachments)) {
      for (const att of attachments) {
        const absolutePath = path.join(__dirname, "../../", att.filePath);
        if (fs.existsSync(absolutePath)) {
          nodemailerAttachments.push({ filename: att.originalName, path: absolutePath });
        }
      }
    }

    const mailOptions = {
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to,
      cc: cc?.join(","),
      subject: `Purchase Order PO #${po.order_no || id}`,
      html: htmlBody,
      attachments: nodemailerAttachments,
    };

    let emailStatus = "sent";
    let emailError = null;
    let nodemailerMsgId = null;

    try {
      const info = await transporter.sendMail(mailOptions);
      nodemailerMsgId = info.messageId;
    } catch (sendErr) {
      emailStatus = "failed";
      emailError = sendErr.message;
    }

    const attachmentPaths = nodemailerAttachments.map(a => path.basename(a.path));
    await pool.query(
      `INSERT INTO po_email_logs (
        po_id, sent_to, cc_addresses, subject, custom_message,
        attachment_names, status, error_message, nodemailer_msg_id,
        sent_by_user_id, sent_by_name
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, to, cc, `Purchase Order PO #${po.order_no || id}`, message || null, attachmentPaths, emailStatus, emailError, nodemailerMsgId, user_id || null, user_name || null]
    );

    logActivity({
      action: emailStatus === "sent" ? "email_sent" : "email_failed",
      entity_type: "po",
      entity_id: id,
      entity_name: `PO #${po.order_no || id}`,
      performed_by: user_id || null,
      performed_by_name: user_name || null,
      meta: { to, status: emailStatus },
    });

    return res.json({ message: "Email processed", status: emailStatus });
  } catch (error) {
    console.error("Error sending PO email:", error);
    res.status(500).json({ error: error.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: Get email logs for a PO
// GET /api/po/:id/email-logs
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/po/{id}/email-logs:
 *   get:
 *     summary: Get all email send history for a PO (optionally filtered by user)
 *     tags: [PO]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *       - in: query
 *         name: user_id
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200: { description: List of logs }
 */
router.get("/:id/email-logs", async (req, res) => {
  const { id } = req.params;
  const { user_id } = req.query;
  try {
    let query = "SELECT * FROM po_email_logs WHERE po_id = $1";
    const params = [id];
    if (user_id) {
      query += " AND sent_by_user_id = $2";
      params.push(user_id);
    }
    query += " ORDER BY sent_at DESC";
    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (error) {
    console.error("Error fetching PO logs:", error);
    res.status(500).json({ error: error.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/po/:id/history — who created/updated/deleted this PO, and when
// ─────────────────────────────────────────────────────────────────────────────
/**
 * @swagger
 * /api/po/{id}/history:
 *   get:
 *     summary: Get the create/update/delete history for a PO (who did what, and when)
 *     tags: [PO]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *       - in: query
 *         name: limit
 *         schema: { type: integer }
 *       - in: query
 *         name: offset
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: Activity history for this PO
 */
router.get("/:id/history", async (req, res) => {
  try {
    const data = await getEntityHistory("po", req.params.id, {
      limit: req.query.limit, offset: req.query.offset,
    });
    res.json(data);
  } catch (error) {
    console.error("Error fetching PO history:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});


module.exports = router;
