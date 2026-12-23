
import os
import math
import cv2
import onnxruntime as ort
import numpy as np

try:
    import mediapipe as mp
    HAS_MEDIAPIPE = True
except ImportError:
    mp = None
    HAS_MEDIAPIPE = False
    print("[Liveness] mediapipe not installed — using RetinaFace + OpenCV fallback.")


# Debug image writing is disabled by default to avoid persisting biometric crops.
DEBUG_ANTISPOOF = os.getenv("AVAR_DEBUG_ANTISPOOF", "0").strip().lower() in {"1", "true", "yes"}


# ============================================================
# Model paths
# ============================================================

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MODELS_DIR = os.path.join(BASE_DIR, "models")


def find_model(filename):
    """Find a model in backend/models or backend."""
    candidates = [
        os.path.join(MODELS_DIR, filename),
        os.path.join(BASE_DIR, filename),
    ]
    for path in candidates:
        if os.path.isfile(path):
            return path
    raise FileNotFoundError(
        f"Cannot find {filename}. Checked: {candidates}"
    )


# RetinaFace face detector
RETINAFACE_PROTO = find_model("deploy.prototxt")
RETINAFACE_MODEL = find_model("Widerface-RetinaFace.caffemodel")
face_detector = cv2.dnn.readNetFromCaffe(
    RETINAFACE_PROTO,
    RETINAFACE_MODEL,
)

# MiniFASNet anti-spoofing model
ANTISPOOF_MODEL = find_model("minifasnet_v2.onnx")
anti_spoof_session = ort.InferenceSession(
    ANTISPOOF_MODEL,
    providers=["CPUExecutionProvider"],
)


# ============================================================
# MediaPipe Face Landmarker (with OpenCV fallback)
# ============================================================

landmarker = None
LANDMARKER_MODEL = os.path.join(BASE_DIR, "face_landmarker.task")

if HAS_MEDIAPIPE and os.path.isfile(LANDMARKER_MODEL):
    try:
        BaseOptions = mp.tasks.BaseOptions
        FaceLandmarker = mp.tasks.vision.FaceLandmarker
        FaceLandmarkerOptions = mp.tasks.vision.FaceLandmarkerOptions
        VisionRunningMode = mp.tasks.vision.RunningMode

        options = FaceLandmarkerOptions(
            base_options=BaseOptions(
                model_asset_path=LANDMARKER_MODEL
            ),
            running_mode=VisionRunningMode.IMAGE,
            num_faces=1,
        )
        landmarker = FaceLandmarker.create_from_options(options)
        print("[Liveness] MediaPipe FaceLandmarker loaded successfully.")
    except Exception as e:
        print(f"[Liveness] MediaPipe FaceLandmarker failed to load, using OpenCV fallback: {e}")

eye_cascade = cv2.CascadeClassifier(
    cv2.data.haarcascades + "haarcascade_eye.xml"
)
if eye_cascade.empty():
    eye_cascade = cv2.CascadeClassifier(
        cv2.data.haarcascades + "haarcascade_eye_tree_eyeglasses.xml"
    )


# ============================================================
# Face landmark indices
# ============================================================

LEFT_EYE = [33, 160, 158, 133, 153, 144]
RIGHT_EYE = [362, 385, 387, 263, 373, 380]
NOSE_TIP = 1


# ============================================================
# Utility and Eye Aspect Ratio
# ============================================================

def distance(p1, p2):
    return math.sqrt(
        (p1[0] - p2[0]) ** 2 +
        (p1[1] - p2[1]) ** 2
    )


def eye_aspect_ratio(landmarks, eye_indices, width, height):
    points = []

    for index in eye_indices:
        landmark = landmarks[index]
        points.append((
            landmark.x * width,
            landmark.y * height,
        ))

    vertical_1 = distance(points[1], points[5])
    vertical_2 = distance(points[2], points[4])
    horizontal = distance(points[0], points[3])

    if horizontal == 0:
        return 0.0

    return (vertical_1 + vertical_2) / (2.0 * horizontal)


# ============================================================
# Process one frame
# ============================================================

