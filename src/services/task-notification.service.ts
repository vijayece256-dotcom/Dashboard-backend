import { Types } from 'mongoose';
import { NotificationModel } from '../models/notification.model';
import { Task } from '../models/task.model';
import { publishNotification } from './notification-stream.service';

export async function notifyTaskReporter(
  task: Pick<Task, '_id' | 'reporterId' | 'taskTicketId'>,
  actorId: string,
  type: 'TASK_UPDATED' | 'TASK_COMMENT_CHANGED',
  change: string,
  commentId?: Types.ObjectId,
): Promise<void> {
  if (!task.reporterId) return;

  const notification = await NotificationModel.create({
    recipientId: task.reporterId,
    actorId: new Types.ObjectId(actorId),
    type,
    targetType: 'task',
    targetId: task._id,
    commentId,
    message: `Task ${task.taskTicketId} ${change}.`,
  });
  publishNotification(notification.recipientId.toString(), notification.toObject());
}

export async function notifyTaskAssignment(
  task: Pick<Task, '_id' | 'employeeId' | 'title' | 'taskTicketId'>,
  actorId: string,
): Promise<void> {
  if (!task.employeeId) return;

  const notification = await NotificationModel.create({
    recipientId: task.employeeId,
    actorId: new Types.ObjectId(actorId),
    type: 'TASK_ASSIGNMENT',
    targetType: 'task',
    targetId: task._id,
    message: `You have a new task assignment: ${task.title} (${task.taskTicketId}).`,
  });
  publishNotification(notification.recipientId.toString(), notification.toObject());
}
