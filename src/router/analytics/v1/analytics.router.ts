import { NextFunction, Request, Response, Router } from 'express';
import { FilterQuery } from 'mongoose';
import { HttpError } from '../../../middlewares/error';
import { CustomerModel } from '../../../models/customer.model';
import { Project, ProjectModel } from '../../../models/project.model';
import { Task, TaskModel } from '../../../models/task.model';
import { Team, TeamModel } from '../../../models/team.model';

const router = Router();

async function getAnalyticsScope(auth: { customerId: string; userType: 'admin' | 'employee' }) {
  const projectFilter: FilterQuery<Project> = {};
  const taskFilter: FilterQuery<Task> = {};
  const teamFilter: FilterQuery<Team> = {};
  if (auth.userType === 'admin') return { scope: 'admin' as const, projectFilter, taskFilter, teamFilter };

  const employee = await CustomerModel.findOne({
    _id: auth.customerId, userType: 'employee', isActive: true,
  }).select('_id teamId isReportingManager').lean();
  if (!employee) throw new HttpError(403, 'Active employee access is required');
  if (employee.isReportingManager !== true) {
    projectFilter.assignedEmployees = employee._id;
    taskFilter.employeeId = employee._id;
    return { scope: 'employee' as const, projectFilter, taskFilter, teamFilter };
  }

  const reports = await CustomerModel.find({ manager_id: employee._id, userType: 'employee' }).select('_id').lean();
  const employeeIds = [employee._id, ...reports.map((report) => report._id)];
  const teamIds = employee.teamId ? [employee.teamId] : [];
  taskFilter.$or = [{ teamId: { $in: teamIds } }, { employeeId: { $in: employeeIds } }];
  const taskProjectIds = await TaskModel.distinct('projectId', taskFilter);
  projectFilter.$or = [
    { teamId: { $in: teamIds } },
    { assignedEmployees: { $in: employeeIds } },
    { _id: { $in: taskProjectIds } },
  ];
  teamFilter._id = { $in: teamIds };
  return { scope: 'manager' as const, projectFilter, taskFilter, teamFilter };
}

const percent = (completed: number, total: number) => total === 0 ? 0 : Math.round((completed / total) * 100);

router.get('/overdue', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const { scope, projectFilter, taskFilter } = await getAnalyticsScope(res.locals.auth);
    const now = new Date();
    const [overdueTasks, overdueProjects] = await Promise.all([
      TaskModel.find({ ...taskFilter, status: { $ne: 'Completed' }, dueDate: { $lt: now } })
        .select('_id taskTicketId title status dueDate teamId')
        .populate('teamId', 'teamName')
        .lean(),
      scope === 'employee'
        ? []
        : ProjectModel.find({ ...projectFilter, status: { $ne: 'Completed' }, expectedEndDate: { $lt: now } })
          .select('_id projectID projectName status expectedEndDate teamId')
          .populate('teamId', 'teamName')
          .lean(),
    ]);
    const daysOverdue = (dueDate: Date) => Math.max(1, Math.ceil((now.getTime() - new Date(dueDate).getTime()) / 86400000));
    const list = [
      ...overdueTasks.map((task) => ({
        _id: task._id,
        taskId: task.taskTicketId,
        name: task.title,
        type: 'task' as const,
        teamName: (task.teamId as any)?.teamName ?? '',
        status: task.status,
        dueDate: task.dueDate,
        daysOverdue: daysOverdue(task.dueDate),
      })),
      ...overdueProjects.map((project) => ({
        _id: project._id,
        taskId: project.projectID,
        name: project.projectName,
        type: 'project' as const,
        teamName: Array.isArray(project.teamId)
          ? project.teamId.map((team: any) => team?.teamName).filter(Boolean).join(', ')
          : '',
        status: project.status,
        dueDate: project.expectedEndDate!,
        daysOverdue: daysOverdue(project.expectedEndDate!),
      })),
    ].sort((left, right) => right.daysOverdue - left.daysOverdue || new Date(left.dueDate).getTime() - new Date(right.dueDate).getTime());

    res.status(200).json({ list });
  } catch (error) { next(error); }
});

