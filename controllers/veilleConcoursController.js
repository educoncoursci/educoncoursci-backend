// Administration de la veille des pages officielles de concours.
const { query } = require("../config/database");
const veille = require("../services/concoursOfficiel");

const id = (req) => { const n = parseInt(req.params.id, 10); return Number.isInteger(n) && n > 0 ? n : null; };

exports.lister = async (req, res) => {
  try {
    const r = await query(`SELECT v.id, v.nom, v.url, v.actif, v.publication_auto, v.concours_id, v.derniere_verif,
        v.derniere_extraction, v.dernier_resultat, v.derniere_erreur, c.titre AS concours_titre
      FROM concours_veille v LEFT JOIN concours c ON c.id = v.concours_id ORDER BY v.id`);
    res.json({ total: r.rows.length, sources: r.rows, domaines_officiels: (process.env.CONCOURS_DOMAINES_OFFICIELS || "men-deco.org,gouv.ci").split(",").map((d) => d.trim()) });
  } catch (err) { console.error("Erreur liste veille :", err.message); res.status(500).json({ error: "Erreur serveur." }); }
};

exports.ajouter = async (req, res) => {
  try {
    const nom = String(req.body.nom || "").trim().slice(0, 150);
    const u = veille.urlAutorisee(req.body.url);
    if (!nom) return res.status(400).json({ error: "Le nom est requis." });
    if (!u) return res.status(400).json({ error: "Adresse invalide : https et nom de domaine public requis." });
    const avertissement = veille.estDomaineOfficiel(u.hostname) ? null
      : "Ce site n'est pas dans les domaines officiels autorisés : ses détections iront en validation manuelle, sans publication automatique.";
    const r = await query(`INSERT INTO concours_veille (nom, url) VALUES ($1, $2) ON CONFLICT (url) DO NOTHING RETURNING id`, [nom, u.toString()]);
    if (!r.rows[0]) return res.status(409).json({ error: "Cette page est déjà surveillée." });
    res.status(201).json({ message: "Page ajoutée.", id: r.rows[0].id, avertissement });
  } catch (err) { console.error("Erreur ajout veille :", err.message); res.status(500).json({ error: "Erreur serveur." }); }
};

exports.modifier = async (req, res) => {
  try {
    const i = id(req); if (!i) return res.status(400).json({ error: "Identifiant invalide." });
    const sets = [], vals = [];
    for (const k of ["actif", "publication_auto"]) {
      if (typeof req.body[k] === "boolean") { vals.push(req.body[k]); sets.push(`${k} = $${vals.length}`); }
    }
    if (!sets.length) return res.status(400).json({ error: "Rien à modifier." });
    vals.push(i);
    const r = await query(`UPDATE concours_veille SET ${sets.join(", ")} WHERE id = $${vals.length} RETURNING id`, vals);
    if (!r.rows[0]) return res.status(404).json({ error: "Introuvable." });
    res.json({ message: "Modifié." });
  } catch (err) { console.error("Erreur modif veille :", err.message); res.status(500).json({ error: "Erreur serveur." }); }
};

exports.supprimer = async (req, res) => {
  try {
    const i = id(req); if (!i) return res.status(400).json({ error: "Identifiant invalide." });
    await query(`DELETE FROM concours_veille WHERE id = $1`, [i]);
    res.json({ message: "Page retirée de la veille (le concours déjà publié reste en place)." });
  } catch (err) { console.error("Erreur suppression veille :", err.message); res.status(500).json({ error: "Erreur serveur." }); }
};

exports.verifier = async (req, res) => {
  try {
    const i = id(req); if (!i) return res.status(400).json({ error: "Identifiant invalide." });
    const r = await query(`SELECT * FROM concours_veille WHERE id = $1`, [i]);
    if (!r.rows[0]) return res.status(404).json({ error: "Introuvable." });
    const bilan = await veille.verifierSource(r.rows[0], { forcer: true });
    res.json({ message: "Vérification terminée.", bilan });
  } catch (err) { console.error("Erreur vérification veille :", err.message); res.status(500).json({ error: "Erreur serveur." }); }
};
