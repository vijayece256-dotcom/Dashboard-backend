import { NextFunction, Request, Response, Router } from 'express';
import { FilterQuery, isValidObjectId, Types } from 'mongoose';
import { HttpError } from '../../../middlewares/error';
import { CustomerModel } from '../../../models/customer.model';
import { ProjectModel } from '../../../models/project.model';
import { Task, TaskModel } from '../../../models/task.model';
import { TaskTicketCounterModel } from '../../../models/task-ticket-counter.model';
import { TeamModel } from '../../../models/team.model';
import { activityRoleLabel, recordActivity, toActivityValue } from '../../../services/project-activity.service';
import { notifyTaskAssignment, notifyTaskReporter } from '../../../services/task-notification.service';
import { parseTaskDate, TaskInput, validateTaskInput } from '../../../validations/task.validation';

const router = Router();

async function resolveTaskTeam(input: TaskInput, boardId: unknown) {
  if (typeof boardId !== 'string' || !isValidObjectId(boardId)) {
    throw new HttpError(400, 'boardId query parameter must be a valid team MongoDB ID.');
  }
  const teamId = new Types.ObjectId(boardId);
  const [project, team, employee] = await Promise.all([
    ProjectModel.findById(input.projectId).select('teamId').lean(),
    TeamModel.findOne({ _id: teamId, isActive: true }).select('_id teamName').lean(),
    input.employeeId
      ? CustomerModel.findOne({ _id: input.employeeId, userType: 'employee', isActive: true }).select('_id').lean()
      : Promise.resolve(true),
  ]);

  const errors: Record<string, string> = {};
  if (!project) errors.projectId = 'projectId must reference an existing project.';
  if (!team) errors.teamId = 'boardId must reference an active team.';
  if (!employee) errors.employeeId = 'employeeId must reference an active employee.';
  if (project) {
    const projectTeamIds = (Array.isArray(project.teamId) ? project.teamId : project.teamId ? [project.teamId] : []) as Types.ObjectId[];
    if (!projectTeamIds.some((projectTeamId) => String(projectTeamId) === String(teamId))) {
      errors.teamId = 'boardId must identify a team assigned to the selected project.';
    }
  }
  if (Object.keys(errors).length) throw new HttpError(400, 'Invalid task references', errors);
  return team!;
}

async function nextTaskTicketId(teamName: string): Promise<string> {
  const teamCode = teamName.replace(/[^a-z]/gi, '').slice(0, 3).toUpperCase();
  if (!teamCode) throw new HttpError(400, 'Team name must contain at least one letter to generate a task ticket ID.');
  const prefix = `B${teamCode}`;

  try {
    await TaskTicketCounterModel.updateOne(
      { _id: prefix },
      { $setOnInsert: { sequence: 1000 } },
      { upsert: true },
    );
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 11000)) throw error;
  }
  const counter = await TaskTicketCounterModel.findOneAndUpdate(
    { _id: prefix },
    { $inc: { sequence: 1 } },
    { new: true },
  );
  if (!counter) throw new Error('Could not allocate a task ticket ID');
  return `${prefix}-${counter.sequence}`;
}

type TaskAuth = { customerId: string; userType: 'admin' | 'employee' };

async function isReportingManager(customerId: string): Promise<boolean> {
  return Boolean(await CustomerModel.exists({
    _id: customerId, userType: 'employee', isActive: true, isReportingManager: true,
  }));
}

async function assignedProjectIds(employeeId: Types.ObjectId): Promise<Types.ObjectId[]> {
  const projects = await ProjectModel.find({ assignedEmployees: employeeId }).select('_id').lean();
  return projects.map(({ _id }) => _id);
}

async function employeeTaskFilter(customerId: string, allTasks?: boolean): Promise<FilterQuery<Task>> {
  const employeeId = new Types.ObjectId(customerId);
  const projectOnly = allTasks === true || await isReportingManager(customerId);
  if (!projectOnly && allTasks === false) return { employeeId };

  const projectTasks = { projectId: { $in: await assignedProjectIds(employeeId) } };
  return projectOnly ? projectTasks : { $or: [{ employeeId }, projectTasks] };
}

