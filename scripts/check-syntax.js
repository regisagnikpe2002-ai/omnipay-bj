"use strict";
// Vérifie la syntaxe de tous les fichiers JavaScript du serveur (avant chaque déploiement). Usage : npm run check
const { execFileSync } = require("child_process");
const fs = require("fs"), path = require("path");
const SKIP = new Set(["node_modules", ".git", "public", "docs"]);
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (e.name.endsWith(".js")) files.push(p);
  }
})(".");
let bad = 0;
for (const f of files) {
  try { execFileSync(process.execPath, ["--check", f], { stdio: "pipe" }); }
  catch (e) { bad++; console.error("ERREUR de syntaxe :", f, "\n" + String(e.stderr || e.message).split("\n").slice(0, 4).join("\n")); }
}
console.log(files.length - bad + "/" + files.length + " fichiers OK");
process.exit(bad ? 1 : 0);
