import express from "express";
import mongoose from "mongoose";
import cors from "cors";
import dotenv from "dotenv";
import dns from "dns";

dns.setDefaultResultOrder("ipv4first");

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5001;
const MONGODB_URI = process.env.MONGODB_CONN_URL || "mongodb://localhost:27017/avar";

app.use(cors());
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

mongoose
  .connect(MONGODB_URI)
  .then(() => {
    console.log("Connected to MongoDB successfully!");
    seedRobots();
  })
  .catch((err) => {
    console.error("MongoDB connection error:", err);
  });

// ── Schemas ───────────────────────────────────────────────────

const userSchema = new mongoose.Schema({
  id:             { type: String, required: true, unique: true },
  name:           { type: String, required: true },
  email:          { type: String, required: true },
  role:           { type: String, required: true },
  department:     { type: String, required: true },
  enrolledAt:     { type: String, required: true },
  faceSamples:    { type: Number, default: 0 },
  voiceSamples:   { type: Number, default: 0 },
  status:         { type: String, default: "active" },
  lastSeen:       { type: String, default: "—" },
  faceImages:     { type: [String],   default: [] },
  faceEmbeddings: { type: [[Number]], default: [] },
  voiceAudios:    { type: [String],   default: [] },
  voiceEmbeddings:{ type: [[Number]], default: [] },
});

const robotSchema = new mongoose.Schema({
  id:        { type: String, required: true, unique: true },
  name:      { type: String, required: true },
  model:     { type: String, required: true },
  status:    { type: String, default: "online" },   // online | offline | maintenance
  location:  { type: String, required: true },
  authToday: { type: Number, default: 0 },
  lastAuth:  { type: String, default: "—" },
  firmware:  { type: String, default: "v1.0.0" },
});

const logSchema = new mongoose.Schema({
  id:        { type: String, required: true, unique: true },
  userId:    { type: String, required: true },
  userName:  { type: String, required: true },
  robotId:   { type: String, required: true },
  robotName: { type: String, default: "" },
  faceScore: { type: Number, required: true },
  voiceScore:{ type: Number, required: true },
  fusedScore:{ type: Number, required: true },
  result:    { type: String, required: true },   // granted | denied
  reason:    { type: String, default: "" },
  device:    { type: String, default: "" },
  timestamp: { type: String, required: true },
  latencyMs: { type: Number, default: 0 },
  voiceSpoofStatus: { type: String, default: "real_live_speaker" },
  spoofScore:       { type: Number, default: 0 },
}, { timestamps: true });

const alertSchema = new mongoose.Schema({
  id:           { type: String, required: true, unique: true },
  severity:     { type: String, required: true },  // critical | high | medium | low
  type:         { type: String, required: true },
  robotId:      { type: String, required: true },
  message:      { type: String, required: true },
  timestamp:    { type: String, required: true },
  acknowledged: { type: Boolean, default: false },
}, { timestamps: true });

const User  = mongoose.model("User",  userSchema);
const Robot = mongoose.model("Robot", robotSchema);
const Log   = mongoose.model("Log",   logSchema);
const Alert = mongoose.model("Alert", alertSchema);

// ── Seed initial robots (runs once if collection is empty) ────
async function seedRobots() {
  const count = await Robot.countDocuments();
  if (count > 0) return;
  await Robot.insertMany([
    { id: "RBT-001", name: "AVAR-Alpha",   model: "Spot v3",        status: "online",      location: "Warehouse A · Bay 4",   authToday: 0, lastAuth: "—", firmware: "v4.1.2" },
    { id: "RBT-002", name: "AVAR-Beta",    model: "Spot v3",        status: "online",      location: "Warehouse B · Bay 2",   authToday: 0, lastAuth: "—", firmware: "v4.1.2" },
    { id: "RBT-003", name: "AVAR-Gamma",   model: "Unitree H1",     status: "online",      location: "Robotics Lab · Zone C", authToday: 0, lastAuth: "—", firmware: "v3.9.0" },
    { id: "RBT-004", name: "AVAR-Delta",   model: "Unitree H1",     status: "maintenance", location: "Assembly Line · Cell 1",authToday: 0, lastAuth: "—", firmware: "v3.8.5" },
    { id: "RBT-005", name: "AVAR-Epsilon", model: "Boston Stretch",  status: "online",      location: "IT Security Hub",       authToday: 0, lastAuth: "—", firmware: "v4.1.2" },
    { id: "RBT-006", name: "AVAR-Zeta",    model: "Boston Stretch",  status: "offline",     location: "R&D · Lab 2",           authToday: 0, lastAuth: "—", firmware: "v4.0.9" },
  ]);
  console.log("Seeded initial robot fleet.");
}

