// ============================================================
//  config/catalogueSchema.js
//  Table des produits et tarifs de ProInsertion CI. Créée au démarrage
//  (CREATE IF NOT EXISTS) et remplie une seule fois avec la grille
//  de départ : les modifications de l'administrateur sont conservées.
// ============================================================

const { query } = require("./database");
const { PRODUITS } = require("./catalogueSeed");

async function initCatalogue() {
  await query(`
    CREATE TABLE IF NOT EXISTS produits (
      id                 VARCHAR(60) PRIMARY KEY,
      categorie          VARCHAR(40) NOT NULL,
      nom                VARCHAR(150) NOT NULL,
      description        TEXT DEFAULT '',
      prix_fcfa          INTEGER NOT NULL CHECK (prix_fcfa >= 0),
      periodicite        VARCHAR(20),
      composition        TEXT DEFAULT '[]',
      inclus             TEXT DEFAULT '[]',
      ordre              INTEGER NOT NULL DEFAULT 0,
      actif              BOOLEAN NOT NULL DEFAULT FALSE,
      modifie_par_admin  BOOLEAN NOT NULL DEFAULT FALSE,
      created_at         TIMESTAMP DEFAULT NOW(),
      updated_at         TIMESTAMP DEFAULT NOW()
    );
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_produits_categorie ON produits (categorie, ordre);`);

  for (const [i, p] of PRODUITS.entries()) {
    await query(
      `INSERT INTO produits (id, categorie, nom, description, prix_fcfa, periodicite, composition, inclus, ordre)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id) DO NOTHING`,
      [p.id, p.categorie, p.nom, p.description, p.prix_fcfa, p.periodicite,
       JSON.stringify(p.composition), JSON.stringify(p.inclus), i + 1],
    );
  }
  // Séparation concours (gratuits) / services payants : reformule l'ancienne description
  // sans toucher aux produits que l'administrateur a modifiés lui-même.
  await query(
    `UPDATE produits SET description = $1, updated_at = NOW()
     WHERE id = 'lm-administration' AND modifie_par_admin = FALSE AND description ILIKE '%concours%'`,
    ["Lettre au ton administratif formel pour une candidature auprès d'une administration ou de la fonction publique."],
  );
  // Abonnement : plus de « contenus Premium » ; prix aligné sur la formule 1 Mois réellement facturée (1 500 FCFA, voir config/plans.js)
  await query(
    `UPDATE produits SET description = $1, prix_fcfa = 1500, updated_at = NOW()
     WHERE id = 'abonnement-premium' AND modifie_par_admin = FALSE`,
    ["Outils de candidature (CV, lettres, analyse et adaptation aux offres) sans limite quotidienne."],
  );

  // Nouvelle grille de prix (entrée à 1 000 FCFA) : ne change QUE les produits dont le prix est encore
  // l'ancien prix de départ et que l'administrateur n'a jamais modifiés (aucun prix personnalisé n'est écrasé).
  const NOUVEAUX_PRIX = [
    ["cv-classique", 2000, 1500],
    ["cv-moderne", 3000, 2500],
    ["cv-professionnel", 3000, 2500],
    ["cv-ats", 3000, 2500],
    ["cv-international", 4000, 3500],
    ["cv-bilingue", 4500, 4000],
    ["lm-classique", 2000, 1500],
    ["lm-personnalisee", 2500, 2000],
    ["lm-internationale", 3000, 2500],
    ["lm-spontanee", 2000, 1500],
    ["lm-stage", 2000, 1500],
    ["lm-ong", 2500, 2000],
    ["lm-administration", 2000, 1500],
    ["lm-emploi", 2000, 1500],
    ["pack-essentiel", 2800, 2500],
    ["pack-professionnel", 4000, 3500],
    ["pack-international", 5500, 5000],
    ["entretien-preparation", 2500, 2000],
    ["doc-lettre-relance", 1500, 1000],
    ["doc-lettre-recommandation", 2000, 1500],
    ["doc-lettre-remerciement", 1500, 1000],
    ["doc-demande-conge", 1500, 1000],
    ["doc-lettre-demission", 2000, 1500],
    ["doc-demande-attestation-travail", 1500, 1000],
    ["doc-demande-explication", 2000, 1500],
    ["doc-transmission-documents", 1500, 1000],
    ["doc-rapport-stage", 3000, 2500],
    ["doc-page-garde", 1500, 1000],
    ["doc-projet-professionnel", 3000, 2500],
    ["doc-projet-formation", 3000, 2500],
    ["doc-discours-professionnel", 2500, 2000],
    ["doc-biographie-professionnelle", 2000, 1500],
    ["cv-correction", 2000, 1500],
    ["cv-optimisation-offre", 2500, 2000],
    ["pack-recherche-emploi", 6000, 5000],
  ];
  for (const [id, ancien, nouveau] of NOUVEAUX_PRIX) {
    await query(
      `UPDATE produits SET prix_fcfa = $3, updated_at = NOW()
       WHERE id = $1 AND prix_fcfa = $2 AND modifie_par_admin = FALSE`,
      [id, ancien, nouveau],
    );
  }
}

// Active par défaut des produits dont le service vient de devenir disponible,
// SAUF si l'administrateur les a déjà modifiés lui-même.
async function activerProduits(ids) {
  if (!ids.length) return;
  const marques = ids.map((_, i) => `$${i + 1}`).join(",");
  await query(
    `UPDATE produits SET actif = TRUE, updated_at = NOW()
     WHERE id IN (${marques}) AND modifie_par_admin = FALSE`,
    ids,
  );
}

module.exports = { initCatalogue, activerProduits };
