import { forbidden, notFound } from '../shared/errors.js';
import { newId, systemClock } from '../shared/runtime.js';
import { priceOrder } from './pricing.js';
import { OrderStatus, transition } from './state-machine.js';

export function createOrdersService({ bus, clock = systemClock }) {
  const orders = new Map();

  function get(orderId) {
    const order = orders.get(orderId);
    if (!order) throw notFound(`Order ${orderId}`);
    return order;
  }

  // Customers see their own orders; admins see all.
  function getFor(user, orderId) {
    const order = get(orderId);
    if (user.role !== 'admin' && order.userId !== user.id) throw notFound(`Order ${orderId}`);
    return order;
  }

  function save(order) {
    orders.set(order.id, order);
    return order;
  }

  function move(orderId, to, meta) {
    return save(transition(get(orderId), to, { at: clock.now(), ...meta }));
  }

  function create(userId, items, discountCode) {
    const now = clock.now();
    const totals = priceOrder(items, discountCode);
    return save({
      id: newId('ord'),
      userId,
      items: items.map(({ sku, unitPriceCents, quantity }) => ({ sku, unitPriceCents, quantity })),
      discountCode: discountCode ?? null,
      ...totals,
      status: OrderStatus.PENDING,
      paymentId: null,
      trackingNumber: null,
      createdAt: now,
      updatedAt: now,
      history: [],
    });
  }

  async function markPaid(orderId, paymentId) {
    const order = save({ ...move(orderId, OrderStatus.PAID), paymentId });
    await bus.emit('order.paid', { order });
    return order;
  }

  async function ship(orderId, trackingNumber, by) {
    const order = save({ ...move(orderId, OrderStatus.SHIPPED, { by }), trackingNumber });
    await bus.emit('order.shipped', { order });
    return order;
  }

  function deliver(orderId) {
    return move(orderId, OrderStatus.DELIVERED);
  }

  async function cancel(user, orderId, reason) {
    const order = getFor(user, orderId);
    // Customers may cancel only before shipping; the state machine enforces the rest.
    if (user.role !== 'admin' && order.status !== OrderStatus.PENDING && order.status !== OrderStatus.PAID) {
      throw forbidden('This order can no longer be cancelled');
    }
    const cancelled = move(orderId, OrderStatus.CANCELLED, { by: user.id, note: reason });
    await bus.emit('order.cancelled', { order: cancelled, reason });
    return cancelled;
  }

  function markRefunded(orderId) {
    return move(orderId, OrderStatus.REFUNDED);
  }

  return { get, getFor, create, markPaid, ship, deliver, cancel, markRefunded };
}
