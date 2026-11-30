import { isValidObjectId, Types } from 'mongoose';
import sanitizeHtml from 'sanitize-html';
import { HttpError } from '../middlewares/error';

export interface CommentInput { comments: string; mentions: Types.ObjectId[] }

export function validateCommentInput(value: unknown): CommentInput {
  const body = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const errors: Record<string, string> = {};
  const rawComments = typeof body.comments === 'string' ? body.comments : '';
  if (!rawComments.trim()) errors.comments = 'comments is required and must be a non-empty string.';
  else if (rawComments.length > 20000) errors.comments = 'comments must not exceed 20000 characters before sanitization.';

  const mentions: Types.ObjectId[] = [];
  const comments = sanitizeHtml(rawComments.trim(), {
    allowedTags: ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'span', 'blockquote', 'code', 'pre'],
    allowedAttributes: { span: ['data-mention-id'] },
    transformTags: {
      span: (tagName, attributes) => {
        const employeeId = attributes['data-mention-id'];
        if (employeeId === undefined) return { tagName, attribs: {} as Record<string, string> };
        if (!isValidObjectId(employeeId)) {
          throw new HttpError(400, 'Invalid comment mentions', { comments: 'Each data-mention-id must be a valid employee ID.' });
        }
        mentions.push(new Types.ObjectId(employeeId));
        return { tagName, attribs: { 'data-mention-id': employeeId } as Record<string, string> };
      },
    },
  });
  const textOnly = sanitizeHtml(comments, { allowedTags: [], allowedAttributes: {} }).trim();
  if (!textOnly) errors.comments = 'comments must contain text after sanitization.';
  if (comments.length > 5000) errors.comments = 'comments must not exceed 5000 characters after sanitization.';
  const unexpectedFields = Object.keys(body).filter((key) => key !== 'comments');
  if (unexpectedFields.length) errors.body = 'Payload can contain only the comments field.';
  if (Object.keys(errors).length) throw new HttpError(400, 'Validation failed', errors);
  return { comments, mentions };
}
