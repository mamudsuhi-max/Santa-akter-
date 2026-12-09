import "dotenv/config";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import pino from "pino";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { createClient } from "@supabase/supabase-js";

const app = express();
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "16kb" }));
app.use(express.static("public", { dotfiles: "deny", index: false }));

// QR/session status and bearer-link responses must never be cached.
app.use("/api", (_req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  next();
});

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const ADMIN_SECRET_KEY = process.env.ADMIN_SECRET_KEY;
const DEFAULT_NAME = process.env.PROFILE_NAME || "Santa Akter";
const PROFILE_SUBTITLE = process.env.PROFILE_SUBTITLE || "WhatsApp Account";
const PROFILE_IMAGE_URL = process.env.PROFILE_IMAGE_URL || "/santa-akter.jpg";
const AUTH_BASE_DIR = path.resolve(process.env.AUTH_BASE_DIR || "./auth_sessions");
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
}
if (!ADMIN_SECRET_KEY || ADMIN_SECRET_KEY.length < 32) {
  throw new Error("ADMIN_SECRET_KEY must be set and at least 32 characters");
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

fs.mkdirSync(AUTH_BASE_DIR, { recursive: true });
const activeSessions = new Map();
const createLimiter = rateLimit({ windowMs: 60_000, limit: 5, standardHeaders: "draft-7", legacyHeaders: false });
const statusLimiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: "draft-7", legacyHeaders: false });

function isExpired(value) {
  return Date.now() >= new Date(value).getTime();
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[ch]));
}

async function markExpiredInDb(sessionId) {
  await supabase.from("whatsapp_qr_sessions")
    .update({ status: "expired" })
    .eq("id", sessionId)
    .eq("status", "pending");
}

function cleanupSocket(token) {
  const entry = activeSessions.get(token);
  if (entry?.sock) {
    try { entry.sock.end(undefined); } catch {}
  }
  activeSessions.delete(token);
}

async function startBaileysForSession(session) {
  const token = session.session_token;
  if (isExpired(session.expires_at) || session.status !== "pending") return;
  cleanupSocket(token);

  const authDir = path.join(AUTH_BASE_DIR, token);
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();
  const stateObj = {
    qrDataUrl: null,
    status: "pending",
    linkedJid: null,
    expiresAt: session.expires_at,
    sock: null,
    starting: false,
  };
  activeSessions.set(token, stateObj);

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["SantaAkter24h", "Chrome", "120.0.0"],
  });

  stateObj.sock = sock;
  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async ({ qr, connection, lastDisconnect }) => {
    if (isExpired(session.expires_at)) {
      stateObj.status = "expired";
      stateObj.qrDataUrl = null;
      await markExpiredInDb(session.id);
      cleanupSocket(token);
      return;
    }

    if (qr && stateObj.status === "pending") {
      stateObj.qrDataUrl = await QRCode.toDataURL(qr, { width: 270, margin: 2 });
    }

    if (connection === "open") {
      const userJid = sock.user?.id || "linked_whatsapp_account";
      stateObj.status = "linked";
      stateObj.linkedJid = userJid;
      stateObj.qrDataUrl = null;
      await supabase.from("whatsapp_qr_sessions")
        .update({
          status: "linked",
          linked_jid: userJid,
          linked_at: new Date().toISOString(),
        })
        .eq("id", session.id);
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reconnect = statusCode !== DisconnectReason.loggedOut &&
        !isExpired(session.expires_at) && stateObj.status === "pending";
      if (reconnect) {
        setTimeout(() => {
          startBaileysForSession(session).catch(err => console.error("Reconnect failed:", err.message));
        }, 2000);
      } else {
        cleanupSocket(token);
      }
    }
  });
}

app.get("/health", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ status: "ok", service: "Santa Akter QR Server" });
});

