// ============================================================
//  services/securite.js
//  Journal de sécurité + détection d'activités suspectes.
//
//  - Chaque événement sensible (échec de connexion, compte bloqué,
//    connexion, inscription, changement de mot de passe…) est écrit
//    dans la table evenements_securite avec l'adresse IP.
//  - Quelques règles simples repèrent les comportements anormaux et
//    écrivent un événement « suspect_* » (+ e-mail à l'administrateur,
//    au plus une fois par heure et par cas).
//  - Les enregistrements sont conservés 90 jours puis supprimés.
//
//  Toutes les fonctions ne lèvent jamais d'erreur : une panne du
//  journal ne doit jamais empêcher quelqu'un de se connecter.
// ============================================================

const { query } = require("../config/database");

const CONSERVATION_JOURS = 90;

const SEUILS = {
  // Une même adresse IP échoue sur autant de comptes différents en 10 min
  comptesParIp: 5,
  // Une même adresse IP crée autant de comptes en 1 heure
  inscriptionsParIp: 5,
};

function ipDe(req) {
  return String((req && req.ip) || "").slice(0, 64) || null;
}
function agentDe(req) {
  return String((req && req.headers && req.headers["user-agent"]) || "").slice(0, 200) || null;
}

async function ecrire(type, { userId = null, email = null, ip = null, agent = null, details = null, gravite = "info" } = {}) {
  await query(
    `INSERT INTO evenements_securite (type, gravite, user_id, email, ip, user_agent, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [type, gravite, userId, email ? String(email).slice(0, 254) : null, ip, agent, details ? String(details).slice(0, 500) : null],
  );
}

// Alerte l'administrateur par e-mail (une fois par heure et par cas)
async function alerterAdmin(type, cle, ip, resume) {
  try {
    const deja = await query(
      `SELECT 1 FROM evenements_securite
        WHERE type = $1 AND COALESCE(details, '') = $2 AND created_at > NOW() - INTERVAL '1 hour' LIMIT 1`,
      [type, resume],
    );
    if (deja.rowCount > 0) return false; // déjà signalé récemment
    await ecrire(type, { ip, details: resume, gravite: "alerte" });
    const dest = process.env.ADMIN_EMAIL;
    if (dest) {
      const { envoyer } = require("./email");
      await envoyer({
        to: dest,
        subject: "ProInsertion CI — Activité suspecte détectée",
        text: `${resume}\n\nAdresse IP : ${ip || "inconnue"}\nConsultez Admin > Sécurité pour le détail.`,
        html: `<p>${resume.replace(/[<>&]/g, "")}</p><p>Adresse IP : <b>${String(ip || "inconnue").replace(/[<>&]/g, "")}</b></p><p>Consultez <b>Admin &gt; Sécurité</b> pour le détail.</p>`,
      });
    }
    return true;
  } catch (err) {
    console.error("securite.alerterAdmin :", err.message);
    return false;
  }
}

// Règles de détection, lancées après certains événements
async function analyser(type, { ip, userId, email }) {
  if (!ip) return;
  if (type === "echec_connexion") {
    const r = await query(
      `SELECT COUNT(DISTINCT email)::int AS n FROM evenements_securite
        WHERE type = 'echec_connexion' AND ip = $1 AND created_at > NOW() - INTERVAL '10 minutes'`,
      [ip],
    );
    if (r.rows[0].n >= SEUILS.comptesParIp) {
      await alerterAdmin("suspect_multi_comptes", ip, ip,
        `Une même adresse IP a échoué à se connecter sur ${r.rows[0].n} comptes différents en 10 minutes (tentative possible de piratage).`);
    }
  } else if (type === "inscription") {
    // E-mail à l'administrateur à chaque nouvelle inscription (désactivable : ALERTE_INSCRIPTION=false).
    // Plafonné à 10 e-mails par heure pour ne pas inonder la boîte en cas de pic ou d'attaque.
    if (process.env.ALERTE_INSCRIPTION !== "false" && process.env.ADMIN_EMAIL) {
      try {
        const g = await query(`SELECT COUNT(*)::int AS n FROM evenements_securite WHERE type = 'inscription' AND created_at > NOW() - INTERVAL '1 hour'`);
        if (g.rows[0].n <= 10) {
          const u = userId ? await query(`SELECT nom FROM users WHERE id = $1`, [userId]) : { rows: [] };
          const total = await query(`SELECT COUNT(*)::int AS n FROM users`);
          const esc = (v) => String(v || "").replace(/[<>&]/g, "");
          const { envoyer } = require("./email");
          await envoyer({
            to: process.env.ADMIN_EMAIL,
            subject: "ProInsertion CI — Nouvelle inscription",
            text: `Nouvelle inscription : ${esc(u.rows[0] && u.rows[0].nom)} (${esc(email)}).\nTotal de comptes : ${total.rows[0].n}.`,
            html: `<p>Nouvelle inscription : <b>${esc(u.rows[0] && u.rows[0].nom)}</b> (${esc(email)}).</p><p>Total de comptes : <b>${total.rows[0].n}</b>.</p>`,
          });
        }
      } catch (err) { console.error("securite.alerte inscription :", err.message); }
    }
    const r = await query(
      `SELECT COUNT(*)::int AS n FROM evenements_securite
        WHERE type = 'inscription' AND ip = $1 AND created_at > NOW() - INTERVAL '1 hour'`,
      [ip],
    );
    if (r.rows[0].n >= SEUILS.inscriptionsParIp) {
      await alerterAdmin("suspect_inscriptions", ip, ip,
        `${r.rows[0].n} comptes créés depuis la même adresse IP en moins d'une heure (inscriptions en masse possibles).`);
    }
  } else if (type === "connexion_admin" && userId) {
    // Connexion administrateur : adresse déjà vue pour ce compte ? Sinon, alerte immédiate par e-mail.
    const hist = await query(
      `SELECT COUNT(*) FILTER (WHERE ip = $2)::int AS ici, COUNT(*)::int AS total
         FROM evenements_securite
        WHERE type = 'connexion_admin' AND user_id = $1 AND created_at > NOW() - INTERVAL '365 days'`,
      [userId, ip],
    );
    const { total, ici } = hist.rows[0];
    // « ici » compte aussi la connexion qui vient d'être notée : ≤ 1 = première fois pour cette adresse
    if (ici <= 1) {
      await ecrire("connexion_admin_nouvelle_ip", {
        userId, email, ip, gravite: "alerte",
        details: total <= 1 ? "Première connexion administrateur enregistrée." : "Connexion administrateur depuis une adresse IP encore jamais utilisée.",
      });
      const dest = process.env.ADMIN_EMAIL;
      if (dest && total > 1) {
        try {
          const { envoyer } = require("./email");
          const ipTxt = String(ip).replace(/[<>&]/g, "");
          await envoyer({
            to: dest,
            subject: "ProInsertion CI — Connexion administrateur depuis une nouvelle adresse",
            text: `Une connexion à l'espace d'administration vient d'avoir lieu depuis une adresse IP jamais utilisée (${ipTxt}).\n\nSi c'est vous, ignorez ce message. Sinon, changez immédiatement votre mot de passe et consultez Admin > Sécurité.`,
            html: `<p>Une connexion à l'espace d'administration vient d'avoir lieu depuis une adresse IP jamais utilisée : <b>${ipTxt}</b>.</p><p>Si c'est vous, ignorez ce message. Sinon, <b>changez immédiatement votre mot de passe</b> et consultez <b>Admin &gt; Sécurité</b>.</p>`,
          });
        } catch (err) { console.error("securite.alerte connexion admin :", err.message); }
      }
    }
  } else if (type === "connexion" && userId) {
    // Connexion depuis une adresse jamais vue pour ce compte (et le compte a déjà un historique)
    const hist = await query(
      `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE ip = $2)::int AS ici
         FROM evenements_securite
        WHERE type = 'connexion' AND user_id = $1 AND created_at > NOW() - INTERVAL '${CONSERVATION_JOURS} days'`,
      [userId, ip],
    );
    const { total, ici } = hist.rows[0];
    if (total > 1 && ici <= 1) {
      await ecrire("connexion_nouvelle_ip", { userId, email, ip, details: "Connexion depuis une adresse IP encore jamais utilisée par ce compte." });
    }
  }
}

