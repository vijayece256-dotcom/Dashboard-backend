import { randomBytes } from 'node:crypto';
import { NextFunction, Request, Response, Router } from 'express';
import { isValidObjectId, Types } from 'mongoose';
import { HttpError } from '../../../middlewares/error';
import { requireAdmin } from '../../../middlewares/require-admin';
import { Customer, CustomerModel } from '../../../models/customer.model';
import { DesignationModel } from '../../../models/designation.model';
import { FeatureModel } from '../../../models/feature.model';
import { ProjectModel } from '../../../models/project.model';
import { RefreshTokenModel } from '../../../models/refresh-token.model';
import { TeamModel } from '../../../models/team.model';
import { TaskModel } from '../../../models/task.model';
import { hashPassword } from '../../../utils/auth';
import { validateEmployeeInput } from '../../../validations/employee.validation';

const router = Router();

async function requireEmployeeWriteAccess(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const auth = res.locals.auth as { customerId: string; userType: 'admin' | 'employee' };
    if (auth.userType === 'employee') {
      const manager = await CustomerModel.exists({
        _id: auth.customerId, userType: 'employee', isActive: true, isReportingManager: true,
      });
      if (!manager) throw new HttpError(403, 'Admin or active reporting manager access is required');
    }
    next();
  } catch (error) { next(error); }
}

router.get('/manager', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const teamIdValue = req.query.teamId;
    if (teamIdValue !== undefined && typeof teamIdValue !== 'string') {
      throw new HttpError(400, 'teamId must be a single string value.');
    }

    const teamId = typeof teamIdValue === 'string' ? teamIdValue.trim() : '';
    if (teamId && !isValidObjectId(teamId)) throw new HttpError(400, 'Invalid team ID');

    const managers = await CustomerModel.aggregate([
      { $match: {
        isReportingManager: true,
        ...(teamId ? { teamId: new Types.ObjectId(teamId) } : {}),
      } },
      { $lookup: {
        from: TeamModel.collection.name,
        localField: 'teamId',
        foreignField: '_id',
        as: 'team',
      } },
      { $unwind: { path: '$team', preserveNullAndEmptyArrays: true } },
      { $project: {
        _id: 1,
        firstName: '$firstname',
        lastName: '$lastname',
        email: '$emailaddress',
        team: { $cond: [
          { $ifNull: ['$team._id', false] },
          { _id: '$team._id', teamName: '$team.teamName' },
          null,
        ] },
      } },
      { $sort: { firstName: 1, lastName: 1 } },
    ]);

    res.status(200).json(managers);
  } catch (error) { next(error); }
});

async function validateReferences(teamId?: Types.ObjectId, designationId?: Types.ObjectId): Promise<void> {
  const [team, designation] = await Promise.all([
    teamId ? TeamModel.exists({ _id: teamId, isActive: true }) : Promise.resolve(true),
    designationId ? DesignationModel.exists({ _id: designationId, ...(teamId ? { teamId } : {}), isActive: true }) : Promise.resolve(true),
  ]);
  const errors: Record<string, string> = {};
  if (teamId && !team) errors.teamId = 'teamId must reference an active team.';
  if (designationId && !designation) errors.designationId = 'designationId must reference an active designation and, when supplied, belong to teamId.';
  if (Object.keys(errors).length) throw new HttpError(400, 'Invalid employee references', errors);
}

async function validateFeatureAccess(featureCodes?: string[]): Promise<string[] | undefined> {
  if (featureCodes === undefined) return undefined;
  if (featureCodes.length === 0) return [];

  const features = await FeatureModel.find({ featureCode: { $in: featureCodes } })
    .collation({ locale: 'en', strength: 2 })
    .select('featureCode')
    .lean();
  const canonicalCodes = new Map(features.map((feature) => [feature.featureCode.toLocaleLowerCase(), feature.featureCode]));
  const unknownCodes = featureCodes.filter((code) => !canonicalCodes.has(code.toLocaleLowerCase()));
  if (unknownCodes.length) {
    throw new HttpError(400, 'Invalid feature access codes', {
      featureAccess: `No feature found for: ${unknownCodes.join(', ')}.`,
    });
  }
  return featureCodes.map((code) => canonicalCodes.get(code.toLocaleLowerCase()) as string);
}