app.post("/api/create-24h-qr", createLimiter, async (req, res) => {
  try {
    if (!safeEqual(req.get("x-admin-secret"), ADMIN_SECRET_KEY)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const cleanName = typeof req.body?.userName === "string" && req.body.userName.trim().length >= 2
      ? req.body.userName.trim().slice(0, 80)
      : DEFAULT_NAME;

    const { data: oldPending, error: findError } = await supabase
      .from("whatsapp_qr_sessions")
      .select("id, session_token")
      .eq("user_name", cleanName)
      .eq("status", "pending");
    if (findError) throw findError;

    for (const old of oldPending || []) cleanupSocket(old.session_token);
    if (oldPending?.length) {
      const { error } = await supabase.from("whatsapp_qr_sessions")
        .update({ status: "expired" })
        .in("id", oldPending.map(row => row.id));
      if (error) throw error;
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
    const sessionToken = crypto.randomBytes(32).toString("hex");

    const { data: created, error } = await supabase
      .from("whatsapp_qr_sessions")
      .insert({
        user_name: cleanName,
        session_token: sessionToken,
        status: "pending",
        created_at: now.toISOString(),
        expires_at: expiresAt.toISOString(),
      })
      .select()
      .single();
    if (error) throw error;

    await startBaileysForSession(created);
    res.set("Cache-Control", "no-store");
    return res.status(201).json({
      message: "24-hour session created. The WhatsApp QR itself may rotate/expire sooner.",
      userName: created.user_name,
      sessionToken,
      createdAt: created.created_at,
      expiresAt: created.expires_at,
      liveQrPageUrl: `${BASE_URL}/qr/${sessionToken}`,
    });
  } catch (err) {
    console.error("Create session failed:", err);
    return res.status(500).json({ error: "Failed to create QR session" });
  }
});

app.get("/api/qr-status/:token", statusLimiter, async (req, res) => {
  try {
    const token = req.params.token;
    if (!/^[a-f0-9]{64}$/.test(token)) {
      return res.status(404).json({ expired: true, status: "expired", message: "QR Link Expired" });
    }

    const { data: session, error } = await supabase
      .from("whatsapp_qr_sessions")
      .select("id,user_name,session_token,status,linked_jid,expires_at")
      .eq("session_token", token)
      .maybeSingle();

    if (error || !session) {
      return res.status(404).json({ expired: true, status: "expired", message: "QR Link Expired" });
    }
    if (isExpired(session.expires_at) || session.status === "expired") {
      await markExpiredInDb(session.id);
      cleanupSocket(token);
      return res.status(410).json({ expired: true, status: "expired", message: "QR Link Expired" });
    }
    if (session.status === "linked") {
      return res.json({
        expired: false, status: "linked", message: "WhatsApp Device Linked",
        userName: session.user_name, linkedJid: session.linked_jid, expiresAt: session.expires_at
      });
    }

    let mem = activeSessions.get(token);
    if (!mem) {
      await startBaileysForSession(session);
      mem = activeSessions.get(token);
    }
    res.set("Cache-Control", "no-store");
    return res.json({
      expired: false, status: "pending", userName: session.user_name,
      expiresAt: session.expires_at, qrDataUrl: mem?.qrDataUrl || null
    });
  } catch (err) {
    console.error("Status check failed:", err);
    return res.status(500).json({ error: "Status check failed" });
  }
});

app.get("/qr/:token", async (req, res) => {
  const token = req.params.token;
  if (!/^[a-f0-9]{64}$/.test(token)) return res.status(404).send("Not found");

  const { data: session } = await supabase.from("whatsapp_qr_sessions")
    .select("id,user_name,status,expires_at")
    .eq("session_token", token)
    .maybeSingle();

  if (!session || isExpired(session.expires_at) || session.status === "expired") {
    if (session?.id) await markExpiredInDb(session.id);
    cleanupSocket(token);
    return res.status(410).send(expiredPage());
  }

  res.set({
    "Cache-Control": "no-store, no-cache, must-revalidate, private",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
  });
  return res.type("html").send(qrPage(session.user_name, token, session.expires_at));
});

function expiredPage() {
  return `<!doctype html><html lang="bn"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>QR Link Expired</title><style>body{font-family:system-ui;background:#f3f5f8;display:grid;place-items:center;min-height:90vh;margin:0}.card{background:white;padding:28px;border-radius:18px;text-align:center;max-width:360px}</style>
  <div class="card"><h2>${escapeHtml(DEFAULT_NAME)}</h2><b>QR Link Expired</b><p>এই ২৪ ঘণ্টার সেশনের মেয়াদ শেষ হয়েছে অথবা নতুন QR তৈরি হয়েছে।</p></div></html>`;
}

function qrPage(userName, token, expiresAt) {
  const safeName = escapeHtml(userName);
  const safeSubtitle = escapeHtml(PROFILE_SUBTITLE);
  const safeImage = escapeHtml(PROFILE_IMAGE_URL);
  return `<!doctype html><html lang="bn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer"><title>${safeName} – ${safeSubtitle}</title>
  <style>
  *{box-sizing:border-box}body{font-family:system-ui,sans-serif;background:#f3f5f8;margin:0;padding:28px 16px;display:flex;justify-content:center}
  .card{width:100%;max-width:390px;background:#fff;border-radius:20px;padding:24px 20px;text-align:center;box-shadow:0 10px 30px #0001}
  .avatar{width:84px;height:84px;border-radius:50%;object-fit:cover;border:3px solid #16a34a;margin:0 auto 10px;display:block}
  .name{margin:0;font-size:21px;color:#111827}.sub{color:#6b7280;font-size:14px;margin-top:3px}
  .qr{margin:18px auto;min-height:270px;display:flex;align-items:center;justify-content:center;background:#f9fafb;border-radius:14px;border:1px solid #e5e7eb;padding:10px}
  .qr img{width:250px;height:250px}.timer{font-size:13px;background:#f3f4f6;padding:8px 12px;border-radius:10px;margin-bottom:14px}
  button{width:100%;background:#16a34a;color:#fff;border:0;padding:13px;border-radius:999px;font-size:15px;font-weight:600}
  </style></head><body><main class="card">
  <img class="avatar" src="${safeImage}" alt="${safeName}"><h1 class="name">${safeName}</h1><div class="sub">${safeSubtitle}</div>
  <div class="qr" id="qrBox">লাইভ QR কোড লোড হচ্ছে...</div><div class="timer" id="countdown">বাকি সময় হিসাব হচ্ছে...</div>
  <button type="button" id="share">Share link</button><p class="sub" id="message" aria-live="polite"></p>
  <p class="sub">QR স্ক্যান করার জন্য WhatsApp → Linked Devices → Link a device ব্যবহার করুন।</p>
  </main><script>
  const token=${JSON.stringify(token)}, expiresAt=${JSON.stringify(expiresAt)};
  const expiry=new Date(expiresAt).getTime(), box=document.getElementById("qrBox");
  function tick(){const d=expiry-Date.now();if(d<=0){document.getElementById("countdown").textContent="QR Link Expired";return}
  const h=Math.floor(d/3600000),m=Math.floor(d%3600000/60000),s=Math.floor(d%60000/1000);
  document.getElementById("countdown").textContent="২৪ ঘণ্টার বাকি সময়: "+h+"ঘ "+m+"মি "+s+"সে"}
  async function refresh(){try{const r=await fetch("/api/qr-status/"+encodeURIComponent(token),{cache:"no-store"});
  const data=await r.json();if(r.status===410||data.expired){box.textContent="QR Link Expired";return}
  if(data.status==="linked"){box.textContent="Device Linked Successfully";return}
  if(data.qrDataUrl){const img=document.createElement("img");img.alt="WhatsApp pairing QR";img.src=data.qrDataUrl;box.replaceChildren(img)}
  }catch(e){box.textContent="QR লোড করা যাচ্ছে না; আবার চেষ্টা করুন।"}}
  document.getElementById("share").addEventListener("click",async()=>{const msg=document.getElementById("message");
  try{if(navigator.share)await navigator.share({title:${JSON.stringify(userName)},url:location.href});
  else{await navigator.clipboard.writeText(location.href);msg.textContent="লিংক কপি হয়েছে"}}catch(e){}});
  tick();refresh();setInterval(tick,1000);setInterval(refresh,3000);
  </script></body></html>`;
}

async function restorePendingSessions() {
  const { data, error } = await supabase.from("whatsapp_qr_sessions")
    .select("*").eq("status", "pending").gt("expires_at", new Date().toISOString());
  if (error) throw error;
  for (const session of data || []) {
    startBaileysForSession(session).catch(err => console.error("Session restore failed:", err.message));
  }
}

app.listen(PORT, "0.0.0.0", async () => {
  console.log(`Santa Akter QR server listening on ${PORT}`);
  try { await restorePendingSessions(); }
  catch (err) { console.error("Could not restore pending sessions:", err.message); }
});
