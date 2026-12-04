// ============================================================================
// FIREBASE ADMIN – Auth and push (Firebase); database + files on our server
// ============================================================================
// DATABASE_URL set → the database is PostgreSQL (pgstore.js), else Firestore.
// STORAGE_DIR set  → files are on this server's disk (diskstore.js), else the bucket.
// ============================================================================
// config.js must load first: it points the Admin SDK at the emulators
import config from "./config.js";
import fs from "fs";
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore, FieldValue as FirestoreFieldValue } from "firebase-admin/firestore";
import { Store, FieldValue as PgFieldValue } from "./pgstore.js";
import { DiskBucket } from "./diskstore.js";
import { getAuth } from "firebase-admin/auth";
import { getStorage } from "firebase-admin/storage";
import { getMessaging } from "firebase-admin/messaging";

function init() {
  if (getApps().length) return getApps()[0];
  const options = { projectId: config.projectId, storageBucket: config.storageBucket };
  if (!config.useEmulators) {
    // SERVICE_ACCOUNT_JSON (a Secret Manager secret in the cloud) or a key file path locally
    options.credential = process.env.SERVICE_ACCOUNT_JSON
      ? cert(JSON.parse(process.env.SERVICE_ACCOUNT_JSON))
      : config.serviceAccountPath && fs.existsSync(config.serviceAccountPath)
        ? cert(JSON.parse(fs.readFileSync(config.serviceAccountPath, "utf8")))
        : applicationDefault();
  }
  return initializeApp(options);
}

const app = init();

// Named database support: the production project uses a database called "default"
export const usingPostgres = !!config.databaseUrl;
export const db = usingPostgres
  ? new Store(config.databaseUrl)
  : config.firestoreDatabaseId && !config.useEmulators
    ? getFirestore(app, config.firestoreDatabaseId)
    : getFirestore(app);
db.settings({ ignoreUndefinedProperties: true });
export const FieldValue = usingPostgres ? PgFieldValue : FirestoreFieldValue;

export const auth = getAuth(app);
export const bucket = config.storageDir ? new DiskBucket(config.storageDir, { publicUrl: config.apiPublicUrl }) : getStorage(app).bucket();
export const messaging = () => getMessaging(app);

// Collection names in one place
export const C = {
  users: "users",
  contacts: "contacts", // contact details – admin + the user themselves only
  loginEvents: "loginEvents",
  meetings: "meetings",
  timetable: "timetable", // weekly Mon–Sun plan (reference only, separate from meetings)
  liveRooms: "liveRooms", // live class: room, people (waiting / in class), signals, chat
  recordings: "recordings", // class recordings (video in Storage under recordings/)
  scheduleRequests: "scheduleRequests",
  materials: "materials",
  materialOpens: "materialOpens",
  favourites: "favourites",
  lessons: "lessons",
  notes: "studentNotes",
  attendance: "attendance", // LEGACY weekly student self-report forms (read-only now)
  classAttendance: "classAttendance", // one teacher-submitted form per conducted class
  leaveRequests: "leaveRequests",
  sessions: "sessions", // academic sessions (dates, subjects/teachers, students)
  feePayments: "feePayments", // student fee PROOF per session (no payments are processed)
  demoRequests: "demoRequests", // website demo bookings → demo classes with a guest link
  teacherPayments: "teacherPayments", // teacher payment RECORDS per session (amount + proof entered by an admin)
  notifications: "notifications",
  pushTokens: "pushTokens",
  announcements: "announcements",
  announcementReads: "announcementReads",
  conversations: "conversations", // teacher–student chats (+ messages subcollection)
  messageFiles: "messageFiles", // chat attachments and when to delete them
  activity: "activityLogs",
  audit: "auditLogs",
  settings: "settings",
  fileBlobs: "fileBlobs", // documents/images, encrypted, in pieces (services/dbFiles.js)
};

// Nightly backups hold the records; the encrypted file pieces are left out (too large for a backup file)
export const BACKUP_COLLECTIONS = Object.values(C).filter((c) => c !== C.fileBlobs);