router.get('/', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const { scope, projectFilter, taskFilter, teamFilter } = await getAnalyticsScope(res.locals.auth);
    const [projects, tasks, teams] = await Promise.all([
      ProjectModel.find(projectFilter).select('_id projectID projectName teamId status expectedEndDate').populate('teamId', 'teamName').lean(),
      TaskModel.find(taskFilter).select('_id taskTicketId title projectId teamId status dueDate completedAt updatedAt').populate('teamId', 'teamName').populate('projectId', 'projectID projectName').lean(),
      scope === 'employee' ? [] : TeamModel.find(teamFilter).select('_id teamName isActive').lean(),
    ]);
    const now = new Date();
    const openOverdueTasks = tasks.filter((task) => task.status !== 'Completed' && new Date(task.dueDate) < now);
    const completedTasks = tasks.filter((task) => task.status === 'Completed').length;

    const completedProjects = projects.filter((project) => project.status === 'Completed').length;
    const inProgressProjects = projects.filter((project) => project.status === 'InProgress').length;
    const onHoldProjects = projects.filter((project) => project.status === 'OnHold').length;
    const upcomingProjects = projects.filter((project) => project.status === 'Upcoming').length;
    const newProjects = projects.filter((project) => project.status === 'New').length;
    const completedOnTimeTasks = tasks.filter((task) => {
      const timestamps = task as unknown as { completedAt?: Date; updatedAt?: Date };
      // Legacy completed tasks have no completedAt timestamp; use their last update as a best-effort fallback.
      const completedAt = timestamps.completedAt ?? timestamps.updatedAt;
      return task.status === 'Completed' && completedAt != null && new Date(completedAt) <= new Date(task.dueDate);
    }).length;
    const overdueTasks = openOverdueTasks.length;
    const onTimeRateDenominator = completedTasks + overdueTasks;
    const ontimeRate = onTimeRateDenominator === 0
      ? 0
      : Math.round((completedOnTimeTasks / onTimeRateDenominator) * 10000) / 100;
    const totalPerformance = percent(completedProjects, projects.length);

    const overdueProjectCounts = {
      inprogress: projects.filter((project) => project.status === 'InProgress' && project.expectedEndDate && new Date(project.expectedEndDate) < now).length,
      onhold: projects.filter((project) => project.status === 'OnHold' && project.expectedEndDate && new Date(project.expectedEndDate) < now).length,
      Completed: 0,
      New: projects.filter((project) => project.status === 'New' && project.expectedEndDate && new Date(project.expectedEndDate) < now).length,
      upcoming: projects.filter((project) => project.status === 'Upcoming' && project.expectedEndDate && new Date(project.expectedEndDate) < now).length,
    };
    const totalOverdueProjects = overdueProjectCounts.inprogress + overdueProjectCounts.onhold
      + overdueProjectCounts.Completed + overdueProjectCounts.New + overdueProjectCounts.upcoming;

    const teamOverdueSummary = teams.map((team) => ({
      name: team.teamName,
      totalOverdue: tasks.filter((task) =>
        String((task.teamId as any)?._id ?? task.teamId) === String(team._id)
        && task.status !== 'Completed'
        && new Date(task.dueDate) < now,
      ).length,
    }));

    const projectPerformance = projects.map((project) => {
      const projectTasks = tasks.filter((task) => String(task.projectId?._id ?? task.projectId) === String(project._id));
      const done = projectTasks.filter((task) => task.status === 'Completed').length;
      const projectTeams = Array.isArray(project.teamId) ? project.teamId : [];
      return {
        projectId: project._id,
        projectCode: project.projectID,
        projectName: project.projectName,
        status: project.status,
        teams: projectTeams.map((team: any) => ({ teamId: team._id, teamName: team.teamName })),
        totalTasks: projectTasks.length,
        completedTasks: done,
        taskCompletionRate: percent(done, projectTasks.length),
        overdueTasks: projectTasks.filter((task) => task.status !== 'Completed' && new Date(task.dueDate) < now).length,
      };
    });

    const teamPerformance = teams.filter((team) => team.isActive).map((team) => {
      const teamTasks = tasks.filter((task) => String((task.teamId as any)?._id ?? task.teamId) === String(team._id));
      const done = teamTasks.filter((task) => task.status === 'Completed').length;
      const tasksNotOverdue = teamTasks.filter((task) => {
        if (task.status !== 'Completed') return new Date(task.dueDate) >= now;
        const timestamps = task as unknown as { completedAt?: Date; updatedAt?: Date };
        const completedAt = timestamps.completedAt ?? timestamps.updatedAt;
        return completedAt != null && new Date(completedAt) <= new Date(task.dueDate);
      }).length;
      const taskCompletionRate = teamTasks.length === 0 ? null : (done / teamTasks.length) * 100;
      const teamOnTimeRate = teamTasks.length === 0 ? null : (tasksNotOverdue / teamTasks.length) * 100;
      const teamScore = teamTasks.length === 0
        ? null
        : (0.75 * (taskCompletionRate ?? 0)) + (0.25 * (teamOnTimeRate ?? 0));
      const overdueTeamTasks = teamTasks.filter((task) => task.status !== 'Completed' && new Date(task.dueDate) < now).length;
      return {
        teamName: team.teamName,
        totalTasks: teamTasks.length,
        newTasks: teamTasks.filter((task) => task.status === 'New').length,
        inProgressTasks: teamTasks.filter((task) => task.status === 'InProgress').length,
        onHoldTasks: teamTasks.filter((task) => task.status === 'OnHold').length,
        completedTasks: done,
        tasksNotOverdue,
        overdueTasks: overdueTeamTasks,
        taskCompletionRate: taskCompletionRate === null ? null : Math.round(taskCompletionRate * 100) / 100,
        teamOnTimeRate: teamOnTimeRate === null ? null : Math.round(teamOnTimeRate * 100) / 100,
        teamScore: teamScore === null ? null : Math.round(teamScore * 100) / 100,
        scoreStatus: teamScore === null ? 'N/A' : 'scored',
      };
    });
    const teamsWithTasks = teamPerformance.filter((team) => team.totalTasks > 0);
    const totalTasksAcrossActiveTeams = teamsWithTasks.reduce((total, team) => total + team.totalTasks, 0);
    const activeTeamCompletedTasks = teamsWithTasks.reduce((total, team) => total + team.completedTasks, 0);
    const activeTeamTasksNotOverdue = teamsWithTasks.reduce((total, team) => total + team.tasksNotOverdue, 0);
    const overallTeamPerformance = totalTasksAcrossActiveTeams === 0
      ? null
      : Math.round((
        0.75 * (activeTeamCompletedTasks / totalTasksAcrossActiveTeams) * 100
        + 0.25 * (activeTeamTasksNotOverdue / totalTasksAcrossActiveTeams) * 100
      ) * 100) / 100;

    res.status(200).json({
      OTR: {
        otrpercen: ontimeRate,
        totaltask: tasks.length,
        overdueTask: overdueTasks,
      },
      project: {
        totalProjects: projects.length,
        Overdue: { ...overdueProjectCounts, totalOverdue: totalOverdueProjects },
      },
      task: {
        totalTasks: tasks.length,
        ...(scope !== 'admin' ? { completedTasks } : {}),
        inprogress: tasks.filter((task) => task.status === 'InProgress').length,
        onhold: tasks.filter((task) => task.status === 'OnHold').length,
        Completed: completedTasks,
        New: tasks.filter((task) => (task.status ?? 'New') === 'New').length,
      },
      team: teamOverdueSummary,
      overallPerformance: {
        totalPerformance,
        project: {
          totalProject: projects.length,
          projectCompleted: completedProjects,
          projectInProgress: inProgressProjects,
          projectOnhold: onHoldProjects,
          projectNew: newProjects,
          projectUpcoming: upcomingProjects,
        },
        TaskCompetion: percent(completedTasks, tasks.length),
        Overduetasks: overdueTasks,
      },
      overallTeamPerformance,
      totalTasksAcrossActiveTeams,
      teamPerformance,
      projectPerformance,
      ...(scope !== 'admin' ? {
        projects,
        tasks,
        teams,
        overdueDetails: {
          tasks: openOverdueTasks,
          projects: projects.filter((project) => project.status !== 'Completed'
            && project.expectedEndDate && new Date(project.expectedEndDate) < now),
        },
      } : {}),
    });
  } catch (error) { next(error); }
});

export default router;
