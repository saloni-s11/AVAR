import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Camera, CheckCircle2, Mic, Play, ShieldCheck,
  ShieldX, Waves, XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/status-badge";
import { api } from "@/lib/api";
import {
  Select, SelectContent, SelectItem,
  SelectTrigger, SelectValue,
} from "@/components/ui/select";

// Weighted fusion — same weights as server, shown in UI.
// The face threshold and the server's final decision rule are unchanged.
const FACE_W = 0.6;
const VOICE_W = 0.4;
const THRESHOLD = 60;

// InsightFace buffalo_sc returns normalized 512-dimensional face vectors.
// Multiple valid frames are combined into one normalized vector before the
// existing /api/authenticate request, so the API and database format stay the same.
const FACE_EMBEDDING_DIM = 512;
const FACE_SAMPLE_TARGET = 5;
const FACE_SAMPLE_MINIMUM = 3;
const FACE_SAMPLE_MAX_ATTEMPTS = 15;
const FACE_SAMPLE_INTERVAL_MS = 250;

const normalizeFaceEmbedding = (embedding) => {
  if (!Array.isArray(embedding) || embedding.length !== FACE_EMBEDDING_DIM) {
    return null;
  }

  const values = embedding.map(Number);
  if (!values.every(Number.isFinite)) return null;

  const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(norm) || norm < 1e-8) return null;

  return values.map((value) => value / norm);
};

const cosineSimilarity = (a, b) => {
  if (!a || !b || a.length !== b.length || !a.length) return -1;
  return a.reduce((sum, value, index) => sum + value * b[index], 0);
};

const buildNormalizedMeanEmbedding = (embeddings) => {
  if (!Array.isArray(embeddings) || embeddings.length < FACE_SAMPLE_MINIMUM) {
    return null;
  }

  const mean = Array(FACE_EMBEDDING_DIM).fill(0);
  embeddings.forEach((embedding) => {
    embedding.forEach((value, index) => {
      mean[index] += value / embeddings.length;
    });
  });

  return normalizeFaceEmbedding(mean);
};

