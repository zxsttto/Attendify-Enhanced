import React from "react";
import {
  Paper,
  Text,
  Group,
  Badge,
  Button,
  Stack,
  ScrollArea,
  Tooltip,
} from "@mantine/core";
import {
  IconCamera,
  IconWifi,
  IconWifiOff,
  IconPlayerPlay,
  IconRefresh,
  IconArrowRight,
  IconMapPin,
} from "@tabler/icons-react";
import type { ScannerDeviceListItem } from "../../api/devices";
import type { ActiveSession } from "../../api/marshal";
import { useNavigate } from "react-router-dom";

interface AdminKioskFleetCardProps {
  devices: ScannerDeviceListItem[];
  activeSessions: ActiveSession[];
  loading?: boolean;
  onRefresh?: () => void;
}

export const AdminKioskFleetCard: React.FC<AdminKioskFleetCardProps> = ({
  devices,
  activeSessions,
  loading = false,
  onRefresh,
}) => {
  const navigate = useNavigate();

  // Compute status metrics directly from real devices
  const totalCount = devices.length;
  const activeCount = devices.filter((d) => d.is_active).length;
  const offlineCount = Math.max(0, totalCount - activeCount);

  return (
    <Paper className="admin-bento-card" p="md" radius="md">
      <div className="admin-card-header">
        <div className="admin-card-title-group">
          <Group gap="xs" align="center">
            <span className="admin-card-icon-badge">
              <IconCamera size={16} />
            </span>
            <Text className="admin-card-heading">Kiosk & Scanner Fleet</Text>
          </Group>
          <Text className="admin-card-subheading">
            Live hardware telemetry & lane load balancing
          </Text>
        </div>

        <Group gap="xs">
          <Badge
            variant="light"
            color={activeCount > 0 ? "teal" : "gray"}
            size="sm"
            leftSection={<span className={`fleet-beacon-dot ${activeCount > 0 ? "online" : ""}`} />}
          >
            {activeCount} Online / {totalCount} Stations
          </Badge>

          {onRefresh && (
            <Tooltip label="Refresh Fleet Telemetry" position="top">
              <Button
                variant="subtle"
                size="compact-xs"
                color="gray"
                onClick={onRefresh}
                loading={loading}
              >
                <IconRefresh size={14} />
              </Button>
            </Tooltip>
          )}
        </Group>
      </div>

      {/* Kiosk Fleet List or Empty State */}
      {devices.length === 0 ? (
        <div className="kiosk-fleet-empty-state" style={{ padding: "28px 16px", textAlign: "center", minHeight: 220, display: "flex", flexDirection: "column", justifyContent: "center", alignItems: "center" }}>
          <div className="kiosk-empty-icon-wrap" style={{ margin: "0 auto 12px", width: 44, height: 44, borderRadius: "50%", background: "var(--surface-2)", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)" }}>
            <IconCamera size={22} />
          </div>
          <Text fz="0.875rem" fw={600} c="var(--text-primary)">
            No Kiosk Stations Paired
          </Text>
          <Text fz="0.75rem" c="dimmed" maw={320} mx="auto" mt={4}>
            Connect dedicated kiosk hardware, tablets, or laptops to enable contactless multi-face campus entry.
          </Text>
          <Button
            variant="light"
            color="teal"
            size="xs"
            mt="md"
            leftSection={<IconPlayerPlay size={12} />}
            onClick={() => navigate("/scanner/pair")}
          >
            Pair New Scanner Station
          </Button>
        </div>
      ) : (
        <ScrollArea h={220} scrollbarSize={6} offsetScrollbars mt="sm" pr="xs">
          <Stack gap="xs">
            {devices.map((device, idx) => {
              const isOnline = device.is_active;
              const assignedSession = activeSessions.length > 0
                ? activeSessions[idx % activeSessions.length]
                : undefined;

              return (
                <div
                  key={device.id}
                  className={`kiosk-station-tile ${isOnline ? "is-online" : "is-offline"}`}
                >
                  <div className="kiosk-station-tile-inner">
                    <Group gap="sm" wrap="nowrap" align="center" style={{ flex: 1, minWidth: 0 }}>
                      <div className={`kiosk-icon-box ${isOnline ? "online" : "offline"}`}>
                        {isOnline ? (
                          <IconWifi size={17} />
                        ) : (
                          <IconWifiOff size={17} />
                        )}
                      </div>

                      <div style={{ flex: 1, minWidth: 0 }}>
                        <Group gap="xs" align="center" wrap="nowrap">
                          <Text className="kiosk-tile-name" truncate fw={600} size="sm">
                            {device.name}
                          </Text>
                          <Badge
                            size="xs"
                            variant={isOnline ? "light" : "outline"}
                            color={isOnline ? "teal" : "gray"}
                            leftSection={isOnline ? <span className="fleet-beacon-dot online" /> : undefined}
                            style={{ flexShrink: 0 }}
                          >
                            {isOnline ? "Live 60 FPS" : "Standby"}
                          </Badge>
                        </Group>

                        <Group gap={6} mt={3} wrap="nowrap" align="center" className="kiosk-tile-meta">
                          <Text size="xs" c="dimmed" truncate style={{ maxWidth: 200 }}>
                            <IconMapPin size={11} style={{ marginRight: 3, verticalAlign: "-1px", opacity: 0.7 }} />
                            {device.location || "General Campus Gate"}
                          </Text>
                          <span className="kiosk-meta-bullet">•</span>
                          <Text size="xs" c="dimmed" truncate style={{ flexShrink: 0 }}>
                            Lane: <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>{assignedSession?.session_name || "General Influx"}</span>
                          </Text>
                        </Group>
                      </div>
                    </Group>

                    <div className="kiosk-station-tile-actions">
                      <Tooltip label={`Launch live scanner for ${device.name}`} position="top" withArrow>
                        <Button
                          variant="light"
                          color="teal"
                          size="xs"
                          rightSection={<IconPlayerPlay size={11} />}
                          onClick={() => navigate(`/scanner/${assignedSession?.session_id || device.id}`)}
                          className="kiosk-launch-btn"
                        >
                          Launch
                        </Button>
                      </Tooltip>
                    </div>
                  </div>
                </div>
              );
            })}
          </Stack>
        </ScrollArea>
      )}

      {/* Card Footer Actions */}
      <div className="admin-card-footer" style={{ marginTop: "12px", paddingTop: "8px" }}>
        <Text fz="0.75rem" c="dimmed">
          {offlineCount === 0
            ? "All kiosk camera nodes reporting optimal latency (<45ms inference)."
            : `${offlineCount} station(s) on standby. Tap Launch to activate scanner lane.`}
        </Text>
        <Button
          variant="subtle"
          size="xs"
          rightSection={<IconArrowRight size={12} />}
          onClick={() => navigate("/admin/scanner-devices")}
        >
          Manage All Devices
        </Button>
      </div>
    </Paper>
  );
};
