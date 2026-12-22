// routes/ngpVatRows.js
// Non-Goods Purchases (ngp_net / ngp_items) for the Purchase Register.
// Used by vatPurchaseReport.js.
//
// Line-wise VAT vouchers (after NG00008778) give one row per VAT rate, so a
// voucher with 5% and 0% lines shows twice under the same PJV No:
//   - discount is spread over the lines by amount, as on the entry screen
//   - courier charges are part of the 5% row
//   - the rows add up to the VAT and Net Amount saved on the header
// Older vouchers give one row:
//   - a grid line on a VAT account (142-004-…, migrated from Oracle) is VAT,
//     not an expense
//   - with no VAT saved at all (before 14-Dec-2026) it is taken from the header
//     Net Amount

const VAT_ACC_PREFIX = "142-004-";
const COURIER_VAT_PERC = 5;

const num = (v) => {
  const n = Number(String(v ?? "").replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
};
const r2 = (v) => (Math.sign(v) * Math.round((Math.abs(v) + 1e-9) * 100)) / 100 || 0;
const txt = (v) => String(v ?? "").trim();
const hasValue = (v) => txt(v) !== "";
// column names may come back in either case
const upperKeys = (row) =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toUpperCase(), v]));

const HDR_SQL = `
  SELECT h.*, s.SUP_NAME AS SUP_NAME_MST
    FROM ngp_net h
    LEFT JOIN sup_mst s ON TRIM(s.SUP_CODE) = TRIM(h.SUP_CODE)
   WHERE h.PRCH_DATE BETWEEN ? AND ?`;
const ITEMS_SQL = `
  SELECT i.*
    FROM ngp_items i
    JOIN ngp_net h ON h.PRCH_NO = i.PRCH_NO
   WHERE h.PRCH_DATE BETWEEN ? AND ?`;

