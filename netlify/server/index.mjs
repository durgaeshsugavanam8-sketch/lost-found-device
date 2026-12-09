import { createHash, pbkdf2 as pbkdf2Callback, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { getDatabase } from "@netlify/database";

const pool = getDatabase().pool;
const pbkdf2 = promisify(pbkdf2Callback);
const COOKIE = "loop_session";
const SESSION_DAYS = 7;
const MAX_BODY = 850_000;
const MAX_IMAGE_BYTES = 350_000;
const PASSWORD_ROUNDS = 310_000;
const categories = new Set([
  "Wallets & cards", "Electronics", "Books & stationery", "Bottles & drinkware",
  "Clothing & accessories", "Keys & access cards", "Other",
]);
const stopwords = new Set("a an and are as at be been by for from had has have i in into is it its my of on or our the their this to was we with you your".split(" "));
const synonyms = {
  backpack: "bag", rucksack: "bag", handbag: "bag", purse: "wallet", earphones: "earbuds",
  headphones: "earbuds", spectacles: "glasses", eyeglasses: "glasses", flask: "bottle",
  thermos: "bottle", sneakers: "shoes", trainers: "shoes", jumper: "sweater", pullover: "sweater",
  cellphone: "phone", mobile: "phone", smartphone: "phone",
};
const locationAliases = {
  library: "library", commons: "commons", cafe: "commons", cafeteria: "commons",
  gym: "sports", fitness: "sports", pool: "sports", stadium: "sports",
  auditorium: "arts", theatre: "arts", theater: "arts", music: "arts",
  engineering: "engineering", science: "science", lab: "science",
  shuttle: "transport", bus: "transport", parking: "transport",
};

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const now = () => new Date();
const iso = (value = now()) => new Date(value).toISOString();
const id = () => randomBytes(16).toString("hex");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sameSecret = (left, right) => {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
};

async function transaction(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function normalizeTokens(value) {
  const tokens = String(value || "").toLocaleLowerCase("en").match(/[a-z0-9]+/g) || [];
  return new Set(tokens.filter((token) => token.length > 2 && !stopwords.has(token)).map((token) => synonyms[token] || token));
}

function overlapSimilarity(left, right) {
  const a = normalizeTokens(left);
  const b = normalizeTokens(right);
  if (!a.size || !b.size) return 0.25;
  const common = [...a].filter((token) => b.has(token)).length;
  const union = new Set([...a, ...b]).size;
  return Math.min(1, 0.58 * common / Math.max(1, union) + 0.42 * common / Math.max(1, Math.min(a.size, b.size)));
}

function locationSimilarity(left, right) {
  if (String(left).trim().toLocaleLowerCase("en") === String(right).trim().toLocaleLowerCase("en")) return 0.98;
  const a = normalizeTokens(left);
  const b = normalizeTokens(right);
  const aliasesA = new Set([...a].filter((token) => locationAliases[token]).map((token) => locationAliases[token]));
  const aliasesB = new Set([...b].filter((token) => locationAliases[token]).map((token) => locationAliases[token]));
  if ([...aliasesA].some((token) => aliasesB.has(token))) return 0.83;
  if ([...a].some((token) => b.has(token))) return 0.66;
  return 0.28;
}

function timeSimilarity(left, right) {
  const hours = Math.abs(new Date(left).getTime() - new Date(right).getTime()) / 3_600_000;
  if (hours <= 6) return 0.98;
  if (hours <= 24) return 0.86;
  if (hours <= 48) return 0.72;
  if (hours <= 96) return 0.54;
  if (hours <= 240) return 0.34;
  return 0.17;
}

function colorValue(value) {
  if (!value) return null;
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch { return null; }
  }
  return value;
}

function imageSimilarity(leftValue, rightValue) {
  const left = colorValue(leftValue);
  const right = colorValue(rightValue);
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== 3 || right.length !== 3) return null;
  const distance = Math.sqrt(left.reduce((sum, channel, index) => sum + (Number(channel) - Number(right[index])) ** 2, 0));
  return Math.max(0, 1 - distance / 441.67);
}

