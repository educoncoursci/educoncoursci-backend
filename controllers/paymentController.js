// ============================================================
//  controllers/paymentController.js
//  Gère : instructions paiement, vérification ID transaction,
//         activation Premium, historique, résiliation
// ============================================================

const Transaction = require("../models/Transaction");
const User        = require("../models/User");
const Journal     = require("../models/Journal");
const Wave        = require("../services/wave");
const Orange       = require("../services/orange");
const MTN         = require("../services/mtn");
const Moov        = require("../services/moov");
const CinetPay    = require("../services/cinetpay");
const { PLANS }   = require("../config/plans");
const Email       = require("../services/email");

// ── Notifications e-mail du parcours de paiement ────────────
// Envoyées en "fire and forget" : un échec d'e-mail (Brevo non
// configuré, expéditeur non vérifié...) ne doit JAMAIS bloquer
// l'enregistrement ou la validation d'un paiement. Les erreurs
// sont seulement journalisées.
function echapperHtml(valeur) {
  return String(valeur ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

function notifierEnSilence(promesse, contexte) {
  Promise.resolve(promesse).catch((err) => {
    console.error(`E-mail non envoyé (${contexte}) :`, err.message);
  });
}

// Prévient l'administrateur qu'un paiement attend sa validation.
function alerterAdminNouveauPaiement(transaction) {
  const destinataire = process.env.ADMIN_EMAIL;
  if (!destinataire) {
    console.warn("ADMIN_EMAIL absent : aucune alerte envoyée pour le nouveau paiement en attente.");
    return;
  }
  const lien = `${process.env.FRONTEND_URL || ""}/admin/paiements.html`;
  notifierEnSilence(
    Email.envoyer({
      to: destinataire,
      subject: `💰 Nouveau paiement à valider — ${transaction.plan} (${transaction.montant} FCFA)`,
      text:
        `Un paiement attend votre validation.<br><br>` +
        `<strong>Client :</strong> ${echapperHtml(transaction.email)}<br>` +
        `<strong>Plan :</strong> ${echapperHtml(transaction.plan)}<br>` +
        `<strong>Montant :</strong> ${echapperHtml(transaction.montant)} FCFA<br>` +
        `<strong>Moyen :</strong> ${echapperHtml(transaction.moyen)}<br>` +
        `<strong>Identifiant :</strong> ${echapperHtml(transaction.txId || transaction.tx_id)}<br><br>` +
        `Vérifiez la réception des fonds, puis valide ici : <a href="${lien}">${lien}</a>`,
    }),
    "alerte admin nouveau paiement",
  );
}

// ════════════════════════════════════════════════════════════
//  GET /api/payment/plans — Plans & instructions de paiement
// ════════════════════════════════════════════════════════════
exports.getPlans = async (req, res) => {
try {
const { plan } = req.query;

const plans = Object.entries(PLANS).map(([label, data]) => ({
  label,
  montant:     data.montant,
  dureeJours:  data.dureeJours,
  montantFormate: `${data.montant.toLocaleString("fr-CI")} FCFA`,
}));

// Si un plan est précisé, retourne aussi les instructions de paiement
let instructions = null;
if (plan && PLANS[plan]) {
  instructions = {
    wave:   Wave.getInstructions(plan),
    orange: Orange.getInstructions(plan),
    mtn:    MTN.getInstructions(plan),
    moov:   Moov.getInstructions(plan),
  };
}

res.json({ plans, instructions, cinetpayDisponible: CinetPay.API_CONFIGUREE, waveApiDisponible: Wave.API_CONFIGUREE });

} catch (err) {
console.error("Erreur getPlans :", err.message);
res.status(500).json({ error: "Erreur serveur." });
}
};

// ════════════════════════════════════════════════════════════
//  POST /api/payment/verify — Vérifier l'ID + activer Premium
// ════════════════════════════════════════════════════════════
exports.verify = async (req, res) => {
try {
const { txId, moyen, plan } = req.body;
const telephone = require("../services/alertePaiement").normaliserTelephone(req.body.telephone);

// ── Validations de base ───────────────────────────────────
if (!txId || !moyen || !plan) {
  return res.status(400).json({
    error: "Identifiant de transaction, moyen de paiement et plan sont requis."
  });
}

if (!PLANS[plan]) {
  return res.status(400).json({
    error: `Plan invalide. Plans disponibles : ${Object.keys(PLANS).join(", ")}`
  });
}

// ── Normaliser l'ID ───────────────────────────────────────
const SERVICES_MOYEN = { wave: Wave, orange: Orange, mtn: MTN, moov: Moov };
const service = SERVICES_MOYEN[moyen];
if (!service) {
  return res.status(400).json({
    error: "Moyen de paiement invalide. Utilisez 'wave', 'orange', 'mtn' ou 'moov'."
  });
}
const txIdNormalise = service.normaliserTxId(txId);

// ── Valider le format selon le moyen de paiement ─────────
const formatValide = service.validerFormatId(txIdNormalise);

const LABELS_MOYEN = { wave: "Wave", orange: "Orange Money", mtn: "MTN Money", moov: "Moov Money" };
const EXEMPLES_MOYEN = { wave: "T_5L7D2SFHD3VMTIPJ", orange: "987654321", mtn: "MP-AB1234567", moov: "MV-AB1234567" };

if (!formatValide) {
  return res.status(400).json({
    error: `Format d'identifiant invalide pour ${LABELS_MOYEN[moyen]}. Exemple attendu : ${EXEMPLES_MOYEN[moyen]}`
  });
}

if (!telephone) {
  return res.status(400).json({ error: "Indiquez le numéro de téléphone utilisé pour le paiement (8 à 15 chiffres)." });
}

// ── Vérifier que cet ID n'a pas déjà été utilisé ─────────
const dejaUtilise = await Transaction.txIdDejaUtilise(txIdNormalise);
if (dejaUtilise) {
  return res.status(409).json({
    error: "Cet identifiant de transaction a déjà été utilisé pour activer un compte. Si c'est une erreur, contactez le support."
  });
}

// ── Enregistrer la transaction en attente de validation ───
// IMPORTANT : le format de l'ID ne prouve pas que le paiement a eu
// lieu (il peut être inventé). Sans intégration d'un agrégateur
// mobile money officiel (CinetPay, etc.) fournissant un vrai webhook
// de confirmation, la seule vérification fiable est humaine : un
// admin confirme la réception réelle des fonds avant activation.
const { montant } = PLANS[plan];

const transaction = await Transaction.create({
  txId:    txIdNormalise,
  userId:  req.user.id,
  email:   req.user.email,
  moyen:   `${LABELS_MOYEN[moyen]} CI`,
  plan,
  montant,
  statut:  "en attente",
  telephone,
  service: `Premium ${plan}`,
});

require("../services/alertePaiement").alerterAdmin(transaction, { nomClient: req.user.nom, service: `Premium ${plan}` });
notifierEnSilence(
  Email.envoyer({
    to: req.user.email,
    subject: "Paiement reçu — vérification en cours",
    text:
      `Bonjour ${echapperHtml(req.user.nom || "")},<br><br>` +
      `Nous avons bien reçu l'identifiant de votre paiement pour le plan <strong>Premium ${echapperHtml(plan)}</strong>. ` +
      `Notre équipe vérifie la réception des fonds et active votre abonnement dans les meilleurs délais (24 h maximum). ` +
      `Vous recevrez un e-mail dès que ce sera fait.`,
  }),
  "accusé de réception client",
);

res.json({
  message: `Identifiant reçu ! Votre paiement ${LABELS_MOYEN[moyen]} est en cours de vérification par notre équipe. Votre Premium ${plan} sera activé sous peu (généralement quelques heures) une fois le paiement confirmé.`,
  enAttente: true,
  transaction,
});

} catch (err) {
console.error("Erreur vérification paiement :", err.message);
res.status(500).json({ error: "Erreur lors de la vérification du paiement." });
}
};

// ════════════════════════════════════════════════════════════
//  POST /api/payment/valider/:id — Valider une transaction (admin)
//  Confirme que le paiement a réellement été reçu et active le
//  Premium correspondant sur le compte du client.
// ════════════════════════════════════════════════════════════
exports.validerTransaction = async (req, res) => {
try {
const { id } = req.params;
const transaction = await Transaction.findById(id);

if (!transaction) {
  return res.status(404).json({ error: "Transaction introuvable." });
}
if (transaction.statut === "validé") {
  return res.status(409).json({ error: "Cette transaction est déjà validée." });
}
// Paiement d'un CV ou d'une lettre à l'acte : confirme la transaction sans activer de Premium.
if (typeof transaction.plan === "string" && (transaction.plan.startsWith("cv-") || transaction.plan.startsWith("lm-") || transaction.plan.startsWith("doc-") || transaction.plan.startsWith("pack-") || transaction.plan.startsWith("entretien-") || transaction.plan === "cv-correction" || transaction.plan === "cv-optimisation-offre")) {
  return require("./commandeCvController").confirmerPaiementCv(req, res, transaction);
}
if (!PLANS[transaction.plan]) {
  return res.status(400).json({ error: "Plan de la transaction invalide." });
}

const { dureeJours } = PLANS[transaction.plan];
const expiration = Wave.calculerExpiration(dureeJours); // même formule pour les deux moyens

// Verrou atomique : une seule validation peut aboutir (double clic, deux admins…)
const transactionMiseAJour = await Transaction.validerSiPasDejaValide(id);
if (!transactionMiseAJour) {
  return res.status(409).json({ error: "Cette transaction est déjà validée." });
}

let userMisAJour;
try {
  userMisAJour = await User.setPremium(transaction.user_id, {
    premium: true,
    plan:    transaction.plan,
    expire:  expiration,
  });
} catch (e) {
  // Activation impossible : on remet la transaction en attente pour pouvoir réessayer
  await Transaction.updateStatut(id, transaction.statut);
  throw e;
}

require("../services/alertePaiement").notifierClient(transaction, true);

notifierEnSilence(
  Email.envoyerConfirmationPaiement(
    userMisAJour,
    {
      ...transaction,
      txId: transaction.txId || transaction.tx_id,
      expiration: new Date(expiration).toLocaleDateString("fr-FR"),
    },
  ),
  "confirmation de paiement client",
);

Journal.enregistrer(req.user.id, req.user.nom, "validation", "transaction", id, `${transaction.email} — ${transaction.plan} (${transaction.montant} FCFA)`);

res.json({
  message: `Transaction validée. Premium ${transaction.plan} activé pour ${transaction.email}.`,
  transaction: transactionMiseAJour,
  user: userMisAJour,
});

} catch (err) {
console.error("Erreur validation transaction :", err.message);
res.status(500).json({ error: "Erreur lors de la validation de la transaction." });
}
};

// ════════════════════════════════════════════════════════════
//  POST /api/payment/rejeter/:id — Rejeter une transaction (admin)
//  Ex : identifiant invalide, paiement introuvable côté Wave/Orange.
// ════════════════════════════════════════════════════════════
exports.rejeterTransaction = async (req, res) => {
try {
const { id } = req.params;
const transaction = await Transaction.findById(id);

if (!transaction) {
  return res.status(404).json({ error: "Transaction introuvable." });
}
if (transaction.statut === "validé") {
  return res.status(409).json({ error: "Impossible de rejeter une transaction déjà validée. Résilie l'abonnement si besoin." });
}

const transactionMiseAJour = await Transaction.updateStatutSiNonValide(id, "échoué");
if (!transactionMiseAJour) {
  return res.status(409).json({ error: "Impossible de rejeter une transaction déjà validée. Résilie l'abonnement si besoin." });
}

require("../services/alertePaiement").notifierClient(transaction, false);

if (transaction.email) {
  const libelle = transaction.service || `Premium ${transaction.plan}`;
  notifierEnSilence(
    Email.envoyer({
      to: transaction.email,
      subject: "Votre paiement n'a pas pu être confirmé",
      text:
        `Bonjour,<br><br>Nous n'avons pas pu confirmer votre paiement pour <strong>${echapperHtml(libelle)}</strong> ` +
        `(l'identifiant de transaction est introuvable ou incorrect). ` +
        `Vérifiez l'identifiant reçu par SMS et soumettez-le à nouveau depuis le site, ou contactez-nous si vous pensez qu'il s'agit d'une erreur.`,
    }),
    "rejet de paiement client",
  );
}

Journal.enregistrer(req.user.id, req.user.nom, "rejet", "transaction", id, `${transaction.email} — ${transaction.plan}`);

res.json({
  message: "Transaction rejetée.",
  transaction: transactionMiseAJour,
});

} catch (err) {
console.error("Erreur rejet transaction :", err.message);
res.status(500).json({ error: "Erreur lors du rejet de la transaction." });
}
};

// ════════════════════════════════════════════════════════════
//  GET /api/payment/history — Historique paiements utilisateur
// ════════════════════════════════════════════════════════════
exports.history = async (req, res) => {
try {
const transactions = await Transaction.findByUser(req.user.id);
res.json({ transactions });

} catch (err) {
console.error("Erreur historique paiements :", err.message);
res.status(500).json({ error: "Erreur lors de la récupération de l'historique." });
}
};

// ════════════════════════════════════════════════════════════
//  GET /api/payment/all — Toutes les transactions (admin)
// ════════════════════════════════════════════════════════════
exports.allTransactions = async (req, res) => {
try {
const { statut, limit, offset } = req.query;
const [transactions, total] = await Promise.all([
  Transaction.findAll({
    statut,
    limit:  parseInt(limit)  || 100,
    offset: parseInt(offset) || 0,
  }),
  Transaction.countAvecFiltre(statut), // vrai total, indépendant de la pagination
]);

const revenus      = await Transaction.totalRevenus();
const revenusQMois = await Transaction.revenusduMois();

res.json({
  total,
  revenus_total: revenus,
  revenus_mois:  revenusQMois,
  transactions,
});

} catch (err) {
console.error("Erreur all transactions :", err.message);
res.status(500).json({ error: "Erreur serveur." });
}
};

// ════════════════════════════════════════════════════════════
//  POST /api/payment/resiliation — Résilier un abonnement (admin)
// ════════════════════════════════════════════════════════════
exports.resilier = async (req, res) => {
try {
const { userId } = req.body;
if (!userId) {
return res.status(400).json({ error: "userId requis." });
}

const user = await User.findById(userId);
if (!user) {
  return res.status(404).json({ error: "Utilisateur introuvable." });
}

await User.setPremium(userId, {
  premium: false,
  plan:    null,
  expire:  null,
});

res.json({
  message: `Abonnement de ${user.nom} (${user.email}) résilié avec succès.`
});

} catch (err) {
console.error("Erreur résiliation :", err.message);
res.status(500).json({ error: "Erreur lors de la résiliation." });
}
};

// ════════════════════════════════════════════════════════════
//  POST /api/payment/cinetpay/initier — Démarrer un paiement CinetPay
//  (connecté requis). Contrairement aux moyens manuels, aucune saisie
//  d'ID de transaction n'est nécessaire : CinetPay confirme lui-même
//  via webhook dès que le paiement (carte ou mobile money) aboutit.
// ════════════════════════════════════════════════════════════
exports.initierCinetPay = async (req, res) => {
  try {
    if (!CinetPay.API_CONFIGUREE) {
      return res.status(503).json({
        error: "Le paiement en ligne CinetPay n'est pas encore configuré sur ce serveur. Utilisez Wave, Orange Money, MTN Money ou Moov Money en attendant.",
      });
    }

    const { plan } = req.body;
    if (!PLANS[plan]) {
      return res.status(400).json({ error: `Plan invalide. Plans disponibles : ${Object.keys(PLANS).join(", ")}` });
    }

    const { montant } = PLANS[plan];
    const transactionId = `CP-${req.user.id}-${Date.now()}`;

    const { paymentUrl } = await CinetPay.creerPaiement({
      transactionId,
      montant,
      description: `Abonnement Premium ProInsertion CI — ${plan}`,
      email: req.user.email,
      nom: req.user.nom,
    });

    await Transaction.create({
      txId: transactionId,
      userId: req.user.id,
      email: req.user.email,
      moyen: "CinetPay",
      plan,
      montant,
      statut: "en attente",
    });

    res.json({ paymentUrl, transactionId });
  } catch (err) {
    console.error("Erreur initiation CinetPay :", err.message);
    res.status(500).json({ error: "Le paiement n'a pas pu démarrer. Veuillez réessayer ou nous contacter." });
  }
};

// ════════════════════════════════════════════════════════════
//  POST /api/payment/cinetpay/webhook — Notification CinetPay (public)
//  Appelé automatiquement par CinetPay quand un paiement aboutit ou
//  échoue. Ne JAMAIS faire confiance au corps de la requête seul :
//  on revérifie systématiquement le statut auprès de l'API CinetPay
//  avant d'activer quoi que ce soit.
// ════════════════════════════════════════════════════════════
exports.webhookCinetPay = async (req, res) => {
  try {
    const transactionId = req.body.cpm_trans_id || req.body.transaction_id;
    if (!transactionId) return res.status(400).send("transaction_id manquant");

    const transaction = await Transaction.findByTxId(transactionId);

    const verification = await CinetPay.verifierPaiement(transactionId);

    // Défense en profondeur : CinetPay confirme lui-même le montant
    // réellement payé (verification.montant) — on ne l'active QUE s'il
    // correspond exactement au montant attendu pour le plan choisi à
    // l'initiation (transaction.montant, lui-même dérivé de PLANS et
    // jamais modifiable par le client). Sans ce contrôle, n'importe
    // quelle anomalie côté CinetPay ou incohérence de transaction_id
    // activerait le Premium sans jamais vérifier que la somme reçue
    // correspond réellement à la formule attribuée.
    const montantConfirme = Number(verification.montant);
    const montantAttendu  = Number(transaction?.montant);
    const montantCoherent = transaction && montantConfirme === montantAttendu;

    if (verification.succes && transaction && transaction.statut !== "validé") {
      if (!montantCoherent) {
        console.error(
          `Webhook CinetPay : montant incohérent pour la transaction ${transaction.id} ` +
          `(plan "${transaction.plan}", attendu ${montantAttendu} FCFA, CinetPay confirme ${montantConfirme} FCFA). ` +
          `Premium NON activé automatiquement — vérification manuelle requise.`
        );
        await Transaction.updateStatut(transaction.id, "à vérifier");
      } else {
        const { dureeJours } = PLANS[transaction.plan] || {};
        if (dureeJours) {
          // Verrou atomique : un webhook rejoué ou simultané n'active qu'une seule fois
          const claimed = await Transaction.validerSiPasDejaValide(transaction.id);
          if (claimed) {
            try {
              const expiration = Wave.calculerExpiration(dureeJours);
              await User.setPremium(transaction.user_id, { premium: true, plan: transaction.plan, expire: expiration });
            } catch (e) {
              await Transaction.updateStatut(transaction.id, transaction.statut); // permet le renvoi du webhook
              throw e;
            }
          }
        }
      }
    } else if (!verification.succes && transaction) {
      await Transaction.updateStatutSiNonValide(transaction.id, "échoué"); // ne défait jamais un paiement validé
    }

    res.status(200).send("OK");
  } catch (err) {
    console.error("Erreur webhook CinetPay :", err.message);
    res.status(200).send("OK"); // on renvoie 200 quoi qu'il arrive pour éviter les re-essais en boucle de CinetPay
  }
};

// ════════════════════════════════════════════════════════════
//  POST /api/payment/wave/initier — Démarrer un paiement Wave via
//  l'API officielle Wave Checkout (connecté requis). Le montant est
//  déterminé UNIQUEMENT par le plan choisi (jamais par une valeur
//  envoyée par le frontend) — voir PLANS ci-dessus. Contrairement au
//  lien statique ou au mode manuel, aucune saisie d'ID de transaction
//  n'est nécessaire : Wave confirme lui-même via webhook dès que le
//  paiement aboutit, avec le montant déjà attaché à la session.
// ════════════════════════════════════════════════════════════
exports.initierWave = async (req, res) => {
  try {
    if (!Wave.API_CONFIGUREE) {
      return res.status(503).json({
        error: "Le paiement Wave via API n'est pas encore configuré sur ce serveur. Utilisez le mode manuel Wave en attendant.",
      });
    }

    const { plan } = req.body;
    if (!PLANS[plan]) {
      return res.status(400).json({ error: `Plan invalide. Plans disponibles : ${Object.keys(PLANS).join(", ")}` });
    }

    // Le montant vient exclusivement de PLANS[plan], jamais du corps
    // de la requête — un utilisateur ne peut donc pas modifier le
    // montant côté frontend pour payer moins cher.
    const { montant } = PLANS[plan];
    const transactionId = `WV-${req.user.id}-${Date.now()}`;

    const { paymentUrl, sessionId } = await Wave.creerSessionPaiement({
      transactionId,
      montant,
      successUrl: process.env.WAVE_SUCCESS_URL || `${process.env.FRONTEND_URL}/dashboard/paiements.html?statut=succes`,
      errorUrl: process.env.WAVE_ERROR_URL || `${process.env.FRONTEND_URL}/dashboard/paiements.html?statut=echec`,
    });

    await Transaction.create({
      txId: transactionId,
      userId: req.user.id,
      email: req.user.email,
      moyen: "Wave (API)",
      plan,
      montant,
      statut: "en attente",
      // sessionId Wave stocké dans txId côté recherche webhook — voir
      // webhookWave ci-dessous, qui retrouve la transaction par
      // client_reference (= transactionId envoyé à Wave).
    });

    res.json({ paymentUrl, transactionId, sessionId });
  } catch (err) {
    console.error("Erreur initiation Wave :", err.message);
    res.status(500).json({ error: "Le paiement Wave n'a pas pu démarrer. Veuillez réessayer ou nous contacter." });
  }
};

// ════════════════════════════════════════════════════════════
//  POST /api/payment/wave/webhook — Notification Wave (public)
//  Appelé automatiquement par Wave quand un paiement aboutit ou
//  échoue (événement checkout.session.completed). Ne JAMAIS faire
//  confiance au corps de la requête seul : on vérifie d'abord la
//  signature HMAC-SHA256 (WAVE_WEBHOOK_SECRET), PUIS on revérifie le
//  statut auprès de l'API Wave avant d'activer quoi que ce soit —
//  même principe de défense en profondeur que webhookCinetPay.
//
//  Important : la vérification de signature a besoin du corps BRUT
//  de la requête (avant parsing JSON) — voir server.js, qui doit
//  exposer req.rawBody pour cette route spécifiquement.
// ════════════════════════════════════════════════════════════
exports.webhookWave = async (req, res) => {
  try {
    // Authentification selon la documentation Wave (docs.wave.com/webhook) : en-tête
    // Wave-Signature (« t=…,v1=… », HMAC-SHA256 de horodatage + corps brut) ou, à défaut,
    // Authorization: Bearer <secret partagé>. Le corps BRUT est obligatoire : sans lui, refus.
    if (!Wave.verifierSignatureWebhook(req.rawBody, req.headers["wave-signature"], req.headers["authorization"])) {
      console.error("Webhook Wave : signature invalide, requête ignorée.");
      return res.status(401).send("Signature invalide");
    }

    const evenement = req.body;
    if (evenement.type !== "checkout.session.completed") {
      return res.status(200).send("OK"); // événement non pertinent, ignoré sans erreur
    }

    const sessionId = evenement.data?.id;
    const clientReference = evenement.data?.client_reference;
    if (!sessionId || !clientReference) return res.status(400).send("Données manquantes");

    const transaction = await Transaction.findByTxId(clientReference);
    if (!transaction) return res.status(200).send("OK"); // transaction inconnue, on ignore silencieusement

    // Revérification systématique auprès de l'API Wave — jamais de
    // confiance aveugle dans le corps du webhook, même signé.
    const verification = await Wave.verifierSessionPaiement(sessionId);
    // La session confirmée par Wave doit porter la référence de CETTE transaction
    if (verification.clientReference && String(verification.clientReference).toUpperCase() !== String(clientReference).toUpperCase()) {
      console.error(`Webhook Wave : référence incohérente (${clientReference} ≠ ${verification.clientReference}), ignoré.`);
      return res.status(200).send("OK");
    }

    // Même défense en profondeur que webhookCinetPay : Wave confirme
    // lui-même le montant réellement payé (verification.montant), on
    // n'active le Premium que s'il correspond exactement au montant
    // attendu de la transaction (dérivé de PLANS à l'initiation).
    const montantConfirme = Number(verification.montant);
    const montantAttendu  = Number(transaction.montant);
    const montantCoherent = montantConfirme === montantAttendu;

    if (verification.succes && transaction.statut !== "validé") {
      if (!montantCoherent) {
        console.error(
          `Webhook Wave : montant incohérent pour la transaction ${transaction.id} ` +
          `(plan "${transaction.plan}", attendu ${montantAttendu} FCFA, Wave confirme ${montantConfirme} FCFA). ` +
          `Premium NON activé automatiquement — vérification manuelle requise.`
        );
        await Transaction.updateStatut(transaction.id, "à vérifier");
      } else {
        const { dureeJours } = PLANS[transaction.plan] || {};
        if (dureeJours) {
          const claimed = await Transaction.validerSiPasDejaValide(transaction.id);
          if (claimed) {
            try {
              const expiration = Wave.calculerExpiration(dureeJours);
              await User.setPremium(transaction.user_id, { premium: true, plan: transaction.plan, expire: expiration });
            } catch (e) {
              await Transaction.updateStatut(transaction.id, transaction.statut);
              throw e;
            }
          }
        }
      }
    } else if (!verification.succes) {
      await Transaction.updateStatutSiNonValide(transaction.id, "échoué");
    }

    res.status(200).send("OK");
  } catch (err) {
    console.error("Erreur webhook Wave :", err.message);
    res.status(200).send("OK"); // on renvoie 200 quoi qu'il arrive pour éviter les re-essais en boucle de Wave
  }
};

// ── Notifications de paiement du client connecté (dans le site) ─────────────
// GET /api/payment/mes-notifications : décisions récentes (validé / rejeté) pas encore vues.
exports.mesNotifications = async (req, res) => {
  try {
    const { query } = require("../config/database");
    const r = await query(
      `SELECT id, statut, COALESCE(service, 'Premium ' || plan) AS service, montant
         FROM transactions
        WHERE user_id = $1 AND notifier_client = TRUE AND statut IN ('validé', 'échoué')
        ORDER BY id DESC LIMIT 5`,
      [req.user.id]
    );
    res.json({ notifications: r.rows });
  } catch (e) { res.status(500).json({ error: "Erreur serveur." }); }
};

// POST /api/payment/mes-notifications/vues { ids: [..] } : marque comme vues (uniquement les siennes).
exports.notificationsVues = async (req, res) => {
  try {
    const { query } = require("../config/database");
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map((n) => parseInt(n, 10)).filter(Number.isInteger).slice(0, 20);
    if (ids.length) await query("UPDATE transactions SET notifier_client = FALSE WHERE user_id = $1 AND id = ANY($2::int[])", [req.user.id, ids]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Erreur serveur." }); }
};
