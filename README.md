# Loop — Campus Lost & Found

Loop is a working, full-stack MVP for a university campus. Members create accounts, submit real lost and found reports, receive match notifications, answer private ownership questions, and coordinate pickup through the recovery desk. The server persists data in SQLite; this is no longer a static sample-data prototype.

## Chosen vertical

**Educational institutions:** a university campus with students, library and facilities desks, and campus volunteers.

## Run locally

Requirements: Python 3.10 or newer. The app uses only Python's standard library; there is no `pip install`, npm, API key, or build step.

1. Open this project folder in VS Code (the folder containing `server.py`).
2. Open **Terminal → New Terminal**.
3. Start the server:

   ```powershell
   python server.py
   ```

4. Open [http://127.0.0.1:8000](http://127.0.0.1:8000) in your browser.
5. Create an account, then submit a lost or found report.

Use the **Run Loop** task from VS Code's **Terminal → Run Task** menu if you prefer. Stop the server with `Ctrl+C`. Don't use Live Server for this build: its separate port would bypass the backend and its same-origin protections.

## Try the complete recovery flow

1. Sign in as a member and submit a **found item**. Add a public description, an ownership question, and the expected answer clue. Keep that clue private.
2. Open a second browser or private window, create another account, and submit the corresponding **lost item**. Use a similar category, description, location, and time.
3. Loop creates a scored suggestion and sends in-app notifications to both account holders.
4. The person who reported the lost item answers the found report's private question.
5. Sign in as the finder. Review the answer and its text-overlap hint. A person decides whether it confirms ownership.
6. Set a staffed pickup point, verify the owner, then record the handoff as returned.

For desk-helper tools, copy `.env.example` to `.env`, set a private `LOOP_STAFF_INVITE_CODE`, restart the server, then use that code in the optional **Desk helper invite** field during account creation. To restrict all account creation, set `LOOP_SIGNUP_INVITE_CODE` too. `.env` and all app data are excluded from Git.

## Matching and workflow

- New reports are compared with open reports of the opposite type from other accounts.
- The explainable score weighs category, normalized description overlap (including a small synonym map), campus location, time proximity, and average photo color when a photo is supplied.
- The app shows the score and signal breakdown so people can review suggestions. Scores are leads, not proof of ownership.
- A found report's verification question and expected answer clue are private. A claim answer is visible only to the finder who reviews it and desk helpers.
- Finder or desk-helper approval is required before pickup is coordinated. A returned handoff closes both reports.
- In-app notifications are stored in SQLite. The app does not send email, SMS, or push messages.

## Data and security

- SQLite data and uploaded photos are written to `data/`; that directory is ignored by Git so private records aren't committed with the source.
- Passwords are stored as PBKDF2-SHA256 hashes. Session cookies are HTTP-only and same-site; state-changing requests require a CSRF token and same-origin requests.
- Report lists omit email addresses and private verification clues. Images require a signed-in session and are normalized to JPEG in the browser before upload.
- By default, the server binds to `127.0.0.1` for local use. For a shared deployment, use HTTPS, a persistent private data volume, invite-only registration, backups, and a production-grade Python server/reverse proxy. The built-in HTTP server is intended for a local MVP and evaluation demo, not direct public production hosting.
- This build uses local, explainable matching heuristics and an image-color cue; it does not call a hosted AI or computer-vision model. Email delivery, campus SSO, moderation tools, and cross-campus tenancy need to be added before a real institution-wide launch.

## Docker

```sh
docker build -t loop-campus .
docker run --rm -p 8000:8000 -v loop-data:/app/data loop-campus
```

Then open [http://127.0.0.1:8000](http://127.0.0.1:8000). Set invite codes through Docker environment variables for a shared demo.

## Put the site on the internet (Render)

The repo includes `render.yaml` for a public Render web service. To use it:

1. Create a **public, single-branch GitHub repository** from the files in this project folder and push the `main` branch.
2. In Render, choose **New → Blueprint**, connect that GitHub repository, and apply the included `render.yaml`.
3. Supply a private campus signup invite code when prompted. Render generates the desk-helper invite code; view it in the service's environment settings to give it to campus staff.
4. Wait for the deploy to finish, then open the public `onrender.com` URL Render shows for the service.

The Blueprint selects Singapore, checks `/health`, gates signup, and mounts persistent storage at `/app/data`, so SQLite records and photos survive redeploys. It uses Render's smallest paid web-service plan and a 1 GB persistent disk. Render's free web services cannot attach persistent disks, and their local file changes disappear on redeploy. See [Render's deployment docs](https://render.com/docs/web-services), [persistent disk docs](https://render.com/docs/disks), and [current pricing](https://render.com/pricing) before applying the Blueprint.

This public deployment is a small, single-instance MVP. Keep signup invite-only and use synthetic reports for a challenge demo. Real campus use needs a security review, verified campus accounts, a production application server, managed backups, and an agreed retention policy.

## Publish the source on GitHub

Create an empty **public** repository, then run these commands from this project folder. The app's database, photos, and `.env` file are ignored, keeping the repository small and free of local records.

```sh
git init -b main
git add .
git commit -m "Build Loop campus lost and found"
git remote add origin https://github.com/YOUR-USERNAME/YOUR-REPOSITORY.git
git push -u origin main
```

The project fits on one branch. Don't add the `data/` directory or real reports to the public repository.