async function taskWriteScope(
  auth: TaskAuth,
  options: { destination?: Types.ObjectId; allowAssignedEmployee?: boolean } = {},
): Promise<FilterQuery<Task>> {
  const { destination, allowAssignedEmployee } = options;
  if (auth.userType === 'admin') return {};
  if (!await isReportingManager(auth.customerId)) {
    if (allowAssignedEmployee && await CustomerModel.exists({
      _id: auth.customerId, userType: 'employee', isActive: true, isReportingManager: { $ne: true },
    })) {
      return { employeeId: new Types.ObjectId(auth.customerId) };
    }
    throw new HttpError(403, 'Task write access is required');
  }
  const projectIds = await assignedProjectIds(new Types.ObjectId(auth.customerId));
  if (destination && !projectIds.some((id) => id.equals(destination))) {
    throw new HttpError(403, 'Task project must be assigned to the reporting manager');
  }
  return { projectId: { $in: projectIds } };
}
async function linkAssigneeToFirstProject(task: Pick<Task, 'projectId' | 'employeeId'>): Promise<void> {
  const { projectId, employeeId } = task;
  if (!employeeId || await ProjectModel.exists({ assignedEmployees: employeeId })) return;

  await ProjectModel.updateOne({ _id: projectId }, { $addToSet: { assignedEmployees: employeeId } });
}

async function getAllTasks(filter: FilterQuery<Task>) {
  return TaskModel.find(filter).sort({ createdAt: -1, _id: -1 });
}

const trackedTaskFields = ['title', 'description', 'projectId', 'teamId', 'priority', 'startDate', 'dueDate', 'employeeId', 'status'] as const;
function taskChanges(before: Record<string, unknown>, after: Record<string, unknown>) {
  return trackedTaskFields.flatMap((field) => {
    const previousValue = toActivityValue(before[field]);
    const newValue = toActivityValue(after[field]);
    return JSON.stringify(previousValue) === JSON.stringify(newValue)
      ? []
      : [{ field, previousValue, newValue }];
  });
}

function taskQueryValues(value: unknown, name: string): string[] {
  const values = Array.isArray(value) ? value : [value];
  return values.flatMap((entry) => {
    if (entry === undefined) return [];
    if (typeof entry !== 'string') throw new HttpError(400, name + ' must contain string values.');
    return entry.split(',').map((part) => part.trim()).filter(Boolean);
  });
}

function taskQueryIds(values: string[], name: string): Types.ObjectId[] {
  if (values.some((value) => !/^[a-f\d]{24}$/i.test(value))) throw new HttpError(400, name + ' must contain valid MongoDB IDs.');
  return values.map((value) => new Types.ObjectId(value));
}

function taskQueryEnums<T extends string>(values: string[], choices: readonly T[], name: string): T[] {
  return values.map((value) => {
    const match = choices.find((choice) => choice.toLowerCase() === value.toLowerCase());
    if (!match) throw new HttpError(400, 'Invalid ' + name + ' value.');
    return match;
  });
}

