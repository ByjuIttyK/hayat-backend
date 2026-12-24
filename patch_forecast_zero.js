// patch_forecast_zero.js - run once:  node patch_forecast_zero.js
// routes/cashFlowApi.js: 1. no message listing the monthly accounts with no charge (they are no longer shown)
//                        2. the monthly averages leave out the Year End JV (tran type 47)
// Keeps a .bak3 copy. Saves only if both changes fit. Safe to run again.
const fs = require("fs"), vm = require("vm");
const file = process.argv[2] || "E:\\hayatApi\\routes\\cashFlowApi.js";
try {
  const raw = fs.readFileSync(file, "utf8"), crlf = raw.includes("\r\n");
  let s = raw.replace(/\r\n/g, "\n");
  if (s.includes("TRAN_TYPE <> '47') AS CHG")) { console.log("ALREADY DONE " + file); process.exit(); }
  const rep = (what, re, to) => { const n = (s.match(new RegExp(re.source, "g")) || []).length; if (n !== 1) throw new Error(`"${what}" found ${n} times, expected once`); s = s.replace(re, () => to); };
  rep("average of the monthly accounts", /t\.DATTE < \?\) AS CHG/, "t.DATTE < ? AND t.TRAN_TYPE <> '47') AS CHG");
  rep("no-charge message", /[ \t]*const none = expAcc\.filter\(\(a\) => a\.M < 0\.005\);\n[ \t]*if \(none\.length\) warn\.push\(.*\n/, "");
  new vm.Script(`(function(exports,require,module){${s}\n})`, { filename: file });
  fs.writeFileSync(file + ".bak3", raw);
  fs.writeFileSync(file, crlf ? s.replace(/\n/g, "\r\n") : s);
  console.log("CHANGED " + file + "   (old copy: .bak3)");
} catch (e) { console.log("NOT CHANGED " + file + "\n   " + e.message + "\n   Send me this file and I will make the change in it."); }
