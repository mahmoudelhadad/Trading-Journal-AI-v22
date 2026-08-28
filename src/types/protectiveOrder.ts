export const PROTECTIVE_ORDER_TYPES = ['stop_loss', 'take_profit'] as const;

export type ProtectiveOrderType = typeof PROTECTIVE_ORDER_TYPES[number];

export interface ProtectiveOrderCreatedEvent {
  kind: 'CREATED';
  protectiveOrderId: string;
  tradeId: string;
  eventUtcMs: number;
  type: ProtectiveOrderType;
  price: number;
  capturedReferencePrice: number;
}

export interface ProtectiveOrderCancelledEvent {
  kind: 'CANCELLED';
  protectiveOrderId: string;
  eventUtcMs: number;
}

export interface ProtectiveOrderFilledEvent {
  kind: 'FILLED';
  protectiveOrderId: string;
  eventUtcMs: number;
  actionId: string;
}

export type ProtectiveOrderEvent =
  | ProtectiveOrderCreatedEvent
  | ProtectiveOrderCancelledEvent
  | ProtectiveOrderFilledEvent;

export interface ProjectedProtectiveOrder extends ProtectiveOrderCreatedEvent {
  status: 'working';
}
