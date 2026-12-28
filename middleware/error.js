'use strict';

function errorHandler(err, req, res, _next) {
  const statusCode = err.statusCode || 500;
  const message = statusCode >= 500 && process.env.NODE_ENV === 'production'
    ? 'Internal Server Error'
    : (err.message || 'Internal Server Error');
  const data = { message };

  if (process.env.NODE_ENV === 'development' && err.stack) {
    data.stack = err.stack;
  }

  if (statusCode >= 500) {
    console.error(err);
  }

  res.status(statusCode).json(data);
}

module.exports = errorHandler;