// ── User routes ───────────────────────────────────────────────

app.get("/api/users", async (req, res) => {
  try {
    const users = await User.find({}).sort({ enrolledAt: -1 });
    res.json(users);
  } catch (err) {
    res.status(500).json({ message: "Error fetching users", error: err.message });
  }
});

app.post("/api/users", async (req, res) => {
  try {
    const {
      name, email, role, department,
      faceSamples, voiceSamples,
      faceImages, faceEmbeddings,
      voiceAudios, voiceEmbeddings,
      faceAntiSpoofFrame,
    } = req.body;

    if (!name || !email || !role || !department)
      return res.status(400).json({ message: "Please fill in all profile fields." });

    // Check for duplicate email
    const existing = await User.findOne({ email });
    if (existing)
      return res.status(409).json({ message: `A user with email "${email}" is already enrolled.` });

    // ── Enrollment Face Anti-Spoofing Check ────────────────────────────────
    const hasFaceSamples = Array.isArray(faceImages) && faceImages.length > 0;
    const hasFaceFrame = typeof faceAntiSpoofFrame === "string" && faceAntiSpoofFrame.trim() !== "";
    if (hasFaceSamples && !hasFaceFrame) {
      return res.status(400).json({
        message: "Enrollment rejected: raw face frame is required for anti-spoofing verification.",
      });
    }

    if (hasFaceFrame) {
      try {
        const facePadRes = await fetch("http://127.0.0.1:5002/api/face-antispoof", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image: faceAntiSpoofFrame }),
        });
        const facePadData = await facePadRes.json();
        const label = facePadData.anti_spoof_label || "UNKNOWN";

        if (!facePadRes.ok || facePadData.is_live !== true) {
          if (label === "SPOOF") {
            const alertCount = await Alert.countDocuments();
            await Alert.create({
              id: `ALT-${String(alertCount + 1).padStart(3, "0")}`,
              severity: "critical",
              type: "enrollment_face_spoof",
              robotId: "ENROLLMENT",
              message: `Enrollment Blocked: Face Presentation Attack (${label}) detected for "${email}".`,
              timestamp: new Date().toLocaleString("en-GB"),
            });
          }
          return res.status(403).json({
            message: `Enrollment rejected — Face Anti-Spoofing failed (${label}): ${facePadData.message || "Face must be LIVE."}`,
          });
        }
      } catch (err) {
        console.error("Enrollment face anti-spoofing error:", err);
        return res.status(503).json({
          message: "Enrollment rejected: Python face anti-spoofing service is unavailable.",
        });
      }
    }

    // ── Enrollment Voice Anti-Spoofing (PAD) Check ─────────────────────────
    const verifiedVoiceEmbeddings = Array.isArray(voiceEmbeddings) ? [...voiceEmbeddings] : [];
    if (Array.isArray(voiceAudios) && voiceAudios.length > 0) {
      for (let i = 0; i < voiceAudios.length; i++) {
        try {
          const voicePadRes = await fetch("http://127.0.0.1:5002/api/process-voice", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ audio: voiceAudios[i], check_duplicate: false }),
          });
          const voicePadData = await voicePadRes.json();

          if (!voicePadRes.ok || !voicePadData.accepted || !voicePadData.antispoof?.is_live) {
            const verdict = voicePadData.antispoof?.verdict || "spoof_or_invalid";
            if (voicePadData.antispoof && !voicePadData.antispoof.is_live) {
              const alertCount = await Alert.countDocuments();
              await Alert.create({
                id: `ALT-${String(alertCount + 1).padStart(3, "0")}`,
                severity: "critical",
                type: "enrollment_voice_spoof",
                robotId: "ENROLLMENT",
                message: `Enrollment Blocked: Voice Presentation Attack (${verdict.toUpperCase()}) detected on clip #${i + 1} for "${email}".`,
                timestamp: new Date().toLocaleString("en-GB"),
              });
            }
            return res.status(403).json({
              message: `Enrollment rejected on voice sample #${i + 1}: ${voicePadData.reject_reason || "Voice anti-spoofing verification failed."}`,
            });
          }

          if ((!verifiedVoiceEmbeddings[i] || verifiedVoiceEmbeddings[i].length === 0) && Array.isArray(voicePadData.embedding)) {
            verifiedVoiceEmbeddings[i] = voicePadData.embedding;
          }
        } catch (err) {
          console.error("Enrollment voice anti-spoofing error:", err);
          return res.status(503).json({
            message: "Enrollment rejected: Python voice anti-spoofing service is unavailable.",
          });
        }
      }
    }

    const count = await User.countDocuments();
    const id = `USR-${String(count + 1).padStart(3, "0")}`;
    const enrolledAt = new Date().toISOString().split("T")[0];

    const newUser = new User({
      id, name, email, role, department, enrolledAt,
      faceSamples:     faceSamples     || 0,
      voiceSamples:    voiceSamples    || 0,
      faceImages:      faceImages      || [],
      faceEmbeddings:  faceEmbeddings  || [],
      voiceAudios:     voiceAudios     || [],
      voiceEmbeddings: verifiedVoiceEmbeddings,
    });

    await newUser.save();
    console.log("Enrolled new user:", newUser.id);
    res.status(201).json(newUser);
  } catch (err) {
    res.status(500).json({ message: "Error enrolling user", error: err.message });
  }
});

