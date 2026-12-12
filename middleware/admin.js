// ============================================================
//  middleware/admin.js
//  Vérifie que l'utilisateur connecté est admin.
//  Doit être utilisé APRÈS le middleware auth.
//  Usage : router.post("/concours", auth, admin, controller)
//
//  Le rôle est revérifié dans la base à chaque appel : si un compte
//  administrateur est supprimé ou rétrogradé, il perd immédiatement
//  l'accès, sans attendre l'expiration de son jeton de connexion.
//
//  Protections supplémentaires pour les administrateurs :
//   • la double authentification (2FA) doit être activée sur le compte
//     (désactivable en urgence : ADMIN_2FA_OBLIGATOIRE=false sur Render) ;
//   • déconnexion automatique après une période d'inactivité
//     (30 minutes par défaut, réglable : ADMIN_INACTIVITE_MIN) ;
//   • tout refus d'accès est inscrit au journal de sécurité.
// ============================================================

const User = require("../models/User");

const INACTIVITE_MS = (Number(process.env.ADMIN_INACTIVITE_MIN) > 0 ? Number(process.env.ADMIN_INACTIVITE_MIN) : 30) * 60 * 1000;
const derniereActivite = new Map(); // id admin → date de la dernière requête admin
const MAX_SUIVIS = 50;

function deuxFacteurObligatoire() {
  return String(process.env.ADMIN_2FA_OBLIGATOIRE || "true").toLowerCase() !== "false";
}

// Inactivité : sans trace en mémoire (serveur redémarré), on se base sur l'heure
// d'émission du jeton — un jeton ancien ne devient jamais « neuf » à cause d'un redémarrage.
function inactif(req) {
  const id = req.user.id;
  const iat = req.user.iat ? req.user.iat * 1000 : Date.now();
  const derniere = derniereActivite.get(id) ?? iat;
  return Date.now() - derniere > INACTIVITE_MS;
}
function noterActivite(id) {
  if (derniereActivite.size >= MAX_SUIVIS) derniereActivite.delete(derniereActivite.keys().next().value);
  derniereActivite.set(id, Date.now());
}

function journaliser(req, details) {
  try {
    require("../services/securite").noter("acces_admin_refuse", req, {
      userId: req.user?.id || null,
      email: req.user?.email || null,
      gravite: "alerte",
      details: `${details} — ${req.method} ${String(req.originalUrl || "").split("?")[0]}`.slice(0, 300),
    });
  } catch (_) { /* le journal ne doit jamais bloquer la réponse */ }
}

const admin = async (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      error: "Accès refusé. Connectez-vous pour continuer."
    });
  }

  if (req.user.role !== "admin") {
    journaliser(req, "Utilisateur sans droits administrateur");
    return res.status(403).json({
      error: "Accès refusé. Droits administrateur requis."
    });
  }

  try {
    const compte = await User.findById(req.user.id);
    if (!compte || compte.role !== "admin") {
      journaliser(req, "Rôle administrateur retiré");
      return res.status(403).json({
        error: "Accès refusé. Droits administrateur requis."
      });
    }

    // Déconnexion automatique après inactivité
    if (inactif(req)) {
      derniereActivite.delete(req.user.id);
      return res.status(401).json({ error: "Session administrateur expirée après une période d'inactivité. Reconnectez-vous." });
    }

    // Double authentification obligatoire pour l'espace d'administration
    if (deuxFacteurObligatoire() && !compte.two_factor_enabled) {
      journaliser(req, "Administrateur sans double authentification");
      return res.status(403).json({
        error: "La double authentification (2FA) doit être activée sur le compte administrateur. Activez-la dans Mon profil, puis reconnectez-vous.",
        code: "ADMIN_2FA_REQUIS",
      });
    }
  } catch (err) {
    console.error("Erreur vérification admin :", err.message);
    return res.status(500).json({ error: "Erreur serveur." });
  }

  // Les vérifications automatiques de la page (entête X-Activite-Auto) ne prolongent pas la session
  if (req.headers["x-activite-auto"] !== "1") noterActivite(req.user.id);
  next();
};

module.exports = admin;
module.exports._test = { derniereActivite, INACTIVITE_MS };