// Point d'entrée : noter("echec_connexion", req, { email })
function noter(type, req, { userId = null, email = null, details = null, gravite = "info" } = {}) {
  const ip = ipDe(req);
  ecrire(type, { userId, email, ip, agent: agentDe(req), details, gravite })
    .then(() => analyser(type, { ip, userId, email }))
    .catch((err) => console.error("securite.noter :", err.message));
}

async function resume(jours = 7, filtre = "important") {
  const j = Math.min(Math.max(parseInt(jours) || 7, 1), CONSERVATION_JOURS);
  const par = await query(
    `SELECT type, COUNT(*)::int AS n FROM evenements_securite
      WHERE created_at > NOW() - ($1 || ' days')::interval GROUP BY type ORDER BY n DESC`,
    [String(j)],
  );
  const tout = filtre === "tous";
  const surAdmin = filtre === "admin";
  const recents = await query(
    `SELECT e.id, e.type, e.gravite, e.user_id, e.email, e.ip, e.user_agent, e.details, e.created_at,
            u.nom AS nom
       FROM evenements_securite e
       LEFT JOIN users u ON u.id = e.user_id OR (e.user_id IS NULL AND e.email IS NOT NULL AND LOWER(u.email) = LOWER(e.email))
      WHERE e.created_at > NOW() - ($1 || ' days')::interval
        ${tout ? "" : surAdmin
          ? "AND e.type IN ('connexion_admin', 'connexion_admin_nouvelle_ip', 'action_admin', 'acces_admin_refuse')"
          : "AND (e.gravite <> 'info' OR e.type IN ('compte_bloque', 'echec_connexion'))"}
      ORDER BY e.created_at DESC LIMIT ${tout ? 300 : 200}`,
    [String(j)],
  );
  const ips = await query(
    `SELECT ip, COUNT(*)::int AS echecs, COUNT(DISTINCT email)::int AS comptes, MAX(created_at) AS dernier
       FROM evenements_securite
      WHERE type = 'echec_connexion' AND created_at > NOW() - ($1 || ' days')::interval AND ip IS NOT NULL
      GROUP BY ip HAVING COUNT(*) >= 5 ORDER BY echecs DESC LIMIT 20`,
    [String(j)],
  );
  return { jours: j, par_type: par.rows, evenements: recents.rows, ips_actives: ips.rows };
}

async function purger() {
  // L'historique des connexions administrateur est conservé plus longtemps (1 an)
  const r = await query(
    `DELETE FROM evenements_securite
      WHERE (type NOT IN ('connexion_admin', 'connexion_admin_nouvelle_ip') AND created_at < NOW() - INTERVAL '${CONSERVATION_JOURS} days')
         OR created_at < NOW() - INTERVAL '365 days'`,
  );
  return r.rowCount;
}

function demarrerPlanification() {
  const cron = require("node-cron");
  cron.schedule("20 3 * * *", () => {
    purger().catch((err) => console.error("securite.purger :", err.message));
  });
  console.log(`🕒 Journal de sécurité activé (conservation ${CONSERVATION_JOURS} jours).`);
}

module.exports = { noter, resume, purger, demarrerPlanification, SEUILS };