// ── Robot routes ──────────────────────────────────────────────

app.get("/api/robots", async (req, res) => {
  try {
    const robots = await Robot.find({}).sort({ id: 1 });
    res.json(robots);
  } catch (err) {
    res.status(500).json({ message: "Error fetching robots", error: err.message });
  }
});

app.post("/api/robots", async (req, res) => {
  try {
    const { name, model, location, firmware } = req.body;
    if (!name || !model || !location)
      return res.status(400).json({ message: "name, model, and location are required." });

    const count = await Robot.countDocuments();
    const id = `RBT-${String(count + 1).padStart(3, "0")}`;
    const robot = new Robot({ id, name, model, location, firmware: firmware || "v1.0.0" });
    await robot.save();
    res.status(201).json(robot);
  } catch (err) {
    res.status(500).json({ message: "Error registering robot", error: err.message });
  }
});

app.patch("/api/robots/:id", async (req, res) => {
  try {
    const robot = await Robot.findOneAndUpdate({ id: req.params.id }, req.body, { new: true });
    if (!robot) return res.status(404).json({ message: "Robot not found." });
    res.json(robot);
  } catch (err) {
    res.status(500).json({ message: "Error updating robot", error: err.message });
  }
});

// ── Auth log routes ───────────────────────────────────────────

app.get("/api/logs", async (req, res) => {
  try {
    const logs = await Log.find({}).sort({ createdAt: -1 }).limit(200);
    res.json(logs);
  } catch (err) {
    res.status(500).json({ message: "Error fetching logs", error: err.message });
  }
});

app.post("/api/logs", async (req, res) => {
  try {
    const { userId, userName, robotId, robotName, faceScore, voiceScore, fusedScore, result, reason, device } = req.body;
    if (!userId || !robotId || !result)
      return res.status(400).json({ message: "userId, robotId, and result are required." });

    const count = await Log.countDocuments();
    const id = `LOG-${String(count + 1).padStart(4, "0")}`;
    const timestamp = new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

    const log = new Log({ id, userId, userName, robotId, robotName, faceScore, voiceScore, fusedScore, result, reason: reason || "", device: device || "", timestamp });
    await log.save();

    // Update robot's lastAuth + authToday counter
    await Robot.findOneAndUpdate(
      { id: robotId },
      { lastAuth: "just now", $inc: { authToday: 1 } }
    );

    res.status(201).json(log);
  } catch (err) {
    res.status(500).json({ message: "Error saving log", error: err.message });
  }
});

// ── Alert routes ──────────────────────────────────────────────

app.get("/api/alerts", async (req, res) => {
  try {
    const alerts = await Alert.find({}).sort({ createdAt: -1 });
    res.json(alerts);
  } catch (err) {
    res.status(500).json({ message: "Error fetching alerts", error: err.message });
  }
});

