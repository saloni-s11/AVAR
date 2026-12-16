import cv2
from liveness import predict_face_anti_spoof

camera = cv2.VideoCapture(0, cv2.CAP_DSHOW)

camera.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
camera.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)

if not camera.isOpened():
    print("ERROR: Camera could not open")
    raise SystemExit

print("Look at the camera, then press SPACE to test.")

while True:

    ok, frame = camera.read()

    if not ok:
        print("ERROR: Could not capture frame")
        break

    cv2.imshow("Anti-Spoofing Test - SPACE to test", frame)

    key = cv2.waitKey(1) & 0xFF

    if key == 32:

        h, w = frame.shape[:2]

        # Convert landscape frame to portrait 3:4
        target_width = int(h * 3 / 4)

        if w > target_width:
            x1 = (w - target_width) // 2
            test_frame = frame[:, x1:x1 + target_width]
        else:
            test_frame = frame

        print("Original shape:", frame.shape)
        print("Test shape:", test_frame.shape)

        print(
            "Test width/height:",
            round(test_frame.shape[1] / test_frame.shape[0], 3)
        )

        result = predict_face_anti_spoof(test_frame)

        print("MODEL RESULT:", result)

        break

    if key == 27:
        break

camera.release()
cv2.destroyAllWindows()