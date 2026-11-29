# Silora Academy – Backend API

Express server for the Silora Academy website and learning portal.

- **Website forms** (`server.js`): contact, demo booking and tutor application, emailed through the academy's SMTP mailbox (`mailer.js`).
- **Portal API** (`portal/`): everything under `/api/portal` – accounts, classes, live classroom, recordings, materials, attendance, sessions, fees, messages, notifications. Data lives in Firebase (Auth, Firestore, Storage) and is reached only through this API.

## Local development

```bash
cp .env.example .env          # fill in values (see comments in the file)
npm install
bash ../start-emulators.sh    # Firebase emulators (USE_FIREBASE_EMULATORS=true)
npm run seed                  # test accounts and data (emulators only)
npm run dev                   # http://localhost:5000
```

Scripts that should hit the real project must load `.env` explicitly:
`node --env-file=.env scripts/<script>.js`.

## Production

Hosted on Firebase (project `silora-academy`): the site on Hosting, this API as Cloud Functions in `asia-south1`.

```bash
bash scripts/set-secrets.sh                                   # once, or when a secret changes
cd ../frontend && npm run build && cd ..
firebase deploy --config firebase.prod.json --project silora-academy
```

`scripts/build-api.mjs` packages the API into `deploy/api` automatically before a functions deploy.

## Scripts

| Script | Purpose |
|---|---|
| `npm run seed` | Test data for the emulators (refuses a real project) |
| `npm run create-admin` | Create a super admin and print a set-password link |
| `scripts/set-secrets.sh` | Copy secrets from `.env` into Google Secret Manager |
| `scripts/build-api.mjs` | Build the Cloud Functions bundle |