app.post("/api/alerts", async (req, res) => {
  try {
    const { severity, type, robotId, message } = req.body;
    if (!severity || !type || !robotId || !message)
      return res.status(400).json({ message: "severity, type, robotId, and message are required." });

    const count = await Alert.countDocuments();
    const id = `ALT-${String(count + 1).padStart(3, "0")}`;
    const timestamp = new Date().toLocaleString("en-GB");

    const alert = new Alert({ id, severity, type, robotId, message, timestamp });
    await alert.save();
    res.status(201).json(alert);
  } catch (err) {
    res.status(500).json({ message: "Error saving alert", error: err.message });
  }
});

app.patch("/api/alerts/:id/acknowledge", async (req, res) => {
  try {
    const alert = await Alert.findOneAndUpdate({ id: req.params.id }, { acknowledged: true }, { new: true });
    if (!alert) return res.status(404).json({ message: "Alert not found." });
    res.json(alert);
  } catch (err) {
    res.status(500).json({ message: "Error acknowledging alert", error: err.message });
  }
});

// ── Analytics route ───────────────────────────────────────────

app.get("/api/analytics", async (req, res) => {
  try {
    const now = new Date();
    const days = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];

    // Build authTrend: last 7 days granted vs denied count
    const authTrend = [];
    for (let i = 6; i >= 0; i--) {
      const start = new Date(now); start.setDate(now.getDate() - i); start.setHours(0,0,0,0);
      const end   = new Date(start); end.setHours(23,59,59,999);
      const [granted, denied] = await Promise.all([
        Log.countDocuments({ result: "granted", createdAt: { $gte: start, $lte: end } }),
        Log.countDocuments({ result: "denied",  createdAt: { $gte: start, $lte: end } }),
      ]);
      authTrend.push({ day: days[start.getDay()], granted, denied });
    }

    const total        = await Log.countDocuments();
    const grantedTotal = await Log.countDocuments({ result: "granted" });
    const deniedTotal  = total - grantedTotal;

    // Real modality distribution & average latency from Logs
    const allLogs = await Log.find({}, { faceScore: 1, voiceScore: 1, latencyMs: 1, voiceSpoofStatus: 1 }).lean();
    let bothCount = 0, faceOnlyCount = 0, voiceOnlyCount = 0, spoofOrOtherCount = 0;
    let latencySum = 0, latencyCount = 0;

    for (const l of allLogs) {
      const hasF = (l.faceScore || 0) > 0;
      const hasV = (l.voiceScore || 0) > 0;
      if (hasF && hasV) bothCount++;
      else if (hasF) faceOnlyCount++;
      else if (hasV) voiceOnlyCount++;
      else spoofOrOtherCount++;

      if (l.latencyMs > 0) {
        latencySum += l.latencyMs;
        latencyCount++;
      }
    }

    const avgLatencyStr = latencyCount > 0 ? `${Math.round(latencySum / latencyCount)} ms` : "—";

    const modalitySplit = [
      { name: "Face + Voice (fused)", value: bothCount },
      { name: "Face only",            value: faceOnlyCount },
      { name: "Voice only",           value: voiceOnlyCount },
      { name: "Spoof / no match",     value: spoofOrOtherCount },
    ].filter((m) => m.value > 0);

    // Pairwise Genuine vs. Impostor evaluation from enrolled User embeddings
    const THRESHOLD = 60;
    const enrolledUsers = await User.find({}, { faceEmbeddings: 1, voiceEmbeddings: 1 }).lean();

    const evaluateModality = (getEmbs) => {
      const usersWithEmbs = enrolledUsers
        .map((u) => getEmbs(u).filter((e) => Array.isArray(e) && e.length > 0))
        .filter((embs) => embs.length > 0);

      if (usersWithEmbs.length < 2) {
        return {
          precision: "—", recall: "—", f1: "—", far: "—", frr: "—",
          avgLatency: avgLatencyStr, pairsEvaluated: 0,
        };
      }

      let tp = 0, fp = 0, tn = 0, fn = 0;
      for (let i = 0; i < usersWithEmbs.length; i++) {
        const embsI = usersWithEmbs[i];
        // Genuine pairs (same user)
        for (let a = 0; a < embsI.length; a++) {
          for (let b = a + 1; b < embsI.length; b++) {
            const score = simToScore(cosineSim(embsI[a], embsI[b]));
            if (score >= THRESHOLD) tp++;
            else fn++;
          }
        }
        // Impostor pairs (different users)
        for (let j = i + 1; j < usersWithEmbs.length; j++) {
          const embsJ = usersWithEmbs[j];
          for (const eA of embsI) {
            for (const eB of embsJ) {
              const score = simToScore(cosineSim(eA, eB));
              if (score >= THRESHOLD) fp++;
              else tn++;
            }
          }
        }
      }

      const precision = (tp + fp) > 0 ? (tp / (tp + fp)).toFixed(3) : "—";
      const recall    = (tp + fn) > 0 ? (tp / (tp + fn)).toFixed(3) : "—";
      const pNum = parseFloat(precision), rNum = parseFloat(recall);
      const f1 = (!isNaN(pNum) && !isNaN(rNum) && (pNum + rNum) > 0)
        ? ((2 * pNum * rNum) / (pNum + rNum)).toFixed(3)
        : "—";
      const far = (fp + tn) > 0 ? `${((fp / (fp + tn)) * 100).toFixed(2)}%` : "—";
      const frr = (fn + tp) > 0 ? `${((fn / (fn + tp)) * 100).toFixed(2)}%` : "—";

      return {
        precision, recall, f1, far, frr,
        avgLatency: avgLatencyStr,
        pairsEvaluated: tp + fp + tn + fn,
      };
    };

    const modelPerformance = {
      face:  evaluateModality((u) => u.faceEmbeddings  || []),
      voice: evaluateModality((u) => u.voiceEmbeddings || []),
    };

    res.json({
      authTrend,
      totalAuth: total,
      grantedTotal,
      deniedTotal,
      confidenceTrend: [],
      modalitySplit: modalitySplit.length > 0 ? modalitySplit : [{ name: "No sessions yet", value: 1 }],
      modelPerformance,
    });
  } catch (err) {
    res.status(500).json({ message: "Error fetching analytics", error: err.message });
  }
});

