// patch_forecast.js - run once:  node patch_forecast.js
// Changes cashFlowApi.js (forecast uses the ticked accounts) and AccBrow.tsx (Schedule column).
// A .bak copy is kept beside each file. A file is saved only if every change in it fits. Safe to run again.
const fs = require("fs"), vm = require("vm");
const API = process.argv[2] || "E:\\hayatApi\\routes\\cashFlowApi.js";
const ACC = process.argv[3] || "E:\\hayatprgs\\src\\components\\AccBrow.tsx";

function patch(file, done, work, js) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch (e) { console.log(`NOT CHANGED  ${file}\n   cannot read it (${e.code})`); return; }
  const crlf = raw.includes("\r\n");
  let s = raw.replace(/\r\n/g, "\n");
  if (s.includes(done)) { console.log(`ALREADY DONE ${file}`); return; }
  const rep = (what, a, b) => { const n = s.split(a).length - 1; if (n !== 1) throw new Error(`"${what}" found ${n} times, expected once`); s = s.split(a).join(b); };
  try {
    work(rep, () => s, (v) => { s = v; });
    if (js) new vm.Script(`(function(exports,require,module){${s}\n})`, { filename: file });
  } catch (e) { console.log(`NOT CHANGED  ${file}\n   ${e.message}\n   Send me this file and I will make the change in it.`); return; }
  fs.writeFileSync(file + ".bak", raw);
  fs.writeFileSync(file, crlf ? s.replace(/\n/g, "\r\n") : s);
  console.log(`CHANGED      ${file}   (old copy: .bak)`);
}

const BLOCK = `/* salaries and regular expenses.
         Accounts ticked Monthly Exp. in Account Master (acc_mst.MONTHLY_EXP = 'Y') are the regular expenses, each at its
         average ledger charge (Dr - Cr) of the last full months. If none is ticked: average cash paid, as before.
         A ticked salary account goes to the Salaries line; that line is the higher of cash paid and the ticked accounts. */
      let salM = 0, expM = 0;
      const expAcc = [];
      {
        const n = Math.min(12, Math.max(1, Number(st.AVG_MONTHS) || 3));
        const months = \`\${n} month\${n === 1 ? "" : "s"}\`;
        const firstThis = \`\${today.slice(0, 7)}-01\`;
        const hFrom = (() => { const d = new Date(firstThis + "T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 10); })();
        const hTo = addD(firstThis, -1);
        let cashSal = 0, cashExp = 0;
        if (cl.cash.length) {
          let sal = 0, exp = 0;
          for (const r of await byAccount(cl.cash, hFrom, hTo)) {
            const l = cl.lineOf(r.ACC_CODE);
            if (l === "OP_SAL") sal += Number(r.AMT) || 0;
            if (l === "OP_EXP" || l === "OP_BANK") exp += Number(r.AMT) || 0;
          }
          cashSal = r2(Math.max(0, -sal) / n); cashExp = r2(Math.max(0, -exp) / n);
        }
        try {
          const marked = await q(\`SELECT a.ACC_CODE, a.ACC_HEAD, a.SCHEDULE_REQ,
                                         (SELECT SUM(CASE WHEN t.DB_CR = 'D' THEN t.AMOUNT ELSE -t.AMOUNT END) FROM tran_acc t
                                           WHERE t.ACC_CODE = a.ACC_CODE AND t.DATTE >= ? AND t.DATTE < ?) AS CHG
                                    FROM acc_mst a WHERE a.MONTHLY_EXP = 'Y' ORDER BY a.ACC_CODE\`, [hFrom, firstThis]);
          for (const a of marked) {
            const head = String(a.ACC_HEAD || a.ACC_CODE).trim();
            const isSal = cl.lineOf(a.ACC_CODE) === "OP_SAL" || /\\b(SALARY|SALARIES|WAGES)\\b/i.test(head);
            expAcc.push({ C: String(a.ACC_CODE).trim(), P: head, M: r2(Math.max(0, Number(a.CHG) || 0) / n), S: a.SCHEDULE_REQ === "Y", L: isSal ? "OUT_SAL" : "OUT_EXP" });
          }
          const none = expAcc.filter((a) => a.M < 0.005);
          if (none.length) warn.push(\`Monthly expenses with no ledger charge in the last \${months}, so shown as 0: \${none.map((a) => a.P).join(", ")}.\`);
        } catch (e) {
          warn.push(e.code === "ER_BAD_FIELD_ERROR" ? "Monthly Exp. marks are not used: run acc_schedule_req.sql (and acc_monthly_exp.sql) first." : \`Monthly Exp. marks not read (\${e.sqlMessage || e.message}).\`);
        }
        const mSal = expAcc.filter((a) => a.L === "OUT_SAL" && a.M > 0), mExp = expAcc.filter((a) => a.L === "OUT_EXP" && a.M > 0);
        const tSal = r2(mSal.reduce((t, a) => t + a.M, 0));
        salM = Math.max(cashSal, tSal);
        expM = expAcc.some((a) => a.L === "OUT_EXP") ? r2(mExp.reduce((t, a) => t + a.M, 0)) : cashExp;

        const ref = \`Average of \${months}\`;
        const day = Math.min(28, Math.max(1, Number(st.SAL_DAY) || 5));
        for (let m = 0; m < 14; m++) {
          const d = new Date(firstThis + "T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() + m); d.setUTCDate(day);
          const iso = d.toISOString().slice(0, 10);
          if (iso < today || iso > end) continue;
          for (const a of mSal) push("OUT_SAL", iso, a.C, a.P, ref, a.M);
          if (salM - tSal > 0.005) push("OUT_SAL", iso, "", mSal.length ? "Other salaries paid" : "Salaries", ref, r2(salM - tSal));
        }
        const week = (v) => r2(v * 7 / 30.44);
        const byAcc = expAcc.some((a) => a.L === "OUT_EXP");
        for (let d = today; d <= end; d = addD(d, 7)) {
          if (byAcc) { for (const a of mExp) push("OUT_EXP", d, a.C, a.P, \`\${ref} \\u00b7 weekly share\`, week(a.M)); }
          else if (expM > 0) push("OUT_EXP", d, "", "Regular expenses", \`\${ref} \\u00b7 weekly share\`, week(expM));
        }
      }

      `;