export default function Authenticate() {
  const [robots,       setRobots]       = useState([]);
  const [selectedRobot,setSelectedRobot]= useState("");
  const [phase,        setPhase]        = useState("idle");
  // idle | capturing | processing | result

  // Scores (0–100 %)
  const [faceScore,  setFaceScore]  = useState(0);
  const [voiceScore, setVoiceScore] = useState(0);
  const [fusedScore, setFusedScore] = useState(0);
  const [authResult, setAuthResult] = useState(null); // full response from /api/authenticate
  // Liveness / anti-spoofing state
const [livenessStep, setLivenessStep] = useState("idle");
const [livenessDebug, setLivenessDebug] = useState({
  ear: 0,
  eyesClosed: false,
  nose: 0,
});
// idle | blink | left | right | passed | failed

const [livenessMessage, setLivenessMessage] = useState(
  "Liveness check not started."
);

const livenessRunningRef = useRef(false);
  // Camera
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const [camStream, setCamStream] = useState(null);
  const streamRef = useRef(null);
  const [camError, setCamError] = useState(null);

  // Assign stream to video element safely without re-binding on every render (prevents black flicker)
  const setVideoRef = useCallback((node) => {
    videoRef.current = node;
    if (node && streamRef.current && node.srcObject !== streamRef.current) {
      node.srcObject = streamRef.current;
      node.play().catch(() => {});
    }
  }, []);

  // Keep video element in sync only when camStream actually changes
  useEffect(() => {
    if (videoRef.current && camStream && videoRef.current.srcObject !== camStream) {
      videoRef.current.srcObject = camStream;
      videoRef.current.play().catch(() => {});
    }
  }, [camStream]);

  // Mic
  const [micStream, setMicStream] = useState(null);
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);

  // Embeddings collected during session
  const faceEmbeddingRef = useRef(null);
  const voiceEmbeddingRef = useRef(null);
  const faceFrameRef = useRef(null);
  const faceFramesRef = useRef([]);
  const voiceAntispoofRef = useRef(null);

  // Animated waveform ticker
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (phase !== "capturing") return;
    const id = setInterval(() => setTick((t) => t + 1), 80);
    return () => clearInterval(id);
  }, [phase]);

  // Load robots
  useEffect(() => {
    api.getRobots()
      .then((r) => { setRobots(r); if (r.length) setSelectedRobot(r[0].id); })
      .catch(console.error);
  }, []);

  // ── Camera helpers ────────────────────────────────────────────────────────
  const startCamera = async () => {
    setCamError(null);
    if (streamRef.current && streamRef.current.active) {
      if (videoRef.current && videoRef.current.srcObject !== streamRef.current) {
        videoRef.current.srcObject = streamRef.current;
        videoRef.current.play().catch(() => {});
      }
      return streamRef.current;
    }
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 } },
      });
      streamRef.current = s;
      setCamStream(s);
      if (videoRef.current) {
        videoRef.current.srcObject = s;
        await videoRef.current.play().catch(() => {});
      }
      // Wait for video element to be ready with valid dimensions
      await new Promise((resolve) => {
        let attempts = 0;
        const check = () => {
          attempts++;
          if (
            (videoRef.current && videoRef.current.readyState >= 2 && videoRef.current.videoWidth > 0) ||
            attempts > 20
          ) {
            resolve();
          } else {
            setTimeout(check, 50);
          }
        };
        check();
      });
      return s;
    } catch (e) {
      console.error("Camera error:", e);
      setCamError("Could not access camera. Please allow camera permissions.");
      return null;
    }
  };

  // Auto-start camera when mounting component
  useEffect(() => {
    startCamera();
    return () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, []);

  const stopCamera = () => {
    if (videoRef.current) videoRef.current.srcObject = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCamStream(null);
  };

  const captureFrame = () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return null;
    if (!video.videoWidth || !video.videoHeight || video.readyState < 2) return null;
    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 480;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg");
  };

  // ── Face capture — collect and combine multiple valid InsightFace frames ──
  const captureFaceEmbedding = async () => {
    const validSamples = [];

    for (
      let attempt = 0;
      attempt < FACE_SAMPLE_MAX_ATTEMPTS && validSamples.length < FACE_SAMPLE_TARGET;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, FACE_SAMPLE_INTERVAL_MS));

      const frame = captureFrame();
      if (!frame) continue;

      try {
        const response = await fetch("/api/authenticate-face", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image: frame }),
        });

        if (!response.ok) continue;

        const data = await response.json();
        if (!data.face_detected) continue;

        // Reject missing, malformed, non-finite or zero-length embeddings.
        // This does not change InsightFace; it validates its existing output.
        const embedding = normalizeFaceEmbedding(data.embedding);
        if (!embedding) continue;

        validSamples.push({ embedding, frame });
        setLivenessMessage(
          `Face samples collected: ${validSamples.length}/${FACE_SAMPLE_TARGET}. Keep your face steady.`
        );
      } catch (error) {
        console.error("Face authentication fetch error:", error);
      }
    }

    if (validSamples.length < FACE_SAMPLE_MINIMUM) {
      faceEmbeddingRef.current = null;
      faceFrameRef.current = null;
      setLivenessMessage(
        `Only ${validSamples.length} valid face samples were captured. Please improve lighting and try again.`
      );
      return false;
    }

    const combinedEmbedding = buildNormalizedMeanEmbedding(
      validSamples.map((sample) => sample.embedding)
    );

    if (!combinedEmbedding) {
      faceEmbeddingRef.current = null;
      faceFrameRef.current = null;
      setLivenessMessage("Could not combine the face samples. Please try again.");
      return false;
    }

    // Use the frame whose embedding is closest to the combined representation
    // for the existing passive anti-spoof check in the Node route.
    const representativeSample = validSamples.reduce((best, sample) => {
      const similarity = cosineSimilarity(sample.embedding, combinedEmbedding);
      return similarity > best.similarity ? { sample, similarity } : best;
    }, { sample: validSamples[0], similarity: -Infinity }).sample;

    faceEmbeddingRef.current = combinedEmbedding;
    faceFrameRef.current = representativeSample.frame;
    faceFramesRef.current = validSamples.slice(0, 3).map((s) => s.frame);

    setLivenessMessage(
      `Collected ${validSamples.length} valid face samples. Running identity matching.`
    );
    return true;
  };

  // ── Liveness / Anti-Spoofing ─────────────────────────────────────────────

