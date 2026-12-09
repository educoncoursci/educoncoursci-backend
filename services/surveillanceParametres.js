// ============================================================
//  services/surveillanceParametres.js
//  Alerte l'administrateur quand un réglage de paiement change.
//
//  Au démarrage, on calcule une empreinte (SHA-256) du lien et des
//  numéros de paiement (variables Render), et on la compare à celle
//  enregistrée au démarrage précédent. Si elle diffère, un e-mail est
//  envoyé à ADMIN_EMAIL et un événement est ajouté au journal de sécurité.
//
//  - Seules des empreintes sont stockées, jamais les valeurs.
//  - Le tout premier démarrage enregistre simplement la situation de départ.
//  - Un changement fait volontairement par vous déclenche aussi l'alerte :
//    c'est normal, ignorez-la si vous en êtes l'auteur.
//  - C'est une DÉTECTION après redémarrage, pas une protection : elle
//    n'empêche rien. Elle ne couvre pas un changement fait directement
//    dans la base de données ou dans le code.
// ============================================================
const crypto = require("crypto");
const { query } = require("../config/database");

const VARIABLES = ["WAVE_LIEN_PAIEMENT", "WAVE_NUMERO", "OM_NUMERO", "MTN_NUMERO", "MOOV_NUMERO"];

function empreinte(v) {
  return crypto.createHash("sha256").update(String(v || "")).digest("hex");
}

async function verifier() {
  await query(`
    CREATE TABLE IF NOT EXISTS parametres_surveilles (
      nom TEXT PRIMARY KEY,
      empreinte TEXT NOT NULL,
      maj TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  const r = await query(`SELECT nom, empreinte FROM parametres_surveilles`);
  const connus = new Map(r.rows.map((x) => [x.nom, x.empreinte]));
  const changes = [];
  for (const nom of VARIABLES) {
    const e = empreinte(process.env[nom]);
    const ancien = connus.get(nom);
    if (ancien === undefined) {
      await query(`INSERT INTO parametres_surveilles (nom, empreinte) VALUES ($1, $2) ON CONFLICT (nom) DO NOTHING`, [nom, e]);
    } else if (ancien !== e) {
      changes.push(nom);
      await query(`UPDATE parametres_surveilles SET empreinte = $2, maj = NOW() WHERE nom = $1`, [nom, e]);
    }
  }
  if (!changes.length) return [];

  const resume = `Réglage(s) de paiement modifié(s) depuis le dernier démarrage : ${changes.join(", ")}.`;
  await query(
    `INSERT INTO evenements_securite (type, gravite, details) VALUES ('parametre_paiement_modifie', 'alerte', $1)`,
    [resume],
  );
  if (process.env.ADMIN_EMAIL) {
    const { envoyer } = require("./email");
    await envoyer({
      to: process.env.ADMIN_EMAIL,
      subject: "ProInsertion CI — Réglage de paiement modifié",
      text: `${resume}\n\nSi c'est vous qui l'avez changé dans Render, tout est normal. Sinon, changez immédiatement vos mots de passe (Render, GitHub, e-mail) et vérifiez vos liens de paiement.`,
      html: `<p>${resume}</p><p>Si c'est vous qui l'avez changé dans Render, tout est normal.<br>Sinon, changez immédiatement vos mots de passe (Render, GitHub, e-mail) et vérifiez vos liens de paiement.</p>`,
    });
  }
  return changes;
}

function demarrer() {
  verifier()
    .then((c) => { if (c.length) console.warn(`⚠️  Réglage(s) de paiement modifié(s) : ${c.join(", ")} (alerte envoyée).`); else console.log("🔒 Réglages de paiement inchangés depuis le dernier démarrage."); })
    .catch((err) => console.error("surveillanceParametres :", err.message));
}

module.exports = { demarrer, verifier, VARIABLES };
