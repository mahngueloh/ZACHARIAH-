const path = require("path");
const fs = require("fs");
const express = require("express");
const pino = require("pino");
const {
    default: makeWASocket,
    useMultiFileAuthState,
    makeCacheableSignalKeyStore,
    fetchLatestBaileysVersion,
    Browsers,
    DisconnectReason,
} = require("@neoxr/baileys");
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const { encodeSessionPersistent, lookupShortSession, LEGACY_PREFIX } = require("./sessionCodec");

const PORT = process.env.PORT || 4000;
const DEFAULT_SITE_NAME = "MAHNGUELOH VANTA";
const SITE_NAME = process.env.SITE_NAME || DEFAULT_SITE_NAME;
const TEMP_ROOT = path.join(__dirname, "temp_sessions");
const CHANNEL_URL = "https://whatsapp.com/channel/0029Vb7B7pS6rsQksHVznm0j";

if (!fs.existsSync(TEMP_ROOT)) fs.mkdirSync(TEMP_ROOT, { recursive: true });

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const jobs = new Map();

// keepMs > 0: wipe the auth files now but keep the job record for a while, so the page's next
// status poll can show the REAL error instead of a misleading "Job not found or expired".
function cleanupJob(jobId, authDir, keepMs = 0) {
    fs.rm(authDir, { recursive: true, force: true }, () => {});
    if (keepMs > 0) setTimeout(() => jobs.delete(jobId), keepMs).unref?.();
    else jobs.delete(jobId);
}

app.get("/api/site-name", (req, res) => {
    res.json({ name: DEFAULT_SITE_NAME });
});

// ── Short "MH~" lookup ──────────────────────────────────────────────────────
// With an Upstash Redis database configured, MH~ IDs are permanent and can be
// redeemed any number of times (no TTL, not deleted on read).
app.get("/api/session/:id", async (req, res) => {
    const id = String(req.params.id || "");
    if (!id.startsWith(LEGACY_PREFIX)) {
        return res.status(400).json({ error: "Not a short session ID. MAHNGUELOH~ IDs are self-contained and need no lookup." });
    }
    try {
        const bundle = await lookupShortSession(id);
        if (!bundle) return res.status(404).json({ error: "Session not found. Generate a new session ID." });
        res.json({ bundle });
    } catch (e) {
        res.status(502).json({ error: "Session store unavailable: " + e.message });
    }
});