patch(API, "const expAcc = [];", (rep, get, set) => {
  const s = get(), i = s.indexOf("/* salaries and regular expenses: average"), j = i < 0 ? -1 : s.indexOf("res.json({ today, end", i);
  if (i < 0 || j < 0) throw new Error("the salaries and regular expenses part was not found");
  if (j - i > 3500) throw new Error("the salaries and regular expenses part is longer than expected");
  set(s.slice(0, i) + BLOCK + s.slice(j));
  rep("expMonthly in the reply", "expMonthly: expM,", "expMonthly: expM, expAcc,");
}, true);

const box = (label, on, off) => `(
                        <span
                            role="checkbox"
                            aria-checked={on}
                            aria-label={\`${label}, \${p.data.ACC_HEAD}\`}
                            title={on ? "${on}" : "${off}"}`;
patch(ACC, "SCHEDULE_REQ", (rep) => {
  rep("monthlyCount", "    const monthlyCount = useMemo(", `    // Schedule required (acc_mst.SCHEDULE_REQ): only for accounts ticked Monthly Exp.
    const toggleSched = (d?: AccRow) => {
        if (!d || !rightsRef.current.edit || !monthlyRef.current.ticked.has(d.ACC_CODE)) return;
        void monthlyRef.current.setSchedMark(d.ACC_CODE, !monthlyRef.current.sched.has(d.ACC_CODE));
    };
    const monthlyCount = useMemo(`);
  rep("refresh of the tick column", `columns: ["MONTHLY_EXP"] });
    }, [monthly.ticked, monthly.lines, accRows]);`, `columns: ["MONTHLY_EXP", "SCHEDULE_REQ"] });
    }, [monthly.ticked, monthly.sched, monthly.lines, accRows]);`);
  rep("Opening Bal column", `            {
                headerName: "Opening Bal",
`, `            {
                headerName: "Schedule",
                colId: "SCHEDULE_REQ",
                width: 100,
                filter: false,
                headerTooltip: "Schedule required: tick to list this monthly expense by itself in the Cash Flow Forecast schedule. Click the box or press Space. Saved at once.",
                valueGetter: p => (p.data && monthlyRef.current.ticked.has(p.data.ACC_CODE) ? (monthlyRef.current.sched.has(p.data.ACC_CODE) ? "Y" : "N") : ""),
                cellStyle: { justifyContent: "center" },
                suppressKeyboardEvent: (p: SuppressKeyboardEventParams) => {
                    if (p.event.key !== " ") return suppressGridEnter(p);
                    p.event.preventDefault();
                    return true;
                },
                cellRenderer: (p: ICellRendererParams) => {
                    if (!p.value) return null;
                    const on = p.value === "Y", can = rightsRef.current.edit;
                    return ${box("Schedule required", "Shown in the schedule. Click to remove", "Click to show this account in the schedule")}
                            onClick={() => toggleSched(p.data)}
                            style={{
                                width: 20, height: 20, borderRadius: 4, boxSizing: "border-box",
                                display: "inline-flex", alignItems: "center", justifyContent: "center",
                                border: \`2px solid \${on ? "#1e40af" : "#94a3b8"}\`,
                                background: on ? "#2563eb" : "#fff", color: "#fff",
                                fontSize: 14, fontWeight: 900, lineHeight: 1,
                                cursor: can ? "pointer" : "default", opacity: can ? 1 : 0.6,
                                userSelect: "none",
                            }}
                        >{on ? "\\u2713" : ""}</span>
                    );
                },
            },
            {
                headerName: "Opening Bal",
`);
  rep("Space key", `        if (evt?.key === " " && e.column?.getColId?.() === "MONTHLY_EXP") {`, `        if (evt?.key === " " && e.column?.getColId?.() === "SCHEDULE_REQ") {
            if (!evt.repeat) toggleSched(e.data);
            return;
        }
        if (evt?.key === " " && e.column?.getColId?.() === "MONTHLY_EXP") {`);
  rep("Excel fields", `"ACC_HEAD", "MONTHLY_EXP", "OP_BAL"`, `"ACC_HEAD", "MONTHLY_EXP", "SCHEDULE_REQ", "OP_BAL"`);
  rep("Excel headings", `"Acc Head", "Monthly Exp.", "Opening Bal"`, `"Acc Head", "Monthly Exp.", "Schedule", "Opening Bal"`);
  rep("Excel values", `                if (f === "MONTHLY_EXP") return monthly.ticked.has(r.ACC_CODE) ? "Y" : "";
`, `                if (f === "MONTHLY_EXP") return monthly.ticked.has(r.ACC_CODE) ? "Y" : "";
                if (f === "SCHEDULE_REQ") return monthly.ticked.has(r.ACC_CODE) && monthly.sched.has(r.ACC_CODE) ? "Y" : "";
`);
  rep("Excel refresh", `[accRows, reportLnFilter, monthly.ticked]`, `[accRows, reportLnFilter, monthly.ticked, monthly.sched]`);
}, false);
