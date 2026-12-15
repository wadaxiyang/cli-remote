import { useEffect, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { healthStream, statusRpc, type HealthEvent, type HealthView } from "../shared/settings";
import { health } from "../shared/overview";

function listen(change: () => void) {
  const listener = AppState.addEventListener("change", change);
  return () => listener.remove();
}

const foreground = () => AppState.currentState == null || AppState.currentState === "active";
export function useForeground() {
  return useSyncExternalStore(listen, foreground, foreground);
}

// Changing the subscription input releases the old Paseo stream. Keep the
// last reading while backgrounded, but never carry it across hosts/settings.
export function useHealth(id: string, revision: string | undefined, view: HealthView, direct = false) {
  const visible = useForeground();
  const inspect = useRpc(statusRpc);
  const enabled = visible && revision !== undefined;
  const key = JSON.stringify([id, revision]);
  const [reading, setReading] = useState<{ key: string; event: HealthEvent }>();
  const [retry, setRetry] = useState(0);
  const stream = useSubscription(healthStream, { view: enabled ? view : "paused", revision, retry },
    event => setReading({ key, event }));
  const disconnected = enabled && (stream.status === "error" || stream.status === "closed");
  useEffect(() => {
    if (!disconnected) return;
    // A broken Paseo stream is separate from an SSH failure. The daemon
    // schedules SSH retries and does not rely on the client's clock.
    const timer = setTimeout(() => setRetry(n => n + 1), 15_000);
    return () => clearTimeout(timer);
  }, [disconnected, retry]);
  const event = reading?.key === key ? reading.event : undefined;
  const worker = event?.worker;
  const localError = disconnected || event?.error === "local";
  const remoteError = event?.error === "remote";
  function refresh() {
    if (!enabled) return;
    if (disconnected) setRetry(n => n + 1);
    // Results, including SSH failures, are delivered to all subscribers.
    void inspect({ remote: true }).catch(() => {});
  }
  return { worker, localError, remoteError, connected: !!worker?.host && !remoteError && !localError,
    state: health(worker, localError || remoteError, direct), checked: event?.checkedAt,
    checking: enabled && !disconnected && (!event || event.checking), refresh } as const;
}