// ── Authentication route ──────────────────────────────────────────────────────

// Cosine similarity between two vectors
function cosineSim(a, b) {
  if (!a || !b || a.length === 0 || b.length === 0) return 0;
  const len = Math.min(a.length, b.length);
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < len; i++) {
    dot   += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA && normB ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
}

// Map raw cosine similarity to a meaningful 0–100% score.
// Speaker embeddings from the same person: cosine ~0.6–0.9
// Different people: cosine ~0.0–0.3
// We map [0.0, 1.0] linearly but clamp negatives to 0.
// This gives wrong voices ~0–30% and correct voices ~60–90%+.
function simToScore(sim) {
  return Math.max(0, Math.min(100, sim * 100));
}

app.post("/api/authenticate", async (req, res) => {
  const reqStart = Date.now();
  try {
    const { faceEmbedding, voiceEmbedding, robotId, faceFrame, faceFrames, voiceAntispoof } = req.body;

    // ── Voice Anti-Spoofing & Presentation Attack Detection ─────────────────
    if (voiceAntispoof && !voiceAntispoof.is_live) {
      const attackLabel = (voiceAntispoof.verdict || "spoof_attack").replace(/_/g, " ").toUpperCase();
      const reasonMsg = `Voice Anti-Spoofing: ${attackLabel} detected. ${voiceAntispoof.explanation || "Biometric liveness failed."}`;

      const alertCount = await Alert.countDocuments();
      const alertId = `ALT-${String(alertCount + 1).padStart(3, "0")}`;
      await Alert.create({
        id: alertId,
        severity: "critical",
        type: "voice_spoof_attempt",
        robotId: robotId || "RBT-000",
        message: `Security Breach Attempt: Voice Presentation Attack (${attackLabel}) on ${robotId || "device"}. Authentication aborted.`,
        timestamp: new Date().toLocaleString("en-GB"),
      });

      const logCount = await Log.countDocuments();
      const logId = `LOG-${String(logCount + 1).padStart(4, "0")}`;
      const timestamp = new Date().toLocaleTimeString("en-GB", {
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      });

      await Log.create({
        id: logId,
        userId: "BLOCKED_ATTACKER",
        userName: `Spoof Attempt (${attackLabel})`,
        robotId: robotId || "RBT-000",
        robotName: robotId ? (await Robot.findOne({ id: robotId }))?.name || robotId : "Unknown",
        faceScore: 0,
        voiceScore: 0,
        fusedScore: 0,
        result: "denied",
        reason: reasonMsg,
        device: "Live session (Voice Spoof Detected)",
        timestamp,
        voiceSpoofStatus: voiceAntispoof.verdict || "spoof_attack",
        spoofScore: voiceAntispoof.spoof_score || 0.95,
      });

      return res.json({
        result: "denied",
        reason: reasonMsg,
        faceScore: 0,
        voiceScore: 0,
        fusedScore: 0,
        threshold: 60,
        latencyMs: 160,
        antiSpoofPassed: false,
        antiSpoofLabel: "SKIPPED",
        matchedUser: null,
        voiceAntispoof,
      });
    }

    // ======================================
    // FACE ANTI-SPOOFING + USER FETCH (PARALLEL)
    // ======================================
    const framesToCheck = Array.isArray(faceFrames) && faceFrames.length > 0
      ? faceFrames.filter((f) => typeof f === "string" && f.trim() !== "").slice(0, 3)
      : (typeof faceFrame === "string" && faceFrame.trim() !== "" ? [faceFrame] : []);

    const hasFaceFrame = framesToCheck.length > 0;
    const faceAntiSpoofRequired = Boolean(faceEmbedding) || hasFaceFrame;
    let antiSpoofPassed = false;
    let antiSpoofLabel = "UNKNOWN";
    let antiSpoofReason = "No camera frame was provided.";

    const checkFaceAntiSpoof = async () => {
      if (!hasFaceFrame) return;
      try {
        for (const frameImg of framesToCheck) {
          const antiSpoofResponse = await fetch(
            "http://127.0.0.1:5002/api/face-antispoof",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ image: frameImg }),
            }
          );

          const antiSpoofData = await antiSpoofResponse.json();
          antiSpoofLabel = antiSpoofData.anti_spoof_label || "UNKNOWN";

          if (antiSpoofResponse.ok && antiSpoofData.is_live === true) {
            antiSpoofPassed = true;
            antiSpoofReason = "";
            return;
          }
          antiSpoofReason =
            antiSpoofData.message || "Face was not classified as LIVE.";
        }
      } catch (error) {
        console.error("Anti-spoofing API error:", error);
        antiSpoofReason = "Could not contact the Python anti-spoofing service.";
      }
    };

    if (!faceEmbedding && !voiceEmbedding) {
      return res.status(400).json({ message: "At least one embedding required." });
    }

    // Project only needed fields (skip heavy faceImages & voiceAudios base64 arrays)
    // and run in parallel with face anti-spoofing to minimize latency.
    const [, users] = await Promise.all([
      checkFaceAntiSpoof(),
      User.find(
        {
          $or: [
            { faceEmbeddings:  { $exists: true, $not: { $size: 0 } } },
            { voiceEmbeddings: { $exists: true, $not: { $size: 0 } } },
          ],
        },
        { id: 1, name: 1, role: 1, department: 1, faceEmbeddings: 1, voiceEmbeddings: 1 }
      ).lean(),
    ]);

    if (users.length === 0) {
      return res.json({
        result: "denied",
        reason: "No enrolled users found.",
        faceScore: 0, voiceScore: 0, fusedScore: 0,
        matchedUser: null,
      });
    }

    let bestMatch = null;
    let bestFused = -1;
    let bestFaceScore  = 0;
    let bestVoiceScore = 0;

    for (const user of users) {
      // Face score — best match across all stored face embeddings
      let faceScore = 0;
      if (faceEmbedding && user.faceEmbeddings?.length > 0) {
        const sims = user.faceEmbeddings.map((e) => cosineSim(faceEmbedding, e));
        faceScore = simToScore(Math.max(...sims));
      }

      // Voice score — best match across all stored voice embeddings
      let voiceScore = 0;
      if (voiceEmbedding && user.voiceEmbeddings?.length > 0) {
        const sims = user.voiceEmbeddings.map((e) => cosineSim(voiceEmbedding, e));
        voiceScore = simToScore(Math.max(...sims));
      }

      // Weighted fusion: 0.6 face + 0.4 voice
      // If only one modality available, use it at full weight
      let fusedScore;
      const hasFace  = faceEmbedding  && user.faceEmbeddings?.length  > 0;
      const hasVoice = voiceEmbedding && user.voiceEmbeddings?.length > 0;
      if (hasFace && hasVoice) {
        fusedScore = faceScore * 0.6 + voiceScore * 0.4;
      } else if (hasFace) {
        fusedScore = faceScore;
      } else {
        fusedScore = voiceScore;
      }

      if (fusedScore > bestFused) {
        bestFused      = fusedScore;
        bestFaceScore  = faceScore;
        bestVoiceScore = voiceScore;
        bestMatch      = user;
      }
    }

    const THRESHOLD = 60;

    // Face only counts if it BOTH passes biometric matching AND MiniFASNet LIVE check.
    // If no face was provided (e.g. helmet / mask / voice-only), voice can still grant
    // access independently, as long as MiniFASNet did not explicitly flag a SPOOF attack.
    const isFaceSpoofAttack = antiSpoofLabel === "SPOOF";
    const facePassed = bestFaceScore >= THRESHOLD && antiSpoofPassed;
    const voicePassed = bestVoiceScore >= THRESHOLD;

    const granted = !isFaceSpoofAttack && (facePassed || voicePassed);

    const authReason = isFaceSpoofAttack
      ? `Face anti-spoofing failed (${antiSpoofLabel}): ${antiSpoofReason}`
      : granted
        ? ""
        : bestFaceScore >= THRESHOLD && !antiSpoofPassed
          ? `Face matched (${bestFaceScore.toFixed(1)}%) but face liveness/anti-spoofing failed (${antiSpoofLabel}): ${antiSpoofReason}`
          : `Face ${bestFaceScore.toFixed(1)}% and Voice ${bestVoiceScore.toFixed(1)}% both below threshold ${THRESHOLD}%`;

    if (isFaceSpoofAttack) {
      const alertCount = await Alert.countDocuments();
      const alertId = `ALT-${String(alertCount + 1).padStart(3, "0")}`;
      await Alert.create({
        id: alertId,
        severity: "critical",
        type: "face_spoof_attempt",
        robotId: robotId || "RBT-000",
        message: `Security Breach Attempt: Face Presentation Attack (${antiSpoofLabel}) on ${robotId || "device"}. Authentication aborted.`,
        timestamp: new Date().toLocaleString("en-GB"),
      });
    }

    const latencyMs = Date.now() - reqStart;

    // Log the authentication attempt
    const logCount = await Log.countDocuments();
    const logId    = `LOG-${String(logCount + 1).padStart(4, "0")}`;
    const timestamp = new Date().toLocaleTimeString("en-GB", {
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });

    await Log.create({
      id:        logId,
      userId:    granted ? bestMatch.id   : "UNKNOWN",
      userName:  granted ? bestMatch.name : "Unknown subject",
      robotId:   robotId || "RBT-000",
      robotName: robotId ? (await Robot.findOne({ id: robotId }))?.name || robotId : "Unknown",
      faceScore:  bestFaceScore  / 100,
      voiceScore: bestVoiceScore / 100,
      fusedScore: bestFused      / 100,
      result:    granted ? "granted" : "denied",
      reason:    authReason,
      device:    "Live session",
      timestamp,
      latencyMs,
      voiceSpoofStatus: voiceAntispoof?.verdict || "real_live_speaker",
      spoofScore:       voiceAntispoof?.spoof_score || 0,
    });

    // Update robot lastAuth + counter
    if (robotId) {
      await Robot.findOneAndUpdate(
        { id: robotId },
        { lastAuth: "just now", $inc: { authToday: 1 } }
      );
    }

    // Update user lastSeen if granted
    if (granted && bestMatch) {
      await User.findOneAndUpdate({ id: bestMatch.id }, { lastSeen: "just now" });
    }

    return res.json({
      result:      granted ? "granted" : "denied",
      reason:      authReason,
      faceScore:   Math.round(bestFaceScore  * 10) / 10,
      voiceScore:  Math.round(bestVoiceScore * 10) / 10,
      fusedScore:  Math.round(bestFused      * 10) / 10,
      threshold:   THRESHOLD,
      latencyMs,
      antiSpoofPassed,
      antiSpoofLabel,
      voiceAntispoof: voiceAntispoof || null,
      matchedUser: granted ? {
        id:         bestMatch.id,
        name:       bestMatch.name,
        role:       bestMatch.role,
        department: bestMatch.department,
      } : null,
    });

  } catch (err) {
    res.status(500).json({ message: "Authentication error", error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
