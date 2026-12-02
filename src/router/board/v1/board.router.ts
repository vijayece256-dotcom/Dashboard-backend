import { NextFunction, Request, Response, Router } from 'express';
import { CustomerModel } from '../../../models/customer.model';
import { ProjectModel } from '../../../models/project.model';
import { TeamModel } from '../../../models/team.model';
import { HttpError } from '../../../middlewares/error';

const router = Router();

router.get('/', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const auth = res.locals.auth as { customerId: string; userType: 'admin' | 'employee' };
    const employee = auth.userType === 'employee'
      ? await CustomerModel.findOne({ _id: auth.customerId, userType: 'employee' })
        .select('_id teamId isReportingManager').lean()
      : null;
    if (auth.userType === 'employee' && !employee) throw new HttpError(401, 'Unauthorized');

    const teams = await TeamModel.find(employee
      ? { _id: { $in: employee.teamId ? [employee.teamId] : [] }, isActive: true }
      : { isActive: true },
    ).select('_id teamName').sort({ teamName: 1 }).lean();
    const response = { boardList: teams.map(({ _id, teamName }) => ({ _id, teamName })) };

    if (employee && employee.isReportingManager !== true) {
      const projects = await ProjectModel.find({ assignedEmployees: employee._id })
        .select('_id projectID projectName').sort({ projectName: 1, _id: 1 }).lean();
      const projectBoardList = projects.map(({ _id, projectID, projectName }) => ({
        _id, projectCode: projectID, projectName,
      }));
      res.status(200).json({ ...response, projectBoardList });
      return;
    }

    res.status(200).json(response);
  } catch (error) { next(error); }
});

export default router;