function taskQueryDate(value: unknown, name: string): Date | undefined {
  if (value === undefined || value === '') return undefined;
  const date = typeof value === 'string' ? parseTaskDate(value.trim().replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3-$2-$1')) : undefined;
  if (!date) throw new HttpError(400, name + ' must be a valid date in YYYY-MM-DD or DD-MM-YYYY format.');
  return date;
}

async function taskListFilters(query: Request['query']): Promise<FilterQuery<Task>> {
  const filter: FilterQuery<Task> = {};
  if (query.q !== undefined && typeof query.q !== 'string') throw new HttpError(400, 'q must be a single string value.');
  const search = query.q?.trim();
  const employees = taskQueryIds(taskQueryValues(query.employee, 'employee'), 'employee');
  const departments = taskQueryIds(taskQueryValues(query.departments, 'departments'), 'departments');
  const projects = taskQueryValues(query.projects, 'projects');
  const statuses = taskQueryEnums(taskQueryValues(query.status, 'status'), ['InProgress', 'New', 'OnHold', 'Completed'], 'status');
  const priorities = taskQueryEnums(taskQueryValues(query.priorities, 'priorities'), ['High', 'Low', 'Medium'], 'priorities');
  const fromDate = taskQueryDate(query.fromDate, 'fromDate');
  const toDate = taskQueryDate(query.toDate, 'toDate');
  if (fromDate && toDate && fromDate > toDate) throw new HttpError(400, 'fromDate must be on or before toDate.');

  if (search) filter.title = new RegExp(search.replace(/[\|\\\{\}\(\)\[\]\^\$\+\*\?\.]/g, '\\$&'), 'i');
  if (employees.length) filter.employeeId = { $in: employees };
  if (departments.length) filter.teamId = { $in: departments };
  if (statuses.includes('New')) {
    filter.$or = [{ status: { $in: statuses } }, { status: null }];
  } else if (statuses.length) {
    filter.status = { $in: statuses };
  }
  if (priorities.length) filter.priority = { $in: priorities };
  if (fromDate || toDate) {
    if (toDate) toDate.setUTCDate(toDate.getUTCDate() + 1);
    filter.dueDate = { ...(fromDate ? { $gte: fromDate } : {}), ...(toDate ? { $lt: toDate } : {}) };
  }
  if (projects.length) {
    const ids = projects.filter((value) => /^[a-f\d]{24}$/i.test(value)).map((value) => new Types.ObjectId(value));
    const codes = projects.map((value) => value.toUpperCase());
    const matching = await ProjectModel.find({ $or: [{ _id: { $in: ids } }, { projectID: { $in: codes } }] })
      .select('_id').lean();
    filter.projectId = { $in: matching.map(({ _id }) => _id) };
  }
  return filter;
}

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auth = res.locals.auth as { customerId: string; userType: 'admin' | 'employee' };
    let filter: FilterQuery<Task> = {};
    if (auth.userType === 'employee') {
      const allTasksValue = req.query.allTasks;
      if (allTasksValue !== undefined && allTasksValue !== 'true' && allTasksValue !== 'false') {
        throw new HttpError(400, 'allTasks must be true or false.');
      }
      const allTasks = allTasksValue === undefined ? undefined : allTasksValue === 'true';
      filter = await employeeTaskFilter(auth.customerId, allTasks);
    }
    const queryFilters = await taskListFilters(req.query);
    const tasks = await TaskModel.find({ $and: [filter, queryFilters] })
      .select('_id taskTicketId projectId teamId title description priority status startDate dueDate reporterId employeeId createdAt')
      .populate<{ projectId: { projectID: string } | null }>('projectId', 'projectID')
      .populate('teamId', 'teamName')
      .populate('reporterId', 'firstname lastname emailaddress')
      .populate('employeeId', 'firstname lastname emailaddress')
      .lean();

    type TeamRef = { _id: Types.ObjectId; teamName: string } | null;
    type CustomerRef = { _id: Types.ObjectId; firstname: string; lastname: string; emailaddress: string } | null;
    const teamFor = (task: typeof tasks[number]) => task.teamId as unknown as TeamRef;
    const teamNameForKey = (name: string) => {
      const words = name.match(/[a-z0-9]+/gi) ?? [];
      return words.map((word, index) => index === 0
        ? word.toLowerCase()
        : `${word.charAt(0).toUpperCase()}${word.slice(1).toLowerCase()}`)
        .join('') || 'unassignedTeam';
    };
    const sortedTasks = tasks.sort((left, right) =>
      (teamFor(left)?.teamName ?? 'Unassigned Team').localeCompare(teamFor(right)?.teamName ?? 'Unassigned Team')
      || ((right as unknown as { createdAt?: Date }).createdAt?.getTime() ?? 0) - ((left as unknown as { createdAt?: Date }).createdAt?.getTime() ?? 0),
    );
    const taskGroups: Record<string, Array<Record<string, unknown>>> = {};

    for (const task of sortedTasks) {
      const team = teamFor(task);
      const reporter = task.reporterId as unknown as CustomerRef;
      const employee = task.employeeId as unknown as CustomerRef;
      const key = teamNameForKey(team?.teamName ?? 'Unassigned Team');
      taskGroups[key] ??= [];
      taskGroups[key].push({
        _id: task._id,
        taskId: task.taskTicketId,
        projectCode: task.projectId?.projectID ?? null,
        teamId: team?._id ?? null,
        title: task.title,
        description: task.description,
        priority: task.priority,
        status: task.status ?? 'New',
        startDate: task.startDate,
        dueDate: task.dueDate,
        reporterDetails: reporter ? {
          _id: reporter._id,
          firstname: reporter.firstname,
          lastname: reporter.lastname,
          emailaddress: reporter.emailaddress,
        } : null,
        employee: employee ? {
          firstName: employee.firstname,
          lastName: employee.lastname,
          email: employee.emailaddress,
        } : {},
      });
    }
    res.status(200).json(taskGroups);
  } catch (error) { next(error); }
});
router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id;
    const isMongoId = isValidObjectId(id);
    if (!isMongoId && !/^B[A-Z]+-\d+$/.test(id)) throw new HttpError(400, 'Invalid task ID');

    const auth = res.locals.auth as { customerId: string; userType: 'admin' | 'employee' };
    const taskIdentityFilter = isMongoId ? { _id: new Types.ObjectId(id) } : { taskTicketId: id };
    const visibilityFilter = auth.userType === 'employee' ? await employeeTaskFilter(auth.customerId) : {};
    const filter = { ...taskIdentityFilter, ...visibilityFilter };
    const task = await TaskModel.findOne(filter)
      .populate<{ projectId: { _id: Types.ObjectId; projectName: string; projectID: string } | null }>(
        'projectId', 'projectName projectID',
      )
      .populate('teamId', 'teamName')
      .populate('reporterId', 'firstname lastname emailaddress')
      .populate('employeeId', 'firstname lastname emailaddress')
      .lean();
    if (!task) throw new HttpError(404, 'Task not found');

    const team = task.teamId as unknown as { _id: Types.ObjectId; teamName: string } | null;
    const reporter = task.reporterId as unknown as { _id: Types.ObjectId; firstname: string; lastname: string; emailaddress: string } | null;
    const employee = task.employeeId as unknown as { _id: Types.ObjectId; firstname: string; lastname: string; emailaddress: string } | null;
    res.status(200).json({
      _id: task._id,
      taskId: task.taskTicketId,
      teamId: team?._id ?? task.teamId,
      project: task.projectId ? {
        projectId: task.projectId._id,
        projectName: task.projectId.projectName,
        projectCode: task.projectId.projectID,
      } : null,
      title: task.title,
      description: task.description,
      priority: task.priority,
      status: task.status ?? 'New',
      startDate: task.startDate,
      dueDate: task.dueDate,
      reporterDetails: reporter ? {
        _id: reporter._id,
        firstname: reporter.firstname,
        lastname: reporter.lastname,
        emailaddress: reporter.emailaddress,
      } : null,
      employee: employee ? {
        _id: employee._id,
        firstName: employee.firstname,
        lastName: employee.lastname,
        email: employee.emailaddress,
      } : {},
    });
  } catch (error) { next(error); }
});
router.post('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = validateTaskInput(req.body);
    const scope = await taskWriteScope(res.locals.auth, { destination: input.projectId });
    const team = await resolveTaskTeam(input, req.query.boardId);
    const taskTicketId = await nextTaskTicketId(team.teamName);
    const auth = res.locals.auth as { customerId: string };
    const task = await TaskModel.create({
      ...input,
      taskTicketId,
      teamId: team._id,
      reporterId: new Types.ObjectId(auth.customerId),
      completedAt: input.status === 'Completed' ? new Date() : undefined,
    });
    await linkAssigneeToFirstProject(task);
    await notifyTaskAssignment(task, auth.customerId);
    await recordActivity({
      type: 'task',
      taskId: task._id,
      actorId: auth.customerId,
      actorRole: (res.locals.auth as { userType: 'admin' | 'employee' }).userType,
      action: 'TASK_CREATED',
      message: `${activityRoleLabel((res.locals.auth as { userType: 'admin' | 'employee' }).userType)} created task ${task.taskTicketId}`,
    });
    res.status(201).json({ taskList: await getAllTasks(scope) });
  } catch (error) { next(error); }
});