function validateEmployeeId(employeeId: string): Types.ObjectId {
  if (!isValidObjectId(employeeId)) throw new HttpError(400, 'Invalid employee ID');
  return new Types.ObjectId(employeeId);
}

function withoutPassword(employee: { toObject: () => object }): Record<string, unknown> {
  const result = employee.toObject() as Record<string, unknown>;
  delete result.password;
  result.employee_code = result.username;
  result.firstName = result.firstname;
  result.lastName = result.lastname;
  delete result.username;
  delete result.firstname;
  delete result.lastname;
  return result;
}

router.post('/', requireEmployeeWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = validateEmployeeInput(req.body, true);
    await validateReferences(input.teamId, input.designationId);
    const featureAccess = await validateFeatureAccess(input.featureAccess);
    const password = await hashPassword(input.password as string);
    const { employee_code, ...employeeFields } = input;
    const employee = await CustomerModel.create({
      ...employeeFields,
      ...(employee_code ? { username: employee_code } : {}),
      ...(featureAccess !== undefined ? { featureAccess } : {}),
      password,
      isPermanentPassword: false,
    });
    res.status(201).json(withoutPassword(employee));
  } catch (error) { next(error); }
});

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auth = res.locals.auth as { customerId: string; userType: 'admin' | 'employee' };
    const manager = auth.userType === 'employee'
      ? await CustomerModel.findOne({
        _id: auth.customerId, userType: 'employee', isActive: true, isReportingManager: true,
      }).select('teamId').lean()
      : null;
    if (auth.userType === 'employee' && !manager) {
      throw new HttpError(403, 'Admin or reporting manager access is required');
    }

    const queryString = (value: unknown, name: string): string | undefined => {
      if (value === undefined || value === null) return undefined;
      if (typeof value !== 'string') throw new HttpError(400, `${name} must be a single string value.`);
      return value.trim() || undefined;
    };
    const teamValue = queryString(req.query.team, 'team');
    const designationValue = queryString(req.query.designation, 'designation');
    const projectId = queryString(req.query.projectId, 'projectId');
    const search = queryString(req.query.q, 'q');
    const nameSearch = search ? new RegExp(search.replace(/[\|\\\{\}\(\)\[\]\^\$\+\*\?\.]/g, '\\$&'), 'i') : undefined;

    let matchingTeamIds: Types.ObjectId[] | undefined;
    if (teamValue) {
      const team = await TeamModel.findOne({ teamName: teamValue })
        .collation({ locale: 'en', strength: 2 })
        .select('_id')
        .lean();
      matchingTeamIds = team ? [team._id] : [];
    }

    let matchingDesignationIds: Types.ObjectId[] | undefined;
    if (designationValue) {
      const designations = await DesignationModel.find({ name: designationValue })
        .collation({ locale: 'en', strength: 2 })
        .select('_id')
        .lean();
      matchingDesignationIds = designations.map(({ _id }) => _id);
    }

    let projectEmployeeIds: Types.ObjectId[] | undefined;
    if (projectId) {
      const projectQuery = isValidObjectId(projectId)
        ? { $or: [{ _id: new Types.ObjectId(projectId) }, { projectID: projectId }] }
        : { projectID: projectId };
      const project = await ProjectModel.findOne(projectQuery).select('assignedEmployees').lean();
      projectEmployeeIds = project?.assignedEmployees ?? [];
    }
    const accountPageValue = req.query.isAccountPage;
    if (accountPageValue !== undefined && accountPageValue !== null && accountPageValue !== 'null' && accountPageValue !== 'true' && accountPageValue !== 'false') {
      throw new HttpError(400, 'isAccountPage must be true or false.');
    }
    const isAccountPage = accountPageValue === 'true';
    const teamProjection = { $cond: [
      { $ifNull: ['$team._id', false] },
      { _id: '$team._id', teamName: '$team.teamName' },
      null,
    ] };
    const designationProjection = { $cond: [
      { $ifNull: ['$designation._id', false] },
      { _id: '$designation._id', designationName: '$designation.name' },
      null,
    ] };
    const sharedMatch = {
      ...(nameSearch ? { $or: [{ firstname: nameSearch }, { lastname: nameSearch }] } : {}),
      userType: 'employee',
      ...(matchingTeamIds ? { teamId: { $in: matchingTeamIds } } : {}),
      ...(matchingDesignationIds ? { designationId: { $in: matchingDesignationIds } } : {}),
      ...(projectEmployeeIds ? { _id: { $in: projectEmployeeIds } } : {}),
    };
    const projectLookup = { $lookup: {
      from: ProjectModel.collection.name,
      localField: '_id',
      foreignField: 'assignedEmployees',
      as: 'assignedProjects',
    } };
    const projectList = '$assignedProjects.projectID';
    const employees = await CustomerModel.aggregate([
      { $match: {
        ...sharedMatch,
        ...(isAccountPage || manager ? {} : { isEmployee: true }),
        ...(manager ? {
          $and: [{ teamId: { $in: manager.teamId ? [manager.teamId] : [] } }],
          isReportingManager: false,
          isAccount: true,
          isPermanentPassword: true,
        } : {}),
      } },
      { $lookup: {
        from: TeamModel.collection.name,
        localField: 'teamId',
        foreignField: '_id',
        as: 'team',
      } },
      { $unwind: { path: '$team', preserveNullAndEmptyArrays: true } },
      { $lookup: {
        from: DesignationModel.collection.name,
        localField: 'designationId',
        foreignField: '_id',
        as: 'designation',
      } },
      { $unwind: { path: '$designation', preserveNullAndEmptyArrays: true } },
      { $lookup: {
        from: FeatureModel.collection.name,
        localField: 'featureAccess',
        foreignField: 'featureCode',
        as: 'features',
      } },
      projectLookup,
      { $project: isAccountPage ? {
        projectList,
        _id: 1,
        firstName: '$firstname',
        lastname: '$lastname',
        email: '$emailaddress',
        designation: { $cond: [
          { $ifNull: ['$designation._id', false] },
          { name: '$designation.name' },
          null,
        ] },
        isActive: 1,
        isPermanentPassword: 1,
        featureAccess: { $ifNull: [
          { $map: { input: '$features', as: 'feature', in: '$$feature.featureName' } },
          [],
        ] }
      } : {
        _id: 1,
        employeeCode: '$username',
        projectList,
        firstname: '$firstname',
        lastname: '$lastname',
        team: teamProjection,
        designation: designationProjection,
        isActive: '$isActive',
        isPermanentPassword: '$isPermanentPassword',
        email: '$emailaddress',
      } },
      { $sort: isAccountPage ? { lastname: 1, firstName: 1 } : { lastname: 1, firstname: 1 } },
    ]);
    if (isAccountPage) {
      res.status(200).json(employees);
      return;
    }
    const newAccounts = manager ? [] : await CustomerModel.aggregate([
      { $match: { ...sharedMatch, isEmployee: false, isActive: true } },
      projectLookup,
      { $project: {
        projectList,
        _id: 1,
        firstname: '$firstname',
        lastname: '$lastname',
        email: '$emailaddress',
      } },
      { $sort: { lastname: 1, firstname: 1 } },
    ]);
    res.status(200).json({ activeEmployee: employees, newAccounts });
  } catch (error) { next(error); }
});

