import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import {
  Text,
  Badge,
  Button,
  LoadingOverlay,
  Alert,
  Stack,
  ActionIcon,
  Select,
  Tooltip,
  Drawer,
  Group,
  Menu,
  ThemeIcon,
  TextInput,
  SegmentedControl,
} from "@mantine/core";
import { useDisclosure, useMediaQuery } from "@mantine/hooks";
import {
  IconArrowLeft,
  IconArrowsMaximize,
  IconArrowsMinimize,
  IconPlayerPlay,
  IconPlayerStop,
  IconAlertCircle,
  IconTrash,
  IconCamera,
  IconCameraOff,
  IconVideo,
  IconUsers,
  IconRefresh,
  IconCheck,
  IconDeviceMobile,
  IconLayoutSidebarRightCollapse,
  IconLayoutSidebarRightExpand,
  IconDotsVertical,
  IconFlipHorizontal,
  IconFocus2,
  IconVolume,
  IconVolumeOff,
  IconSearch,
  IconClockPlus,
  IconBell,
  IconX,
} from "@tabler/icons-react";
import {
  getSession,
  activateSession,
  deactivateSession,
  extendSession,
} from "../../api/sessions";
import { getLiveStats, processFrame } from "../../api/scanner";
import { getAttendees, type AttendeeResponse } from "../../api/attendees";
import { useCamera } from "../../hooks/useCamera";
import { useCameraDevices } from "../../hooks/useCameraDevices";
import { useWebSocket } from "../../hooks";
import StudentSearchModal from "../../components/marshal/StudentSearchModal";
import VerificationBadge from "../../components/shared/VerificationBadge";
import ThemeToggle from "../../components/layout/ThemeToggle";
import { playSuccessFeedback } from "../../utils/scannerFeedback";
import {
  captureFaceSnapshot,
  publishScannerSync,
  subscribeLocalScannerSync,
  type UnrecognizedAlert,
} from "../../utils/scannerSync";
import type { SessionResponse } from "../../types/session";
import type {
  FaceIdentification,
  FrameProcessResponse,
  LiveStats,
  WSMessage,
} from "../../types/scanner";
import { useAuthStore } from "../../store/authStore";
import { formatTime } from "../../utils/formatters";
import { getApiError } from "../../utils/error";
import "./ScannerDisplay.css";

interface CaptureBannerItem {
  key: string;
  name: string;
  statusLabel: string;
  tone: "recorded" | "already" | "warning";
  time: string;
  method?: string;
}

const BOX_COLORS = {
  recorded: "#16a34a",
  already: "#d97706",
  warning: "#ea580c",
  unknown: "#dc2626",
};

function getBoxStyle(fi: FaceIdentification): { color: string; tag: string } {
  if (fi.is_live === false && fi.spoof_type !== "temporal_pending") {
    return { color: BOX_COLORS.warning, tag: fi.message || "Liveness check" };
  }
  if (fi.already_checked_in && fi.attendee_name) {
    return { color: BOX_COLORS.already, tag: `${fi.attendee_name} · Already in` };
  }
  if (fi.attendee_name) {
    return { color: BOX_COLORS.recorded, tag: `${fi.attendee_name} · Recorded` };
  }
  if (fi.spoof_type === "temporal_pending") {
    return { color: BOX_COLORS.warning, tag: "Verifying..." };
  }
  if (fi.message && /angle|pose|center|closer|light/i.test(fi.message)) {
    return { color: BOX_COLORS.warning, tag: fi.message };
  }
  return { color: BOX_COLORS.unknown, tag: "Unrecognized" };
}

function isUnrecognizedOrFailed(fi: FaceIdentification): boolean {
  if (fi.attendee_name || fi.already_checked_in) return false;
  if (fi.spoof_type === "temporal_pending") return false;
  if (fi.is_live === false) return true;
  if (fi.message && /angle|pose|center|closer|light|verifying/i.test(fi.message)) {
    return false;
  }
  return true;
}

/**
 * Compute rendered video rect inside an `object-fit: contain` container
 * so tracking boxes stay aligned across any webcam or CCTV aspect ratio.
 */
function getContainedVideoRect(
  containerW: number,
  containerH: number,
  videoW: number,
  videoH: number,
) {
  const videoRatio = videoW / videoH;
  const containerRatio = containerW / containerH;

  if (containerRatio > videoRatio) {
    const renderH = containerH;
    const renderW = renderH * videoRatio;
    return {
      offsetX: (containerW - renderW) / 2,
      offsetY: 0,
      scaleX: renderW / videoW,
      scaleY: renderH / videoH,
    };
  }

  const renderW = containerW;
  const renderH = renderW / videoRatio;
  return {
    offsetX: 0,
    offsetY: (containerH - renderH) / 2,
    scaleX: renderW / videoW,
    scaleY: renderH / videoH,
  };
}