function scoreReports(lost, found) {
  const category = lost.category === found.category ? 1 : (lost.category === "Other" || found.category === "Other" ? 0.42 : 0.15);
  const details = overlapSimilarity(lost.title + " " + lost.public_description, found.title + " " + found.public_description);
  const place = locationSimilarity(lost.location, found.location);
  const timing = timeSimilarity(lost.occurred_at, found.occurred_at);
  const visual = imageSimilarity(lost.color_json, found.color_json);
  const score = visual === null
    ? category * 0.29 + details * 0.39 + place * 0.20 + timing * 0.12
    : category * 0.26 + details * 0.34 + place * 0.18 + timing * 0.12 + visual * 0.10;
  return {
    confidence: Math.round(score * 100),
    signals: {
      details: Math.round((category * 0.35 + details * 0.65) * 100),
      place: Math.round(place * 100),
      time: Math.round(timing * 100),
      visual: visual === null ? null : Math.round(visual * 100),
    },
  };
}

function cleanText(value, label, maximum, required = true) {
  const result = typeof value === "string" ? value.trim() : "";
  if (required && !result) throw new ApiError(400, label + " is required.");
  if ([...result].length > maximum) throw new ApiError(400, label + " must be " + maximum + " characters or fewer.");
  return result;
}

function parseDate(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new ApiError(400, "Enter a valid date and time.");
  return date;
}

function safeColor(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length !== 3) throw new ApiError(400, "The photo color information is invalid.");
  const color = value.map((channel) => {
    const number = Number(channel);
    if (!Number.isFinite(number)) throw new ApiError(400, "The photo color information is invalid.");
    return Math.max(0, Math.min(255, Math.trunc(number)));
  });
  return color;
}

function imageFromData(value) {
  if (!value) return { key: null, bytes: null };
  const match = typeof value === "string" && value.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) throw new ApiError(400, "Images must be submitted as a JPEG photo.");
  const bytes = Buffer.from(match[1], "base64");
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || bytes.subarray(0, 3).toString("hex") !== "ffd8ff") {
    throw new ApiError(400, "Choose a JPEG photo under 350 KB.");
  }
  return { key: id() + ".jpg", bytes };
}

async function passwordDigest(password) {
  const salt = randomBytes(16);
  const digest = await pbkdf2(password, salt, PASSWORD_ROUNDS, 32, "sha256");
  return "pbkdf2_sha256$" + PASSWORD_ROUNDS + "$" + salt.toString("hex") + "$" + digest.toString("hex");
}

async function passwordMatches(password, stored) {
  try {
    const [algorithm, roundsText, saltHex, digestHex] = stored.split("$", 4);
    const rounds = Number(roundsText);
    if (algorithm !== "pbkdf2_sha256" || !Number.isInteger(rounds) || rounds < 100_000 || rounds > 1_000_000) return false;
    const expected = Buffer.from(digestHex, "hex");
    const actual = await pbkdf2(password, Buffer.from(saltHex, "hex"), rounds, expected.length, "sha256");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function userPublic(user) {
  return { id: user.id, email: user.email, display_name: user.display_name, role: user.role, created_at: user.created_at };
}

function cookieToken(request) {
  const source = request.headers.get("cookie") || "";
  for (const part of source.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === COOKIE) return part.slice(index + 1).trim();
  }
  return null;
}

function sessionCookie(token, request, clear = false) {
  const parts = [COOKIE + "=" + token, "Path=/", "HttpOnly", "SameSite=Lax"];
  if (new URL(request.url).protocol === "https:") parts.push("Secure");
  parts.push(clear ? "Max-Age=0" : "Max-Age=" + SESSION_DAYS * 86_400);
  return parts.join("; ");
}

async function issueSession(client, userId) {
  const token = randomBytes(36).toString("base64url");
  const csrf = randomBytes(24).toString("base64url");
  const created = now();
  await client.query("DELETE FROM sessions WHERE expires_at < $1", [created]);
  await client.query(
    "INSERT INTO sessions(token_hash,user_id,csrf_token,expires_at,created_at) VALUES($1,$2,$3,$4,$5)",
    [sha256(token), userId, csrf, new Date(created.getTime() + SESSION_DAYS * 86_400_000), created],
  );
  return { token, csrf };
}

async function sessionFor(request) {
  const token = cookieToken(request);
  if (!token || token.length > 200) return null;
  const result = await pool.query(
    "SELECT s.token_hash,s.csrf_token,s.expires_at,u.id,u.email,u.display_name,u.role,u.created_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1",
    [sha256(token)],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (new Date(row.expires_at) <= now()) {
    await pool.query("DELETE FROM sessions WHERE token_hash=$1", [row.token_hash]);
    return null;
  }
  return { user: row, csrf: row.csrf_token, tokenHash: row.token_hash };
}

function requireSession(session) {
  if (!session) throw new ApiError(401, "Please sign in to continue.");
  return session.user;
}

function checkOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return;
  try {
    if (new URL(origin).host.toLowerCase() !== new URL(request.url).host.toLowerCase()) {
      throw new ApiError(403, "This request came from a different site.");
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(403, "This request came from a different site.");
  }
}

function requireCsrf(request, session) {
  const supplied = request.headers.get("x-csrf-token") || "";
  if (!session || !sameSecret(supplied, session.csrf)) throw new ApiError(403, "Refresh the page and try that action again.");
}

async function readJson(request) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength < 0 || contentLength > MAX_BODY) throw new ApiError(413, "That request is too large.");
  const contentType = request.headers.get("content-type") || "";
  if (request.body && !contentType.toLowerCase().includes("application/json")) throw new ApiError(415, "Requests must use JSON.");
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY) throw new ApiError(413, "That request is too large.");
  if (!text) return {};
  let result;
  try { result = JSON.parse(text); } catch { throw new ApiError(400, "The request body is not valid JSON."); }
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new ApiError(400, "The request body must be an object.");
  return result;
}

