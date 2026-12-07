// ============================================================
//  services/sauvegarde.js
//  Sauvegarde de la base PostgreSQL : toutes les tables sont exportées
//  en JSON compressé (gzip) dans storage/sauvegardes/.
//
//  - Automatique chaque nuit à 03h00 (heure d'Abidjan) ; les 7 plus
//    récentes sont conservées.
//  - Manuelle et téléchargeable depuis Admin > Sécurité.
//
//  ⚠️ Sur Render (offre sans disque persistant), le dossier est effacé à
//  chaque redémarrage ou déploiement : TÉLÉCHARGEZ régulièrement une copie
//  sur votre ordinateur. Cette sauvegarde ne remplace pas les sauvegardes
//  du fournisseur de base de données.
//  Les fichiers contiennent des données personnelles (dont les mots de
//  passe hachés) : ne les partagez jamais.
//
//  Restauration : node scripts/restaurer-sauvegarde.js <fichier> --confirmer
// ============================================================

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { query } = require("../config/database");

const DOSSIER = path.join(__dirname, "..", "storage", "sauvegardes");
const A_CONSERVER = 7;
// Tables sans intérêt à sauvegarder (compteurs temporaires)
const IGNOREES = new Set(["tentatives_connexion"]);
const NOM_OK = /^sauvegarde-[0-9T\-]+\.json\.gz$/;

let enCours = false;

async function listerTables() {
  const r = await query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  return r.rows.map((x) => x.table_name).filter((t) => !IGNOREES.has(t) && /^[a-z0-9_]+$/.test(t));
}

async function sauvegarder() {
  if (enCours) throw new Error("Une sauvegarde est déjà en cours.");
  enCours = true;
  try {
    fs.mkdirSync(DOSSIER, { recursive: true });
    const tables = await listerTables();
    const contenu = { version: 1, date: new Date().toISOString(), tables: {} };
    let lignes = 0;
    for (const t of tables) {
      // to_jsonb : tous les types (dates, JSON, texte) se restaurent à l'identique
      const r = await query(`SELECT to_jsonb(t) AS ligne FROM "${t}" t`);
      contenu.tables[t] = r.rows.map((x) => x.ligne);
      lignes += r.rows.length;
    }
    const nom = `sauvegarde-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.json.gz`;
    const chemin = path.join(DOSSIER, nom);
    fs.writeFileSync(chemin, zlib.gzipSync(Buffer.from(JSON.stringify(contenu), "utf8")), { mode: 0o600 });
    nettoyerAnciennes();
    return { nom, tables: tables.length, lignes, taille: fs.statSync(chemin).size };
  } finally {
    enCours = false;
  }
}

function nettoyerAnciennes() {
  const fichiers = lister();
  for (const f of fichiers.slice(A_CONSERVER)) {
    try { fs.unlinkSync(path.join(DOSSIER, f.nom)); } catch (_) { /* ignoré */ }
  }
}

function lister() {
  if (!fs.existsSync(DOSSIER)) return [];
  return fs.readdirSync(DOSSIER)
    .filter((n) => NOM_OK.test(n))
    .map((nom) => {
      const st = fs.statSync(path.join(DOSSIER, nom));
      return { nom, taille: st.size, date: st.mtime };
    })
    .sort((a, b) => b.date - a.date);
}

// Renvoie le chemin d'un fichier de sauvegarde, ou null si le nom est invalide
function cheminSur(nom) {
  if (typeof nom !== "string" || !NOM_OK.test(nom)) return null;
  const p = path.join(DOSSIER, nom);
  return fs.existsSync(p) ? p : null;
}

function demarrerPlanification() {
  const cron = require("node-cron");
  cron.schedule("0 3 * * *", async () => {
    try {
      const r = await sauvegarder();
      console.log(`💾 Sauvegarde automatique : ${r.nom} (${r.tables} tables, ${r.lignes} lignes).`);
    } catch (err) {
      console.error("Erreur sauvegarde automatique :", err.message);
    }
  }, { timezone: "Africa/Abidjan" });
  console.log("🕒 Sauvegarde automatique de la base activée (chaque nuit à 03h00, heure d'Abidjan).");
}

module.exports = { sauvegarder, lister, cheminSur, demarrerPlanification, DOSSIER };
