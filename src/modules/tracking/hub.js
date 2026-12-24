/**
 * In-process pub/sub hub for SSE order tracking. A single deployable process
 * owns all open streams; swap this for Redis pub/sub or Postgres LISTEN/NOTIFY
 * when running multiple API instances.
 */
export class TrackingHub {
  constructor() {
    this.channels = new Map();
  }

  subscribe(orderId, listener) {
    let set = this.channels.get(orderId);
    if (!set) {
      set = new Set();
      this.channels.set(orderId, set);
    }
    set.add(listener);
    return () => {
      const current = this.channels.get(orderId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.channels.delete(orderId);
    };
  }

  publish(orderId, event) {
    const set = this.channels.get(orderId);
    if (!set) return 0;
    let delivered = 0;
    for (const listener of [...set]) {
      try {
        listener(event);
        delivered += 1;
      } catch {
        // A broken subscriber must never break other subscribers or writers.
      }
    }
    return delivered;
  }

  subscriberCount(orderId) {
    return this.channels.get(orderId)?.size ?? 0;
  }

  stats() {
    let subscribers = 0;
    for (const set of this.channels.values()) subscribers += set.size;
    return { orders: this.channels.size, subscribers };
  }

  closeAll() {
    for (const set of this.channels.values()) {
      for (const listener of [...set]) {
        try {
          listener({ type: 'server.shutdown' });
        } catch {
          // ignore
        }
      }
    }
    this.channels.clear();
  }
}
