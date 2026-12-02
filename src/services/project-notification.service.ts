import { Types } from 'mongoose';
import { CustomerModel } from '../models/customer.model';
import { NotificationModel } from '../models/notification.model';
import { publishNotification } from './notification-stream.service';

export async function notifyProjectAssignments(
  project: {
    _id: Types.ObjectId;
    projectID: string;
    projectName: string;
    teamId: Types.ObjectId[];
    assignedEmployees: Types.ObjectId[];
  },
  actorId: string,
): Promise<void> {
  const recipients = await CustomerModel.find({
    userType: 'employee',
    isActive: true,
    $or: [
      { teamId: { $in: project.teamId }, isReportingManager: true },
      { _id: { $in: project.assignedEmployees } },
    ],
  }).select('_id').lean();
  if (!recipients.length) return;

  const notifications = await NotificationModel.insertMany(recipients.map(({ _id }) => ({
    recipientId: _id,
    actorId: new Types.ObjectId(actorId),
    type: 'PROJECT_ASSIGNMENT' as const,
    targetType: 'project' as const,
    targetId: project._id,
    message: `You have a new project assignment: ${project.projectName} (${project.projectID}).`,
  })));
  for (const notification of notifications) {
    publishNotification(notification.recipientId.toString(), notification.toObject());
  }
}