const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

function jsonResponse(value, status = 200, extra = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...securityHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra },
  });
}

function apiFailure(error) {
  if (error instanceof ApiError) return jsonResponse({ error: error.message }, error.status);
  if (error?.code === "23505") return jsonResponse({ error: "An account with that email already exists." }, 409);
  return jsonResponse({ error: "The server could not complete that request." }, 500);
}

async function addNotification(client, userId, message, kind = "update") {
  await client.query(
    "INSERT INTO notifications(id,user_id,message,kind,created_at) VALUES($1,$2,$3,$4,$5)",
    [id(), userId, message.slice(0, 240), kind, now()],
  );
}

async function loadReport(client, reportId) {
  const result = await client.query(
    "SELECT r.*,u.display_name AS reporter_name FROM reports r JOIN users u ON u.id=r.owner_id WHERE r.id=$1",
    [reportId],
  );
  return result.rows[0] || null;
}

async function reportPublic(client, row) {
  const statusResult = await client.query(
    "SELECT status FROM matches WHERE lost_report_id=$1 OR found_report_id=$1 ORDER BY created_at DESC LIMIT 1",
    [row.id],
  );
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    category: row.category,
    location: row.location,
    occurred_at: row.occurred_at,
    public_description: row.public_description,
    reporter_name: row.reporter_name || "Campus member",
    status: row.status,
    match_status: statusResult.rows[0]?.status || null,
    image_url: row.image_key ? "/uploads/" + row.image_key : null,
    created_at: row.created_at,
  };
}

async function matchPublic(client, match, user) {
  const lost = await loadReport(client, match.lost_report_id);
  const found = await loadReport(client, match.found_report_id);
  if (!lost || !found) return {};
  const canReview = user.role === "desk" || user.id === found.owner_id;
  const result = {
    id: match.id,
    confidence: match.confidence,
    signals: typeof match.signals_json === "string" ? JSON.parse(match.signals_json) : match.signals_json,
    status: match.status,
    question: match.question,
    claim_attempts: match.claim_attempts,
    pickup_location: match.pickup_location,
    created_at: match.created_at,
    lost: await reportPublic(client, lost),
    found: await reportPublic(client, found),
    viewer: { can_answer: user.id === lost.owner_id, can_review: canReview, can_complete: canReview },
  };
  if (canReview && match.status === "claim_submitted") {
    result.claim_answer = match.answer;
    result.answer_alignment = match.answer_alignment;
  }
  return result;
}

