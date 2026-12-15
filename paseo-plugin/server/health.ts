import type { Connection, HealthEvent, HealthView } from "../shared/settings";
import { centerStatus, status } from "./launch";

type Reading = Pick<HealthEvent, "worker" | "error">;
type View = Exclude<HealthView, "paused">;
type Subscriber = { view: View; push(event: HealthEvent): Promise<void> };

export async function probe(read: () => Promise<Connection>): Promise<Reading> {
  const c = await read();
  const worker = await status(c, false);
  if (!worker.host) return { worker };
  try { return { worker: await centerStatus(c, worker) }; }
  catch { return { worker, error: "remote" }; }
}

// One host-scoped monitor per Paseo plugin instance. No polling without a
// visible subscriber. Readers share both the current probe and its outcome.
export function healthMonitor(check: () => Promise<Reading>) {
  const subscribers = new Set<Subscriber>();
  let latest: HealthEvent | undefined;
  let pending: Promise<HealthEvent> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;

  function schedule() {
    clearTimeout(timer);
    if (pending || !latest || !subscribers.size) return;
    const detailed = [...subscribers].some(s => s.view === "dashboard" || s.view === "quick");
    const delay = failures ? [15_000, 30_000, 60_000][failures - 1] : detailed ? 60_000 : 300_000;
    timer = setTimeout(() => { void refresh(); }, Math.max(0, latest.checkedAt + delay - Date.now()));
    timer.unref();
  }

  function remove(subscriber: Subscriber) {
    if (subscribers.delete(subscriber)) schedule();
  }

  function send(subscriber: Subscriber, event: HealthEvent) {
    void subscriber.push(event).catch(() => remove(subscriber));
  }

  function refresh() {
    if (pending) return pending;
    clearTimeout(timer);
    const request = check().catch((): Reading => ({ error: "local" })).then(result => {
      const event = { ...result, checkedAt: Date.now(), checking: false };
      // A settings change may have replaced this request while SSH was running.
      if (pending !== request) return { checkedAt: 0, checking: false, error: "local" as const };
      pending = undefined;
      latest = event;
      failures = result.error || result.worker?.centerDaemon === false ? Math.min(3, failures + 1) : 0;
      for (const subscriber of subscribers) send(subscriber, event);
      schedule();
      return event;
    });
    pending = request;
    for (const subscriber of subscribers) send(subscriber, { checkedAt: 0, ...latest, checking: true });
    return request;
  }

  function subscribe(view: View, push: Subscriber["push"]) {
    const subscriber = { view, push };
    subscribers.add(subscriber);
    const age = latest ? Date.now() - latest.checkedAt : Infinity;
    // Opening a popover or picking a remote model has a shorter freshness
    // requirement than leaving it on screen. Preserve shared failure backoff.
    const maxAge = view === "sidebar" ? 300_000 : view === "dashboard" ? 60_000 : 30_000;
    if (!pending && (!latest || (!failures && age >= maxAge))) {
      void refresh();
    } else {
      send(subscriber, { checkedAt: 0, ...latest, checking: !!pending });
      schedule();
    }
    return () => remove(subscriber);
  }

  function invalidate() {
    clearTimeout(timer);
    pending = undefined;
    latest = undefined;
    failures = 0;
    if (subscribers.size) void refresh();
  }

  return { subscribe, refresh, invalidate, close() { subscribers.clear(); invalidate(); } };
}
