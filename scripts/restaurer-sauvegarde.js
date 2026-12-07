// ============================================================
//  scripts/restaurer-sauvegarde.js
//  Restaure une sauvegarde créée par services/sauvegarde.js.
//
//  Usage :  node scripts/restaurer-sauvegarde.js <fichier.json.gz> --confirmer
//
//  - N'efface RIEN : les lignes déjà présentes (même clé primaire) sont
//    conservées, seules les lignes manquantes sont ajoutées.
//  - Plusieurs passes sont faites pour respecter les liens entre tables.
//  - À utiliser sur une base dont les tables existent déjà (le serveur les
//    crée au démarrage).
// ============================================================
require("dotenv").config();
const fs = require("fs");
const zlib = require("zlib");
const { pool, query } = require("../config/database");

(async () => {
  const fichier = process.argv[2];
  if (!fichier || !process.argv.includes("--confirmer")) {
    console.log("Usage : node scripts/restaurer-sauvegarde.js <fichier.json.gz> --confirmer");
    process.exit(1);
  }
  const data = JSON.parse(zlib.gunzipSync(fs.readFileSync(fichier)).toString("utf8"));
  let restantes = Object.keys(data.tables).filter((t) => /^[a-z0-9_]+$/.test(t) && data.tables[t].length);
  for (let passe = 1; passe <= 5 && restantes.length; passe++) {
    const echecs = [];
    for (const t of restantes) {
      try {
        const r = await query(
          `INSERT INTO "${t}" SELECT * FROM jsonb_populate_recordset(NULL::"${t}", $1::jsonb) ON CONFLICT DO NOTHING`,
          [JSON.stringify(data.tables[t])],
        );
        console.log(`✔ ${t} : ${r.rowCount} ligne(s) ajoutée(s)`);
      } catch (err) {
        echecs.push(t);
        if (passe === 5) console.error(`✖ ${t} : ${err.message}`);
      }
    }
    restantes = echecs;
  }
  console.log(restantes.length ? `⚠️ Tables non restaurées : ${restantes.join(", ")}` : "✅ Restauration terminée.");
  if (pool && pool.end) await pool.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