async function createMatches(client, report) {
  const opposite = report.type === "lost" ? "found" : "lost";
  const result = await client.query(
    "SELECT * FROM reports WHERE status='open' AND type=$1 AND owner_id<>$2 AND id<>$3 ORDER BY occurred_at DESC LIMIT 300",
    [opposite, report.owner_id, report.id],
  );
  const candidates = result.rows.map((candidate) => {
    const lost = report.type === "lost" ? report : candidate;
    const found = report.type === "found" ? report : candidate;
    return { ...scoreReports(lost, found), lost, found };
  }).filter((candidate) => candidate.confidence >= 44).sort((a, b) => b.confidence - a.confidence).slice(0, 5);
  const made = [];
  for (const candidate of candidates) {
    const matchId = id();
    const created = now();
    const question = candidate.found.verification_question || "What is one small detail that is not included in the public item description?";
    const inserted = await client.query(
      "INSERT INTO matches(id,lost_report_id,found_report_id,confidence,signals_json,status,question,created_at,updated_at) VALUES($1,$2,$3,$4,$5::jsonb,'suggested',$6,$7,$7) ON CONFLICT(lost_report_id,found_report_id) DO NOTHING RETURNING id",
      [matchId, candidate.lost.id, candidate.found.id, candidate.confidence, JSON.stringify(candidate.signals), question, created],
    );
    if (!inserted.rowCount) continue;
    await addNotification(client, candidate.lost.owner_id, "A possible match was found for " + candidate.lost.title + ". Review it and answer the private ownership question.", "match");
    await addNotification(client, candidate.found.owner_id, "A possible owner may have been found for your " + candidate.found.title + ".", "match");
    made.push({ id: matchId, confidence: candidate.confidence });
  }
  return made;
}

async function postAuth(request, path, body) {
  checkOrigin(request);
  const email = cleanText(body.email, "Email", 254).toLocaleLowerCase("en");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, "Enter a valid email address.");
  const password = typeof body.password === "string" ? body.password : "";
  if (path === "/api/register") {
    const displayName = cleanText(body.display_name, "Name", 80);
    if ([...displayName].length < 2) throw new ApiError(400, "Name must be at least 2 characters.");
    if ([...password].length < 12) throw new ApiError(400, "Use a password with at least 12 characters.");
    const signupCode = process.env.LOOP_SIGNUP_INVITE_CODE || "";
    if (signupCode && !sameSecret(body.invite_code || "", signupCode)) throw new ApiError(403, "A valid campus invite code is required to create an account.");
    let role = "member";
    const deskCode = process.env.LOOP_STAFF_INVITE_CODE || "";
    const suppliedDesk = String(body.desk_invite || "");
    if (suppliedDesk) {
      if (!deskCode || !sameSecret(suppliedDesk, deskCode)) throw new ApiError(403, "That staff invite code is not valid.");
      role = "desk";
    }
    const userId = id();
    const passwordHash = await passwordDigest(password);
    const session = await transaction(async (client) => {
      await client.query(
        "INSERT INTO users(id,email,display_name,password_hash,role,created_at) VALUES($1,$2,$3,$4,$5,$6)",
        [userId, email, displayName, passwordHash, role, now()],
      );
      const issued = await issueSession(client, userId);
      const userResult = await client.query("SELECT id,email,display_name,role,created_at FROM users WHERE id=$1", [userId]);
      return { ...issued, user: userResult.rows[0] };
    });
    return jsonResponse({ user: userPublic(session.user), csrf: session.csrf }, 201, { "Set-Cookie": sessionCookie(session.token, request) });
  }
  if (!password) throw new ApiError(400, "Password is required.");
  const found = await pool.query("SELECT * FROM users WHERE email=$1", [email]);
  const user = found.rows[0];
  if (!user || !(await passwordMatches(password, user.password_hash))) throw new ApiError(401, "Email or password is incorrect.");
  const session = await transaction(async (client) => ({
    ...await issueSession(client, user.id),
    user: (await client.query("SELECT id,email,display_name,role,created_at FROM users WHERE id=$1", [user.id])).rows[0],
  }));
  return jsonResponse({ user: userPublic(session.user), csrf: session.csrf }, 200, { "Set-Cookie": sessionCookie(session.token, request) });
}

