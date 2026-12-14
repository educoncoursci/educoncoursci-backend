// ============================================================
//  routes/admin.js
//  Toutes les routes admin + notifications
//  Préfixe : /api/admin  et  /api/notifs
// ============================================================

const express = require("express");
const router  = express.Router();
const admin   = require("../controllers/adminController");
const notifs  = require("../controllers/notifController");
const market  = require("../controllers/adminMarketplaceController");
const { recalculerStatuts } = require("../services/concoursStatutScheduler");
const sourcesConcours = require("../controllers/concoursSourcesController");
const veilleConcours = require("../controllers/veilleConcoursController");
const auth    = require("../middleware/auth");
const isAdmin = require("../middleware/admin");
const masquerAdmin = require("../middleware/masquerAdmin");

// Toutes les routes de ce fichier nécessitent d'être connecté ET d'être admin.
// 1) masquerAdmin : pour tout autre que l'administrateur, ces routes « n'existent pas » (404)
//    et les tentatives répétées sont bloquées puis journalisées ;
// 2) auth + isAdmin : vérification du jeton, du rôle lu en base, de la 2FA et de l'inactivité.
router.use(masquerAdmin, auth, isAdmin);

// Les réponses de l'administration ne doivent jamais être conservées en cache
router.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

// Historique des actions de modification faites par l'administrateur (jamais le contenu envoyé)
router.use((req, res, next) => {
  if (req.method !== "GET") {
    res.on("finish", () => {
      if (res.statusCode < 400) {
        try {
          require("../services/securite").noter("action_admin", req, {
            userId: req.user?.id, email: req.user?.email,
            details: `${req.method} ${String(req.originalUrl || "").split("?")[0]}`.slice(0, 300),
          });
        } catch (_) { /* jamais bloquant */ }
      }
    });
  }
  next();
});

// ── Statistiques ─────────────────────────────────────────────
router.get("/stats",    admin.stats);      // GET /api/admin/stats
router.get("/journal",  admin.journal);    // GET /api/admin/journal
router.get("/ventes",   require("../controllers/ventesController").tableauDeBord); // GET /api/admin/ventes?jours=30
router.get("/audience", require("../controllers/statsController").tableauDeBord);  // GET /api/admin/audience?jours=30 (page Audience)

// ── Sécurité : journal, activités suspectes, sauvegardes ─────
const secu = require("../controllers/securiteAdminController");
router.get( "/securite",                 secu.resume);               // GET  /api/admin/securite?jours=7
router.get( "/sauvegardes",              secu.listerSauvegardes);    // GET  /api/admin/sauvegardes
router.post("/sauvegardes",              secu.lancerSauvegarde);     // POST /api/admin/sauvegardes
router.get( "/sauvegardes/:nom",         secu.telechargerSauvegarde);// GET  /api/admin/sauvegardes/:nom

// ── Utilisateurs ─────────────────────────────────────────────
router.get("/users",         admin.getUsers);    // GET /api/admin/users
router.get("/abonnes",       admin.getAbonnes);  // GET /api/admin/abonnes
router.patch("/users/:id",   admin.updateUser);  // PATCH /api/admin/users/:id
router.delete("/users/:id",  admin.deleteUser);  // DELETE /api/admin/users/:id

// ── Scores & classements ──────────────────────────────────────
router.get("/scores", admin.getScores); // GET /api/admin/scores

// ── Export CSV ───────────────────────────────────────────────
router.get("/export/users", admin.exportUsers); // GET /api/admin/export/users

// ── Notifications ─────────────────────────────────────────────
router.post("/notifs/send",            notifs.envoyer);         // POST /api/admin/notifs/send
router.post("/notifs/alerte-concours", notifs.alerteConcours);  // POST /api/admin/notifs/alerte-concours
router.post("/notifs/rappels",         notifs.envoyerRappels);  // POST /api/admin/notifs/rappels
router.get( "/notifs/whatsapp-file",        notifs.fileWhatsapp);         // GET   /api/admin/notifs/whatsapp-file
router.patch("/notifs/whatsapp-file/:id",   notifs.marquerWhatsappEnvoye); // PATCH /api/admin/notifs/whatsapp-file/:id
router.get( "/notifs/sms-file",             notifs.fileSms);              // GET   /api/admin/notifs/sms-file
router.patch("/notifs/sms-file/:id",        notifs.marquerSmsEnvoye);     // PATCH /api/admin/notifs/sms-file/:id
router.get( "/notifs/history",         notifs.historique);      // GET  /api/admin/notifs/history

// ── Automatisation statut concours (Lot 18) ──────────────────
router.post("/concours/recalculer-statuts", async (req, res) => {
  try {
    const total = await recalculerStatuts();
    res.json({ message: `${total} concours mis à jour.`, total });
  } catch (err) {
    console.error("Erreur recalcul statuts (admin) :", err.message);
    res.status(500).json({ error: "Erreur lors du recalcul." });
  }
}); // POST /api/admin/concours/recalculer-statuts

// ── Sources et suggestions de concours (Lot 18) ──────────────
router.get(   "/concours-sources",           sourcesConcours.listerSources);
router.post(  "/concours-sources",           sourcesConcours.ajouterSource);
router.patch( "/concours-sources/:id",       sourcesConcours.basculerSource);
router.delete("/concours-sources/:id",       sourcesConcours.supprimerSource);
router.post(  "/concours-sources/detecter",  sourcesConcours.declencherDetection);
router.get(   "/concours-suggestions",           sourcesConcours.listerSuggestions);
router.post(  "/concours-suggestions/:id/approuver", sourcesConcours.approuverSuggestion);
router.post(  "/concours-suggestions/:id/rejeter",   sourcesConcours.rejeterSuggestion);

// ── Veille des pages officielles (mise à jour automatique des concours) ──
router.get(   "/concours-veille",              veilleConcours.lister);
router.post(  "/concours-veille",              veilleConcours.ajouter);
router.patch( "/concours-veille/:id",          veilleConcours.modifier);
router.delete("/concours-veille/:id",          veilleConcours.supprimer);
router.post(  "/concours-veille/:id/verifier", veilleConcours.verifier);

// ── Marketplace (Lot 14) ─────────────────────────────────────
router.get(   "/partenaires",     market.listerPartenaires);   // GET    /api/admin/partenaires
router.post(  "/partenaires",     market.creerPartenaire);     // POST   /api/admin/partenaires
router.put(   "/partenaires/:id", market.modifierPartenaire);  // PUT    /api/admin/partenaires/:id
router.delete("/partenaires/:id", market.supprimerPartenaire); // DELETE /api/admin/partenaires/:id

router.get(   "/marketplace/offres",          market.listerOffres);   // GET    /api/admin/marketplace/offres
router.post(  "/marketplace/offres",          market.creerOffre);     // POST   /api/admin/marketplace/offres
router.put(   "/marketplace/offres/:id",      market.modifierOffre);  // PUT    /api/admin/marketplace/offres/:id
router.delete("/marketplace/offres/:id",      market.supprimerOffre); // DELETE /api/admin/marketplace/offres/:id
router.get(   "/marketplace/offres/:id/contacts", market.contactsOffre); // GET  /api/admin/marketplace/offres/:id/contacts

module.exports = router;