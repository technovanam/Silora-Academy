// ============================================================================
// PORTAL CONFIGURATION (all values come from environment variables)
// See backend/.env.example for descriptions.
// ============================================================================

const bool = (v, def = false) => (v === undefined || v === "" ? def : ["1", "true", "yes", "on"].includes(String(v).toLowerCase()));
const num = (v, def) => (v === undefined || v === "" || Number.isNaN(Number(v)) ? def : Number(v));

const useEmulators = bool(process.env.USE_FIREBASE_EMULATORS, true);

// When running against the local Firebase Emulator Suite, the Admin SDK finds the
// emulators through these variables. Set them before firebase-admin initialises.
if (useEmulators) {
  process.env.FIRESTORE_EMULATOR_HOST ||= "127.0.0.1:8085";
  process.env.FIREBASE_AUTH_EMULATOR_HOST ||= "127.0.0.1:9099";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST ||= "127.0.0.1:9199";
}

// The secret that signs file links. In the cloud (K_SERVICE set) the server refuses to
// start without a real one, so links can never be signed with a guessable default.
const DEV_FILE_SECRET = "dev-only-change-me-file-token-secret";
function fileTokenSecret() {
  const v = process.env.FILE_TOKEN_SECRET || "";
  if (v && v !== DEV_FILE_SECRET && v.length >= 16) return v;
  if (process.env.K_SERVICE) throw new Error("FILE_TOKEN_SECRET is missing or too short (min 16 characters). Set it with scripts/set-secrets.sh before deploying.");
  if (!useEmulators) console.warn("⚠️  FILE_TOKEN_SECRET is not set (or too short) – using a development value. Set a long random value before going live.");
  return v || DEV_FILE_SECRET;
}

export const config = {
  useEmulators,
  projectId: process.env.FIREBASE_PROJECT_ID || "demo-silora",
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET || `${process.env.FIREBASE_PROJECT_ID || "demo-silora"}.appspot.com`,
  // Path to a service-account JSON (only needed for a real Firebase project)
  serviceAccountPath: process.env.GOOGLE_APPLICATION_CREDENTIALS || "",
  // Firestore database id ("(default)" unless the project uses a named database)
  firestoreDatabaseId: process.env.FIRESTORE_DATABASE_ID || "",
  // Own server: the database in PostgreSQL and files on disk (Firebase is then used only for sign-in and push)
  databaseUrl: process.env.DATABASE_URL || "",
  storageDir: process.env.STORAGE_DIR || "",
  // Web API key – used by the backend to verify passwords through the Auth REST API
  webApiKey: process.env.FIREBASE_WEB_API_KEY || "demo-api-key",

  portalUrl: (process.env.PORTAL_URL || "http://localhost:5173").replace(/\/$/, ""),
  apiPublicUrl: (process.env.API_PUBLIC_URL || `http://localhost:${process.env.PORT || 5000}`).replace(/\/$/, ""),
  timezone: process.env.APP_TIMEZONE || "Asia/Kolkata",

  // Secret used to sign short-lived file links (materials, backups)
  fileTokenSecret: fileTokenSecret(),
  fileTokenTtlSec: num(process.env.FILE_TOKEN_TTL_SEC, 15 * 60),

  // Uploads
  maxMaterialMb: num(process.env.MAX_MATERIAL_MB, 50),
  // Files sent in Messages: max size and how long they are kept
  maxMessageFileMb: num(process.env.MAX_MESSAGE_FILE_MB, 25),
  messageFileRetentionDays: num(process.env.MESSAGE_FILE_RETENTION_DAYS, 7),
  // Optional ClamAV daemon for malware scanning (open source). Leave empty to skip.
  clamdHost: process.env.CLAMD_HOST || "",
  clamdPort: num(process.env.CLAMD_PORT, 3310),

  // Most students in one class
  maxClassSize: num(process.env.MAX_CLASS_SIZE, 30),

  // Storage (Firebase Storage bucket). STORAGE_TOTAL_GB is the space the portal plans
  // for – the bucket's no-cost allowance is 5 GB; going over is billed, not blocked.
  //  • recordings: at most RECORDING_STORAGE_CAP_GB (no new recording starts beyond it),
  //    each kept RECORDING_RETENTION_DAYS after the class
  //  • learning materials: everything that's left (total − recordings − other files);
  //    materials are never deleted automatically
  storageTotalGb: num(process.env.STORAGE_TOTAL_GB, 5),
  recordingRetentionDays: num(process.env.RECORDING_RETENTION_DAYS, 30),
  recordingStorageCapGb: num(process.env.RECORDING_STORAGE_CAP_GB, 1),
  // Each student's "My recordings" library holds up to this much; recordings that
  // don't fit wait until the student deletes older ones
  studentRecordingQuotaGb: num(process.env.STUDENT_RECORDING_QUOTA_GB, 1),
  // Documents and images are kept encrypted in the database (Firestore), not in the bucket.
  // Firestore's no-cost allowance is 1 GiB for EVERYTHING in it, so files get at most this much
  dbFilesCapGb: num(process.env.DB_FILES_CAP_GB, 0.7),

  // Email goes out through SMTP (backend/mailer.js)
  mailFrom: process.env.MAIL_FROM || process.env.PORTAL_MAIL_FROM || `Silora Academy <${process.env.MAIL_USER || "info@siloraacademy.com"}>`,

  // Login aliases: an email at the left domain signs into the account at the right one
  // (e.g. info@siloraacademy.in → info@siloraacademy.com). "a=b,c=d"
  emailDomainAliases: Object.fromEntries(
    (process.env.EMAIL_DOMAIN_ALIASES ?? "siloraacademy.in=siloraacademy.com")
      .split(",")
      .map((p) => p.split("=").map((s) => s.trim().toLowerCase()))
      .filter(([from, to]) => from && to)
  ),

  // Run scheduled jobs (reminders, publishing, cleanup, backups) in this process
  enableJobs: bool(process.env.ENABLE_JOBS, true),
};

export default config;
