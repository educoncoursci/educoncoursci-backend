// ============================================================
//  controllers/securiteAdminController.js
//  Admin > Sécurité : journal, activités suspectes, sauvegardes.
// ============================================================
const securite = require("../services/securite");
const sauvegarde = require("../services/sauvegarde");

exports.resume = async (req, res) => {
  try {
    res.json(await securite.resume(req.query.jours, ["tous", "admin"].includes(req.query.filtre) ? req.query.filtre : "important"));
  } catch (err) {
    console.error("Erreur résumé sécurité :", err.message);
    res.status(500).json({ error: "Impossible de charger le journal de sécurité." });
  }
};

exports.listerSauvegardes = (req, res) => {
  res.json({ sauvegardes: sauvegarde.lister() });
};

exports.lancerSauvegarde = async (req, res) => {
  try {
    const r = await sauvegarde.sauvegarder();
    res.json({ message: "Sauvegarde créée.", ...r });
  } catch (err) {
    console.error("Erreur sauvegarde manuelle :", err.message);
    res.status(500).json({ error: "La sauvegarde a échoué. Consultez les journaux du serveur." });
  }
};

exports.telechargerSauvegarde = (req, res) => {
  const chemin = sauvegarde.cheminSur(req.params.nom);
  if (!chemin) return res.status(404).json({ error: "Sauvegarde introuvable." });
  res.download(chemin, req.params.nom);
};
