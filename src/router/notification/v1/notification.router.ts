import { NextFunction, Request, Response, Router } from 'express';
import { isValidObjectId, Types } from 'mongoose';
import { HttpError } from '../../../middlewares/error';
import { NotificationModel } from '../../../models/notification.model';
import { subscribeToNotifications, writeNotificationEvent } from '../../../services/notification-stream.service';

const router = Router();

router.get('/stream', async (req: Request, res: Response) => {
  const recipientId = res.locals.auth.customerId as string;
  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(': notification stream connected\n\n');

  const sentIds = new Set<string>();
  const send = (notification: Record<string, unknown>) => {
    const id = notification._id === undefined ? undefined : String(notification._id);
    if (id && sentIds.has(id)) return;
    if (id) sentIds.add(id);
    writeNotificationEvent(res, notification);
  };
  const unsubscribe = subscribeToNotifications(recipientId, send);
  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 25000);
  const close = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  res.on('close', close);

  try {
    const recentNotifications = await NotificationModel.find({ recipientId: new Types.ObjectId(recipientId) })
      .sort({ createdAt: -1 }).limit(50).lean();
    recentNotifications.reverse().forEach((notification) => send(notification as unknown as Record<string, unknown>));
  } catch {
    res.write('event: stream-error\ndata: {"message":"Unable to load recent notifications"}\n\n');
    close();
    res.end();
  }
});

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const recipientId = new Types.ObjectId(res.locals.auth.customerId);
    const [notifications, unreadCount] = await Promise.all([
      NotificationModel.find({ recipientId }).sort({ createdAt: -1 }).lean(),
      NotificationModel.countDocuments({ recipientId, readAt: null }),
    ]);
    res.status(200).json({ unreadCount, notifications });
  } catch (error) { next(error); }
});

router.patch('/:notificationId/read', async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!isValidObjectId(req.params.notificationId)) throw new HttpError(400, 'Invalid notification ID.');
    const notification = await NotificationModel.findOneAndUpdate(
      { _id: req.params.notificationId, recipientId: new Types.ObjectId(res.locals.auth.customerId) },
      { $set: { readAt: new Date() } },
      { new: true },
    ).lean();
    if (!notification) throw new HttpError(404, 'Notification not found');
    res.status(200).json(notification);
  } catch (error) { next(error); }
});

export default router;
