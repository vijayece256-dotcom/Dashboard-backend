import { Response } from 'express';

type NotificationEvent = Record<string, unknown> & { _id?: unknown };
type NotificationListener = (notification?: NotificationEvent) => void;

const listenersByRecipient = new Map<string, Set<NotificationListener>>();

export function subscribeToNotifications(recipientId: string, listener: NotificationListener): () => void {
  const listeners = listenersByRecipient.get(recipientId) ?? new Set<NotificationListener>();
  listeners.add(listener);
  listenersByRecipient.set(recipientId, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByRecipient.delete(recipientId);
  };
}

export function publishNotification(recipientId: string, notification: NotificationEvent): void {
  listenersByRecipient.get(recipientId)?.forEach((listener) => listener(notification));
}

export function publishUnreadCountChange(recipientId: string): void {
  listenersByRecipient.get(recipientId)?.forEach((listener) => listener());
}

export function writeNotificationEvent(res: Response, notification: NotificationEvent): void {
  const id = notification._id === undefined ? '' : `id: ${String(notification._id)}\n`;
  res.write(`${id}event: notification\ndata: ${JSON.stringify(notification)}\n\n`);
}