/** One header + its lines → register rows (amounts as numbers) */
function voucherRows(h, items) {
  const isVatAcc = (i) => txt(i.ACC_CODE).startsWith(VAT_ACC_PREFIX);
  const keyed = items.filter((i) => hasValue(i.ACC_CODE));
  const lines = keyed.filter((i) => !isVatAcc(i));
  const vatLines = keyed.filter(isVatAcc);

  const gross = r2(lines.reduce((s, i) => s + num(i.AMOUNT), 0));
  const disc = r2(num(h.DISCOUNT));
  const courier = r2(num(h.COURIER_CHG));
  const taxable = r2(gross - disc + courier);
  const hdrNet = r2(num(h.AMOUNT));

  const base = {
    SRC: "NON-GOODS",
    PJV_NO: txt(h.PRCH_NO),
    PJV_DATE: h.PRCH_DATE,
    SUP_CODE: h.SUP_CODE,
    SUP_NAME: h.SUP_NAME_MST,
    INV_NO: h.INV_NO,
    INV_DATE: h.INV_DATE,
    RND_OFF: 0,
  };
  let parts;

  const lineVat =
    lines.length > 0 && vatLines.length === 0 && gross !== 0 && lines.every((i) => hasValue(i.VAT_PERC));

  if (lineVat) {
    // ── one part per VAT rate ──
    const byRate = new Map();
    const part = (p) => {
      if (!byRate.has(p)) byRate.set(p, { VAT_PERC: p, lines: 0, courier: 0, vat: 0 });
      return byRate.get(p);
    };
    lines.forEach((i) => {
      const p = part(num(i.VAT_PERC));
      const amt = num(i.AMOUNT);
      p.lines += amt;
      p.vat += r2((amt * p.VAT_PERC) / 100);
    });
    if (courier) {
      const p = part(COURIER_VAT_PERC);
      p.courier = courier;
    }
    const all = [...byRate.values()].sort((a, b) => b.VAT_PERC - a.VAT_PERC);
    parts = all.map((p) => ({
      GROSS_AMT: r2(p.lines + p.courier),
      DISCOUNT: r2((disc * p.lines) / gross),
      VAT_PERC: p.VAT_PERC,
      VAT_AMOUNT: r2(p.vat * (1 - disc / gross) + (p.courier * COURIER_VAT_PERC) / 100),
    }));

    // Rounding cents: rows must add up to the header's discount and VAT
    const biggest = (f) => parts.reduce((a, b) => (Math.abs(b[f]) > Math.abs(a[f]) ? b : a));
    const dDiff = r2(disc - parts.reduce((s, p) => s + p.DISCOUNT, 0));
    if (dDiff) {
      const p = biggest("DISCOUNT");
      p.DISCOUNT = r2(p.DISCOUNT + dDiff);
    }
    if (hasValue(h.VAT_AMOUNT)) {
      const vDiff = r2(num(h.VAT_AMOUNT) - parts.reduce((s, p) => s + p.VAT_AMOUNT, 0));
      // only cents; a real difference is left to show up as ✗
      if (vDiff && Math.abs(vDiff) <= 0.05) {
        const p = biggest("VAT_AMOUNT");
        p.VAT_AMOUNT = r2(p.VAT_AMOUNT + vDiff);
      }
    }
  } else {
    // ── one row for the voucher ──
    let vat = r2(num(h.VAT_AMOUNT) + vatLines.reduce((s, i) => s + num(i.AMOUNT), 0));
    if (!vat) {
      const diff = r2(hdrNet - taxable);
      if (diff > 0 && diff <= taxable * 0.05 + 0.05) vat = diff;
    }
    // exact 5% / header rate where it fits, otherwise the effective rate
    const fits = (p) => Math.abs((taxable * p) / 100 - vat) <= 0.05;
    const hdrPerc = num(h.VAT_PERC);
    let perc = 0;
    if (vat) {
      if (hdrPerc && fits(hdrPerc)) perc = hdrPerc;
      else if (fits(5)) perc = 5;
      else perc = taxable ? r2((vat / taxable) * 100) : hdrPerc;
    }
    parts = [{ GROSS_AMT: r2(gross + courier), DISCOUNT: disc, VAT_PERC: perc, VAT_AMOUNT: vat }];
  }

  parts.forEach((p) => {
    p.NET_AMT = r2(p.GROSS_AMT - p.DISCOUNT + p.VAT_AMOUNT);
  });
  const net = r2(parts.reduce((s, p) => s + p.NET_AMT, 0));
  const MISMATCH = hdrNet !== 0 && Math.abs(net - hdrNet) > 0.02;
  // Header Net over the split rows adds up to the header's own figure
  return parts.map((p, i) => ({
    ...base,
    ...p,
    HDR_NET_AMT: i === 0 ? (hdrNet ? r2(hdrNet - (net - p.NET_AMT)) : 0) : hdrNet ? p.NET_AMT : 0,
    MISMATCH,
  }));
}

/** Rows for a date period; conn is an open connection, cb(err, rows) */
function fetchNgpRows(conn, fromDate, toDate, cb) {
  conn.query(HDR_SQL, [fromDate, toDate], (e1, hdrs) => {
    if (e1) return cb(e1);
    conn.query(ITEMS_SQL, [fromDate, toDate], (e2, its) => {
      if (e2) return cb(e2);
      try {
        const map = new Map();
        its.map(upperKeys).forEach((i) => {
          const k = txt(i.PRCH_NO);
          if (!map.has(k)) map.set(k, []);
          map.get(k).push(i);
        });
        const rows = hdrs
          .map(upperKeys)
          .filter((h) => txt(h.CAN_CEL).toUpperCase() !== "Y")
          .flatMap((h) => voucherRows(h, map.get(txt(h.PRCH_NO)) || []));
        return cb(null, rows);
      } catch (e) {
        return cb(e);
      }
    });
  });
}

module.exports = { fetchNgpRows, voucherRows };
