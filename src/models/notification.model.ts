import { Schema, Types, model } from 'mongoose';

export interface Notification {
  recipientId: Types.ObjectId;
  actorId: Types.ObjectId;
  type: 'COMMENT_MENTION' | 'PROJECT_ASSIGNMENT' | 'TASK_ASSIGNMENT' | 'TASK_UPDATED' | 'TASK_COMMENT_CHANGED' | 'PROJECT_COMMENT_CHANGED';
  targetType: 'project' | 'task';
  targetId: Types.ObjectId;
  commentId?: Types.ObjectId;
  message: string;
  readAt?: Date | null;
}

const notificationSchema = new Schema<Notification>({
  recipientId: { type: Schema.Types.ObjectId, ref: 'tl_customer', required: true, index: true },
  actorId: { type: Schema.Types.ObjectId, ref: 'tl_customer', required: true },
  type: { type: String, enum: ['COMMENT_MENTION', 'PROJECT_ASSIGNMENT', 'TASK_ASSIGNMENT', 'TASK_UPDATED', 'TASK_COMMENT_CHANGED', 'PROJECT_COMMENT_CHANGED'], required: true },
  targetType: { type: String, enum: ['project', 'task'], required: true },
  targetId: { type: Schema.Types.ObjectId, required: true },
  commentId: {
    type: Schema.Types.ObjectId,
    required(this: Notification) { return this.type === 'COMMENT_MENTION'; },
  },
  message: { type: String, required: true, maxlength: 500 },
  readAt: { type: Date },
}, { timestamps: true, versionKey: false });

notificationSchema.index({ recipientId: 1, createdAt: -1 });

export const NotificationModel = model<Notification>('tl_notification', notificationSchema, 'tl_notification');
