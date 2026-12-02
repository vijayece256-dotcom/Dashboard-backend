import dotenv from 'dotenv';
dotenv.config();

import express, { Application } from 'express';
import 'express-async-errors';
import Router from './src/router';
import mongoConfig from './src/config/mongo.config';
import { allowApiCors } from './src/middlewares/api-cors';
import { errorHandler } from './src/middlewares/error';
import { TeamModel } from './src/models/team.model';
import { DesignationModel } from './src/models/designation.model';
import { ProjectModel } from './src/models/project.model';
import { ProjectActivityModel } from './src/models/project-activity.model';
import { FeatureModel } from './src/models/feature.model';
import { CustomerModel } from './src/models/customer.model';
import { TaskModel } from './src/models/task.model';
import { TaskTicketCounterModel } from './src/models/task-ticket-counter.model';
import { TaskCommentModel } from './src/models/task-comment.model';
import { LegacyProjectActivityModel } from './src/models/legacy-project-activity.model';

const app: Application = express();
const PORT = Number(process.env.PORT ?? 8000);
const mongoUri = process.env.MONGODB_URI;

app.disable('x-powered-by');
app.use('/api', allowApiCors);
app.use(express.json({ limit: '16kb' }));
app.use(express.urlencoded({ extended: false, limit: '16kb' }));
app.use('/api', Router);
app.use(errorHandler);

async function start(): Promise<void> {
  if (!mongoUri) throw new Error('MONGODB_URI is required');
  if (!process.env.JWT_ACCESS_SECRET || Buffer.byteLength(process.env.JWT_ACCESS_SECRET) < 32) {
    throw new Error('JWT_ACCESS_SECRET must contain at least 32 bytes');
  }
  await mongoConfig(mongoUri);
  await migrateLegacyFeatureFields();
  await migrateOptionalEmployeeIndexes();
  await migrateLegacyActivityRecords();
  await Promise.all([TeamModel.init(), DesignationModel.init(), ProjectModel.init(), ProjectActivityModel.init(), LegacyProjectActivityModel.init(), FeatureModel.init(), CustomerModel.init(), TaskModel.init(), TaskTicketCounterModel.init(), TaskCommentModel.init()]);
  app.listen(PORT, () => console.log(`Server listening on port ${PORT}`));
}

async function migrateLegacyActivityRecords(): Promise<void> {
  const database = ProjectActivityModel.db.db;
  if (database) {
    const collections = await database.listCollections({}, { nameOnly: true }).toArray();
    const hasLegacyCollection = collections.some((collection) => collection.name === 'tl_project_activity');
    const hasHistoryCollection = collections.some((collection) => collection.name === 'tl_activity_history');

    if (hasLegacyCollection && !hasHistoryCollection) {
      await database.collection('tl_project_activity').rename('tl_activity_history');
    } else if (hasLegacyCollection && hasHistoryCollection) {
      await database.collection('tl_project_activity').aggregate([
        { $set: { type: { $ifNull: ['$type', 'project'] } } },
        { $unset: 'projectID' },
        {
          $merge: {
            into: 'tl_activity_history',
            on: '_id',
            whenMatched: 'keepExisting',
            whenNotMatched: 'insert',
          },
        },
      ]).toArray();
      await database.collection('tl_project_activity').drop();
    }
  }

  const indexes = await ProjectActivityModel.collection.indexes().catch((error: unknown) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 26) return [];
    throw error;
  });
  await ProjectActivityModel.collection.updateMany(
    { type: { $exists: false }, projectId: { $exists: true } },
    { $set: { type: 'project' } },
  );
  await ProjectActivityModel.collection.updateMany(
    { projectID: { $exists: true } },
    { $unset: { projectID: '' } },
  );
  for (const index of indexes.filter((candidate) => candidate.key?.projectID === 1)) {
    if (index.name) await ProjectActivityModel.collection.dropIndex(index.name);
  }

  if (database && await ProjectActivityModel.countDocuments({ type: 'project' }) > 0) {
    await ProjectActivityModel.collection.aggregate([
      { $match: { type: 'project', projectId: { $exists: true } } },
      { $lookup: { from: 'tl_project', localField: 'projectId', foreignField: '_id', as: 'project' } },
      {
        $set: {
          projectID: {
            $ifNull: [
              { $arrayElemAt: ['$project.projectID', 0] },
              { $toString: '$projectId' },
            ],
          },
        },
      },
      { $unset: 'project' },
      {
        $merge: {
          into: 'tl_project_activity',
          on: '_id',
          whenMatched: 'keepExisting',
          whenNotMatched: 'insert',
        },
      },
    ]).toArray();
  }
}

async function migrateOptionalEmployeeIndexes(): Promise<void> {
  const indexes = await CustomerModel.collection.indexes().catch((error: unknown) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 26) return [];
    throw error;
  });
  for (const field of ['username', 'phonenumber']) {
    const index = indexes.find((candidate) => candidate.key?.[field] === 1 && candidate.unique && !candidate.sparse);
    if (index?.name) await CustomerModel.collection.dropIndex(index.name);
  }
}

async function migrateLegacyFeatureFields(): Promise<void> {
  const indexes = await FeatureModel.collection.indexes().catch((error: unknown) => {
    // A fresh database has no feature collection or indexes yet.
    if (error && typeof error === 'object' && 'code' in error && error.code === 26) return [];
    throw error;
  });

  const legacyFeatureCodeIndex = indexes.find((index) => index.key?.FeatureCode === 1);
  if (legacyFeatureCodeIndex?.name) {
    await FeatureModel.collection.dropIndex(legacyFeatureCodeIndex.name);
  }

  await FeatureModel.collection.updateMany(
    {
      featureName: { $exists: false },
      featureCode: { $exists: false },
      FeatureName: { $exists: true },
      FeatureCode: { $exists: true },
    },
    { $rename: { FeatureName: 'featureName', FeatureCode: 'featureCode' } },
  );
}

start().catch((error: unknown) => {
  console.error('Server startup failed', error instanceof Error ? error.message : 'Unknown error');
  process.exit(1);
});
