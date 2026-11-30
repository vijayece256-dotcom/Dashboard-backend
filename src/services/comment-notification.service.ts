import { Types } from 'mongoose';
import { HttpError } from '../middlewares/error';
import { CustomerModel } from '../models/customer.model';
import { NotificationModel } from '../models/notification.model';
import { publishNotification } from './notification-stream.service';
function uniqueRecipients(mentions: Types.ObjectId[], actorId: string) {
  const actorObjectId = new Types.ObjectId(actorId);
  return [...new Map(mentions.map((id) => [id.toString(), id])).values()]
    .filter((id) => !id.equals(actorObjectId));
}

export async function validateCommentMentions(mentions: Types.ObjectId[], actorId: string) {
  const recipientIds = uniqueRecipients(mentions, actorId);
  if (!recipientIds.length) return recipientIds;
  const employees = await CustomerModel.find({ _id: { $in: recipientIds }, userType: 'employee', isActive: true }).select('_id').lean();
  const validIds = new Set(employees.map(({ _id }) => _id.toString()));
  const invalidIds = recipientIds.filter((id) => !validIds.has(id.toString()));
  if (invalidIds.length) {
    throw new HttpError(400, 'Invalid comment mentions', { mentions: `No active employee found for: ${invalidIds.map(String).join(', ')}.` });
  }
  return recipientIds;
}

export async function notifyCommentMentions(input: {
  mentions: Types.ObjectId[];
  actorId: string;
  targetType: 'project' | 'task';
  targetId: Types.ObjectId;
  commentId: Types.ObjectId;
  targetLabel: string;
}) {
  const actorId = new Types.ObjectId(input.actorId);
  const recipientIds = uniqueRecipients(input.mentions, input.actorId);
  if (!recipientIds.length) return;

  const notifications = await NotificationModel.insertMany(recipientIds.map((recipientId) => ({
    recipientId,
    actorId,
    type: 'COMMENT_MENTION' as const,
    targetType: input.targetType,
    targetId: input.targetId,
    commentId: input.commentId,
    message: `You were mentioned in a comment on ${input.targetLabel}`,
  })));
  notifications.forEach((notification) => {
    publishNotification(notification.recipientId.toString(), notification.toObject());
  });
}
