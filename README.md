# Loop — Campus Lost & Found

Loop is a full-stack lost-and-found app for a university campus. Members can report lost or found belongings, review explainable match suggestions, answer private ownership questions, and coordinate a staffed handoff.

## Chosen vertical

**Educational institutions:** one campus community with students, facilities staff, and desk helpers.

## How it works

- A report records item type, category, public description, campus location, time, and an optional photo.
- When a report is submitted, Loop compares it with recent open reports of the opposite type from other accounts. It scores category, description overlap and synonyms, location, time, and an optional broad photo-color cue. The score and signals explain why a suggestion appeared.
- A person who reported the lost item answers the finder’s private question. Only the finder and desk helpers can review that answer. A person must verify ownership; a similarity score is never proof.
- Once verified, both parties coordinate pickup at a staffed location and record the handoff. In-app notifications keep the participants informed.

## Deploy to Netlify

The Netlify version uses Netlify Server (Node.js 24) and Netlify Database (Postgres). The database migration is in `netlify/database/migrations/`; it creates persistent accounts, sessions, reports, matches, notifications, and photo storage. Only files in `public/` are published, so local `data/` files and server source are not exposed as website assets.

1. Sign in to [Netlify](https://app.netlify.com/) and choose **Add new project → Import an existing project → GitHub**.
2. Connect GitHub when Netlify asks, then select `durgaeshsugavanam8-sketch/lost-found-device` and the `main` branch.
3. Use the repository root as the base directory, leave the build command blank, and set the publish directory to `public`.
4. Deploy. Netlify detects `netlify/server/index.mjs`, installs `@netlify/database`, provisions the database, and applies the migration during deployment.
5. Open the Netlify-provided `*.netlify.app` address. The `/health` endpoint reports whether the server and database are available.
6. To use your own `.com`, open **Domain management → Add a domain** for the project and follow the DNS records Netlify shows. The domain name and access to its DNS settings are needed for this step.

The project is configured for Netlify’s Free plan. Free includes 300 monthly credits with a hard limit and no automatic recharge; sites pause if the limit is reached. Netlify Server is currently in Early Access and allows one running instance on the Free plan. See [Netlify pricing](https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/credit-based-pricing-plans/) and [Netlify Server limits](https://docs.netlify.com/build/server/limits/).

For a small public demo, use synthetic reports. Before inviting a campus community, set `LOOP_SIGNUP_INVITE_CODE` in Netlify’s environment variables to restrict new accounts and share the code privately. An optional `LOOP_STAFF_INVITE_CODE` grants desk-helper tools. Never put these codes in GitHub.

## Run locally

Requirements: Python 3.10 or newer. The local version uses Python’s standard library and SQLite; it does not need an API key or Python package installation.

```powershell
python server.py
```

Open [http://127.0.0.1:8000](http://127.0.0.1:8000). Stop the server with `Ctrl+C`. Use the **Run Loop** task in VS Code or open **Terminal → New Terminal** to run the command. Don’t use Live Server because it bypasses the API.

The local Python API and the Netlify Node/Postgres API implement the same browser workflow. Local SQLite records and photos stay in ignored `data/`; they are not copied to Netlify or committed to Git.

## Security and assumptions

- This MVP assumes one campus workspace, not a multi-campus tenant system.
- Passwords use PBKDF2-SHA256. Sessions use HTTP-only, same-site cookies, expire after seven days, and require a CSRF token for state-changing requests.
- Public report fields omit email addresses and private verification clues. Photos are served only to signed-in accounts. Claim answers are limited to the involved finder and desk helpers.
- Match scoring uses local heuristics, not an external AI service. Email, SMS, push notifications, campus SSO, moderation, and a retention/deletion policy are not included.
- Netlify hosting and database usage are governed by the account’s current plan limits. The code is an evaluation/demo MVP, not a security-reviewed institutional service.
