// ============================================================
//  config/adminChemin.js
//  Dossier de l'espace d'administration du site (ex : /gestion-xxxx/).
//  Il n'apparaît dans AUCUNE page ni aucun script public : le serveur ne le
//  communique qu'à un administrateur connecté (réponses de connexion et /auth/me).
//  Doit correspondre au nom du dossier d'administration du frontend.
//  Pour le changer : renommer le dossier du frontend ET définir la variable
//  ADMIN_CHEMIN sur Render avec le même nom (lettres minuscules, chiffres, tirets).
// ============================================================
const PAR_DEFAUT = "gestion-7opez82orknr";

function cheminAdmin() {
  const v = String(process.env.ADMIN_CHEMIN || PAR_DEFAUT).trim().replace(/^\/+|\/+$/g, "");
  return /^[a-z0-9-]{8,60}$/.test(v) ? v : PAR_DEFAUT;
}

// À ajouter aux réponses utilisateur : uniquement pour un administrateur
function pourUtilisateur(user) {
  return user && user.role === "admin" ? { admin_path: "/" + cheminAdmin() + "/" } : {};
}

module.exports = { cheminAdmin, pourUtilisateur };
