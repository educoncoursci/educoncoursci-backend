// ============================================================
//  middleware/masquerAdmin.js
//  Première barrière de /api/admin : pour tout autre que l'administrateur,
//  l'espace d'administration « n'existe pas » (réponse 404 identique à
//  une route inconnue). Un robot ou un curieux ne peut donc pas distinguer
//  une vraie route d'administration d'une adresse inventée.
//
//  • Visiteur sans jeton, jeton invalide, utilisateur ordinaire → 404.
//  • Jeton valide mais expiré → on laisse passer vers auth (réponse 401 « session
//    expirée »), pour que l'administrateur légitime soit reconduit vers la connexion.
//  • Trop de tentatives refusées depuis une même adresse IP → blocage
//    temporaire (429) et alerte dans le journal de sécurité.
//  La vraie vérification (auth + rôle lu en base + 2FA) reste faite ensuite
//  par les middlewares auth et admin : ceci s'ajoute, ne remplace rien.
// ============================================================

const jwt = require("jsonwebtoken");
const sessions = require("../services/sessionUtilisateur");

const FENETRE_MS = 15 * 60 * 1000;
const MAX_REFUS = 20;      // refus tolérés par IP et par fenêtre avant blocage
const MAX_SUIVIS = 5000;
const refus = new Map();   // ip → { n, debut, signale }

function enregistrerRefus(req) {
  const ip = String(req.ip || "inconnue");
  const maintenant = Date.now();
  let e = refus.get(ip);
  if (!e || maintenant - e.debut > FENETRE_MS) e = { n: 0, debut: maintenant, signale: false };
  e.n += 1;
  if (refus.size >= MAX_SUIVIS) refus.delete(refus.keys().next().value);
  refus.set(ip, e);

  // Une seule inscription au journal par IP et par fenêtre, pour ne pas le saturer
  if (e.n === 1 || (e.n >= MAX_REFUS && !e.signale)) {
    if (e.n >= MAX_REFUS) e.signale = true;
    try {
      require("../services/securite").noter("acces_admin_refuse", req, {
        gravite: "alerte",
        details: (e.n >= MAX_REFUS
          ? `${e.n} tentatives d'accès à l'API d'administration refusées en 15 minutes : adresse bloquée temporairement. `
          : "Tentative d'accès à l'API d'administration sans droits. ") +
          `${req.method} ${String(req.originalUrl || "").split("?")[0]}`.slice(0, 200),
      });
    } catch (_) { /* jamais bloquant */ }
  }
  return e;
}

function bloque(req) {
  const e = refus.get(String(req.ip || "inconnue"));
  return !!e && Date.now() - e.debut <= FENETRE_MS && e.n >= MAX_REFUS;
}

function introuvable(res) {
  return res.status(404).json({ error: "Route introuvable." });
}

// Refus : 404 ; mais si l'adresse a déjà enchaîné trop de refus, blocage temporaire (429).
// Un administrateur muni d'un jeton valide n'est jamais concerné (on ne passe pas par ici),
// donc une adresse partagée avec un robot ne le bloque pas.
function refuser(req, res) {
  if (bloque(req)) {
    res.set("Retry-After", String(Math.ceil(FENETRE_MS / 1000)));
    enregistrerRefus(req);
    return res.status(429).json({ error: "Trop de tentatives. Réessayez plus tard." });
  }
  enregistrerRefus(req);
  return introuvable(res);
}

async function masquerAdmin(req, res, next) {
  const entete = req.headers.authorization;
  let decode = null;
  if (typeof entete === "string" && entete.startsWith("Bearer ")) {
    try {
      decode = jwt.verify(entete.slice(7), process.env.JWT_SECRET, { algorithms: ["HS256"] });
    } catch (err) {
      if (err && err.name === "TokenExpiredError") return next(); // → 401 « session expirée » par auth
    }
  }

  if (!decode || decode.purpose) return refuser(req, res);

  try {
    const utilisateur = await sessions.verifier(decode);
    if (!utilisateur || utilisateur.role !== "admin") return refuser(req, res);
  } catch (err) {
    console.error("masquerAdmin :", err.message);
    return res.status(503).json({ error: "Service temporairement indisponible." });
  }
  next();
}

module.exports = masquerAdmin;
module.exports._test = { refus, MAX_REFUS };
