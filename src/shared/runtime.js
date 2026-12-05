import { randomUUID } from 'node:crypto';

// Injectable clock so tests can move time forward.
export const systemClock = { now: () => Date.now() };

export function newId(prefix) {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

// Minimal in-process event bus: modules publish domain events, others subscribe.
// Handlers run in order; a failing handler is logged and does not break the publisher.
export class EventBus {
  #handlers = new Map();

  on(type, handler) {
    const list = this.#handlers.get(type) ?? [];
    list.push(handler);
    this.#handlers.set(type, list);
  }

  async emit(type, payload) {
    for (const handler of this.#handlers.get(type) ?? []) {
      try {
        await handler(payload);
      } catch (err) {
        console.error(`event handler for ${type} failed:`, err.message);
      }
    }
  }
}