router.get('/:employeeId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const employeeId = validateEmployeeId(req.params.employeeId);
    const employee = await CustomerModel.findOne({ _id: employeeId, userType: 'employee' });
    if (!employee) throw new HttpError(404, 'Employee not found');
    const grantedFeatureCodes = new Set((employee.featureAccess ?? []).map((code) => code.toLowerCase()));
    const isReportingManager = employee.isReportingManager === true;
    const [projectCounts, taskCounts, features, manager] = await Promise.all([
      ProjectModel.aggregate([
        { $match: { assignedEmployees: employeeId } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      TaskModel.aggregate([
        { $match: { employeeId } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      FeatureModel.find().select('_id featureName featureCode').sort({ featureName: 1, featureCode: 1 }).lean(),
      !isReportingManager && employee.manager_id
        ? CustomerModel.findById(employee.manager_id).select('firstname lastname username').lean()
        : null,
    ]);
    const projectsByStatus = Object.fromEntries(projectCounts.map(({ _id, count }) => [_id, count]));
    const tasksByStatus = Object.fromEntries(taskCounts.map(({ _id, count }) => [_id, count]));
    res.status(200).json({
      ...withoutPassword(employee),
      phonenumber2: employee.phonenumber2 ?? null,
      isReportingManager,
      featureAccess: features.map(({ _id, featureName, featureCode }) => ({
        _id,
        featureName,
        featureCode,
        status: grantedFeatureCodes.has(featureCode.toLowerCase()),
      })),
      manager: manager ? {
        first_name: manager.firstname,
        lastName: manager.lastname,
        code: manager.username ?? null,
      } : null,
      project: {
        totalProject: projectCounts.reduce((total, { count }) => total + count, 0),
        InProgress: projectsByStatus.InProgress ?? 0,
        OnHold: projectsByStatus.OnHold ?? 0,
        Completed: projectsByStatus.Completed ?? 0,
      },
      task: {
        totalTask: taskCounts.reduce((total, { count }) => total + count, 0),
        New: tasksByStatus.New ?? 0,
        InProgress: tasksByStatus.InProgress ?? 0,
        OnHold: tasksByStatus.OnHold ?? 0,
        Completed: tasksByStatus.Completed ?? 0,
      },
    });
  } catch (error) { next(error); }
});

router.patch('/:employeeId/status', requireEmployeeWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const employeeId = validateEmployeeId(req.params.employeeId);
    if (!req.body || typeof req.body.isActive !== 'boolean') {
      throw new HttpError(400, 'isActive is required and must be a boolean.');
    }
    const employee = await CustomerModel.findOneAndUpdate(
      { _id: employeeId, userType: 'employee' },
      { $set: { isActive: req.body.isActive } },
      { new: true, runValidators: true },
    );
    if (!employee) throw new HttpError(404, 'Employee not found');
    res.status(200).json(withoutPassword(employee));
  } catch (error) { next(error); }
});

router.put('/:employeeId', requireEmployeeWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const employeeId = validateEmployeeId(req.params.employeeId);
    const input = validateEmployeeInput(req.body);
    await validateReferences(input.teamId, input.designationId);
    const featureAccess = await validateFeatureAccess(input.featureAccess);
    const update: Partial<Customer> = {
      username: input.employee_code,
      firstname: input.firstname,
      lastname: input.lastname,
      phonenumber: input.phonenumber,
      phonenumber2: input.phonenumber2,
      emailaddress: input.emailaddress,
      teamId: input.teamId,
      designationId: input.designationId,
      isActive: input.isActive,
      isAccount: input.isAccount,
      isEmployee: input.isEmployee,
      ...(featureAccess !== undefined ? { featureAccess } : {}),
      ...(input.isReportingManager !== undefined ? { isReportingManager: input.isReportingManager } : {}),
      ...(input.manager_id ? { manager_id: input.manager_id } : {}),
    };
    const employee = await CustomerModel.findOneAndUpdate(
      { _id: employeeId, userType: 'employee' },
      update,
      { new: true, runValidators: true },
    );
    if (!employee) throw new HttpError(404, 'Employee not found');
    res.status(200).json(withoutPassword(employee));
  } catch (error) { next(error); }
});