async function getSummary(user) {
  const result = await pool.query(
    "SELECT (SELECT COUNT(*) FROM reports WHERE status='open') AS open_reports, (SELECT COUNT(*) FROM matches WHERE status='suggested') AS suggested_matches, (SELECT COUNT(*) FROM matches WHERE status='claim_submitted') AS pending_claims, (SELECT COUNT(*) FROM matches WHERE status='returned' AND updated_at >= $1) AS returned_this_week, (SELECT COUNT(*) FROM reports WHERE owner_id=$2 AND status='open') AS your_open_reports, (SELECT COUNT(*) FROM notifications WHERE user_id=$2 AND read_at IS NULL) AS unread_notifications",
    [new Date(now().getTime() - 7 * 86_400_000), user.id],
  );
  return Object.fromEntries(Object.entries(result.rows[0]).map(([key, value]) => [key, Number(value)]));
}

async function getReports() {
  const result = await pool.query(
    "SELECT r.*,u.display_name AS reporter_name FROM reports r JOIN users u ON u.id=r.owner_id WHERE r.status='open' ORDER BY r.created_at DESC LIMIT 300",
  );
  return Promise.all(result.rows.map((row) => reportPublic(pool, row)));
}

async function getMatches(user) {
  let result;
  if (user.role === "desk") {
    result = await pool.query("SELECT * FROM matches WHERE status<>'dismissed' ORDER BY CASE status WHEN 'claim_submitted' THEN 0 WHEN 'verified' THEN 1 ELSE 2 END, confidence DESC, created_at DESC LIMIT 300");
  } else {
    result = await pool.query(
      "SELECT m.* FROM matches m JOIN reports l ON l.id=m.lost_report_id JOIN reports f ON f.id=m.found_report_id WHERE (l.owner_id=$1 OR f.owner_id=$1) AND m.status<>'dismissed' ORDER BY CASE m.status WHEN 'claim_submitted' THEN 0 WHEN 'verified' THEN 1 ELSE 2 END, m.confidence DESC, m.created_at DESC LIMIT 300",
      [user.id],
    );
  }
  return Promise.all(result.rows.map((row) => matchPublic(pool, row, user)));
}

async function getNotifications(user) {
  const result = await pool.query("SELECT * FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 30", [user.id]);
  return { notifications: result.rows, unread: result.rows.filter((row) => !row.read_at).length };
}

async function postReport(user, body) {
  const type = body.type;
  if (type !== "lost" && type !== "found") throw new ApiError(400, "Choose whether the item was lost or found.");
  const title = cleanText(body.title, "Item name", 80);
  const category = cleanText(body.category, "Category", 40);
  if (!categories.has(category)) throw new ApiError(400, "Choose a category from the list.");
  const location = cleanText(body.location, "Campus location", 100);
  const description = cleanText(body.public_description, "Public description", 600);
  if ([...description].length < 10) throw new ApiError(400, "Add a few more details to the public description.");
  const occurredAt = parseDate(cleanText(body.occurred_at, "Date and time", 40));
  const timestamp = occurredAt.getTime();
  if (timestamp > now().getTime() + 15 * 60_000 || timestamp < now().getTime() - 365 * 86_400_000) {
    throw new ApiError(400, "Choose a date within the last year and not in the future.");
  }
  let question;
  let privateClue;
  if (type === "found") {
    question = cleanText(body.verification_question, "Ownership question", 240);
    privateClue = cleanText(body.private_clue, "Private answer clue", 300);
    if ([...privateClue].length < 3) throw new ApiError(400, "Add a private identifying detail for the owner to answer.");
  } else {
    question = "What is one identifying detail that is not in the public description? Please do not share passwords, full ID numbers, or payment information.";
    privateClue = "";
  }
  const color = safeColor(body.color);
  const image = imageFromData(body.image_data);
  const reportId = id();
  const created = now();
  const suggestions = await transaction(async (client) => {
    const inserted = await client.query(
      "INSERT INTO reports(id,owner_id,type,title,category,location,occurred_at,public_description,verification_question,private_clue,color_json,image_key,image_bytes,status,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,'open',$14) RETURNING *",
      [reportId, user.id, type, title, category, location, occurredAt, description, question, privateClue, color ? JSON.stringify(color) : null, image.key, image.bytes, created],
    );
    return createMatches(client, inserted.rows[0]);
  });
  const message = suggestions.length
    ? "Report saved. Loop found " + suggestions.length + " possible match" + (suggestions.length === 1 ? "" : "es") + " to review."
    : "Report saved. Loop will keep looking as new items are added.";
  return { status: 201, body: { report_id: reportId, suggestions, message } };
}

