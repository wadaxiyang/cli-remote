import { linkMetrics, type ReviewMetrics } from "../connections";
import type { Frame } from "../wire";
import { autoReviewTimeout } from "./permissions";

// Guardian can review several calls at once. Keep IDs in memory only. Measure
// elapsed time on the worker, independent of the center and Paseo client clocks.
export class AutoReviews {
  private pending = new Map<string, { turnId: string; since: number }>();
  private busyUntil?: number;

  constructor(readonly timeoutMs = autoReviewTimeout(), private publish = linkMetrics) {}

  get waiting() { return this.pending.size > 0; }

  // Guardian retries use a private turn ID. Report overload on this connection
  // only while a review is pending, never as a retry ETA for a specific call.
  overloaded(retryAt: number) {
    if (!this.waiting || retryAt <= Date.now()) return;
    this.busyUntil = retryAt;
    this.report();
  }

  observe(method: string, p: NonNullable<Frame["params"]>) {
    if (method === "turn/completed") {
      let changed = false;
      for (const [id, review] of this.pending) {
        if (review.turnId === p.turn?.id) {
          this.pending.delete(id);
          changed = true;
        }
      }
      if (changed) this.report();
      return;
    }
    const { reviewId, turnId } = p;
    if (typeof reviewId !== "string" || !reviewId || typeof turnId !== "string") return;
    if (method === "item/autoApprovalReview/started" && !this.pending.has(reviewId)) {
      this.pending.set(reviewId, { turnId, since: Date.now() });
      this.report();
    } else if (method === "item/autoApprovalReview/completed" && this.pending.get(reviewId)?.turnId === turnId) {
      this.pending.delete(reviewId);
      const status = p.review?.status;
      this.report(status === "approved" || status === "denied" || status === "timedOut" || status === "aborted"
        ? status : undefined);
    }
  }

  private report(lastAutoReview?: ReviewMetrics["lastAutoReview"]) {
    const first = this.pending.values().next().value;
    if (!first) this.busyUntil = undefined;
    this.publish({
      autoReview: first && { since: first.since, count: this.pending.size, timeoutMs: this.timeoutMs, busyUntil: this.busyUntil },
      ...(lastAutoReview && { lastAutoReview }),
    });
  }
}