router.post('/:employeeId/reset-password', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const employeeId = validateEmployeeId(req.params.employeeId);
    const temporaryPassword = randomBytes(24).toString('base64url');
    const password = await hashPassword(temporaryPassword);
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
    const employee = await CustomerModel.findOneAndUpdate(
      { _id: employeeId, userType: 'employee' },
      { $set: { password, isPermanentPassword: false, temporaryPasswordExpiresAt: expiresAt } },
    ).select('_id');
    if (!employee) throw new HttpError(404, 'Employee not found');

    await RefreshTokenModel.updateMany(
      { customerId: employee._id, revokedAt: null },
      { $set: { revokedAt: new Date() } },
    );
    res.set('Cache-Control', 'no-store');
    res.status(200).json({ temporaryPassword, expiresAt });
  } catch (error) { next(error); }
});

router.delete('/:employeeId', requireEmployeeWriteAccess, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const employeeId = validateEmployeeId(req.params.employeeId);
    const employee = await CustomerModel.findOne({ _id: employeeId, userType: 'employee' }).select('_id');
    if (!employee) throw new HttpError(404, 'Employee not found');

    await RefreshTokenModel.updateMany(
      { customerId: employee._id, revokedAt: null },
      { $set: { revokedAt: new Date() } },
    );
    await CustomerModel.deleteOne({ _id: employee._id, userType: 'employee' });
    res.status(200).json({ message: 'Employee deleted successfully' });
  } catch (error) { next(error); }
});

export default router;
