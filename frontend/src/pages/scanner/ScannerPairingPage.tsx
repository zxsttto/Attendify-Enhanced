import React, { useState, useRef, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import {
  PinInput,
  TextInput,
  Select,
  Button,
  Paper,
  Title,
  Text,
  Alert,
  Group,
  Stack,
  ThemeIcon,
  Badge,
  ActionIcon,
} from "@mantine/core";
import {
  IconDeviceLaptop,
  IconCheck,
  IconAlertCircle,
  IconCamera,
  IconArrowRight,
  IconArrowLeft,
  IconRefresh,
} from "@tabler/icons-react";
import { pairDevice } from "../../api/devices";
import type { DevicePairResponse } from "../../api/devices";
import { useAuthStore } from "../../store/authStore";
import ThemeToggle from "../../components/layout/ThemeToggle";
import "./ScannerPairingPage.css";

const DEVICE_TYPE_LABELS: Record<string, string> = {
  workstation_laptop: "Workstation / Laptop Kiosk",
  mobile_scanner: "Handheld Mobile Scanner",
  dedicated_scanner: "Dedicated Turnstile Camera",
};

export default function ScannerPairingPage() {
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const [code, setCode] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [deviceType, setDeviceType] = useState<string>("workstation_laptop");
  const [location, setLocation] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pairedDevice, setPairedDevice] = useState<DevicePairResponse | null>(null);

  // Camera hardware check
  const videoRef = useRef<HTMLVideoElement>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState(false);

  const startCameraTest = useCallback(async () => {
    try {
      setCameraError(false);
      if (videoRef.current?.srcObject) {
        const oldStream = videoRef.current.srcObject as MediaStream;
        oldStream.getTracks().forEach((t) => t.stop());
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
      });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
        setCameraActive(true);
      }
    } catch {
      setCameraActive(false);
      setCameraError(true);
    }
  }, []);

  useEffect(() => {
    const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
    setDeviceName(isMobile ? "Mobile Entrance Scanner" : "Entrance Laptop Kiosk");
    setDeviceType(isMobile ? "mobile_scanner" : "workstation_laptop");
    startCameraTest();

    return () => {
      if (videoRef.current && videoRef.current.srcObject) {
        const stream = videoRef.current.srcObject as MediaStream;
        stream.getTracks().forEach((t) => t.stop());
      }
    };
  }, [startCameraTest]);

  const handlePair = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (code.length !== 6) {
      setError("Please enter the complete 6-digit pairing code.");
      return;
    }
    if (!deviceName.trim()) {
      setError("Please provide a name for this scanner device.");
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const res = await pairDevice({
        code,
        name: deviceName.trim(),
        device_type: deviceType,
        location: location.trim() || undefined,
      });

      localStorage.setItem("attendify_device_token", res.device_token);
      localStorage.setItem("attendify_device_id", res.device_id);
      localStorage.setItem("attendify_institution_id", res.institution_id);
      localStorage.setItem("attendify_institution_name", res.institution_name);
      if (res.organization_id) {
        localStorage.setItem("attendify_organization_id", res.organization_id);
        localStorage.setItem("attendify_organization_name", res.organization_name || "");
      } else {
        localStorage.removeItem("attendify_organization_id");
        localStorage.removeItem("attendify_organization_name");
      }

      setPairedDevice(res);
    } catch (err: any) {
      const detail =
        err.response?.data?.detail ||
        "Failed to pair scanner. Check that the 6-digit code is valid and has not expired.";
      setError(detail);
    } finally {
      setLoading(false);
    }
  };

  const handlePrimaryContinue = () => {
    if (!user) {
      navigate("/login");
      return;
    }
    const isAdminRole =
      user.role === "admin" ||
      user.role === "org_admin" ||
      user.role === "super_admin";
    navigate(isAdminRole ? "/admin/events" : "/marshal/events");
  };

  return (
    <div className="pairing-page-root">
      <div className="pairing-topbar">
        <ActionIcon
          variant="default"
          size="md"
          radius="md"
          onClick={() => navigate(-1)}
          aria-label="Go back"
        >
          <IconArrowLeft size={16} />
        </ActionIcon>
        <ThemeToggle />
      </div>

      <div className="pairing-container">
        {pairedDevice ? (
          <Paper className="pairing-card" p="xl" radius="lg">
            <Stack align="center" gap="md">
              <ThemeIcon size={56} radius="xl" color="green" variant="light">
                <IconCheck size={30} stroke={2.4} />
              </ThemeIcon>

              <div style={{ textAlign: "center" }}>
                <Title order={3} className="pairing-title">
                  Scanner Paired
                </Title>
                <Text size="sm" c="var(--text-secondary)" mt={4}>
                  This station is authorized to run attendance sessions.
                </Text>
              </div>

              <div className="pairing-summary-box">
                <div className="pairing-summary-row">
                  <span className="pairing-summary-label">Device</span>
                  <span className="pairing-summary-value">{pairedDevice.name}</span>
                </div>
                <div className="pairing-summary-row">
                  <span className="pairing-summary-label">Type</span>
                  <span className="pairing-summary-value">
                    {DEVICE_TYPE_LABELS[pairedDevice.device_type] || pairedDevice.device_type}
                  </span>
                </div>
                {pairedDevice.location && (
                  <div className="pairing-summary-row">
                    <span className="pairing-summary-label">Location</span>
                    <span className="pairing-summary-value">{pairedDevice.location}</span>
                  </div>
                )}
                <div className="pairing-summary-row">
                  <span className="pairing-summary-label">Institution</span>
                  <Badge size="sm" variant="light" color="blue">
                    {pairedDevice.institution_name} ({pairedDevice.institution_code})
                  </Badge>
                </div>
                {pairedDevice.organization_name && (
                  <div className="pairing-summary-row">
                    <span className="pairing-summary-label">Organization</span>
                    <span className="pairing-summary-value">{pairedDevice.organization_name}</span>
                  </div>
                )}
              </div>

              <Stack gap="xs" w="100%" mt="xs">
                <Button
                  size="md"
                  radius="md"
                  fullWidth
                  className="btn-brand"
                  rightSection={<IconArrowRight size={16} />}
                  onClick={handlePrimaryContinue}
                >
                  {user ? "Go to Active Events" : "Sign In to Launch Session"}
                </Button>
                <Button
                  size="sm"
                  radius="md"
                  variant="default"
                  fullWidth
                  onClick={() => {
                    setCode("");
                    setPairedDevice(null);
                  }}
                >
                  Pair Another Device
                </Button>
              </Stack>
            </Stack>
          </Paper>
        ) : (
          <Paper className="pairing-card" p="xl" radius="lg">
            <Stack gap="md">
              <Group gap="md" wrap="nowrap">
                <ThemeIcon size={44} radius="md" color="blue" variant="light">
                  <IconDeviceLaptop size={24} />
                </ThemeIcon>
                <div>
                  <Title order={3} className="pairing-title">
                    Pair Hardware Scanner
                  </Title>
                  <Text size="xs" c="var(--text-secondary)" mt={2}>
                    Enter the 6-digit pairing code generated by your Admin.
                  </Text>
                </div>
              </Group>

              {error && (
                <Alert
                  icon={<IconAlertCircle size={16} />}
                  color="red"
                  variant="light"
                  radius="md"
                  title="Pairing Failed"
                >
                  {error}
                </Alert>
              )}

              <form onSubmit={handlePair}>
                <Stack gap="md">
                  <div>
                    <Text fw={500} size="sm" c="var(--text-secondary)" mb={8}>
                      6-Digit Admin Pairing Code
                    </Text>
                    <Group justify="center">
                      <PinInput
                        className="pairing-pin-input"
                        length={6}
                        size="lg"
                        type="number"
                        placeholder="○"
                        value={code}
                        onChange={setCode}
                        autoFocus
                      />
                    </Group>
                  </div>

                  <TextInput
                    label="Scanner Device Name"
                    placeholder="e.g. North Gate Kiosk 1"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.currentTarget.value)}
                    required
                  />

                  <Select
                    label="Device Type"
                    data={[
                      { value: "workstation_laptop", label: "Workstation / Laptop Kiosk" },
                      { value: "mobile_scanner", label: "Handheld Mobile Scanner" },
                      { value: "dedicated_scanner", label: "Dedicated Turnstile Camera" },
                    ]}
                    value={deviceType}
                    onChange={(val) => setDeviceType(val || "workstation_laptop")}
                  />

                  <TextInput
                    label="Location / Gate (Optional)"
                    placeholder="e.g. Main Gymnasium Lobby"
                    value={location}
                    onChange={(e) => setLocation(e.currentTarget.value)}
                  />

                  {/* Camera hardware test */}
                  <div>
                    <Group justify="space-between" mb={6}>
                      <Text
                        size="xs"
                        c="var(--text-secondary)"
                        style={{ display: "flex", alignItems: "center", gap: 5 }}
                      >
                        <IconCamera size={14} />
                        Camera: {cameraActive ? "Connected" : cameraError ? "Unavailable" : "Checking..."}
                      </Text>
                      <ActionIcon
                        size="xs"
                        variant="subtle"
                        onClick={startCameraTest}
                        aria-label="Retry camera preview"
                        title="Retry camera"
                      >
                        <IconRefresh size={13} />
                      </ActionIcon>
                    </Group>
                    <div className="pairing-camera-preview">
                      <video
                        ref={videoRef}
                        playsInline
                        muted
                        autoPlay
                        style={{ display: cameraActive ? "block" : "none" }}
                      />
                      {!cameraActive && (
                        <Text size="xs" c="var(--text-muted)" ta="center" px="md">
                          {cameraError
                            ? "Camera preview unavailable (grant permission or select device after pairing)."
                            : "Initializing camera preview..."}
                        </Text>
                      )}
                    </div>
                  </div>

                  <Button
                    type="submit"
                    size="md"
                    radius="md"
                    className="btn-brand"
                    fullWidth
                    loading={loading}
                    disabled={code.length !== 6}
                    mt="xs"
                  >
                    Authenticate & Pair Scanner
                  </Button>
                </Stack>
              </form>
            </Stack>
          </Paper>
        )}
      </div>
    </div>
  );
}