export default function ScannerDisplay() {
  const { sessionId } = useParams<{ sessionId: string }>();
  const navigate = useNavigate();
  const { user } = useAuthStore();
  const canOperateSession =
    !user ||
    user.role === "admin" ||
    user.role === "org_admin" ||
    user.role === "super_admin" ||
    user.role === "marshal";

  const [session, setSession] = useState<SessionResponse | null>(null);
  const [stats, setStats] = useState<LiveStats | null>(null);
  const [attendees, setAttendees] = useState<AttendeeResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [identified, setIdentified] = useState<WSMessage[]>([]);
  const [elapsed, setElapsed] = useState("00:00:00");
  const [remainingText, setRemainingText] = useState<string | null>(null);

  // Operator preferences
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarTab, setSidebarTab] = useState<"recent" | "flagged">("recent");
  const [logSearch, setLogSearch] = useState("");
  const [continuousMode, setContinuousMode] = useState(true);
  const [showFaceBoxes, setShowFaceBoxes] = useState(true);
  const [autoNotifyFloor, setAutoNotifyFloor] = useState<boolean>(
    () => localStorage.getItem("scanner_auto_notify_floor") !== "false",
  );
  const [mirrorFeed, setMirrorFeed] = useState<boolean>(
    () => localStorage.getItem("scanner_mirror_feed") === "true",
  );
  const [soundEnabled, setSoundEnabled] = useState<boolean>(
    () => localStorage.getItem("scanner_sound_enabled") !== "false",
  );

  // Detection & coordination state
  const [lastResults, setLastResults] = useState<FaceIdentification[]>([]);
  const [captureQueue, setCaptureQueue] = useState<CaptureBannerItem[]>([]);
  const [flaggedAlerts, setFlaggedAlerts] = useState<UnrecognizedAlert[]>([]);
  const [activeAlertIdForModal, setActiveAlertIdForModal] = useState<string | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [syncWarning, setSyncWarning] = useState<string | null>(null);

  const [diagnosticsOpen, { open: openDiagnostics, close: closeDiagnostics }] = useDisclosure(false);
  const [studentsModalOpen, setStudentsModalOpen] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const scanIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const scanningRef = useRef(false);
  const staleBoxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const verifiedIdsRef = useRef<Set<string>>(new Set());
  const alreadyCooldownRef = useRef<Map<string, number>>(new Map());
  const unrecognizedStreakRef = useRef(0);
  const lastAlertAtRef = useRef(0);
  const consecutiveErrorsRef = useRef(0);

  const { devices, refresh: refreshDevices } = useCameraDevices();
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(() => {
    return localStorage.getItem("scanner_selected_device_id") || "";
  });

  useEffect(() => {
    if (devices.length > 0 && (!selectedDeviceId || !devices.some((d) => d.deviceId === selectedDeviceId))) {
      const firstId = devices[0].deviceId;
      setSelectedDeviceId(firstId);
      localStorage.setItem("scanner_selected_device_id", firstId);
    }
  }, [devices, selectedDeviceId]);

  const {
    videoRef,
    streamRef,
    cameraActive,
    error: cameraError,
    startCamera,
    stopCamera,
    captureBlob,
    getCameraIntegrityMeta,
  } = useCamera({ deviceId: selectedDeviceId || undefined });

  // Watchdog for wired camera signal loss
  useEffect(() => {
    const stream = streamRef.current;
    if (!cameraActive || !stream) return;
    const tracks = stream.getVideoTracks();
    const onEnded = () => {
      setSyncWarning("Camera signal lost. Check cable or select device.");
    };
    tracks.forEach((t) => t.addEventListener("ended", onEnded));
    return () => {
      tracks.forEach((t) => t.removeEventListener("ended", onEnded));
    };
  }, [cameraActive, streamRef]);

  const handleDeviceChange = async (newDeviceId: string | null) => {
    if (!newDeviceId) return;
    setSelectedDeviceId(newDeviceId);
    localStorage.setItem("scanner_selected_device_id", newDeviceId);
    if (cameraActive) {
      await startCamera(newDeviceId);
    }
  };

  const toggleMirrorFeed = () => {
    setMirrorFeed((prev) => {
      const next = !prev;
      localStorage.setItem("scanner_mirror_feed", String(next));
      return next;
    });
  };

  const toggleSound = () => {
    setSoundEnabled((prev) => {
      const next = !prev;
      localStorage.setItem("scanner_sound_enabled", String(next));
      return next;
    });
  };

  const toggleAutoNotifyFloor = () => {
    setAutoNotifyFloor((prev) => {
      const next = !prev;
      localStorage.setItem("scanner_auto_notify_floor", String(next));
      return next;
    });
  };

  const pushCaptureCard = useCallback((card: Omit<CaptureBannerItem, "key">) => {
    const uniqueKey = `${card.name}-${card.tone}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setCaptureQueue((prev) => {
      const deduped = prev.filter((item) => !(item.name === card.name && item.tone === card.tone));
      return [{ ...card, key: uniqueKey }, ...deduped].slice(0, 2);
    });
    setTimeout(() => {
      setCaptureQueue((prev) => prev.filter((item) => item.key !== uniqueKey));
    }, 4000);
  }, []);

  const handleAttendeeVerified = useCallback(
    (name: string, method: string = "face_recognition", timestamp?: string, attendeeId?: string) => {
      const key = attendeeId || name;
      if (verifiedIdsRef.current.has(key)) return;
      verifiedIdsRef.current.add(key);
      if (name) verifiedIdsRef.current.add(name);
      if (attendeeId) verifiedIdsRef.current.add(attendeeId);

      const timeStr = timestamp ? formatTime(timestamp) : new Date().toLocaleTimeString();
      pushCaptureCard({
        name,
        statusLabel: "Attendance Recorded",
        tone: "recorded",
        time: timeStr,
        method,
      });

      if (soundEnabled) {
        playSuccessFeedback();
      }

      setIdentified((prev) => {
        const isDuplicate = prev.some(
          (item) =>
            (attendeeId && item.attendee_id === attendeeId) ||
            (!attendeeId && item.attendee_name === name) ||
            item.attendee_name === name,
        );
        if (isDuplicate) return prev;
        return [
          {
            event: "attendee_identified",
            attendee_id: attendeeId,
            attendee_name: name,
            timestamp: timestamp || new Date().toISOString(),
            verification_method: method,
          },
          ...prev,
        ].slice(0, 40);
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
    [pushCaptureCard, soundEnabled],
  );

  // Keep WebSocket handler fresh via ref
  const wsHandlerRef = useRef<(msg: any) => void>(() => {});
  wsHandlerRef.current = (msg: any) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.event === "attendee_identified") {
      handleAttendeeVerified(
        msg.attendee_name || "Student",
        msg.verification_method || "face_recognition",
        msg.timestamp,
        msg.attendee_id,
      );
    } else if (msg.event === "unrecognized_alert" && msg.alert) {
      setFlaggedAlerts((prev) => {
        if (prev.some((a) => a.id === msg.alert.id)) return prev;
        return [msg.alert as UnrecognizedAlert, ...prev].slice(0, 15);
      });
    } else if (msg.event === "alert_resolved" && msg.alert_id) {
      setFlaggedAlerts((prev) => prev.filter((a) => a.id !== msg.alert_id));
    }
  };

  const {
    connectionStatus: wsStatus,
    errorLog,
    pushError,
    send: wsSend,
    clearErrors,
  } = useWebSocket(sessionId ?? "", {
    onMessage: (msg) => wsHandlerRef.current(msg),
  });

  // Also listen on same-browser BroadcastChannel (for mock / multi-tab preview)
  useEffect(() => {
    if (!sessionId) return;
    return subscribeLocalScannerSync(sessionId, (payload) => {
      wsHandlerRef.current(payload);
    });
  }, [sessionId]);

  const dismissAlert = useCallback(
    (alertId: string) => {
      setFlaggedAlerts((prev) => prev.filter((a) => a.id !== alertId));
      if (sessionId) {
        publishScannerSync(sessionId, { event: "alert_resolved", alert_id: alertId }, wsSend);
      }
    },
    [sessionId, wsSend],
  );

  useEffect(() => {
    if (!sessionId) return;
    (async () => {
      try {
        const [s, st, atts] = await Promise.all([
          getSession(sessionId),
          getLiveStats(sessionId),
          getAttendees().catch(() => []),
        ]);
        setSession(s);
        setStats(st);
        setAttendees(atts);
        if (st?.recent_check_ins?.length) {
          st.recent_check_ins.forEach((rc) => {
            if (rc.attendee_name) verifiedIdsRef.current.add(rc.attendee_name);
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
      } catch (err) {
        setError(getApiError(err) || "Failed to load session");
      } finally {
        setLoading(false);
      }
    })();
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      if (staleBoxTimerRef.current) clearTimeout(staleBoxTimerRef.current);
      if (sessionNoticeTimerRef.current) clearTimeout(sessionNoticeTimerRef.current);
    };
  }, [sessionId]);

  // Elapsed + Remaining session timer
  useEffect(() => {
    if (!session) return;
    if (timerRef.current) clearInterval(timerRef.current);

    const updateClocks = () => {
      if (session.activated_at) {
        const started = new Date(session.activated_at).getTime();
        const diff = Math.max(0, Date.now() - started);
        const h = String(Math.floor(diff / 3600000)).padStart(2, "0");
        const m = String(Math.floor((diff % 3600000) / 60000)).padStart(2, "0");
        const s_sec = String(Math.floor((diff % 60000) / 1000)).padStart(2, "0");
        setElapsed(`${h}:${m}:${s_sec}`);
      }
      if (session.status === "active" && session.end_time) {
        const leftMs = new Date(session.end_time).getTime() - Date.now();
        if (leftMs <= 0) {
          setRemainingText("Ending soon");
        } else {
          const mins = Math.ceil(leftMs / 60000);
          setRemainingText(mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m left` : `${mins}m left`);
        }
      } else {
        setRemainingText(null);
      }
    };

    updateClocks();
    timerRef.current = setInterval(updateClocks, 1000);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [session]);

  useEffect(() => {
    if (!cameraActive) setLastResults([]);
  }, [cameraActive]);

  const cameraDeviceLabel =
    devices.find((d) => d.deviceId === selectedDeviceId)?.label || "Booth CCTV";

  // Continuous scanning loop
  useEffect(() => {
    if (!continuousMode || !cameraActive || !sessionId) {
      if (scanIntervalRef.current) {
        clearInterval(scanIntervalRef.current);
        scanIntervalRef.current = null;
      }
      return;
    }

    scanIntervalRef.current = setInterval(async () => {
      if (scanningRef.current) return;
      scanningRef.current = true;
      try {
        const blob = await captureBlob("image/jpeg", 0.85);
        if (!blob) return;

        const cameraMeta = getCameraIntegrityMeta();
        const res: FrameProcessResponse = await processFrame(sessionId, blob, cameraMeta);
        consecutiveErrorsRef.current = 0;
        setSyncWarning(null);

        if (res.session_not_started || res.session_expired) {
          setSessionNotice(
            res.message ||
              (res.session_expired
                ? "Attendance session has ended."
                : "Attendance session has not started yet."),
          );
          setLastResults([]);
          if (sessionNoticeTimerRef.current) clearTimeout(sessionNoticeTimerRef.current);
          sessionNoticeTimerRef.current = setTimeout(() => setSessionNotice(null), 3000);
          return;
        }
        setSessionNotice(null);

        const idents = res.identifications || [];
        setLastResults(idents);

        if (staleBoxTimerRef.current) clearTimeout(staleBoxTimerRef.current);
        if (idents.length > 0) {
          staleBoxTimerRef.current = setTimeout(() => setLastResults([]), 1200);
        }

        const now = Date.now();
        idents
          .filter((fi) => fi.already_checked_in && fi.attendee_name)
          .forEach((alreadyIn) => {
            const name = alreadyIn.attendee_name!;
            const lastShown = alreadyCooldownRef.current.get(name) ?? 0;
            if (now - lastShown > 3500) {
              alreadyCooldownRef.current.set(name, now);
              pushCaptureCard({
                name,
                statusLabel: "Already Recorded",
                tone: "already",
                time: new Date().toLocaleTimeString(),
                method: "face_recognition",
              });
            }
          });

        const matched = idents.filter((fi) => fi.attendee_name && !fi.already_checked_in);
        if (matched.length > 0) {
          matched.forEach((fi) => {
            handleAttendeeVerified(
              fi.attendee_name || "Student",
              "face_recognition",
              new Date().toISOString(),
              fi.attendee_id,
            );
          });
        }

        // Unrecognized / failed capture -> notify floor marshals after 2 consecutive frames
        const failedFace = idents.find(isUnrecognizedOrFailed);
        if (failedFace && autoNotifyFloor) {
          unrecognizedStreakRef.current += 1;
          if (
            unrecognizedStreakRef.current >= 2 &&
            now - lastAlertAtRef.current > 6000 &&
            videoRef.current
          ) {
            const snapshotUrl = captureFaceSnapshot(videoRef.current, failedFace.bbox, mirrorFeed);
            if (snapshotUrl) {
              lastAlertAtRef.current = now;
              unrecognizedStreakRef.current = 0;
              const alert: UnrecognizedAlert = {
                id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
                snapshotUrl,
                reason:
                  failedFace.is_live === false
                    ? failedFace.message || "Liveness check failed"
                    : "Unrecognized face",
                timestamp: new Date().toISOString(),
                source: cameraDeviceLabel,
              };
              setFlaggedAlerts((prev) => [alert, ...prev].slice(0, 15));
              publishScannerSync(sessionId, { event: "unrecognized_alert", alert }, wsSend);
            }
          }
        } else {
          unrecognizedStreakRef.current = 0;
        }
      } catch {
        consecutiveErrorsRef.current += 1;
        if (consecutiveErrorsRef.current >= 3) {
          setSyncWarning("Connection interrupted — retrying attendance sync");
        }
      } finally {
        scanningRef.current = false;
      }
    }, 350);

    return () => {
      if (scanIntervalRef.current) {
        clearInterval(scanIntervalRef.current);
        scanIntervalRef.current = null;
      }
    };
  }, [
    continuousMode,
    cameraActive,
    sessionId,
    autoNotifyFloor,
    mirrorFeed,
    cameraDeviceLabel,
    videoRef,
    wsSend,
    captureBlob,
    getCameraIntegrityMeta,
    handleAttendeeVerified,
    pushCaptureCard,
  ]);

  // Clean face bounding boxes + name labels on canvas
  const drawFaceBoxes = useCallback(() => {
    const canvas = canvasRef.current;
    const video = videoRef.current;
    const stage = stageRef.current;
    if (!canvas || !video || !stage) return;

    const stageRect = stage.getBoundingClientRect();
    const cw = Math.round(stageRect.width);
    const ch = Math.round(stageRect.height);
    if (cw === 0 || ch === 0) return;

    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, cw, ch);

    if (
      !showFaceBoxes ||
      !cameraActive ||
      lastResults.length === 0 ||
      video.videoWidth === 0 ||
      video.videoHeight === 0
    ) {
      return;
    }

    const { offsetX, offsetY, scaleX, scaleY } = getContainedVideoRect(
      cw,
      ch,
      video.videoWidth,
      video.videoHeight,
    );

    ctx.font = '500 12px "Inter", -apple-system, sans-serif';

    for (const fi of lastResults) {
      if (!fi.bbox || fi.bbox.length !== 4) continue;
      const [rawX1, rawY1, rawX2, rawY2] = fi.bbox;

      const x1 = mirrorFeed ? video.videoWidth - rawX2 : rawX1;
      const x2 = mirrorFeed ? video.videoWidth - rawX1 : rawX2;

      const dx = offsetX + x1 * scaleX;
      const dy = offsetY + rawY1 * scaleY;
      const dw = Math.max(24, (x2 - x1) * scaleX);
      const dh = Math.max(24, (rawY2 - rawY1) * scaleY);

      const { color, tag } = getBoxStyle(fi);

      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.strokeRect(dx, dy, dw, dh);

      const textWidth = ctx.measureText(tag).width;
      const pillW = textWidth + 14;
      const pillH = 22;
      const pillX = Math.min(Math.max(8, dx), Math.max(8, cw - pillW - 8));
      const pillY = dy > pillH + 8 ? dy - pillH - 4 : dy + dh + 4;

      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(pillX, pillY, pillW, pillH, 4);
      ctx.fill();

      ctx.fillStyle = "#ffffff";
      ctx.textBaseline = "middle";
      ctx.fillText(tag, pillX + 7, pillY + pillH / 2 + 0.5);
    }
  }, [lastResults, showFaceBoxes, cameraActive, mirrorFeed, videoRef]);

  useEffect(() => {
    drawFaceBoxes();
  }, [drawFaceBoxes]);

  useEffect(() => {
    const onResize = () => drawFaceBoxes();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [drawFaceBoxes]);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
      setFullscreen(true);
    } else {
      document.exitFullscreen().catch(() => {});
      setFullscreen(false);
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (studentsModalOpen || diagnosticsOpen) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      if (e.code === "Space" && cameraActive) {
        e.preventDefault();
        setContinuousMode((v) => !v);
      } else if (e.key === "/") {
        e.preventDefault();
        setActiveAlertIdForModal(null);
        setStudentsModalOpen(true);
      } else if (e.key.toLowerCase() === "f") {
        toggleFullscreen();
      } else if (e.key.toLowerCase() === "m") {
        toggleSound();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cameraActive, studentsModalOpen, diagnosticsOpen, toggleFullscreen]);

  const handleActivateSession = async () => {
    if (!sessionId) return;
    try {
      const updated = await activateSession(sessionId);
      setSession(updated);
    } catch (err) {
      const msg = getApiError(err) || "Failed to activate session";
      setError(msg);
      pushError(msg);
    }
  };

  const handleDeactivateSession = async () => {
    if (!sessionId) return;
    try {
      const updated = await deactivateSession(sessionId);
      setSession(updated);
    } catch (err) {
      const msg = getApiError(err) || "Failed to deactivate session";
      setError(msg);
      pushError(msg);
    }
  };

  const handleExtendSession = async () => {
    if (!sessionId) return;
    try {
      const updated = await extendSession(sessionId, 15);
      setSession(updated);
    } catch (err) {
      const msg = getApiError(err) || "Failed to extend session";
      setError(msg);
      pushError(msg);
    }
  };

  const filteredIdentified = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    if (!q) return identified;
    return identified.filter((item) =>
      (item.attendee_name || "").toLowerCase().includes(q),
    );
  }, [identified, logSearch]);

  const isMobileScreen = useMediaQuery("(max-width: 768px)");

  if (loading) return <LoadingOverlay visible />;

  if (!session) {
    return (
      <div style={{ padding: "40px 24px", maxWidth: 600, margin: "0 auto" }}>
        <Alert color="red">{error || "Session not found"}</Alert>
        <Button
          mt="md"
          variant="default"
          onClick={() => {
            const target =
              useAuthStore.getState().user?.role === "marshal"
                ? "/marshal/dashboard"
                : "/admin";
            navigate(target);
          }}
        >
          Return to Dashboard
        </Button>
      </div>
    );
  }

  if (isMobileScreen) {
    return (
      <div className="kiosk-mobile-guard">
        <ThemeIcon size={56} radius="xl" variant="light">
          <IconDeviceMobile size={28} />
        </ThemeIcon>
        <div style={{ maxWidth: 360 }}>
          <h2 className="kiosk-guard-title">Booth CCTV Station</h2>
          <p className="kiosk-guard-desc">
            Designed for laptops connected to entrance cameras. Switch to Floor Marshal Console on phones.
          </p>
        </div>
        <Stack gap="xs" style={{ width: "100%", maxWidth: 280 }}>
          <Button
            size="md"
            radius="md"
            className="btn-brand"
            leftSection={<IconDeviceMobile size={18} />}
            onClick={() => navigate(`/scanner/mobile/${sessionId}`)}
          >
            Open Floor Marshal Console
          </Button>
          <Button
            size="sm"
            radius="md"
            variant="subtle"
            color="gray"
            onClick={() => {
              const target =
                useAuthStore.getState().user?.role === "marshal"
                  ? "/marshal/dashboard"
                  : "/admin";
              navigate(target);
            }}
          >
            Return to Dashboard
          </Button>
        </Stack>
      </div>
    );
  }

  const cameraDeviceOptions = devices.map((d) => ({
    value: d.deviceId,
    label: d.label || `Camera ${d.deviceId.slice(0, 8)}`,
  }));

  return (
    <div className="kiosk-viewport">
      {/* ─── 1. Minimal Header ─── */}
      <header className="kiosk-header">
        <div className="kiosk-header-left">
          <ActionIcon
            variant="default"
            size="md"
            radius="md"
            onClick={() => {
              const target =
                useAuthStore.getState().user?.role === "marshal"
                  ? "/marshal/dashboard"
                  : "/admin";
              navigate(target);
            }}
            title="Return to Dashboard"
          >
            <IconArrowLeft size={16} />
          </ActionIcon>

          <div className="kiosk-title-wrap">
            <h1 className="kiosk-title">{session.name}</h1>
            {session.venue && <span className="kiosk-venue-meta">{session.venue}</span>}
          </div>

          <Badge
            size="sm"
            variant="light"
            color={
              session.status === "active"
                ? "green"
                : session.status === "completed" || session.status === "ended"
                  ? "gray"
                  : "yellow"
            }
          >
            {session.status === "active"
              ? "Active"
              : session.status === "completed" || session.status === "ended"
                ? "Ended"
                : "Pending"}
          </Badge>
        </div>

        <div className="kiosk-header-right">
          <span className="kiosk-timer-badge">
            {elapsed}
            {remainingText ? ` · ${remainingText}` : ""}
          </span>

          <ThemeToggle />

          <Tooltip label={sidebarOpen ? "Hide attendance log" : "Show attendance log"}>
            <ActionIcon
              variant="default"
              size="md"
              radius="md"
              onClick={() => setSidebarOpen((v) => !v)}
              aria-label="Toggle attendance log"
            >
              {sidebarOpen ? (
                <IconLayoutSidebarRightCollapse size={16} />
              ) : (
                <IconLayoutSidebarRightExpand size={16} />
              )}
            </ActionIcon>
          </Tooltip>

          <Tooltip label={fullscreen ? "Exit Fullscreen (F)" : "Fullscreen (F)"}>
            <ActionIcon
              variant="default"
              size="md"
              radius="md"
              onClick={toggleFullscreen}
              aria-label="Toggle fullscreen"
            >
              {fullscreen ? <IconArrowsMinimize size={16} /> : <IconArrowsMaximize size={16} />}
            </ActionIcon>
          </Tooltip>
        </div>
      </header>

      {(error || cameraError || syncWarning) && (
        <div className="kiosk-alerts-row">
          {error && (
            <Alert color="red" py="xs" withCloseButton onClose={() => setError(null)}>
              {error}
            </Alert>
          )}
          {cameraError && (
            <Alert color="orange" py="xs" title="Camera Notice">
              {cameraError}
            </Alert>
          )}
          {syncWarning && (
            <Alert color="yellow" py="xs" withCloseButton onClose={() => setSyncWarning(null)}>
              {syncWarning}
            </Alert>
          )}
        </div>
      )}

      {/* ─── 2. Main Split View ─── */}
      <div className={`kiosk-grid ${sidebarOpen ? "" : "is-full"}`}>
        {/* Camera Feed Stage */}
        <section className="kiosk-camera-card">
          <div className="kiosk-viewfinder-frame" ref={stageRef}>
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className={`kiosk-video ${mirrorFeed ? "is-mirrored" : ""}`}
              style={{ display: cameraActive ? "block" : "none" }}
            />

            <canvas ref={canvasRef} className="kiosk-tracking-canvas" />

            {!cameraActive && (
              <div className="kiosk-camera-placeholder">
                <IconCameraOff size={40} stroke={1.5} color="#71717a" />
                <div>
                  <Text fw={600} size="sm" c="#f4f4f5">
                    Camera feed inactive
                  </Text>
                  <Text size="xs" c="#a1a1aa" mt={4} maw={320}>
                    Select a wired entrance camera or webcam below and start the stream.
                  </Text>
                </div>
                <Button
                  size="sm"
                  radius="md"
                  className="btn-brand"
                  leftSection={<IconCamera size={16} />}
                  onClick={() => startCamera(selectedDeviceId)}
                >
                  Start Camera
                </Button>
              </div>
            )}

            {cameraActive && (
              <div className="kiosk-status-chip">
                <span className={`kiosk-status-dot ${continuousMode ? "is-live" : ""}`} />
                <span>{continuousMode ? "Scanning" : "Paused"}</span>
              </div>
            )}

            {sessionNotice && <div className="kiosk-notice-chip">{sessionNotice}</div>}

            {captureQueue.length > 0 && (
              <div className="kiosk-capture-stack">
                {captureQueue.map((item) => (
                  <div key={item.key} className={`kiosk-capture-card is-${item.tone}`}>
                    <div className="kiosk-capture-main">
                      <span className={`kiosk-capture-indicator is-${item.tone}`}>
                        {item.tone === "recorded" ? (
                          <IconCheck size={14} stroke={2.5} />
                        ) : (
                          <IconAlertCircle size={14} />
                        )}
                      </span>
                      <div className="kiosk-capture-text">
                        <div className="kiosk-capture-name">{item.name}</div>
                        <div className="kiosk-capture-meta">
                          <span>{item.statusLabel}</span>
                          <span>·</span>
                          <span className="kiosk-capture-time">{item.time}</span>
                        </div>
                      </div>
                    </div>
                    <VerificationBadge
                      method={item.method || "face_recognition"}
                      size="sm"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Clean Single-Row Controls */}
          <div className="kiosk-camera-controls">
            <div className="kiosk-controls-left">
              <Select
                className="kiosk-device-select"
                size="xs"
                radius="md"
                leftSection={<IconVideo size={14} />}
                leftSectionPointerEvents="none"
                placeholder="Select camera device"
                data={cameraDeviceOptions}
                value={selectedDeviceId}
                onChange={handleDeviceChange}
                comboboxProps={{ withinPortal: true, zIndex: 1000 }}
                rightSection={
                  <Tooltip label="Refresh cameras">
                    <ActionIcon
                      variant="subtle"
                      size="xs"
                      onClick={refreshDevices}
                      aria-label="Refresh camera list"
                    >
                      <IconRefresh size={13} />
                    </ActionIcon>
                  </Tooltip>
                }
              />
            </div>

            <Group gap="xs">
              <Button
                size="xs"
                radius="md"
                variant="default"
                onClick={() => setContinuousMode((v) => !v)}
                disabled={!cameraActive}
              >
                {continuousMode ? "Pause Scan" : "Resume Scan"}
              </Button>

              {cameraActive ? (
                <Button
                  size="xs"
                  radius="md"
                  variant="light"
                  color="red"
                  leftSection={<IconCameraOff size={14} />}
                  onClick={stopCamera}
                >
                  Stop
                </Button>
              ) : (
                <Button
                  size="xs"
                  radius="md"
                  className="btn-brand"
                  leftSection={<IconCamera size={14} />}
                  onClick={() => startCamera(selectedDeviceId)}
                >
                  Start
                </Button>
              )}

              <Button
                size="xs"
                radius="md"
                variant="default"
                leftSection={<IconUsers size={14} />}
                onClick={() => {
                  setActiveAlertIdForModal(null);
                  setStudentsModalOpen(true);
                }}
              >
                Manual Check-In
              </Button>

              {canOperateSession && session.status !== "active" && (
                <Button
                  size="xs"
                  radius="md"
                  variant="light"
                  color="green"
                  leftSection={<IconPlayerPlay size={14} />}
                  onClick={handleActivateSession}
                >
                  {session.status === "completed" || session.status === "ended"
                    ? "Reactivate"
                    : "Activate"}
                </Button>
              )}

              {canOperateSession && session.status === "active" && (
                <>
                  <Tooltip label="Extend session by 15 minutes">
                    <Button
                      size="xs"
                      radius="md"
                      variant="default"
                      leftSection={<IconClockPlus size={14} />}
                      onClick={handleExtendSession}
                    >
                      +15m
                    </Button>
                  </Tooltip>
                  <Button
                    size="xs"
                    radius="md"
                    variant="light"
                    color="red"
                    leftSection={<IconPlayerStop size={14} />}
                    onClick={handleDeactivateSession}
                  >
                    End
                  </Button>
                </>
              )}

              <Menu position="top-end" withinPortal>
                <Menu.Target>
                  <ActionIcon
                    variant="default"
                    size="md"
                    radius="md"
                    aria-label="Scanner options"
                  >
                    <IconDotsVertical size={15} />
                  </ActionIcon>
                </Menu.Target>
                <Menu.Dropdown>
                  <Menu.Label>Booth & Coordination</Menu.Label>
                  <Menu.Item
                    leftSection={<IconFocus2 size={14} />}
                    onClick={() => setShowFaceBoxes((v) => !v)}
                  >
                    {showFaceBoxes ? "Hide Face Boxes" : "Show Face Boxes"}
                  </Menu.Item>
                  <Menu.Item
                    leftSection={<IconFlipHorizontal size={14} />}
                    onClick={toggleMirrorFeed}
                  >
                    {mirrorFeed ? "Disable Mirror" : "Mirror Video"}
                  </Menu.Item>
                  <Menu.Item
                    leftSection={<IconBell size={14} />}
                    onClick={toggleAutoNotifyFloor}
                  >
                    {autoNotifyFloor ? "Disable Floor Alerts" : "Auto-Notify Floor"}
                  </Menu.Item>
                  <Menu.Item
                    leftSection={soundEnabled ? <IconVolume size={14} /> : <IconVolumeOff size={14} />}
                    onClick={toggleSound}
                  >
                    {soundEnabled ? "Mute Chime" : "Enable Chime"}
                  </Menu.Item>
                  <Menu.Divider />
                  <Menu.Item
                    leftSection={<IconAlertCircle size={14} />}
                    onClick={openDiagnostics}
                  >
                    Diagnostics {errorLog.length > 0 ? `(${errorLog.length})` : ""}
                  </Menu.Item>
                </Menu.Dropdown>
              </Menu>
            </Group>
          </div>
        </section>

        {/* Right Attendance & Flagged Rail */}
        {sidebarOpen && (
          <aside className="kiosk-sidebar-card">
            {stats && (
              <div className="kiosk-metrics-row">
                <div className="kiosk-metric-card">
                  <div className="kiosk-metric-value">{stats.total_checked_in}</div>
                  <div className="kiosk-metric-label">Recorded</div>
                </div>
                <div className="kiosk-metric-card">
                  <div className="kiosk-metric-value">{stats.total_registered}</div>
                  <div className="kiosk-metric-label">Registered</div>
                </div>
                <div className="kiosk-metric-card">
                  <div className="kiosk-metric-value">{stats.check_in_rate}%</div>
                  <div className="kiosk-metric-label">Rate</div>
                </div>
              </div>
            )}

            <SegmentedControl
              size="xs"
              fullWidth
              value={sidebarTab}
              onChange={(v) => setSidebarTab(v as "recent" | "flagged")}
              data={[
                { label: `Recent (${identified.length})`, value: "recent" },
                {
                  label:
                    flaggedAlerts.length > 0
                      ? `Flagged (${flaggedAlerts.length})`
                      : "Flagged",
                  value: "flagged",
                },
              ]}
            />

            {sidebarTab === "recent" ? (
              <div className="kiosk-feed-wrap">
                <TextInput
                  size="xs"
                  radius="md"
                  placeholder="Search recorded..."
                  leftSection={<IconSearch size={13} />}
                  value={logSearch}
                  onChange={(e) => setLogSearch(e.currentTarget.value)}
                  mb="xs"
                />

                <div className="kiosk-feed-list">
                  {filteredIdentified.length === 0 ? (
                    <Text size="xs" c="var(--text-muted)" ta="center" py="xl">
                      {logSearch ? "No matching attendee" : "Waiting for check-ins..."}
                    </Text>
                  ) : (
                    filteredIdentified.map((item, idx) => (
                      <div
                        key={`${item.attendee_id || item.attendee_name || item.timestamp}-${idx}`}
                        className="kiosk-feed-item"
                      >
                        <div style={{ minWidth: 0 }}>
                          <Text className="kiosk-feed-student-name" truncate>
                            {item.attendee_name}
                          </Text>
                          <Text className="kiosk-feed-time">
                            {item.timestamp ? formatTime(item.timestamp) : "Just now"}
                          </Text>
                        </div>
                        <VerificationBadge
                          method={item.verification_method || "face_recognition"}
                          size="sm"
                        />
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : (
              <div className="kiosk-feed-wrap">
                <div className="kiosk-feed-list">
                  {flaggedAlerts.length === 0 ? (
                    <Text size="xs" c="var(--text-muted)" ta="center" py="xl">
                      No unrecognized passes flagged.
                    </Text>
                  ) : (
                    flaggedAlerts.map((alert) => (
                      <div key={alert.id} className="kiosk-flagged-item">
                        <img
                          src={alert.snapshotUrl}
                          alt="Unrecognized pass"
                          className="kiosk-flagged-thumb"
                        />
                        <div className="kiosk-flagged-body">
                          <Text size="xs" fw={600} c="var(--text-primary)">
                            {alert.reason}
                          </Text>
                          <Text size="11px" c="var(--text-muted)" ff="monospace">
                            {formatTime(alert.timestamp)}
                          </Text>
                          <Group gap={6} mt={6}>
                            <Button
                              size="compact-xs"
                              variant="default"
                              onClick={() => {
                                setActiveAlertIdForModal(alert.id);
                                setStudentsModalOpen(true);
                              }}
                            >
                              Check In
                            </Button>
                            <ActionIcon
                              size="sm"
                              variant="subtle"
                              color="gray"
                              onClick={() => dismissAlert(alert.id)}
                              aria-label="Dismiss alert"
                            >
                              <IconX size={13} />
                            </ActionIcon>
                          </Group>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </aside>
        )}
      </div>

      {/* Diagnostics Drawer */}
      <Drawer
        opened={diagnosticsOpen}
        onClose={closeDiagnostics}
        position="right"
        size="md"
        title={
          <Text fw={600} size="sm">
            Station Diagnostics
          </Text>
        }
      >
        <Stack gap="sm">
          <Group justify="space-between">
            <Text size="xs" c="dimmed">
              Stream status: {wsStatus}
            </Text>
            {errorLog.length > 0 && (
              <Button
                size="compact-xs"
                variant="subtle"
                color="red"
                leftSection={<IconTrash size={12} />}
                onClick={clearErrors}
              >
                Clear
              </Button>
            )}
          </Group>

          {errorLog.length === 0 ? (
            <Text size="xs" c="dimmed" py="md">
              No errors recorded.
            </Text>
          ) : (
            <Stack gap={6}>
              {errorLog.map((entry, idx) => (
                <Text key={idx} size="xs" c="dimmed" ff="monospace">
                  {entry}
                </Text>
              ))}
            </Stack>
          )}
        </Stack>
      </Drawer>

      {/* Manual Check-In Modal */}
      <StudentSearchModal
        opened={studentsModalOpen}
        onClose={() => {
          setStudentsModalOpen(false);
          setActiveAlertIdForModal(null);
        }}
        sessionId={sessionId}
        attendees={attendees}
        onSuccess={() => {
          if (activeAlertIdForModal) {
            dismissAlert(activeAlertIdForModal);
            setActiveAlertIdForModal(null);
          }
          if (sessionId) {
            getLiveStats(sessionId)
              .then((st) => {
                setStats(st);
                if (st?.recent_check_ins?.length) {
                  const latest = st.recent_check_ins[0];
                  pushCaptureCard({
                    name: latest.attendee_name,
                    statusLabel: "Attendance Recorded",
                    tone: "recorded",
                    time: formatTime(latest.timestamp),
                    method: latest.method,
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
              })
              .catch(() => {});
          }
        }}
      />
    </div>
  );
}
