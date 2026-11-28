// ScanFlow API Lambda.
// POST /scans          -> creates a scan job (PENDING) and returns a pre-signed upload URL
// GET  /scans/{jobId}  -> returns the job's status, and a pre-signed report link when it's done

import { randomUUID } from 'crypto';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const { JOBS_TABLE, UPLOADS_BUCKET, REPORTS_BUCKET } = process.env;
const UPLOAD_URL_TTL = Number(process.env.UPLOAD_URL_TTL ?? 900); // 15 minutes
const REPORT_URL_TTL = 300; // 5 minutes

const s3 = new S3Client({});
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// Every response is JSON. CORS headers are added by API Gateway.
function reply(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

// POST /scans
async function createScan() {
  const jobId = randomUUID();
  const uploadKey = `uploads/${jobId}/project.zip`;
  const now = new Date();
  const uploadExpiresAt = new Date(now.getTime() + UPLOAD_URL_TTL * 1000).toISOString();

  await db.send(new PutCommand({
    TableName: JOBS_TABLE,
    Item: {
      jobId,
      status: 'PENDING',
      uploadKey,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      uploadExpiresAt,
    },
    ConditionExpression: 'attribute_not_exists(jobId)', // never overwrite an existing job
  }));

  // A temporary link that lets the browser upload the zip straight to S3, with no AWS credentials.
  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket: UPLOADS_BUCKET, Key: uploadKey }),
    { expiresIn: UPLOAD_URL_TTL },
  );

  return reply(201, { jobId, status: 'PENDING', uploadUrl, uploadExpiresAt });
}

// GET /scans/{jobId}
async function getScan(jobId) {
  if (!jobId || !/^[A-Za-z0-9_-]{1,64}$/.test(jobId)) {
    return reply(400, { error: 'Invalid jobId' });
  }

  const { Item: job } = await db.send(new GetCommand({ TableName: JOBS_TABLE, Key: { jobId } }));
  if (!job) {
    return reply(404, { error: 'Job not found' });
  }

  // The upload never arrived before the link expired: mark the job EXPIRED.
  if (job.status === 'PENDING' && job.uploadExpiresAt && new Date(job.uploadExpiresAt) < new Date()) {
    try {
      await db.send(new UpdateCommand({
        TableName: JOBS_TABLE,
        Key: { jobId },
        UpdateExpression: 'SET #s = :expired, updatedAt = :now',
        ConditionExpression: '#s = :pending', // only if the worker hasn't picked it up meanwhile
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':expired': 'EXPIRED', ':pending': 'PENDING', ':now': new Date().toISOString() },
      }));
      job.status = 'EXPIRED';
    } catch (err) {
      if (err.name !== 'ConditionalCheckFailedException') throw err;
      // The worker started the job at the last moment, so read the fresh status.
      const fresh = await db.send(new GetCommand({ TableName: JOBS_TABLE, Key: { jobId } }));
      Object.assign(job, fresh.Item);
    }
  }

  const response = {
    jobId: job.jobId,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    durationMs: job.durationMs,
    summary: job.summary,
    error: job.error,
    attempts: job.attempts,
  };

  if (job.status === 'COMPLETED' && job.reportKey) {
    response.reportUrl = await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: REPORTS_BUCKET, Key: job.reportKey }),
      { expiresIn: REPORT_URL_TTL },
    );
  }

  return reply(200, response);
}

export async function handler(event) {
  const route = event.routeKey; // e.g. "POST /scans" (HTTP API payload version 2.0)
  try {
    if (route === 'POST /scans') return await createScan();
    if (route === 'GET /scans/{jobId}') return await getScan(event.pathParameters?.jobId);
    return reply(404, { error: 'Route not found' });
  } catch (err) {
    console.error(JSON.stringify({ msg: 'Request failed', route, error: err.message }));
    return reply(500, { error: 'Internal error' });
  }
}
