import { NextFunction, Request, Response, Router } from 'express';
import { isValidObjectId, Types } from 'mongoose';
import { HttpError } from '../../../middlewares/error';
import { NotificationModel } from '../../../models/notification.model';
import { RefreshTokenModel } from '../../../models/refresh-token.model';
import { publishUnreadCountChange, subscribeToNotifications, writeNotificationEvent } from '../../../services/notification-stream.service';

const router = Router();

function countUnreadNotifications(recipientId: Types.ObjectId) {
  return NotificationModel.countDocuments({ recipientId, readAt: null });
}

router.get('/stream', (_req: Request, res: Response) => {
  const { customerId, sessionId } = res.locals.auth as { customerId: string; sessionId: string };
  const recipientId = new Types.ObjectId(customerId);
  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(': notification stream connected\n\n');

  const sentDuringReplay = new Set<string>();
  let replaying = true;
  let closed = false;
  let pending = Promise.resolve();
  const whileAuthenticated = (write: () => void | Promise<void>) => {
    pending = pending.then(async () => {
      if (closed) return;
      const active = await RefreshTokenModel.exists({
        _id: sessionId,
        customerId: recipientId,
        accessExpiresAt: { $gt: new Date() },
        revokedAt: null,
      });
      if (closed) return;
      if (active) await write();
      else endStream();
    }).catch(() => {
      if (closed) return;
      res.write('event: stream-error\ndata: {"message":"Unable to stream notifications"}\n\n');
      endStream();
    });
  };

  const send = (notification: Record<string, unknown>) => {
    if (String(notification.recipientId) !== recipientId.toHexString()) return;
    if (replaying && notification._id !== undefined) {
      const id = String(notification._id);
      if (sentDuringReplay.has(id)) return;
      sentDuringReplay.add(id);
    }
    writeNotificationEvent(res, notification);
  };
  const sendUnreadCount = async () => {
    const unreadCount = await countUnreadNotifications(recipientId);
    if (!closed) res.write(`event: unread-count\ndata: ${JSON.stringify({ unreadCount })}\n\n`);
  };
  const unsubscribe = subscribeToNotifications(recipientId.toHexString(), (notification) => {
    whileAuthenticated(async () => {
      if (notification) send(notification);
      await sendUnreadCount();
    });
  });
  const heartbeat = setInterval(() => whileAuthenticated(() => { res.write(': keep-alive\n\n'); }), 25000);
  const close = () => {
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
  };
  const endStream = () => {
    close();
    res.end();
  };
  res.once('close', close);

  NotificationModel.find({ recipientId, readAt: null }).sort({ createdAt: -1 }).limit(50).lean().exec()
    .then((notifications) => {
      whileAuthenticated(async () => {
        notifications.reverse().forEach((notification) => send(notification as unknown as Record<string, unknown>));
        replaying = false;
        sentDuringReplay.clear();
        await sendUnreadCount();
      });
    })
    .catch(() => {
      whileAuthenticated(() => {
        res.write('event: stream-error\ndata: {"message":"Unable to load recent notifications"}\n\n');
        endStream();
      });
    });
});

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const recipientId = new Types.ObjectId(res.locals.auth.customerId);
    const [notifications, unreadCount] = await Promise.all([
      NotificationModel.find({ recipientId }).sort({ createdAt: -1 }).lean(),
      countUnreadNotifications(recipientId),
    ]);
    res.status(200).json({ unreadCount, notifications });
  } catch (error) { next(error); }
});

async function markNotificationRead(req: Request, res: Response, next: NextFunction) {
  try {
    if (!isValidObjectId(req.params.notificationId)) throw new HttpError(400, 'Invalid notification ID.');
    const notification = await NotificationModel.findOneAndUpdate(
      { _id: req.params.notificationId, recipientId: new Types.ObjectId(res.locals.auth.customerId) },
      { $set: { readAt: new Date() } },
      { new: true },
    ).lean();
    if (!notification) throw new HttpError(404, 'Notification not found');
    publishUnreadCountChange(notification.recipientId.toHexString());
    res.status(200).json(notification);
  } catch (error) { next(error); }
}

router.patch('/:notificationId/read', markNotificationRead);

export default router;
