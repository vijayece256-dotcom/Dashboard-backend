import { NextFunction, Request, Response, Router } from 'express';
import { HttpError } from '../../../middlewares/error';
import { CustomerModel } from '../../../models/customer.model';

const router = Router();

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (typeof req.query.q !== 'string') throw new HttpError(400, 'q is required and must be a string.');
    const query = req.query.q.trim();
    if (query.length < 2 || query.length > 50) throw new HttpError(400, 'q must be between 2 and 50 characters.');

    const rawLimit = req.query.limit;
    if (rawLimit !== undefined && typeof rawLimit !== 'string') throw new HttpError(400, 'limit must be a single integer value.');
    const limit = rawLimit === undefined ? 10 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new HttpError(400, 'limit must be an integer from 1 to 20.');

    const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefix = new RegExp(`^${escapedQuery}`, 'i');
    const results = await CustomerModel.find({
      userType: 'employee',
      isEmployee: true,
      isActive: true,
      $or: [
        { firstname: prefix },
        { lastname: prefix },
        { username: prefix },
      ],
    })
      .select('_id firstname lastname username')
      .sort({ firstname: 1, lastname: 1 })
      .limit(limit + 1)
      .lean();

    const hasMore = results.length > limit;
    const employees = results.slice(0, limit).map((employee) => ({
      employeeId: employee._id,
      firstName: employee.firstname,
      lastName: employee.lastname,
      displayName: [employee.firstname, employee.lastname].filter(Boolean).join(' '),
      ...(employee.username ? { employeeCode: employee.username } : {}),
    }));
    res.status(200).json({ employees, hasMore });
  } catch (error) { next(error); }
});

export default router;
