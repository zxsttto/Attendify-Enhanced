import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useNavigate, useLocation, useSearchParams } from "react-router-dom";
import {
  Text,
  Badge,
  Button,
  ActionIcon,
  Stack,
  Group,
  Loader,
  SegmentedControl,
  TextInput,
  Alert,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconCamera,
  IconCheck,
  IconX,
  IconArrowLeft,
  IconUsers,
  IconCameraRotate,
  IconQrcode,
  IconUser,
  IconSearch,
  IconVolume,
  IconVolumeOff,
  IconBellCheck,
} from "@tabler/icons-react";
import { getSession } from "../../api/sessions";
import { getLiveStats, processFrame, qrCheckIn } from "../../api/scanner";
import { getAttendees, type AttendeeResponse } from "../../api/attendees";
import { sendHeartbeat } from "../../api/devices";
import { useAuthStore } from "../../store/authStore";
import { useCamera, useWebSocket } from "../../hooks";
import { isVirtualCameraLabel } from "../../utils/cameraIntegrity";
import StudentSearchModal from "../../components/marshal/StudentSearchModal";
import VerificationBadge from "../../components/shared/VerificationBadge";
import ThemeToggle from "../../components/layout/ThemeToggle";
import { playSuccessFeedback, playFailedFeedback } from "../../utils/scannerFeedback";
import {
  publishScannerSync,
  subscribeLocalScannerSync,
  type UnrecognizedAlert,
} from "../../utils/scannerSync";
import type { SessionResponse } from "../../types/session";
import type { FaceIdentification, FrameProcessResponse, LiveStats, WSMessage } from "../../types/scanner";
import { formatTime } from "../../utils/formatters";
import "./MobileScannerMode.css";