async function postMatchAction(user, path, body) {
  const route = path.match(/^\/api\/matches\/([a-f0-9]{32})\/(claim|review|complete|dismiss)$/);
  if (!route) throw new ApiError(404, "That endpoint was not found.");
  const [, matchId, action] = route;
  const result = await transaction(async (client) => {
    const matchResult = await client.query("SELECT * FROM matches WHERE id=$1 FOR UPDATE", [matchId]);
    const match = matchResult.rows[0];
    if (!match) throw new ApiError(404, "Match not found.");
    const lost = await loadReport(client, match.lost_report_id);
    const found = await loadReport(client, match.found_report_id);
    const staff = user.role === "desk";
    if (user.id !== lost.owner_id && user.id !== found.owner_id && !staff) throw new ApiError(403, "You are not part of this recovery.");

    if (action === "claim") {
      if (user.id !== lost.owner_id) throw new ApiError(403, "Only the person who reported the lost item can answer this question.");
      if (lost.status !== "open" || found.status !== "open") throw new ApiError(409, "One of these reports has already been closed.");
      if (match.status !== "suggested") throw new ApiError(409, "This match is not accepting an ownership answer.");
      if (match.claim_attempts >= 3) throw new ApiError(429, "This match has reached its verification attempt limit.");
      const answer = cleanText(body.answer, "Ownership answer", 300);
      if ([...answer].length < 3) throw new ApiError(400, "Add a little more detail to the ownership answer.");
      const alignment = Math.round(overlapSimilarity(answer, found.private_clue) * 100);
      await client.query("UPDATE matches SET status='claim_submitted',answer=$1,answer_alignment=$2,claim_attempts=claim_attempts+1,updated_at=$3 WHERE id=$4", [answer, alignment, now(), matchId]);
      await addNotification(client, found.owner_id, "A claimant answered the ownership question for " + found.title + ". Review their answer privately.", "claim");
      await addNotification(client, lost.owner_id, "Your ownership answer for " + lost.title + " was sent for review.", "claim");
      return { message: "Answer submitted for the item holder to review." };
    }

    if (action === "review") {
      if (!staff && user.id !== found.owner_id) throw new ApiError(403, "Only the person who reported the found item or a campus desk helper can review this answer.");
      if (match.status !== "claim_submitted") throw new ApiError(409, "There is no ownership answer waiting for review.");
      if (body.decision !== "accept" && body.decision !== "reject") throw new ApiError(400, "Choose whether the answer checks out.");
      if (body.decision === "accept") {
        if (lost.status !== "open" || found.status !== "open") throw new ApiError(409, "One of these reports has already been closed.");
        const pickup = cleanText(body.pickup_location, "Staffed pickup location", 120);
        await client.query("UPDATE matches SET status='verified',pickup_location=$1,reviewed_by=$2,updated_at=$3 WHERE id=$4", [pickup, user.id, now(), matchId]);
        await addNotification(client, lost.owner_id, "Your claim for " + lost.title + " was verified. Pickup is at " + pickup + ".", "verified");
        await addNotification(client, found.owner_id, "The owner of " + found.title + " was verified. Coordinate the staffed pickup.", "verified");
        return { message: "Owner verified. The pickup is ready to coordinate." };
      }
      const nextStatus = match.claim_attempts >= 3 ? "claim_closed" : "suggested";
      await client.query("UPDATE matches SET status=$1,answer=NULL,answer_alignment=NULL,reviewed_by=$2,updated_at=$3 WHERE id=$4", [nextStatus, user.id, now(), matchId]);
      await addNotification(client, lost.owner_id, nextStatus === "suggested" ? "That detail did not confirm the item. You may submit another private detail." : "The ownership check is closed. Please contact a campus desk helper.", "claim");
      return { message: "Review saved. The expected private detail was not shown." };
    }

    if (action === "complete") {
      if (!staff && user.id !== found.owner_id) throw new ApiError(403, "Only the item holder or a campus desk helper can complete the handoff.");
      if (match.status !== "verified") throw new ApiError(409, "Verify the owner before marking an item returned.");
      const updatedAt = now();
      await client.query("UPDATE matches SET status='returned',updated_at=$1 WHERE id=$2", [updatedAt, matchId]);
      await client.query("UPDATE reports SET status='closed' WHERE id IN ($1,$2)", [lost.id, found.id]);
      await client.query("UPDATE matches SET status='dismissed',updated_at=$1 WHERE id<>$2 AND (lost_report_id IN ($3,$4) OR found_report_id IN ($3,$4)) AND status NOT IN ('returned','dismissed')", [updatedAt, matchId, lost.id, found.id]);
      await addNotification(client, lost.owner_id, lost.title + " was marked as returned. We hope it is back where it belongs.", "returned");
      await addNotification(client, found.owner_id, "The handoff for " + found.title + " was recorded as complete.", "returned");
      return { message: "Handoff recorded. Thanks for helping it find its way home." };
    }

    if (match.status === "verified" || match.status === "returned") throw new ApiError(409, "A verified recovery cannot be dismissed.");
    await client.query("UPDATE matches SET status='dismissed',updated_at=$1 WHERE id=$2", [now(), matchId]);
    await addNotification(client, found.owner_id, "A suggested match was dismissed.", "update");
    if (lost.owner_id !== user.id) await addNotification(client, lost.owner_id, "A suggested match was dismissed.", "update");
    return { message: "Suggestion removed." };
  });
  return { ok: true, ...result };
}

