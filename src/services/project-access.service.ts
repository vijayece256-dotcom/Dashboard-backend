import { HttpError } from '../middlewares/error';
import type { Project } from '../models/project.model';

export type ProjectReadAuth = { customerId: string; userType: 'admin' | 'employee' };

export function assertProjectReadAccess(
  project: Pick<Project, 'assignedEmployees'>,
  auth: ProjectReadAuth,
): void {
  if (auth.userType === 'admin') return;
  if (!project.assignedEmployees?.some((employeeId) => String(employeeId) === auth.customerId)) {
    throw new HttpError(403, 'You do not have access to this project.');
  }
}
