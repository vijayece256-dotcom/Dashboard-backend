import { NextFunction, Request, Response, Router } from 'express';
import { FilterQuery, isValidObjectId, Types } from 'mongoose';
import { HttpError } from '../../../middlewares/error';
import { assertProjectReadAccess } from '../../../services/project-access.service';
import { requireAdmin } from '../../../middlewares/require-admin';
import { CustomerModel } from '../../../models/customer.model';
import { ProjectCounterModel } from '../../../models/project-counter.model';
import { Project, ProjectModel } from '../../../models/project.model';
import { TaskModel } from '../../../models/task.model';
import { TeamModel } from '../../../models/team.model';
import { activityRoleLabel, recordProjectActivity, toActivityValue } from '../../../services/project-activity.service';
import { notifyProjectAssignments } from '../../../services/project-notification.service';
import { ProjectInput, projectStatuses, validateProjectInput } from '../../../validations/project.validation';

const router = Router();
const listFields = '_id projectID projectName clientName projectOwner teamId startDate expectedEndDate status';
const editableFields = ['projectName', 'clientName', 'projectOwner', 'department', 'teamId', 'startDate', 'expectedEndDate', 'assignedEmployees', 'status', 'statusReason', 'description'] as const;

function getChangedFields(before: Record<string, unknown>, after: Record<string, unknown>) {
  return editableFields.flatMap((field) => {
    const previousValue = toActivityValue(before[field]);
    const newValue = toActivityValue(after[field]);
    return JSON.stringify(previousValue) === JSON.stringify(newValue)
      ? []
      : [{ field, previousValue, newValue }];
  });
}

function withTeamObject<T extends { teamId: unknown }>(project: T) {
  const { teamId, ...projectFields } = project;
  const teams = (Array.isArray(teamId) ? teamId : teamId ? [teamId] : []) as { _id: unknown; teamName: string }[];
  return {
    ...projectFields,
    team: teams.map(({ _id, teamName }) => ({ _id, teamName })),
  };
}

async function nextProjectId(): Promise<string> {
  try {
    await ProjectCounterModel.updateOne(
      { _id: 'project' },
      { $setOnInsert: { sequence: 1000 } },
      { upsert: true },
    );
  } catch (error) {
    // Concurrent first requests can race to create the singleton counter.
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 11000)) throw error;
  }
  const counter = await ProjectCounterModel.findOneAndUpdate(
    { _id: 'project' },
    { $inc: { sequence: 1 } },
    { new: true },
  );
  if (!counter) throw new Error('Could not allocate a project ID');
  return `PRJ-${counter.sequence}`;
}

async function validateReferences(input: ProjectInput): Promise<void> {
  const [activeTeamCount, employeeCount] = await Promise.all([
    TeamModel.countDocuments({ _id: { $in: input.teamId }, isActive: true }),
    input.assignedEmployees.length
      ? CustomerModel.countDocuments({ _id: { $in: input.assignedEmployees }, isActive: true, userType: 'employee' })
      : Promise.resolve(0),
  ]);
  const errors: Record<string, string> = {};
  if (activeTeamCount !== input.teamId.length) errors.teamId = 'Every teamId must reference an active team.';
  if (employeeCount !== input.assignedEmployees.length) {
    errors.assignedEmployees = 'Every assigned employee must reference an active employee account.';
  }
  if (Object.keys(errors).length) throw new HttpError(400, 'Invalid project references', errors);
}

async function includeTeamReportingManagers(input: ProjectInput): Promise<ProjectInput> {
  const managers = await CustomerModel.find({
    teamId: { $in: input.teamId },
    userType: 'employee',
    isActive: true,
    isReportingManager: true,
  }).select('_id').lean();

  const assignedEmployees = new Map(input.assignedEmployees.map((id) => [id.toString(), id]));
  for (const { _id } of managers) assignedEmployees.set(_id.toString(), _id);
  return { ...input, assignedEmployees: [...assignedEmployees.values()] };
}

async function syncProjectTeams(projectID: string, teamIds: unknown[], previousTeamIds: unknown = []): Promise<void> {
  const currentIds = teamIds.map((id) => String(id));
  const previousIds = Array.isArray(previousTeamIds) ? previousTeamIds : previousTeamIds ? [previousTeamIds] : [];
  const removedIds = previousIds.map((id) => String(id)).filter((id) => !currentIds.includes(id));
  await Promise.all([
    removedIds.length
      ? TeamModel.updateMany({ _id: { $in: removedIds } }, { $pull: { projectId: projectID } })
      : Promise.resolve(),
    TeamModel.updateMany({ _id: { $in: currentIds } }, { $addToSet: { projectId: projectID } }),
  ]);
}

function validateProjectId(id: string): void {
  if (!isValidObjectId(id)) throw new HttpError(400, 'Invalid project ID');
}

router.post('/', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = validateProjectInput(req.body);
    await validateReferences(input);
    const projectInput = await includeTeamReportingManagers(input);
    const project = await ProjectModel.create({ ...projectInput, projectID: await nextProjectId() });
    await syncProjectTeams(project.projectID, input.teamId);
    const actor = res.locals.auth as { customerId: string; userType: 'admin' | 'employee' };
    await recordProjectActivity({
      projectId: project._id,
      projectID: project.projectID,
      actorId: actor.customerId,
      actorRole: actor.userType,
      action: 'PROJECT_CREATED',
      message: `${activityRoleLabel(actor.userType)} created a project`,
    });
    await notifyProjectAssignments(project, actor.customerId);
    res.status(201).json(project);
  } catch (error) { next(error); }
});