app.post("/api/pair", async (req, res) => {
    const number = String(req.body.number || "").replace(/[^0-9]/g, "");
    if (!number || number.length < 8) {
        return res.status(400).json({ error: "Enter a valid phone number with country code, digits only." });
    }

    const jobId = "job_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    const authDir = path.join(TEMP_ROOT, jobId);

    if (fs.existsSync(authDir)) {
        fs.rmSync(authDir, { recursive: true, force: true });
    }
    fs.mkdirSync(authDir, { recursive: true });

    jobs.set(jobId, { status: "starting", code: null, sessionId: null, error: null, retries: 0 });

    res.json({ jobId });

    const MAX_RETRIES = 8;
    let socket = null;

    async function startSocket() {
        const job = jobs.get(jobId);
        if (!job) return;

        const { state, saveCreds } = await useMultiFileAuthState(authDir);
        const logger = pino({ level: "silent" });

        // 405 "Connection Failure" = WhatsApp rejecting a stale protocol version. Never go below
        // a known-good baseline (same one the bot uses), even if the fetch returns an old value.
        const BASELINE_VERSION = [2, 3000, 1042466098];
        const cmp = (x, y) => (x[0] - y[0]) || (x[1] - y[1]) || (x[2] - y[2]);
        let version = BASELINE_VERSION;
        try {
            const v = await Promise.race([
                fetchLatestBaileysVersion(),
                new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 8000)),
            ]);
            if (cmp(v.version, BASELINE_VERSION) >= 0) version = v.version;
        } catch {}

        const needsPairing = !state.creds.registered && !state.creds.me;

        socket = makeWASocket({
            version,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            browser: Browsers.ubuntu("Chrome"),
            mobile: false,
            printQRInTerminal: false,
            logger,
            syncFullHistory: false,
            connectTimeoutMs: 60_000,
            keepAliveIntervalMs: 30_000,
            retryRequestDelayMs: 3_000,
            markOnlineOnConnect: false,
            getMessage: async () => undefined,
        });

        socket.ev.on("creds.update", saveCreds);

        let pairingRequested = false;
        const note = (m) => {
            const jx = jobs.get(jobId);
            if (!jx) return;
            (jx.trace = jx.trace || []).push(new Date().toISOString().slice(11, 19) + " " + m);
            if (jx.trace.length > 25) jx.trace.shift();
            console.log(`[${jobId}] ${m}`);
        };
        let libv = "?"; try { libv = require("@neoxr/baileys/package.json").version; } catch {}
        note(`socket created (lib neoxr ${libv}, wa ${version.join(".")}, node ${process.version})`);

        // Ask WhatsApp for the code. Called from the "qr" event, and again from a timer in case the
        // qr event never fires (some Baileys/WhatsApp combinations only open the socket silently).
        async function requestCode(reason) {
            const j = jobs.get(jobId);
            if (!j || !needsPairing || pairingRequested || j.code) return;
            pairingRequested = true;
            note(`requesting pairing code (${reason})`);
            for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                    const code = await socket.requestPairingCode(number);
                    j.status = "code_ready";
                    j.code = code?.replace(/\W/g, "").match(/.{1,4}/g)?.join("-") || code;
                    note("pairing code ready");
                    return;
                } catch (e) {
                    note(`code request attempt ${attempt} failed: ${e.message} ${e.output?.statusCode || ""}`);
                    if (attempt === 3) {
                        j.status = "error";
                        j.error = "WhatsApp refused the pairing code request: " + e.message + " — events: " + (j.trace || []).slice(-4).join(" | ");
                        cleanupJob(jobId, authDir, 120000);
                        return;
                    }
                    await delay(4000);
                }
            }
        }

        // Fallback if no "qr" event shows up.
        setTimeout(() => requestCode("timer fallback"), 7000);
        // Watchdog: never hang silently — turn "nothing happened" into a readable error.
        setTimeout(() => {
            const j = jobs.get(jobId);
            if (j && !j.code && j.status !== "linked" && j.status !== "error") {
                j.status = "error";
                j.error = "No pairing code came back from WhatsApp in 60s. Events: " + ((j.trace || []).slice(-5).join(" | ") || "none");
                try { socket && socket.end(undefined); } catch {}
                cleanupJob(jobId, authDir, 120000);
            }
        }, 60_000).unref?.();

        socket.ev.on("connection.update", async (update) => {
            const { connection, lastDisconnect, qr } = update;
            const j = jobs.get(jobId);
            if (!j) return;
            if (connection) note(`connection=${connection}${lastDisconnect?.error ? " err=" + (lastDisconnect.error.output?.statusCode || "") + " " + lastDisconnect.error.message : ""}`);
            if (qr) note("qr event");

            if (qr && needsPairing) await requestCode("qr event");

            if (connection === "open") {
                try {
                    console.log(`[${jobId}] Connection opened, waiting for Baileys to write files...`);
                    await delay(4000);

                    const files = fs.readdirSync(authDir);
                    console.log(`[${jobId}] Auth directory contents:`, files);

                    let totalFiles = 0;
                    function countFiles(dir) {
                        const entries = fs.readdirSync(dir, { withFileTypes: true });
                        for (const entry of entries) {
                            if (entry.isDirectory()) {
                                countFiles(path.join(dir, entry.name));
                            } else {
                                totalFiles++;
                            }
                        }
                    }
                    countFiles(authDir);

                    if (totalFiles === 0) {
                        throw new Error("No auth files found after connection");
                    }

                    console.log(`[${jobId}] Found ${totalFiles} files, encoding session...`);
                    const sessionId = await encodeSessionPersistent(authDir);

                    if (!sessionId) {
                        throw new Error("Session ID generation failed");
                    }

                    j.status = "linked";
                    j.sessionId = sessionId;
                    console.log(`[${jobId}] ✅ Session ID generated (length: ${sessionId.length})`);

                    try {
                        await delay(1000);
                        const jid = number + "@s.whatsapp.net";
                        await socket.sendMessage(jid, { text: sessionId });
                        console.log(`[${jobId}] ✅ Session sent to ${number}`);
                    } catch (e) {
                        console.error(`[${jobId}] Failed to send session:`, e.message);
                    }

                    try {
                        await delay(500);
                        const jid = number + "@s.whatsapp.net";
                        const successMsg = `✅ Welcome to MAHNGUELOH VANTA\n\n🎉 Connection successful!\n\n📢 Join our updates channel:\n${CHANNEL_URL}\n\n📞 Support: https://wa.me/254725776602`;
                        await socket.sendMessage(jid, { text: successMsg });
                        console.log(`[${jobId}] ✅ Welcome + channel invite sent`);
                    } catch (e) {
                        console.error(`[${jobId}] Failed to send welcome/channel message:`, e.message);
                    }

                    await delay(2000);

                    try {
                        await socket.end(undefined);
                    } catch (e) {
                        console.log(`[${jobId}] Socket end error (non-fatal):`, e.message);
                    }

                    setTimeout(() => cleanupJob(jobId, authDir), 5 * 60 * 1000);
                } catch (e) {
                    j.status = "error";
                    j.error = "Linked, but failed to build session ID: " + e.message;
                    console.error(`[${jobId}] Session encoding failed:`, e.message, e.stack);
                }
            } else if (connection === "close") {
                if (j.status === "linked") return;

                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const loggedOut = statusCode === DisconnectReason.loggedOut;

                if (loggedOut) {
                    j.status = "error";
                    j.error = "Device was logged out during pairing. Please try again.";
                    console.log(`[${jobId}] Logged out during pairing`);
                    cleanupJob(jobId, authDir, 120000);
                    return;
                }

                // Once a code is on screen, reconnecting would silently invalidate it (and used to
                // spawn a new code every second). Only reconnect if pairing actually succeeded
                // (WhatsApp then asks for a restart, code 515); otherwise report the real reason.
                if (needsPairing && j.code && !state.creds.me && !state.creds.registered && statusCode !== DisconnectReason.restartRequired) {
                    j.status = "error";
                    j.error = `Connection to WhatsApp dropped before the code was entered (code ${statusCode || "?"}). Events: ` + (j.trace || []).slice(-4).join(" | ");
                    cleanupJob(jobId, authDir, 120000);
                    return;
                }

                j.retries += 1;
                console.log(`[${jobId}] Disconnect (status ${statusCode}), retry ${j.retries}/${MAX_RETRIES}`);

                if (j.retries > MAX_RETRIES) {
                    j.status = "error";
                    j.error = "Could not complete pairing after several attempts. Please try again.";
                    console.error(`[${jobId}] Max retries exceeded`);
                    cleanupJob(jobId, authDir, 120000);
                    return;
                }

                await delay(1500);
                startSocket().catch((e) => {
                    const jj = jobs.get(jobId);
                    if (jj) {
                        jj.status = "error";
                        jj.error = "Reconnect failed: " + e.message;
                    }
                    console.error(`[${jobId}] Reconnect error:`, e.message);
                });
            }
        });
    }

    try {
        await startSocket();
    } catch (e) {
        const job = jobs.get(jobId);
        if (job) {
            job.status = "error";
            job.error = e.message;
        }
        console.error(`[${jobId}] Pairing error:`, e.message);
        cleanupJob(jobId, authDir, 120000);
    }
});

app.get("/api/status/:jobId", (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ error: "Job not found or expired" });
    res.json(job);
});

app.listen(PORT, () => {
    console.log(`${SITE_NAME} running on http://127.0.0.1:${PORT}`);
});
