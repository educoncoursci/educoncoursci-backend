// ============================================================
//  middleware/upload.js
//  Configuration Multer pour l'upload de fichiers (PDF, vidéos,
//  photos).
//
//  Deux modes, choisis automatiquement :
//  - Cloudinary configuré (CLOUDINARY_*) → stockage PERMANENT,
//    les fichiers survivent aux redéploiements. Recommandé.
//    Implémenté directement avec le SDK officiel Cloudinary
//    (upload_stream), sans passer par un paquet tiers de storage
//    Multer — ces paquets (multer-storage-cloudinary et ses forks)
//    ont des dépendances figées sur d'anciennes versions de
//    Cloudinary/Multer qui provoquent des conflits npm ERESOLVE.
//    L'appel direct au SDK est plus simple et plus robuste.
//  - Sinon → disque local (ancien comportement). ⚠️ Le disque de
//    la plupart des hébergeurs (dont Render) est éphémère — un
//    fichier stocké ainsi est perdu au prochain redéploiement,
//    sauf volume persistant configuré. C'est pourquoi le lien
//    YouTube reste la méthode recommandée pour les vidéos, et
//    pourquoi Cloudinary est recommandé pour PDF/photos.
// ============================================================

const multer = require("multer");
const path   = require("path");
const fs     = require("fs");
const { cloudinary, cloudinaryConfigure } = require("../config/cloudinary");

// ── Stockage disque local (fallback si Cloudinary absent) ─────
function creerStorageDisque({ dossier }) {
  const uploadDir = path.join(__dirname, `../uploads/${dossier}`);
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }

  return multer.diskStorage({
    destination: (req, file, cb) => {
      cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
      // L'extension vient du type de fichier ACCEPTÉ, jamais du nom envoyé :
      // un fichier « image » nommé photo.html serait sinon servi comme page web.
      const ext      = EXTENSIONS_PAR_TYPE[file.mimetype] || "";
      const baseName = path.basename(file.originalname, path.extname(file.originalname))
        .replace(/[^a-zA-Z0-9-_]/g, "_")
        .substring(0, 60);
      const fileName = `${Date.now()}_${require("crypto").randomBytes(8).toString("hex")}_${baseName}${ext}`; // suffixe aléatoire : impossible à deviner
      cb(null, fileName);
    },
  });
}

// ── Fabrique générique : mémoire (→ Cloudinary) ou disque selon la config ──
// Extensions sûres associées aux types de fichiers autorisés
const EXTENSIONS_PAR_TYPE = {
  "application/pdf": ".pdf",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-m4v": ".m4v",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

function creerUploadeur({ dossier, mimetypesAutorises, messageErreur, maxSizeMb }) {
  // Si Cloudinary est configuré, Multer garde le fichier en mémoire
  // (buffer) le temps de la requête ; on l'enverra ensuite nous-même
  // à Cloudinary via envoyerVersCloudinary() dans le contrôleur.
  // Sinon, on écrit directement sur le disque comme avant.
  const storage = cloudinaryConfigure()
    ? multer.memoryStorage()
    : creerStorageDisque({ dossier });

  const fileFilter = (req, file, cb) => {
    if (mimetypesAutorises.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error(messageErreur), false);
    }
  };

  const maxSize = maxSizeMb * 1024 * 1024;

  return multer({ storage, fileFilter, limits: { fileSize: maxSize } });
}

// ── Upload PDF (documents) ─────────────────────────────────────
const upload = creerUploadeur({
  dossier: "pdf",
  mimetypesAutorises: ["application/pdf"],
  messageErreur: "Seuls les fichiers PDF sont acceptés.",
  maxSizeMb: parseInt(process.env.MAX_FILE_SIZE_MB) || 20,
});

// ── Upload Photo de profil ──────────────────────────────────
const uploadPhoto = creerUploadeur({
  dossier: "photos",
  mimetypesAutorises: ["image/jpeg", "image/png", "image/webp"],
  messageErreur: "Formats acceptés : JPG, PNG, WebP.",
  maxSizeMb: parseInt(process.env.MAX_PHOTO_SIZE_MB) || 5,
});

// ── Envoi effectif vers Cloudinary (appelé depuis le contrôleur) ──
// À utiliser uniquement quand cloudinaryConfigure() est vrai (donc
// que req.file vient de multer.memoryStorage() et a un .buffer).
// resourceType : "raw" (PDF), "video" ou "image".
function envoyerVersCloudinary(fichier, { dossier, resourceType }) {
  return new Promise((resolve, reject) => {
    const flux = cloudinary.uploader.upload_stream(
      {
        folder: `educoncoursci/${dossier}`,
        resource_type: resourceType,
        public_id: `${Date.now()}_${path
          .basename(fichier.originalname, path.extname(fichier.originalname))
          .replace(/[^a-zA-Z0-9-_]/g, "_")
          .substring(0, 60)}`,
      },
      (err, resultat) => {
        if (err) return reject(err);
        resolve(resultat);
      },
    );
    flux.end(fichier.buffer);
  });
}

// ── Contrôle du VRAI contenu du fichier (signature d'octets) ──
// Le type annoncé par le navigateur peut être falsifié : on lit les premiers
// octets pour vérifier que le fichier est bien un PDF / JPG / PNG / WebP / vidéo.
const SIGNATURES = {
  "application/pdf": (b) => b.slice(0, 4).toString("latin1") === "%PDF",
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/png": (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/webp": (b) => b.slice(0, 4).toString("latin1") === "RIFF" && b.slice(8, 12).toString("latin1") === "WEBP",
  "video/mp4": (b) => b.slice(4, 8).toString("latin1") === "ftyp",
  "video/quicktime": (b) => b.slice(4, 8).toString("latin1") === "ftyp",
  "video/x-m4v": (b) => b.slice(4, 8).toString("latin1") === "ftyp",
  "video/webm": (b) => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3,
};

function lireDebut(fichier) {
  if (fichier.buffer) return fichier.buffer.slice(0, 16);
  if (!fichier.path) return null;
  const fd = fs.openSync(fichier.path, "r");
  try {
    const b = Buffer.alloc(16);
    fs.readSync(fd, b, 0, 16, 0);
    return b;
  } finally {
    fs.closeSync(fd);
  }
}

function verifierContenuFichier(req, res, next) {
  const fichiers = req.file ? [req.file] : Object.values(req.files || {}).flat();
  for (const f of fichiers) {
    let ok = true;
    try {
      const verif = SIGNATURES[f.mimetype];
      const debut = lireDebut(f);
      ok = !verif || (debut && verif(debut));
    } catch (e) {
      ok = false;
    }
    if (!ok) {
      fichiers.forEach((x) => { if (x.path) fs.unlink(x.path, () => {}); });
      return res.status(400).json({ error: "Le contenu du fichier ne correspond pas à son format. Envoyez un vrai fichier." });
    }
  }
  next();
}

// ── Gestion des erreurs Multer (partagée) ──────────────────────
const handleUploadError = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({
        error: `Fichier trop lourd. Maximum : ${process.env.MAX_FILE_SIZE_MB || 20} MB (PDF) / ${process.env.MAX_VIDEO_SIZE_MB || 200} MB (vidéo).`,
      });
    }
    return res.status(400).json({ error: err.message });
  }
  if (err) {
    return res.status(400).json({ error: err.message });
  }
  next();
};

module.exports = {
  upload,
  uploadPhoto,
  handleUploadError,
  verifierContenuFichier,
  envoyerVersCloudinary,
  cloudinaryConfigure,
};