router.put('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const taskId = req.params.id;
    if (!isValidObjectId(taskId)) throw new HttpError(400, 'Invalid task ID');
    const input = validateTaskInput(req.body);
    const scope = await taskWriteScope(res.locals.auth, { destination: input.projectId, allowAssignedEmployee: true });
    const filter = { _id: taskId, ...scope };
    const existingTask = await TaskModel.findOne(filter).lean();
    if (!existingTask) throw new HttpError(404, 'Task not found');
    const assigneeScope = scope.employeeId;
    if (assigneeScope && (
      !existingTask.projectId.equals(input.projectId)
      || (input.teamId && !existingTask.teamId.equals(input.teamId))
      || (input.employeeId && !assigneeScope.equals(input.employeeId))
    )) {
      throw new HttpError(403, 'Employees may only update their assigned tasks within the current project and team');
    }

    const [project, employeeExists, teamExists] = await Promise.all([
      ProjectModel.findById(input.projectId).select('teamId').lean(),
      input.employeeId
        ? CustomerModel.exists({ _id: input.employeeId, userType: 'employee', isActive: true })
        : Promise.resolve(true),
      input.teamId
        ? TeamModel.exists({ _id: input.teamId, isActive: true })
        : Promise.resolve(true),
    ]);
    const errors: Record<string, string> = {};
    if (!project) errors.projectId = 'projectId must reference an existing project.';
    if (!employeeExists) errors.employeeId = 'employeeId must reference an active employee.';
    if (!teamExists) errors.teamId = 'teamId must reference an active team.';
    if (project && input.teamId) {
      const projectTeamIds = (Array.isArray(project.teamId) ? project.teamId : project.teamId ? [project.teamId] : []) as Types.ObjectId[];
      if (!projectTeamIds.some((projectTeamId) => String(projectTeamId) === String(input.teamId))) {
        errors.teamId = 'teamId must be assigned to the selected project.';
      }
    }
    if (Object.keys(errors).length) throw new HttpError(400, 'Invalid task references', errors);

    const completedAt = input.status === 'Completed'
      ? existingTask.status === 'Completed'
        ? existingTask.completedAt ?? (existingTask as typeof existingTask & { updatedAt?: Date }).updatedAt ?? new Date()
        : new Date()
      : null;
    const updateFilter = assigneeScope
      ? { ...filter, projectId: existingTask.projectId, teamId: existingTask.teamId }
      : filter;
    const task = await TaskModel.findOneAndUpdate(updateFilter, {
      ...input,
      teamId: input.teamId ?? existingTask.teamId,
      employeeId: assigneeScope ?? input.employeeId ?? null,
      completedAt,
    }, {
      new: true,
      runValidators: true,
    });
    if (!task) throw new HttpError(404, 'Task not found');
    await linkAssigneeToFirstProject(task);
    if (task.employeeId && !existingTask.employeeId?.equals(task.employeeId)) {
      await notifyTaskAssignment(task, res.locals.auth.customerId);
    }
    const changedFields = taskChanges(existingTask as unknown as Record<string, unknown>, task.toObject() as unknown as Record<string, unknown>);
    if (changedFields.length) {
      const auth = res.locals.auth as { customerId: string; userType: 'admin' | 'employee' };
      const fields = changedFields.map(({ field }) => field).join(', ');
      await notifyTaskReporter(task, auth.customerId, 'TASK_UPDATED', `was updated (${fields})`);
      await recordActivity({
        type: 'task',
        taskId: task._id,
        actorId: auth.customerId,
        actorRole: auth.userType,
        action: 'TASK_UPDATED',
        message: `${activityRoleLabel(auth.userType)} updated task ${task.taskTicketId}: ${fields}`,
        changedFields,
      });
    }
    res.status(200).json({ taskList: await getAllTasks(scope) });
  } catch (error) { next(error); }
});

router.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const taskId = req.params.id;
    if (!isValidObjectId(taskId)) throw new HttpError(400, 'Invalid task ID');
    const scope = await taskWriteScope(res.locals.auth);
    const task = await TaskModel.findOneAndDelete({ _id: taskId, ...scope }).lean();
    if (!task) throw new HttpError(404, 'Task not found');
    const auth = res.locals.auth as { customerId: string; userType: 'admin' | 'employee' };
    await recordActivity({
      type: 'task',
      taskId: task._id,
      actorId: auth.customerId,
      actorRole: auth.userType,
      action: 'TASK_DELETED',
      message: `${activityRoleLabel(auth.userType)} deleted task ${task.taskTicketId}`,
    });
    res.status(200).json({
      message: 'Task deleted successfully',
      taskTicketId: task.taskTicketId,
      taskList: await getAllTasks(scope),
    });
  } catch (error) { next(error); }
});
export default router;
