import { Types } from 'mongoose';
import { HttpError } from '../middlewares/error';
import { CustomerModel } from '../models/customer.model';
import { ProjectModel } from '../models/project.model';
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

export async function notifyCommentChange(input: {
  mentions: Types.ObjectId[];
  actorId: string;
  targetType: 'project' | 'task';
  targetId: Types.ObjectId;
  commentId: Types.ObjectId;
  targetLabel: string;
  action: 'added' | 'edited';
  projectId?: Types.ObjectId;
  teamId?: Types.ObjectId;
  reporterId?: Types.ObjectId;
}): Promise<void> {
  const actorId = new Types.ObjectId(input.actorId);
  const mentionIds = uniqueRecipients(input.mentions, input.actorId);
  const projectId = input.targetType === 'project' ? input.targetId : input.projectId;
  const project = projectId
    ? await ProjectModel.findById(projectId).select('teamId assignedEmployees').lean()
    : null;
  const teamIds = input.targetType === 'task'
    ? (input.teamId ? [input.teamId] : [])
    : (project?.teamId ?? []);
  const participants = await CustomerModel.find({
    userType: 'employee',
    isActive: true,
    $or: [
      { teamId: { $in: teamIds } },
      { _id: { $in: project?.assignedEmployees ?? [] } },
    ],
  }).select('_id').lean();

  const recipients = uniqueRecipients([
    ...mentionIds,
    ...participants.map(({ _id }) => _id),
    ...(input.reporterId ? [input.reporterId] : []),
  ], input.actorId);
  if (!recipients.length) return;

  const mentioned = new Set(mentionIds.map(String));
  const notifications = await NotificationModel.insertMany(recipients.map((recipientId) => {
    const isMention = mentioned.has(String(recipientId));
    return {
      recipientId,
      actorId,
      type: isMention ? 'COMMENT_MENTION' : input.targetType === 'task' ? 'TASK_COMMENT_CHANGED' : 'PROJECT_COMMENT_CHANGED',
      targetType: input.targetType,
      targetId: input.targetId,
      commentId: input.commentId,
      message: isMention
        ? `You were mentioned in a comment on ${input.targetLabel}`
        : `A comment was ${input.action} on ${input.targetLabel}.`,
    };
  }));
  for (const notification of notifications) {
    publishNotification(notification.recipientId.toString(), notification.toObject());
  }
}
