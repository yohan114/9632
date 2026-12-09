'use strict';
// @ts-check
const { z } = require('zod');

function validate(schemas) {
  return (req, res, next) => {
    const issues = [];
    for (const key of ['body', 'query', 'params']) {
      const schema = schemas[key];
      if (!schema) continue;
      const result = schema.safeParse(req[key]);
      if (!result.success) {
        issues.push(...result.error.issues.map((issue) => ({
          path: [key, ...issue.path.map(String)].join('.'),
          message: issue.message,
        })));
      } else if (key === 'body') {
        req.body = result.data;
      }
    }
    if (issues.length) return res.status(400).json({ error: 'Invalid request', details: issues });
    return next();
  };
}

module.exports = { validate, z };