def _detect_best_face_retinaface(frame, conf_threshold=0.3):
    """Detect the highest-confidence face box (left, top, right, bottom) using RetinaFace."""
    height, width = frame.shape[:2]
    if height < 2 or width < 2:
        return None

    aspect_ratio = width / height
    detector_frame = frame.copy()
    if width * height >= 192 * 192:
        detector_frame = cv2.resize(
            detector_frame,
            (
                max(1, int(192 * math.sqrt(aspect_ratio))),
                max(1, int(192 / math.sqrt(aspect_ratio))),
            ),
            interpolation=cv2.INTER_LINEAR,
        )

    blob = cv2.dnn.blobFromImage(
        detector_frame,
        scalefactor=1.0,
        size=(detector_frame.shape[1], detector_frame.shape[0]),
        mean=(104, 117, 123),
    )

    face_detector.setInput(blob, "data")
    detections = np.asarray(face_detector.forward("detection_out")).reshape(-1, 7)
    if detections.size == 0:
        return None

    detection = detections[int(np.argmax(detections[:, 2]))]
    if float(detection[2]) < conf_threshold:
        return None

    det_h, det_w = detector_frame.shape[:2]
    left = max(0, min(int(detection[3] * det_w * width / det_w), width - 1))
    top = max(0, min(int(detection[4] * det_h * height / det_h), height - 1))
    right = max(0, min(int(detection[5] * det_w * width / det_w), width - 1))
    bottom = max(0, min(int(detection[6] * det_h * height / det_h), height - 1))

    if right - left + 1 <= 1 or bottom - top + 1 <= 1:
        return None
    return left, top, right, bottom


