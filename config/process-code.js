'use strict';

const PROCESS_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_PROCESS_CODE_LENGTH = 64;

function normaliseProcessCode(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw Object.assign(new Error('process_code must be a string'), {
      statusCode: 422,
      code: 'PROCESS_CODE_INVALID',
    });
  }
  const processCode = value.trim();
  if (!processCode) return null;
  if (processCode.length > MAX_PROCESS_CODE_LENGTH || !PROCESS_CODE_PATTERN.test(processCode)) {
    throw Object.assign(new Error('process_code must contain 1 to 64 letters, digits, dots, underscores, hyphens or colons'), {
      statusCode: 422,
      code: 'PROCESS_CODE_INVALID',
    });
  }
  return processCode;
}

function requireProcessCode(value) {
  const processCode = normaliseProcessCode(value);
  if (!processCode) {
    throw Object.assign(new Error('process_code is required'), {
      statusCode: 422,
      code: 'PROCESS_CODE_REQUIRED',
    });
  }
  return processCode;
}

function assertProcessCodeUnique(processCode, jobs, excludedJobId = null) {
  if (!processCode) return;
  const normalised = processCode.toLocaleLowerCase('en-US');
  const duplicate = (jobs || []).find((job) => job._id !== excludedJobId
    && typeof job.process_code === 'string'
    && job.process_code.trim().toLocaleLowerCase('en-US') === normalised);
  if (duplicate) {
    throw Object.assign(new Error('process_code is already assigned to another task'), {
      statusCode: 409,
      code: 'PROCESS_CODE_DUPLICATE',
      processCode,
      jobId: duplicate._id,
    });
  }
}

module.exports = {
  MAX_PROCESS_CODE_LENGTH,
  PROCESS_CODE_PATTERN,
  normaliseProcessCode,
  requireProcessCode,
  assertProcessCodeUnique,
};