async function handleRequest(request) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === "GET" && path === "/health") {
    await pool.query("SELECT 1");
    return jsonResponse({ status: "ok" });
  }
  if (request.method === "GET" && path === "/api/session") {
    const session = await sessionFor(request);
    return jsonResponse(session ? { user: userPublic(session.user), csrf: session.csrf } : { user: null, csrf: null });
  }
  if (path.startsWith("/api/") && request.method === "GET") {
    const user = requireSession(await sessionFor(request));
    if (path === "/api/summary") return jsonResponse(await getSummary(user));
    if (path === "/api/reports") return jsonResponse({ reports: await getReports() });
    if (path === "/api/matches") return jsonResponse({ matches: await getMatches(user) });
    if (path === "/api/notifications") return jsonResponse(await getNotifications(user));
    throw new ApiError(404, "That endpoint was not found.");
  }
  if (request.method === "GET" && path.startsWith("/uploads/")) {
    requireSession(await sessionFor(request));
    const key = decodeURIComponent(path.slice("/uploads/".length));
    if (!/^[a-f0-9]{32}\.jpg$/.test(key)) throw new ApiError(404, "Photo not found.");
    const result = await pool.query("SELECT image_bytes FROM reports WHERE image_key=$1 AND image_bytes IS NOT NULL", [key]);
    if (!result.rows[0]) throw new ApiError(404, "Photo not found.");
    return new Response(result.rows[0].image_bytes, {
      headers: { ...securityHeaders, "Content-Type": "image/jpeg", "Cache-Control": "private, no-store" },
    });
  }
  if (request.method === "POST") {
    const body = await readJson(request);
    if (path === "/api/register" || path === "/api/login") return postAuth(request, path, body);
    checkOrigin(request);
    const session = await sessionFor(request);
    const user = requireSession(session);
    requireCsrf(request, session);
    if (path === "/api/logout") {
      if (session) await pool.query("DELETE FROM sessions WHERE token_hash=$1", [session.tokenHash]);
      return jsonResponse({ ok: true }, 200, { "Set-Cookie": sessionCookie("", request, true) });
    }
    if (path === "/api/reports") {
      const result = await postReport(user, body);
      return jsonResponse(result.body, result.status);
    }
    if (path === "/api/notifications/read-all") {
      await pool.query("UPDATE notifications SET read_at=$1 WHERE user_id=$2 AND read_at IS NULL", [now(), user.id]);
      return jsonResponse({ ok: true });
    }
    return jsonResponse(await postMatchAction(user, path, body));
  }
  if (path.startsWith("/api/") || path.startsWith("/uploads/")) throw new ApiError(405, "This request method is not supported.");
  throw new ApiError(404, "Page not found.");
}

export default async function handler(request) {
  try {
    return await handleRequest(request);
  } catch (error) {
    return apiFailure(error);
  }
}