export default function MobileScannerMode() {
  const { sessionId } = useParams<{ sessionId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();

  // If opened directly with ?mode=qr or ?mode=face (or /qr-checkin), launch straight into the camera sheet
  const explicitQr = location.pathname.includes("qr-checkin") || searchParams.get("mode") === "qr";
  const explicitFace = searchParams.get("mode") === "face";
  const initialCameraMode: "face" | "qr" | null = explicitQr
    ? "qr"
    : explicitFace
      ? "face"
      : null;

  const [session, setSession] = useState<SessionResponse | null>(null);
  const [stats, setStats] = useState<LiveStats | null>(null);
  const [attendees, setAttendees] = useState<AttendeeResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Console tabs & search
  const [activeTab, setActiveTab] = useState<"attention" | "recorded">("attention");
  const [selectedAction, setSelectedAction] = useState<"qr" | "face" | "manual">(
    explicitFace ? "face" : "qr",
  );
  const [recordedSearch, setRecordedSearch] = useState("");
  const [identified, setIdentified] = useState<WSMessage[]>([]);
  const [alerts, setAlerts] = useState<UnrecognizedAlert[]>([]);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(
    () => localStorage.getItem("mobile_scanner_sound") !== "false",
  );

  // On-demand camera state
  const [cameraMode, setCameraMode] = useState<"face" | "qr" | null>(initialCameraMode);
  const [facingMode, setFacingMode] = useState<"user" | "environment">(
    explicitQr ? "environment" : "user",
  );
  const [activeDeviceId, setActiveDeviceId] = useState<string>("");
  const [activeAlertId, setActiveAlertId] = useState<string | null>(null);
  const [lastResults, setLastResults] = useState<FaceIdentification[]>([]);
  const [sessionWindowMsg, setSessionWindowMsg] = useState<string | null>(null);
  const [latestVerified, setLatestVerified] = useState<{
    name: string;
    time: string;
    method?: string;
  } | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);

  // Modals
  const [studentsModalOpen, setStudentsModalOpen] = useState(false);

  const scanningRef = useRef(false);
  const qrCooldownRef = useRef(false);
  const verifiedNamesRef = useRef<Set<string>>(new Set());

  const [devices, setDevices] = useState<{ deviceId: string; label: string }[]>([]);

  const {
    videoRef,
    cameraActive,
    error: cameraError,
    startCamera,
    stopCamera,
    captureBlob,
    getCameraIntegrityMeta,
  } = useCamera({ facingMode });

  // Enumerate cameras only after camera stream is active (avoids premature permission prompt)
  useEffect(() => {
    if (!cameraActive || !navigator.mediaDevices?.enumerateDevices) return;
    navigator.mediaDevices
      .enumerateDevices()
      .then((all) => {
        const physical = all
          .filter((d) => d.kind === "videoinput" && !isVirtualCameraLabel(d.label))
          .map((d, idx) => ({ deviceId: d.deviceId, label: d.label || `Camera ${idx + 1}` }));
        setDevices(physical);
      })
      .catch(() => {});
  }, [cameraActive]);

  const toggleSound = () => {
    setSoundEnabled((prev) => {
      const next = !prev;
      localStorage.setItem("mobile_scanner_sound", String(next));
      return next;
    });
  };

  const appendCheckInRecord = useCallback(
    (name: string, method: string, timestamp?: string, attendeeId?: string) => {
      if (verifiedNamesRef.current.has(name)) return;
      verifiedNamesRef.current.add(name);

      setIdentified((prev) => {
        if (prev.some((p) => p.attendee_name === name)) return prev;
        return [
          {
            event: "attendee_identified",
            attendee_id: attendeeId,
            attendee_name: name,
            timestamp: timestamp || new Date().toISOString(),
            verification_method: method,
          },
          ...prev,
        ].slice(0, 50);
      });

      setStats((prev) =>
        prev
          ? {
              ...prev,
              total_checked_in: prev.total_checked_in + 1,
              check_in_rate:
                prev.total_registered > 0
                  ? Math.round(((prev.total_checked_in + 1) / prev.total_registered) * 100 * 10) / 10
                  : 0,
              recent_check_ins: [
                {
                  attendee_name: name,
                  timestamp: timestamp || new Date().toISOString(),
                  method,
                },
                ...prev.recent_check_ins.filter((rc) => rc.attendee_name !== name),
              ].slice(0, 15),
            }
          : prev,
      );
    },
    [],
  );

  // Stable WebSocket handler
  const wsHandlerRef = useRef<(msg: any) => void>(() => {});
  wsHandlerRef.current = (msg: any) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.event === "attendee_identified") {
      // Silently sync stats and Recorded list from Booth CCTV / other floor marshals (no false phone strobe!)
      appendCheckInRecord(
        msg.attendee_name || "Student",
        msg.verification_method || "face_recognition",
        msg.timestamp,
        msg.attendee_id,
      );
    } else if (msg.event === "unrecognized_alert" && msg.alert) {
      const incoming = msg.alert as UnrecognizedAlert;
      setAlerts((prev) => {
        if (prev.some((a) => a.id === incoming.id)) return prev;
        return [incoming, ...prev].slice(0, 15);
      });
      if (soundEnabled) {
        playFailedFeedback();
      }
    } else if (msg.event === "alert_resolved" && msg.alert_id) {
      setAlerts((prev) => prev.filter((a) => a.id !== msg.alert_id));
    }
  };

  const { send: wsSend } = useWebSocket(sessionId ?? "", {
    onMessage: (msg) => wsHandlerRef.current(msg),
  });

  // Same-browser BroadcastChannel sync for mock/multi-tab testing
  useEffect(() => {
    if (!sessionId) return;
    return subscribeLocalScannerSync(sessionId, (payload) => {
      wsHandlerRef.current(payload);
    });
  }, [sessionId]);

  const resolveAlert = useCallback(
    (alertId: string) => {
      setAlerts((prev) => prev.filter((a) => a.id !== alertId));
      if (sessionId) {
        publishScannerSync(sessionId, { event: "alert_resolved", alert_id: alertId }, wsSend);
      }
    },
    [sessionId, wsSend],
  );

  useEffect(() => {
    getAttendees().then(setAttendees).catch(() => {});
  }, []);

  useEffect(() => {
    let id = sessionStorage.getItem("scanner_device_id");
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem("scanner_device_id", id);
    }
    setDeviceId(id);
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    (async () => {
      try {
        const [s, st] = await Promise.all([
          getSession(sessionId),
          getLiveStats(sessionId),
        ]);
        setSession(s);
        setStats(st);
        if (st?.recent_check_ins?.length) {
          st.recent_check_ins.forEach((rc) => {
            if (rc.attendee_name) verifiedNamesRef.current.add(rc.attendee_name);
          });
          setIdentified(
            st.recent_check_ins.map((rc) => ({
              event: "attendee_identified",
              attendee_name: rc.attendee_name,
              timestamp: rc.timestamp,
              verification_method: rc.method,
            })),
          );
        }
      } catch {
        setError("Failed to load session data");
      } finally {
        setLoading(false);
      }
    })();
  }, [sessionId]);

  // Open/close camera cleanly based on cameraMode
  const openCameraSheet = useCallback(
    async (mode: "face" | "qr", alertId: string | null = null) => {
      setSelectedAction(mode);
      setActiveAlertId(alertId);
      setCameraMode(mode);
      setLastResults([]);
      if (cameraActive) {
        // Seamless mode switch without restarting the active camera stream
        return;
      }
      const nextFacing = mode === "qr" ? "environment" : "user";
      setFacingMode(nextFacing);
      await startCamera(activeDeviceId ? { deviceId: activeDeviceId } : { facingMode: nextFacing });
    },
    [cameraActive, activeDeviceId, startCamera],
  );

  const closeCameraSheet = useCallback(() => {
    stopCamera();
    setCameraMode(null);
    setActiveAlertId(null);
    setLastResults([]);
  }, [stopCamera]);

  // Start camera automatically only if launched via ?mode=qr or ?mode=face
  useEffect(() => {
    if (initialCameraMode) {
      startCamera({ facingMode: initialCameraMode === "qr" ? "environment" : "user" });
    }
    return () => {
      stopCamera();
    };
  }, [initialCameraMode, startCamera, stopCamera]);

  const handleFlipCamera = async () => {
    if (devices.length > 1) {
      const idx = devices.findIndex((d) => d.deviceId === activeDeviceId);
      const nextDevice = devices[(idx + 1) % devices.length];
      setActiveDeviceId(nextDevice.deviceId);
      const nextFacing = facingMode === "environment" ? "user" : "environment";
      setFacingMode(nextFacing);
      await startCamera({ deviceId: nextDevice.deviceId });
      return;
    }
    const nextFacing = facingMode === "environment" ? "user" : "environment";
    setFacingMode(nextFacing);
    await startCamera({ facingMode: nextFacing });
  };

  const handleLocalCheckInSuccess = useCallback(
    (name: string, method: string) => {
      appendCheckInRecord(name, method, new Date().toISOString());
      if (soundEnabled) {
        playSuccessFeedback();
      }
      setLatestVerified({
        name,
        time: new Date().toLocaleTimeString(),
        method,
      });
      setTimeout(() => {
        setLatestVerified((curr) => (curr?.name === name ? null : curr));
      }, 3000);

      if (activeAlertId) {
        resolveAlert(activeAlertId);
        notifications.show({
          title: "Flagged Pass Resolved",
          message: `${name} — attendance recorded.`,
          color: "green",
          icon: <IconCheck size={16} />,
        });
        setTimeout(() => {
          closeCameraSheet();
        }, 700);
      }
    },
    [activeAlertId, appendCheckInRecord, closeCameraSheet, resolveAlert, soundEnabled],
  );

  // Face Processing Loop (only while cameraMode === "face")
  const processFaceFrame = useCallback(
    async (sessId: string) => {
      if (scanningRef.current) return;
      scanningRef.current = true;
      try {
        const blob = await captureBlob("image/jpeg", 0.85);
        if (!blob) return;

        const cameraMeta = getCameraIntegrityMeta();
        const result: FrameProcessResponse = await processFrame(sessId, blob, cameraMeta);

        if (result.session_not_started || result.session_expired) {
          setSessionWindowMsg(
            result.message ||
              (result.session_expired
                ? "Attendance session has ended."
                : "Attendance session has not started yet."),
          );
          setLastResults([]);
          return;
        }
        setSessionWindowMsg(null);

        const identifications = result.identifications || [];
        setLastResults(identifications);

        const newCheckins = identifications.filter(
          (fi) => fi.attendee_name && !fi.already_checked_in,
        );
        if (newCheckins.length > 0) {
          newCheckins.forEach((fi) => {
            handleLocalCheckInSuccess(fi.attendee_name || "Student", "face_recognition");
          });
        }
      } catch {
        // Silently continue
      } finally {
        scanningRef.current = false;
      }
    },
    [captureBlob, getCameraIntegrityMeta, handleLocalCheckInSuccess],
  );

  // QR Detection Loop (only while cameraMode === "qr")
  const processQRFrame = useCallback(
    async (sessId: string) => {
      if (scanningRef.current || qrCooldownRef.current || !videoRef.current) return;
      scanningRef.current = true;

      try {
        if ("BarcodeDetector" in window) {
          const barcodeDetector = new (window as any).BarcodeDetector({ formats: ["qr_code"] });
          const barcodes = await barcodeDetector.detect(videoRef.current);
          if (barcodes.length > 0) {
            const rawValue = barcodes[0].rawValue?.trim();
            if (rawValue) {
              qrCooldownRef.current = true;
              try {
                const res = await qrCheckIn(sessId, rawValue);
                if (res.success) {
                  handleLocalCheckInSuccess(res.attendee_name || "Student", "qr_code");
                } else {
                  if (soundEnabled) playFailedFeedback();
                  notifications.show({
                    title: "QR Check-In",
                    message: res.message || "Could not verify QR pass",
                    color: "yellow",
                  });
                }
              } catch {
                if (soundEnabled) playFailedFeedback();
              } finally {
                setTimeout(() => {
                  qrCooldownRef.current = false;
                }, 2200);
              }
            }
          }
        }
      } catch {
        // Continue QR loop
      } finally {
        scanningRef.current = false;
      }
    },
    [videoRef, handleLocalCheckInSuccess, soundEnabled],
  );

  // Active scan loop when camera sheet is open
  useEffect(() => {
    if (!cameraMode || !cameraActive || !sessionId || !videoRef.current) {
      return;
    }
    let active = true;
    let timeoutId: ReturnType<typeof setTimeout>;

    const loop = async () => {
      while (active) {
        if (cameraMode === "face") {
          await processFaceFrame(sessionId);
          await new Promise((resolve) => {
            timeoutId = setTimeout(resolve, 450);
          });
        } else {
          await processQRFrame(sessionId);
          await new Promise((resolve) => {
            timeoutId = setTimeout(resolve, 200);
          });
        }
      }
    };
    loop();

    return () => {
      active = false;
      clearTimeout(timeoutId);
    };
  }, [cameraMode, cameraActive, sessionId, videoRef, processFaceFrame, processQRFrame]);

  useEffect(() => {
    if (!deviceId) return;
    const interval = setInterval(async () => {
      try {
        await sendHeartbeat(deviceId);
      } catch {
        /* ignore */
      }
    }, 30000);
    return () => clearInterval(interval);
  }, [deviceId]);

  const handleGoBack = () => {
    const user = useAuthStore.getState().user;
    const isMarshal = user?.role === "marshal" || user?.is_marshal;
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      navigate(isMarshal ? "/marshal/dashboard" : "/admin", { replace: true });
    }
  };

  const filteredRecorded = useMemo(() => {
    const q = recordedSearch.trim().toLowerCase();
    if (!q) return identified;
    return identified.filter((item) =>
      (item.attendee_name || "").toLowerCase().includes(q),
    );
  }, [identified, recordedSearch]);

  const activeAlertObj = useMemo(
    () => alerts.find((a) => a.id === activeAlertId) || null,
    [alerts, activeAlertId],
  );

  if (loading) {
    return (
      <div className="floor-console-loading">
        <Loader size="md" />
        <Text size="sm" c="var(--text-secondary)">
          Loading session...
        </Text>
      </div>
    );
  }

  return (
    <div className="floor-console-root">
      {/* ─── 1. Clean System Header ─── */}
      <header className="floor-header">
        <div className="floor-header-left">
          <ActionIcon
            variant="default"
            size="md"
            radius="md"
            onClick={handleGoBack}
            aria-label="Go back"
          >
            <IconArrowLeft size={16} />
          </ActionIcon>
          <div style={{ minWidth: 0 }}>
            <div className="floor-title-row">
              <Text className="floor-title" truncate>
                {session?.name || "Floor Marshal Console"}
              </Text>
              <Badge
                size="xs"
                variant="light"
                color={session?.status === "active" ? "green" : "gray"}
              >
                {session?.status === "active" ? "Active" : session?.status || "Session"}
              </Badge>
            </div>
            {session?.venue && (
              <Text size="xs" c="var(--text-muted)" truncate>
                {session.venue}
              </Text>
            )}
          </div>
        </div>

        <Group gap={6} wrap="nowrap">
          <ActionIcon
            variant="default"
            size="md"
            radius="md"
            onClick={toggleSound}
            aria-label="Toggle notification sound"
          >
            {soundEnabled ? <IconVolume size={16} /> : <IconVolumeOff size={16} />}
          </ActionIcon>
          <ThemeToggle />
        </Group>
      </header>

      <main className="floor-console-body">
        {error && (
          <Alert color="red" py="xs" withCloseButton onClose={() => setError(null)}>
            {error}
          </Alert>
        )}

        {/* ─── 2. Compact Headcount Summary Strip ─── */}
        <div className="floor-summary-strip">
          <div className="floor-summary-cell">
            <div className="floor-metric-value">{stats?.total_checked_in ?? 0}</div>
            <div className="floor-metric-label">Recorded</div>
          </div>
          <div className="floor-summary-divider" />
          <div className="floor-summary-cell">
            <div className="floor-metric-value">{stats?.total_registered ?? 0}</div>
            <div className="floor-metric-label">Registered</div>
          </div>
          <div className="floor-summary-divider" />
          <div className="floor-summary-cell">
            <div
              className={`floor-metric-value ${alerts.length > 0 ? "is-flagged" : ""}`}
            >
              {alerts.length}
            </div>
            <div className="floor-metric-label">Flagged</div>
          </div>
        </div>

        {/* ─── 3. Backup Scan & Check-In Tiles (Active Highlight Follows Last Action) ─── */}
        <div className="floor-actions-grid">
          <button
            type="button"
            className={`floor-action-tile ${selectedAction === "qr" ? "is-active" : ""}`}
            onClick={() => openCameraSheet("qr", null)}
          >
            <IconQrcode size={20} stroke={1.9} />
            <span>Scan QR</span>
          </button>
          <button
            type="button"
            className={`floor-action-tile ${selectedAction === "face" ? "is-active" : ""}`}
            onClick={() => openCameraSheet("face", null)}
          >
            <IconCamera size={20} stroke={1.75} />
            <span>Scan Face</span>
          </button>
          <button
            type="button"
            className={`floor-action-tile ${selectedAction === "manual" ? "is-active" : ""}`}
            onClick={() => {
              setSelectedAction("manual");
              setActiveAlertId(null);
              setStudentsModalOpen(true);
            }}
          >
            <IconUsers size={20} stroke={1.75} />
            <span>Manual</span>
          </button>
        </div>

        {/* ─── 4. Tabs: Needs Attention (Booth Alerts) | Recorded ─── */}
        <SegmentedControl
          className="floor-tabs"
          fullWidth
          size="sm"
          value={activeTab}
          onChange={(v) => setActiveTab(v as "attention" | "recorded")}
          data={[
            {
              label: alerts.length > 0 ? `Needs Attention (${alerts.length})` : "Needs Attention",
              value: "attention",
            },
            { label: `Recorded (${identified.length})`, value: "recorded" },
          ]}
        />

        {activeTab === "attention" ? (
          <div className="floor-list-section">
            {alerts.length === 0 ? (
              <div className="floor-empty-card">
                <IconBellCheck size={28} stroke={1.5} color="var(--text-muted)" />
                <Text size="sm" fw={500} c="var(--text-primary)">
                  All clear
                </Text>
                <Text size="xs" c="var(--text-muted)" maw={280}>
                  Unrecognized or failed faces from the booth CCTV will appear here with a snapshot so you can check them in.
                </Text>
              </div>
            ) : (
              <Stack gap="xs">
                {alerts.map((alert) => (
                  <div key={alert.id} className="floor-alert-card">
                    <img
                      src={alert.snapshotUrl}
                      alt="Unrecognized person"
                      className="floor-alert-thumb"
                    />
                    <div className="floor-alert-content">
                      <div className="floor-alert-top">
                        <div>
                          <Text size="sm" fw={600} c="var(--text-primary)">
                            {alert.reason}
                          </Text>
                          <Text size="xs" c="var(--text-muted)" ff="monospace">
                            {formatTime(alert.timestamp)}
                            {alert.source ? ` · ${alert.source}` : ""}
                          </Text>
                        </div>
                        <ActionIcon
                          size="sm"
                          variant="subtle"
                          color="gray"
                          onClick={() => resolveAlert(alert.id)}
                          aria-label="Dismiss alert"
                        >
                          <IconX size={14} />
                        </ActionIcon>
                      </div>

                      <div className="floor-alert-actions">
                        <Button
                          size="xs"
                          radius="md"
                          className="btn-brand floor-alert-btn"
                          leftSection={<IconQrcode size={13} />}
                          onClick={() => openCameraSheet("qr", alert.id)}
                        >
                          QR
                        </Button>
                        <Button
                          size="xs"
                          radius="md"
                          variant="default"
                          className="floor-alert-btn"
                          leftSection={<IconCamera size={13} />}
                          onClick={() => openCameraSheet("face", alert.id)}
                        >
                          Face
                        </Button>
                        <Button
                          size="xs"
                          radius="md"
                          variant="default"
                          className="floor-alert-btn"
                          leftSection={<IconUsers size={13} />}
                          onClick={() => {
                            setSelectedAction("manual");
                            setActiveAlertId(alert.id);
                            setStudentsModalOpen(true);
                          }}
                        >
                          Manual
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </Stack>
            )}
          </div>
        ) : (
          <div className="floor-list-section">
            <TextInput
              size="xs"
              radius="md"
              placeholder="Check if a student is already recorded..."
              leftSection={<IconSearch size={14} />}
              value={recordedSearch}
              onChange={(e) => setRecordedSearch(e.currentTarget.value)}
              mb="xs"
            />
            {filteredRecorded.length === 0 ? (
              <div className="floor-empty-card">
                <Text size="xs" c="var(--text-muted)">
                  {recordedSearch ? "No matching attendee found." : "Waiting for check-ins..."}
                </Text>
              </div>
            ) : (
              <Stack gap={6}>
                {filteredRecorded.map((item, idx) => (
                  <div key={`${item.attendee_name}-${idx}`} className="floor-recorded-row">
                    <div style={{ minWidth: 0 }}>
                      <Text size="sm" fw={500} c="var(--text-primary)" truncate>
                        {item.attendee_name}
                      </Text>
                      <Text size="xs" c="var(--text-muted)" ff="monospace">
                        {item.timestamp ? formatTime(item.timestamp) : "Just now"}
                      </Text>
                    </div>
                    <VerificationBadge
                      method={item.verification_method || "face_recognition"}
                      size="sm"
                    />
                  </div>
                ))}
              </Stack>
            )}
          </div>
        )}
      </main>

      {/* ─── 5. On-Demand Camera Overlay (Only active when scanning) ─── */}
      {cameraMode && (
        <div className="floor-camera-overlay">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="floor-camera-video"
            style={{
              display: cameraActive ? "block" : "none",
              transform: facingMode === "user" ? "scaleX(-1)" : "none",
            }}
          />

          <div className="floor-camera-top">
            <Button
              size="xs"
              radius="md"
              className="floor-overlay-btn"
              leftSection={<IconArrowLeft size={14} />}
              onClick={closeCameraSheet}
            >
              Console
            </Button>

            <div className="floor-camera-mode-switch">
              <button
                type="button"
                className={`floor-mode-pill ${cameraMode === "qr" ? "is-active" : ""}`}
                onClick={() => openCameraSheet("qr", activeAlertId)}
              >
                <IconQrcode size={13} />
                <span>QR</span>
              </button>
              <button
                type="button"
                className={`floor-mode-pill ${cameraMode === "face" ? "is-active" : ""}`}
                onClick={() => openCameraSheet("face", activeAlertId)}
              >
                <IconUser size={13} />
                <span>Face</span>
              </button>
            </div>

            <ActionIcon
              className="floor-overlay-icon-btn"
              size="md"
              radius="md"
              onClick={handleFlipCamera}
              disabled={devices.length === 1 && !/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)}
              aria-label="Switch camera"
              title={
                devices.length <= 1
                  ? "Only 1 camera detected on this device"
                  : "Switch camera"
              }
            >
              <IconCameraRotate size={16} />
            </ActionIcon>
          </div>

          {activeAlertObj && (
            <div className="floor-camera-target-card">
              <img
                src={activeAlertObj.snapshotUrl}
                alt="Flagged attendee"
                className="floor-camera-target-thumb"
              />
              <div style={{ minWidth: 0 }}>
                <Text size="xs" fw={600} c="#f4f4f5">
                  Checking flagged attendee
                </Text>
                <Text size="11px" c="#a1a1aa">
                  {activeAlertObj.reason} · {formatTime(activeAlertObj.timestamp)}
                </Text>
              </div>
            </div>
          )}

          {cameraError && (
            <div className="floor-camera-error">
              <Text size="xs" c="#fecaca">
                {cameraError}
              </Text>
              <Button
                size="xs"
                mt="xs"
                className="floor-overlay-btn"
                onClick={() => startCamera({ facingMode })}
              >
                Retry Camera
              </Button>
            </div>
          )}

          {cameraActive && (
            <div className={`floor-camera-reticle ${cameraMode === "qr" ? "is-qr" : "is-face"}`}>
              <div className="floor-reticle-box" />
              <div className="floor-reticle-caption">
                {cameraMode === "qr"
                  ? "Align Student QR Pass"
                  : sessionWindowMsg
                    ? sessionWindowMsg
                    : lastResults.find((fi) => fi.already_checked_in && fi.attendee_name)
                      ? `${lastResults.find((fi) => fi.already_checked_in)?.attendee_name} · Already Recorded`
                      : lastResults.find((fi) => fi.is_live === false && fi.spoof_type !== "temporal_pending")?.message ||
                        "Align Face in Frame"}
              </div>
            </div>
          )}

          {latestVerified && (
            <div className="floor-camera-verified-pill">
              <IconCheck size={16} color="#16a34a" />
              <div>
                <Text size="xs" fw={600} c="var(--text-primary)">
                  {latestVerified.name}
                </Text>
                <Text size="11px" c="var(--text-muted)">
                  Attendance Recorded · {latestVerified.time}
                </Text>
              </div>
            </div>
          )}

          <div className="floor-camera-bottom">
            <Button
              size="xs"
              radius="md"
              className="floor-overlay-btn"
              leftSection={<IconUsers size={14} />}
              onClick={() => setStudentsModalOpen(true)}
            >
              Manual Search
            </Button>
          </div>
        </div>
      )}

      {/* ─── 6. Manual Check-In Modal ─── */}
      <StudentSearchModal
        opened={studentsModalOpen}
        onClose={() => {
          setStudentsModalOpen(false);
          setActiveAlertId(null);
        }}
        sessionId={sessionId}
        attendees={attendees}
        onSuccess={() => {
          if (activeAlertId) {
            resolveAlert(activeAlertId);
            setActiveAlertId(null);
          }
          if (sessionId) {
            getLiveStats(sessionId)
              .then((st) => {
                setStats(st);
                if (st?.recent_check_ins?.length) {
                  const latest = st.recent_check_ins[0];
                  appendCheckInRecord(
                    latest.attendee_name,
                    latest.method,
                    latest.timestamp,
                  );
                  setIdentified(
                    st.recent_check_ins.map((rc) => ({
                      event: "attendee_identified",
                      attendee_name: rc.attendee_name,
                      timestamp: rc.timestamp,
                      verification_method: rc.method,
                    })),
                  );
                }
              })
              .catch(() => {});
          }
        }}
      />
    </div>
  );
}