def process_liveness_frame(frame):
    if frame is None:
        return {
            "face_detected": False,
            "left_ear": 0.0,
            "right_ear": 0.0,
            "eyes_closed": False,
            "nose_position": 0.5,
        }

    height, width = frame.shape[:2]

    if landmarker is not None:
        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        mp_image = mp.Image(
            image_format=mp.ImageFormat.SRGB,
            data=rgb,
        )
        result = landmarker.detect(mp_image)

        if not result.face_landmarks:
            return {
                "face_detected": False,
                "left_ear": 0.0,
                "right_ear": 0.0,
                "eyes_closed": False,
                "nose_position": 0.5,
            }

        landmarks = result.face_landmarks[0]
        left_ear = eye_aspect_ratio(landmarks, LEFT_EYE, width, height)
        right_ear = eye_aspect_ratio(landmarks, RIGHT_EYE, width, height)
        average_ear = (left_ear + right_ear) / 2.0
        return {
            "face_detected": True,
            "left_ear": float(left_ear),
            "right_ear": float(right_ear),
            "eyes_closed": bool(average_ear < 0.21),
            "nose_position": float(landmarks[NOSE_TIP].x),
        }

    # Fallback when MediaPipe is unavailable: RetinaFace box + OpenCV eye cascade
    box = _detect_best_face_retinaface(frame)
    if box is None:
        return {
            "face_detected": False,
            "left_ear": 0.0,
            "right_ear": 0.0,
            "eyes_closed": False,
            "nose_position": 0.5,
        }

    left, top, right, bottom = box
    face_w = max(1, right - left)
    face_h = max(1, bottom - top)
    nose_position = ((left + right) / 2.0) / max(1, width)

    eyes_closed = False
    est_ear = 0.29
    eye_y1 = top + int(face_h * 0.20)
    eye_y2 = top + max(1, int(face_h * 0.50))
    eye_x1 = left + int(face_w * 0.12)
    eye_x2 = left + max(1, int(face_w * 0.88))

    eye_roi_bgr = frame[eye_y1:eye_y2, eye_x1:eye_x2]
    if eye_roi_bgr.size > 0:
        gray_roi = cv2.cvtColor(eye_roi_bgr, cv2.COLOR_BGR2GRAY)
        eq_roi = cv2.equalizeHist(gray_roi)

        eyes = []
        if not eye_cascade.empty():
            min_eye = (max(8, face_w // 11), max(8, face_h // 14))
            eyes = eye_cascade.detectMultiScale(eq_roi, 1.1, 3, minSize=min_eye)

        # Measure vertical contrast (iris/eyelid edges drop noticeably when eyes close)
        small_eye = cv2.resize(gray_roi, (96, 32), interpolation=cv2.INTER_AREA).astype(np.float32)
        norm_eye = small_eye / (float(np.mean(small_eye)) + 1e-5)
        sobel_y = float(np.mean(np.abs(cv2.Sobel(norm_eye, cv2.CV_32F, 0, 1))))

        # Drive est_ear continuously from vertical eye contrast so closing eyes
        # reliably drops EAR even if Haar cascade still matches eyebrow/socket.
        est_ear = float(np.clip(0.14 + sobel_y * 0.50 + (0.02 if len(eyes) >= 2 else 0.0), 0.14, 0.34))
        eyes_closed = est_ear < 0.24

    return {
        "face_detected": True,
        "left_ear": float(est_ear),
        "right_ear": float(est_ear),
        "eyes_closed": bool(eyes_closed),
        "nose_position": float(nose_position),
    }


# ============================================================
# Blink detection
# ============================================================

def detect_blink(ear_history, min_closed_frames=2):
    if len(ear_history) < min_closed_frames + 2:
        return False

    closed = [ear < 0.21 for ear in ear_history]

    for i in range(len(closed) - min_closed_frames):
        if all(closed[i:i + min_closed_frames]):
            if any(not value for value in closed[
                i + min_closed_frames:
            ]):
                return True

    return False


# ============================================================
# Face anti-spoofing
# ============================================================

def predict_face_anti_spoof(frame):
    if frame is None:
        return {
            "anti_spoof_label": "UNKNOWN",
            "anti_spoof_scores": None,
        }

    height, width = frame.shape[:2]
    box = _detect_best_face_retinaface(frame, conf_threshold=0.3)
    if box is None:
        return {
            "anti_spoof_label": "UNKNOWN",
            "anti_spoof_scores": None,
        }

    left, top, right, bottom = box
    box_w = right - left + 1
    box_h = bottom - top + 1

    # Expand crop around face, keeping it inside the frame
    scale = min(
        2.7,
        (height - 1) / box_h,
        (width - 1) / box_w,
    )

    center_x = (left + right) / 2.0
    center_y = (top + bottom) / 2.0

    crop_w = box_w * scale
    crop_h = box_h * scale

    x1 = max(0, int(center_x - crop_w / 2))
    y1 = max(0, int(center_y - crop_h / 2))
    x2 = min(width, int(center_x + crop_w / 2))
    y2 = min(height, int(center_y + crop_h / 2))

    face = frame[y1:y2, x1:x2]

    # First check whether a valid face crop exists
    if face.size == 0:
        return {
            "anti_spoof_label": "UNKNOWN",
            "anti_spoof_scores": None,
        }

    # Save a biometric crop only when explicitly enabled for local debugging.
    if DEBUG_ANTISPOOF:
        debug_path = os.path.join(BASE_DIR, "debug_antispoof_crop.jpg")
        if cv2.imwrite(debug_path, face):
            print("ANTI-SPOOF FACE CROP:", face.shape)
            print("DEBUG IMAGE SAVED:", debug_path)

    # MiniFASNet ONNX preprocessing
    face = np.ascontiguousarray(face)

    face = cv2.resize(
        face,
        (80, 80),
        interpolation=cv2.INTER_LINEAR
    )

    # Keep original pixel range: 0 to 255
    face = face.astype(np.float32)

    # Convert HWC to NCHW
    face = np.transpose(face, (2, 0, 1))[None, ...]

    face = np.ascontiguousarray(face)

    # Run MiniFASNet once for this frame.
    input_name = anti_spoof_session.get_inputs()[0].name
    output = anti_spoof_session.run(
        None,
        {input_name: face},
    )[0]

    logits = np.asarray(output).reshape(-1)

    if logits.size != 3 or not np.all(np.isfinite(logits)):
        return {
            "anti_spoof_label": "UNKNOWN",
            "anti_spoof_scores": None,
        }

    # Softmax
    exp_scores = np.exp(logits - np.max(logits))
    probabilities = exp_scores / np.sum(exp_scores)

    # These class names must match the model's verified label order.
    labels = ["SPOOF", "LIVE", "SPOOF"]
    predicted_class = int(np.argmax(probabilities))

    return {
        "anti_spoof_label": labels[predicted_class],
        "anti_spoof_scores": probabilities.tolist(),
        "predicted_class": predicted_class,
    }


# ============================================================
# Head movement detection
# ============================================================

def calculate_head_direction(nose_positions):
    if len(nose_positions) < 5:
        return "UNKNOWN"

    movement = nose_positions[-1] - nose_positions[0]

    if movement < -0.06:
        return "LEFT"

    if movement > 0.06:
        return "RIGHT"

    return "CENTER"


# ============================================================
# Final liveness evaluation
# ============================================================

def evaluate_liveness(
    blink_detected,
    left_movement,
    right_movement,
):
    checks_passed = sum((
        bool(blink_detected),
        bool(left_movement),
        bool(right_movement),
    ))

    return {
        "liveness_passed": checks_passed == 3,
        "blink_detected": bool(blink_detected),
        "left_movement": bool(left_movement),
        "right_movement": bool(right_movement),
        "checks_passed": checks_passed,
        "total_checks": 3,
    }