router.put('/:id', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    validateProjectId(req.params.id);
    const input = validateProjectInput(req.body);
    await validateReferences(input);
    const previousProject = await ProjectModel.findById(req.params.id).lean();
    if (!previousProject) throw new HttpError(404, 'Project not found');
    const projectInput = await includeTeamReportingManagers(input);
    const project = await ProjectModel.findByIdAndUpdate(req.params.id, projectInput, {
      new: true,
      runValidators: true,
    }).lean();
    if (!project) throw new HttpError(404, 'Project not found');
    await syncProjectTeams(project.projectID, input.teamId, previousProject.teamId);
    const changedFields = getChangedFields(
      previousProject as unknown as Record<string, unknown>,
      project as unknown as Record<string, unknown>,
    );
    if (changedFields.length) {
      const actor = res.locals.auth as { customerId: string; userType: 'admin' | 'employee' };
      const editedFieldNames = changedFields.map((change) => change.field).join(', ');
      await recordProjectActivity({
        projectId: project._id,
        projectID: project.projectID,
        actorId: actor.customerId,
        actorRole: actor.userType,
        action: 'PROJECT_UPDATED',
        message: `${activityRoleLabel(actor.userType)} edited project fields: ${editedFieldNames}`,
        changedFields,
      });
    }
    res.status(200).json(project);
  } catch (error) { next(error); }
});

function projectQueryParam(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, name + ' must be a single string value.');
  return value.trim() || undefined;
}

function projectTextFilter(value: string, exact = false): RegExp {
  const literal = value.replace(/[\|\\\{\}\(\)\[\]\^\$\+\*\?\.]/g, '\\$&');
  return new RegExp(exact ? '^' + literal + '$' : literal, 'i');
}

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auth = res.locals.auth as { customerId: string; userType: 'admin' | 'employee' };
    const filter: FilterQuery<Project> = auth.userType === 'employee'
      ? { assignedEmployees: new Types.ObjectId(auth.customerId) }
      : {};
    const search = projectQueryParam(req.query.q, 'q');
    const status = projectQueryParam(req.query.status, 'status');
    const team = projectQueryParam(req.query.team, 'team');
    const client = projectQueryParam(req.query.client, 'client');
    const owner = projectQueryParam(req.query.owner, 'owner');
    if (search) filter.projectName = projectTextFilter(search);
    if (client) filter.clientName = projectTextFilter(client, true);
    if (owner) filter.projectOwner = projectTextFilter(owner, true);
    if (status) {
      const matchedStatus = projectStatuses.find((value) => value.toLowerCase() === status.toLowerCase());
      if (!matchedStatus) throw new HttpError(400, 'Invalid project status.');
      filter.status = matchedStatus;
    }
    if (team) {
      const teamByName = { teamName: projectTextFilter(team, true) };
      const teamFilter = isValidObjectId(team)
        ? { $or: [{ _id: new Types.ObjectId(team) }, teamByName] }
        : teamByName;
      const teams = await TeamModel.find(teamFilter).select('_id').lean();
      filter.teamId = { $in: teams.map(({ _id }) => _id) };
    }
    const analyticsValue = req.query.isAnalytics;
    if (analyticsValue !== undefined && analyticsValue !== 'true' && analyticsValue !== 'false') {
      throw new HttpError(400, 'isAnalytics must be true or false.');
    }
    if (analyticsValue === 'true') {
      const [totalProject, statusCounts, projects] = await Promise.all([
        ProjectModel.countDocuments(filter),
        ProjectModel.aggregate([{ $match: filter }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
        ProjectModel.find(filter)
          .select(listFields)
          .populate('teamId', 'teamName')
          .sort({ projectID: 1 })
          .lean(),
      ]);
      const counts = new Map(statusCounts.map((item: { _id: string; count: number }) => [item._id, item.count]));
      res.status(200).json({
        totalProject,
        InProgress: counts.get('InProgress') ?? 0,
        OnHold: counts.get('OnHold') ?? 0,
        Completed: counts.get('Completed') ?? 0,
        New: counts.get('New') ?? 0,
        Upcoming: counts.get('Upcoming') ?? 0,
        projects: projects.map(withTeamObject),
      });
      return;
    }
    const projects = await ProjectModel.find(filter)
      .select(listFields)
      .populate('teamId', 'teamName')
      .sort({ projectID: 1 })
      .lean();
    res.status(200).json({ projects: projects.map(withTeamObject) });
  } catch (error) { next(error); }
});

router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    validateProjectId(req.params.id);
    const project = await ProjectModel.findById(req.params.id)
      .populate('teamId', 'teamName')
      .lean();
    if (!project) throw new HttpError(404, 'Project not found');
    assertProjectReadAccess(project, res.locals.auth);
    res.status(200).json(withTeamObject(project));
  } catch (error) { next(error); }
});

router.delete('/:id', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    validateProjectId(req.params.id);
    const existingProject = await ProjectModel.findById(req.params.id).select('_id').lean();
    if (!existingProject) throw new HttpError(404, 'Project not found');

    await TaskModel.deleteMany({ projectId: existingProject._id });
    const project = await ProjectModel.findByIdAndDelete(existingProject._id).lean();
    if (!project) throw new HttpError(404, 'Project not found');
    const actor = res.locals.auth as { customerId: string; userType: 'admin' | 'employee' };
    await recordProjectActivity({
      projectId: project._id,
      projectID: project.projectID,
      actorId: actor.customerId,
      actorRole: actor.userType,
      action: 'PROJECT_DELETED',
      message: `${activityRoleLabel(actor.userType)} deleted a project`,
    });
    res.status(200).json({ message: 'Project deleted successfully', projectID: project.projectID });
  } catch (error) { next(error); }
});

export default router;