const runLivenessCheck = async () => {
  livenessRunningRef.current = true;

  // Keep the existing blink + head-movement challenge, but do not make a
  // visible-eye blink the only way to proceed. This fallback helps when
  // sunglasses or other eye occlusion make EAR-based blink measurement
  // unreliable. Passive anti-spoofing is still required by the Node route.
  const firstTurn = Math.random() < 0.5 ? "left" : "right";
  const secondTurn = firstTurn === "left" ? "right" : "left";
  const blinkStageTimeout = 3500;
  const noFaceTimeout = 3000; // Switch to voice-only quickly if no face is presented
  const headTurnAfterBlinkTimeout = 5000;

  setLivenessStep("blink");
  setLivenessMessage("Look at the camera to blink, or wait for voice-only mode.");

  let stage = "blink";
  const earHistory = [];
  let openEarBaseline = 0;
  let headStart = null;
  let stageStartedAt = null;
  let sawFace = false;
  let blinkVerified = false;

  const startTime = Date.now();
  const timeout = 12000; // 12-second overall liveness limit.

  while (
    Date.now() - startTime < timeout &&
    livenessRunningRef.current
  ) {
    try {
      const frame = captureFrame();

      if (!frame) {
        if (!sawFace && Date.now() - startTime >= noFaceTimeout) {
          livenessRunningRef.current = false;
          setLivenessStep("skipped");
          setLivenessMessage("No face detected — proceeding with voice authentication.");
          return { passed: false, sawFace: false };
        }
        await new Promise((resolve) => setTimeout(resolve, stage === "blink" ? 40 : 140));
        continue;
      }

      const res = await fetch("/api/liveness-check", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ image: frame }),
      });

      if (!res.ok) {
        if (!sawFace && Date.now() - startTime >= noFaceTimeout) {
          livenessRunningRef.current = false;
          setLivenessStep("skipped");
          setLivenessMessage("Face check unavailable — proceeding with voice authentication.");
          return { passed: false, sawFace: false };
        }
        await new Promise((resolve) => setTimeout(resolve, stage === "blink" ? 40 : 140));
        continue;
      }

      const data = await res.json();

      if (!data.face_detected) {
        if (!sawFace && Date.now() - startTime >= noFaceTimeout) {
          livenessRunningRef.current = false;
          setLivenessStep("skipped");
          setLivenessMessage("No face detected — proceeding with voice authentication.");
          return { passed: false, sawFace: false };
        }
        setLivenessMessage(
          "Face not detected. Please look at the camera."
        );
        await new Promise((resolve) => setTimeout(resolve, stage === "blink" ? 40 : 140));
        continue;
      }

      sawFace = true;

      const nosePosition = Number(data.nose_position);
      if (!Number.isFinite(nosePosition)) {
        await new Promise((resolve) => setTimeout(resolve, stage === "blink" ? 40 : 140));
        continue;
      }

      // Start the blink timer only after the first usable face frame arrives.
      if (stage === "blink" && stageStartedAt === null) {
        stageStartedAt = Date.now();
      }

      const leftEAR = Number(data.left_ear);
      const rightEAR = Number(data.right_ear);
      const avgEarForDebug =
        Number.isFinite(leftEAR) && Number.isFinite(rightEAR)
          ? Number(((leftEAR + rightEAR) / 2).toFixed(3))
          : 0;

      setLivenessDebug({
        ear: avgEarForDebug,
        eyesClosed: Boolean(data.eyes_closed),
        nose: Number(nosePosition.toFixed(3)),
      });

      // STEP 1: Try the normal blink challenge first.
      if (stage === "blink") {
        if (Number.isFinite(leftEAR) && Number.isFinite(rightEAR)) {
          const averageEAR = (leftEAR + rightEAR) / 2;
          earHistory.push(averageEAR);

          if (earHistory.length > 20) {
            earHistory.shift();
          }

          if (averageEAR > openEarBaseline) {
            openEarBaseline = averageEAR;
          }

          // Adaptive threshold handles both MediaPipe EAR and OpenCV fallback:
          // detects an Open -> Closed (>= 1 frame) -> Open blink transition.
          const closeCutoff = Math.max(0.24, openEarBaseline * 0.82);
          let sawOpen = false;
          let sawClosed = false;
          let blinkDetected = false;

          for (const ear of earHistory) {
            const isClosed = ear < closeCutoff;
            if (!isClosed) {
              if (sawOpen && sawClosed) {
                blinkDetected = true;
                break;
              }
              sawOpen = true;
            } else if (sawOpen) {
              sawClosed = true;
            }
          }

          if (blinkDetected) {
            blinkVerified = true;
            stage = "passed";
            setLivenessStep("passed");
            setLivenessMessage("Blink detected ✓ Liveness verification passed.");
            livenessRunningRef.current = false;
            return { passed: true, sawFace: true };
          }
        }

        // If a blink cannot be measured (for example, when sunglasses cover
        // the eyes), continue with a directional challenge instead of ending
        // the entire authentication attempt. This does NOT bypass the passive
        // MiniFASNet check performed later by /api/authenticate.
        if (
          stage === "blink" &&
          Date.now() - stageStartedAt >= blinkStageTimeout
        ) {
          stage = firstTurn;
          headStart = nosePosition;
          stageStartedAt = Date.now();
          setLivenessStep(firstTurn);
          setLivenessMessage(
            `Blink could not be verified. Continue with the alternative movement challenge: slowly turn your head ${firstTurn.toUpperCase()}.`
          );
        }
      }

      // STEP 2: First head turn (direction selected for this session).
      else if (stage === firstTurn) {
        if (headStart === null) {
          headStart = nosePosition;
        }

        const movement = nosePosition - headStart;
        const firstTurnDetected = firstTurn === "left"
          ? movement < -0.06
          : movement > 0.06;

        if (firstTurnDetected) {
          stage = secondTurn;
          headStart = nosePosition;
          stageStartedAt = Date.now();
          setLivenessStep(secondTurn);
          setLivenessMessage(
            `${firstTurn.toUpperCase()} movement detected ✓ Now slowly turn your head ${secondTurn.toUpperCase()}.`
          );
        } else if (
          blinkVerified &&
          stageStartedAt !== null &&
          Date.now() - stageStartedAt >= headTurnAfterBlinkTimeout
        ) {
          stage = "passed";
          setLivenessStep("passed");
          setLivenessMessage("Blink liveness verified ✓");
          livenessRunningRef.current = false;
          return { passed: true, sawFace: true };
        }
      }

      // STEP 3: Opposite head turn.
      else if (stage === secondTurn) {
        if (headStart === null) {
          headStart = nosePosition;
        }

        const movement = nosePosition - headStart;
        const secondTurnDetected = secondTurn === "left"
          ? movement < -0.06
          : movement > 0.06;

        if (secondTurnDetected) {
          stage = "passed";
          setLivenessStep("passed");
          setLivenessMessage("Liveness verification passed ✓");
          livenessRunningRef.current = false;
          return { passed: true, sawFace: true };
        } else if (
          blinkVerified &&
          stageStartedAt !== null &&
          Date.now() - stageStartedAt >= headTurnAfterBlinkTimeout
        ) {
          stage = "passed";
          setLivenessStep("passed");
          setLivenessMessage("Blink liveness verified ✓");
          livenessRunningRef.current = false;
          return { passed: true, sawFace: true };
        }
      }

      await new Promise((resolve) => setTimeout(resolve, stage === "blink" ? 40 : 140));
    } catch (error) {
      console.error("Liveness check error:", error);
      await new Promise((resolve) => setTimeout(resolve, stage === "blink" ? 40 : 140));
    }
  }

  livenessRunningRef.current = false;
  if (!sawFace) {
    setLivenessStep("skipped");
    setLivenessMessage("No face detected — proceeding with voice authentication.");
    return { passed: false, sawFace: false };
  }
  setLivenessStep("failed");
  setLivenessMessage(
    "Face liveness failed — proceeding with voice verification."
  );
  return { passed: false, sawFace: true };
};

  // ── WAV encoding helpers (same as Enroll) ────────────────────────────────
  const encodeWav = (pcmData, sampleRate) => {
    const numChannels = 1, bitsPerSample = 16;
    const byteRate = sampleRate * numChannels * bitsPerSample / 8;
    const blockAlign = numChannels * bitsPerSample / 8;
    const dataLength = pcmData.length * 2;
    const buffer = new ArrayBuffer(44 + dataLength);
    const view = new DataView(buffer);
    const writeStr = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
    writeStr(0, "RIFF"); view.setUint32(4, 36 + dataLength, true);
    writeStr(8, "WAVE"); writeStr(12, "fmt ");
    view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true); view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true); view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true); writeStr(36, "data");
    view.setUint32(40, dataLength, true);
    let offset = 44;
    for (let i = 0; i < pcmData.length; i++, offset += 2) {
      const s = Math.max(-1, Math.min(1, pcmData[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    }
    return new Blob([buffer], { type: "audio/wav" });
  };

  const blobToWavBase64 = async (blob) => {
    const arrayBuffer = await blob.arrayBuffer();
    const audioCtx = new AudioContext({ sampleRate: 16000 });
    const decoded = await audioCtx.decodeAudioData(arrayBuffer);
    audioCtx.close();
    const wavBlob = encodeWav(decoded.getChannelData(0), 16000);
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.readAsDataURL(wavBlob);
      reader.onloadend = () => resolve(reader.result);
    });
  };

  // ── Voice capture — record 5 s, convert to WAV, send to pipeline ─────────
  const captureVoiceEmbedding = (activeMicStream) =>
    new Promise((resolve) => {
      if (!activeMicStream) return resolve(false);
      const recorder = new MediaRecorder(activeMicStream);
      const chunks = [];

      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };

      recorder.onstop = async () => {
        try {
          const blob = new Blob(chunks, { type: "audio/webm" });
          const wavBase64 = await blobToWavBase64(blob);
          const res = await fetch("/api/authenticate-voice", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ audio: wavBase64 }),  // uses same defaults as enrollment
          });
          const data = await res.json();
          if (data.antispoof) {
            voiceAntispoofRef.current = data.antispoof;
          }
          if (data.accepted && data.embedding?.length) {
            voiceEmbeddingRef.current = data.embedding;
            resolve(true);
          } else {
            resolve(false);
          }
        } catch { resolve(false); }
      };

      recorder.start();
      setTimeout(() => recorder.stop(), 5000);
    });

  // ── Main session flow (Simultaneous Face + Voice with Early-Exit) ─────────
  const startSession = async () => {
    setPhase("capturing");
    setFaceScore(0);
    setVoiceScore(0);
    setFusedScore(0);
    setAuthResult(null);
    faceEmbeddingRef.current = null;
    voiceEmbeddingRef.current = null;
    faceFrameRef.current = null;
    faceFramesRef.current = [];
    voiceAntispoofRef.current = null;
    setLivenessDebug({ ear: 0, eyesClosed: false, nose: 0 });

    // Start camera and microphone simultaneously
    const [camera, activeMic] = await Promise.all([
      startCamera(),
      navigator.mediaDevices
        .getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        })
        .catch((e) => {
          console.error("Mic error:", e);
          return null;
        }),
    ]);

    if (activeMic) setMicStream(activeMic);

    if (!camera && !activeMic) {
      setPhase("result");
      setAuthResult({
        result: "denied",
        reason: "Neither camera nor microphone could be started.",
        faceScore: 0,
        voiceScore: 0,
        fusedScore: 0,
      });
      return;
    }

    if (activeMic) setIsRecordingVoice(true);

    let settled = false;
    let lastDeniedResult = null;

    const finishSession = (result) => {
      if (settled) return;
      settled = true;
      livenessRunningRef.current = false;
      setIsRecordingVoice(false);
      activeMic?.getTracks().forEach((t) => t.stop());
      setMicStream(null);
      setFaceScore(result.faceScore || 0);
      setVoiceScore(result.voiceScore || 0);
      setFusedScore(result.fusedScore || 0);
      setAuthResult(result);
      setPhase("result");
    };

    const faceBranch = async () => {
      if (!camera) {
        setLivenessStep("skipped");
        setLivenessMessage("Camera unavailable — using voice authentication.");
        return;
      }

      const liveness = await runLivenessCheck();
      if (settled || !liveness.passed) return;

      const faceCaptured = await captureFaceEmbedding();
      if (settled || !faceCaptured) return;

      try {
        const res = await api.authenticate({
          faceEmbedding: faceEmbeddingRef.current,
          voiceEmbedding: null,
          robotId: selectedRobot,
          faceFrame: faceFrameRef.current,
          faceFrames: faceFramesRef.current,
          voiceAntispoof: null,
        });
        if (settled) return;
        if (res.result === "granted" || res.antiSpoofLabel === "SPOOF") {
          finishSession(res);
        } else {
          lastDeniedResult = res;
        }
      } catch (e) {
        console.error("Face auth error:", e);
      }
    };

    const voiceBranch = async () => {
      if (!activeMic) return;
      const voiceCaptured = await captureVoiceEmbedding(activeMic);
      setIsRecordingVoice(false);
      if (settled) return;

      const hasVoiceSpoof =
        voiceAntispoofRef.current && !voiceAntispoofRef.current.is_live;

      if (!voiceCaptured && !hasVoiceSpoof) return;

      try {
        const res = await api.authenticate({
          faceEmbedding: null,
          voiceEmbedding: voiceEmbeddingRef.current,
          robotId: selectedRobot,
          faceFrame: null,
          faceFrames: [],
          voiceAntispoof: voiceAntispoofRef.current,
        });
        if (settled) return;
        if (res.result === "granted" || hasVoiceSpoof) {
          finishSession(res);
        } else {
          lastDeniedResult = res;
        }
      } catch (e) {
        console.error("Voice auth error:", e);
      }
    };

    await Promise.all([faceBranch(), voiceBranch()]);

    if (!settled) {
      finishSession(
        lastDeniedResult || {
          result: "denied",
          reason: "Authentication failed. Neither face nor voice met the threshold.",
          faceScore: 0,
          voiceScore: 0,
          fusedScore: 0,
        }
      );
    }
  };

  const reset = () => {
  livenessRunningRef.current = false;

  micStream?.getTracks().forEach((t) => t.stop());
  setMicStream(null);

  setPhase("idle");

  setIsRecordingVoice(false);
  setLivenessStep("idle");
  setLivenessMessage("Liveness check not started.");
  setLivenessDebug({ ear: 0, eyesClosed: false, nose: 0 });

  setFaceScore(0);
  setVoiceScore(0);
  setFusedScore(0);
  setAuthResult(null);

  faceEmbeddingRef.current = null;
  voiceEmbeddingRef.current = null;
  faceFrameRef.current = null;
  voiceAntispoofRef.current = null;
};

  const isRunning = phase === "capturing" || phase === "processing";

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Live session"
        title="Multimodal authentication"
        description="Verify a subject using synchronized face and voice capture. Scores are computed separately and fused."
        actions={
          robots.length > 0 ? (
            <Select value={selectedRobot} onValueChange={setSelectedRobot}>
              <SelectTrigger className="h-9 w-64 bg-surface shadow-none">
                <SelectValue placeholder="Target robot" />
              </SelectTrigger>
              <SelectContent>
                {robots.map((r) => (
                  <SelectItem key={r.id} value={r.id}>
                    {r.name} · {r.location}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <span className="text-sm text-muted-foreground">No robots registered</span>
          )
        }
      />

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Camera + Mic panels */}
        <Card className="border-border shadow-none lg:col-span-2">
          <CardContent className="grid gap-4 p-4 sm:grid-cols-2">

            {/* Camera */}
            <div className="relative overflow-hidden rounded-lg border border-border bg-[oklch(0.20_0.02_250)]">
              <style dangerouslySetInnerHTML={{__html: `
                @keyframes scan {
                  0% { top: 0%; }
                  50% { top: 100%; }
                  100% { top: 0%; }
                }
                .scan-line {
                  animation: scan 2.5s linear infinite;
                }
              `}} />
              <div className="aspect-[4/3] w-full relative overflow-hidden">
                {/* Video always mounted so ref is stable — hidden when no stream */}
                <video
                  ref={setVideoRef}
                  autoPlay
                  playsInline
                  muted
                  className={`absolute inset-0 h-full w-full object-cover transform -scale-x-100 ${camStream ? "opacity-100" : "opacity-0"}`}
                />
                {camStream && isRunning && (
                  <div className="absolute inset-x-0 h-1.5 bg-green-500 shadow-[0_0_12px_#22c55e] scan-line z-20 pointer-events-none" />
                )}
                {camStream && (
                  <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
                    {/* Corner brackets */}
                    <div className="relative h-[78%] w-[58%]">
                      <span className="absolute left-0 top-0 h-4 w-4 rounded-tl-md border-l-2 border-t-2 border-emerald-400/90" />
                      <span className="absolute right-0 top-0 h-4 w-4 rounded-tr-md border-r-2 border-t-2 border-emerald-400/90" />
                      <span className="absolute bottom-0 left-0 h-4 w-4 rounded-bl-md border-b-2 border-l-2 border-emerald-400/90" />
                      <span className="absolute bottom-0 right-0 h-4 w-4 rounded-br-md border-b-2 border-r-2 border-emerald-400/90" />
                      {/* Face distance oval guide */}
                      <div className="absolute inset-x-[10%] inset-y-[6%] rounded-[9999px] border-2 border-dashed border-emerald-400/80 shadow-[0_0_16px_rgba(52,211,153,0.25)]" />
                    </div>
                  </div>
                )}
                {!camStream && (
                  <div className="absolute inset-0 grid place-items-center text-primary-foreground/60 p-4 text-center">
                    <div>
                      <Camera className="mx-auto h-6 w-6 opacity-50 mb-2" />
                      {camError ? (
                        <div className="space-y-2">
                          <p className="text-xs text-red-400 font-medium">{camError}</p>
                          <Button size="sm" variant="outline" onClick={startCamera} className="text-xs h-7">
                            Retry Camera
                          </Button>
                        </div>
                      ) : (
                        <div>
                          <div className="text-xs opacity-50">Camera stream · Cam-01</div>
                          <Button size="sm" variant="ghost" onClick={startCamera} className="mt-2 text-xs h-7 text-primary-foreground/80">
                            Start Camera Stream
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
              <canvas ref={canvasRef} className="hidden" />
              <div className="pointer-events-none absolute left-4 top-4 z-20 flex items-center gap-1.5 rounded-full bg-black/40 px-2 py-0.5 text-[11px] text-white">
                <span className={`h-1.5 w-1.5 rounded-full ${camStream ? (isRunning ? "animate-pulse bg-red-500" : "bg-emerald-500") : "bg-white/40"}`} />
                {camStream ? (isRunning ? "LIVE SCAN" : "CAMERA ACTIVE") : "STANDBY"}
              </div>
              <div className="absolute inset-x-4 bottom-3 text-[11px] text-white/70 bg-black/50 backdrop-blur px-2.5 py-1 rounded">
                Face detection ·{" "}
{phase === "idle"
  ? (camStream ? "Ready" : "Standby")
  : phase === "capturing"
  ? livenessStep === "passed"
    ? "Liveness passed ✓"
    : livenessStep === "skipped"
    ? "Voice-only mode"
    : livenessStep === "failed"
    ? "Liveness failed"
    : "Liveness check…"
  : phase === "processing"
  ? "Processing embedding…"
  : faceEmbeddingRef.current
  ? "Captured ✓"
  : "No face found"}
              </div>
            </div>

            {/* Microphone */}
            <div className="relative overflow-hidden rounded-lg border border-border bg-[oklch(0.20_0.02_250)] p-5">
              <div className="text-xs text-primary-foreground/70">Microphone · Mic-01</div>
              <div className="mt-6 flex h-28 items-end gap-[2px]">
                {Array.from({ length: 48 }).map((_, i) => {
                  const active = isRunning;
                  const h = active
                    ? 10 + Math.abs(Math.sin(i * 0.5 + tick * 0.3)) * 85
                    : 6;
                  return (
                    <div
                      key={i}
                      className="flex-1 rounded-sm bg-primary-foreground/50 transition-all duration-75"
                      style={{ height: `${h}%`, opacity: active ? 0.85 : 0.25 }}
                    />
                  );
                })}
              </div>
              <div className="mt-5 flex items-center justify-between text-[11px] text-primary-foreground/60">
                <span className="flex items-center gap-1.5">
                  <Waves className="h-3 w-3" />
                  {isRecordingVoice ? "Recording passphrase (5s)…" : "Passphrase channel"}
                </span>
                <span>
                  {phase === "result" && voiceEmbeddingRef.current
                    ? "Captured ✓"
                    : "Noise: −42 dB"}
                </span>
              </div>
              <div className="mt-3 rounded border border-primary-foreground/10 bg-black/20 px-3 py-2 text-center text-[11px] italic text-primary-foreground/60">
                "My voice is my key, verify me on AVAR."
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Scores panel */}
        <Card className="border-border shadow-none">
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">Confidence fusion</CardTitle>
            <p className="text-xs text-muted-foreground">
              Grant if Face ≥ {THRESHOLD}% OR Voice ≥ {THRESHOLD}% · Fused = {FACE_W} face + {VOICE_W} voice
            </p>
          </CardHeader>
          <CardContent className="space-y-5">

            {/* Face score */}
            <div>
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  <Camera className="h-3.5 w-3.5" /> Face
                </span>
                <span className="tabular-nums font-medium">{faceScore.toFixed(1)}%</span>
              </div>
              <Progress value={faceScore} className="h-1.5" />
            </div>

            {/* Voice score */}
            <div>
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  <Mic className="h-3.5 w-3.5" /> Voice
                </span>
                <span className="tabular-nums font-medium">{voiceScore.toFixed(1)}%</span>
              </div>
              <Progress value={voiceScore} className="h-1.5" />
            </div>

            {/* Fused score */}
            <div className="rounded-lg border border-border bg-surface p-4">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Fused score</span>
                <span className="tabular-nums font-semibold text-foreground">
                  {fusedScore.toFixed(1)}%
                </span>
              </div>
              <Progress
                value={fusedScore}
                className={`mt-2 h-2 ${fusedScore >= THRESHOLD ? "[&>div]:bg-green-500" : ""}`}
              />
              <div className="mt-1.5 text-[10px] text-muted-foreground">
                = Face × {FACE_W} + Voice × {VOICE_W}
              </div>
            </div>

            {/* Status / result */}
            <div className="rounded-lg border border-border bg-surface p-4">
              {phase === "idle" && (
                <div className="text-center text-sm text-muted-foreground">
                  Session ready. Begin capture to authenticate.
                </div>
              )}
              {phase === "capturing" && (
  <div className="space-y-3">
    <StatusBadge tone="info">
      {livenessStep === "passed"
        ? "Liveness verified ✓"
        : livenessStep === "skipped"
        ? "Voice-only mode"
        : "Liveness verification"}
    </StatusBadge>

    <div className="rounded-lg border border-border bg-background p-3">
      <div className="text-sm font-medium text-foreground">
        {livenessMessage}
      </div>

      <div className="mt-3 space-y-1.5 text-xs text-muted-foreground">
        <p className="mb-2 text-[11px]">Follow the highlighted prompt. The head-turn order may vary.</p>
        <div className={livenessStep === "blink" ? "font-medium text-primary" : ""}>
          👁️ Blink your eyes (when measurable)
        </div>

        <div className={livenessStep === "left" ? "font-medium text-primary" : ""}>
          ← Turn your head LEFT
        </div>

        <div className={livenessStep === "right" ? "font-medium text-primary" : ""}>
          → Turn your head RIGHT
        </div>

        <div className={livenessStep === "passed" ? "font-medium text-green-600" : ""}>
          ✓ Liveness verification passed
        </div>
        <div className="mt-3 rounded-md bg-muted/50 p-2 text-[11px] text-muted-foreground">
  <div>EAR: {livenessDebug.ear}</div>
  <div>
    Eyes: {livenessDebug.eyesClosed ? "Closed" : "Open"}
  </div>
  <div>Nose position: {livenessDebug.nose}</div>
</div>
      </div>
    </div>

    {livenessStep === "passed" && (
      <p className="text-xs text-muted-foreground">
        Starting face and voice authentication…
      </p>
    )}
  </div>
)}
              {phase === "processing" && (
                <StatusBadge tone="warning">Running decision engine…</StatusBadge>
              )}
              {phase === "result" && authResult && (
                <div className="text-center space-y-2">
                  {authResult.result === "granted" ? (
                    <>
                      <CheckCircle2 className="mx-auto h-7 w-7 text-green-500" />
                      <div className="text-sm font-semibold text-green-600">Access granted</div>
                      <div className="text-xs text-muted-foreground">
                        Identified as{" "}
                        <span className="font-medium text-foreground">
                          {authResult.matchedUser?.name}
                        </span>
                        {" "}· {authResult.matchedUser?.role}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        Latency: {authResult.latencyMs} ms
                      </div>
                    </>
                  ) : (
                    <>
                      <XCircle className="mx-auto h-7 w-7 text-red-500" />
                      <div className="text-sm font-semibold text-red-600">Access denied</div>
                      <div className="text-xs text-muted-foreground">{authResult.reason}</div>
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="flex gap-2">
              <Button
                className="flex-1"
                onClick={phase === "result" ? reset : startSession}
                disabled={isRunning}
              >
                <Play className="mr-1.5 h-4 w-4" />
                {phase === "result" ? "Run again" : "Start session"}
              </Button>
              <Button variant="outline" onClick={reset} disabled={isRunning}>
                Cancel
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Pipeline steps */}
      <Card className="border-border shadow-none">
        <CardHeader className="pb-2">
          <CardTitle className="text-base font-semibold">Session pipeline</CardTitle>
          <p className="text-xs text-muted-foreground">
            Steps executed by the AVAR authentication engine.
          </p>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-5">
          {[
            { label: "Input capture",        done: phase !== "idle" },
            { label: "Noise reduction",      done: phase === "processing" || phase === "result" },
            { label: "Feature extraction",   done: phase === "processing" || phase === "result" },
            { label: "Cosine matching",      done: phase === "result" },
            { label: "Decision & logging",   done: phase === "result" },
          ].map((s, i) => (
            <div
              key={s.label}
              className={`rounded-lg border p-4 transition-colors ${
                s.done ? "border-green-500/30 bg-green-500/5" : "border-border bg-surface"
              }`}
            >
              <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Step {i + 1}
              </div>
              <div className="mt-2 flex items-center gap-2 text-sm font-medium">
                <ShieldCheck className={`h-4 w-4 ${s.done ? "text-green-500" : "text-primary"}`} />
                {s.label}
              </div>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
