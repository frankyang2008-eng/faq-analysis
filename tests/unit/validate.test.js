const { validateTaskId, TASK_ID_REGEX } = require('../../src/middleware/validate');

describe('Validate Middleware', () => {
  let req, res, next;

  beforeEach(() => {
    req = { params: {} };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };
    next = jest.fn();
  });

  describe('validateTaskId', () => {
    test('calls next() when no taskId param', () => {
      req.params = {};
      validateTaskId(req, res, next);
      expect(next).toHaveBeenCalled();
    });

    test('calls next() for valid taskId', () => {
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      req.params.taskId = `task-${today}-001`;
      validateTaskId(req, res, next);
      expect(next).toHaveBeenCalled();
    });

    test('rejects invalid format', () => {
      req.params.taskId = 'invalid-format';
      validateTaskId(req, res, next);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
    });

    test('rejects invalid date (Feb 30)', () => {
      req.params.taskId = 'task-20260230-001';
      validateTaskId(req, res, next);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    test('rejects future date', () => {
      req.params.taskId = 'task-20990101-001';
      validateTaskId(req, res, next);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('future') })
      );
    });

    test('rejects too old date', () => {
      req.params.taskId = 'task-20200101-001';
      validateTaskId(req, res, next);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('too old') })
      );
    });

    test('allows yesterday date', () => {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const dateStr = yesterday.toISOString().slice(0, 10).replace(/-/g, '');
      req.params.taskId = `task-${dateStr}-001`;
      validateTaskId(req, res, next);
      expect(next).toHaveBeenCalled();
    });
  });

  describe('TASK_ID_REGEX', () => {
    test('matches valid formats', () => {
      expect(TASK_ID_REGEX.test('task-20260610-001')).toBe(true);
      expect(TASK_ID_REGEX.test('task-20251231-999')).toBe(true);
      expect(TASK_ID_REGEX.test('task-20260101-0001')).toBe(true);
    });

    test('rejects invalid formats', () => {
      expect(TASK_ID_REGEX.test('task-2026061-001')).toBe(false);
      expect(TASK_ID_REGEX.test('invalid')).toBe(false);
      expect(TASK_ID_REGEX.test('task-20260610-01')).toBe(false);
    });
  });
});
