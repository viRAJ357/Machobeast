import jwt from 'jsonwebtoken';
import { User } from '../models/user.model.js';
import { ENV } from '../config/env.js';
import { ApiError } from '../utils/apiError.js';

const getToken = (req) => req.headers.authorization?.startsWith('Bearer ')
  ? req.headers.authorization.slice(7) : req.cookies?.token;

const getUser = async (req) => {
  const token = getToken(req);
  if (!token) return null;
  let decoded;
  try { decoded = jwt.verify(token, ENV.JWT_SECRET, { algorithms: ['HS256'] }); }
  catch { return null; }
  return User.findById(decoded.id).select('-password');
};

export const protect = async (req, res, next) => {
  try {
    req.user = await getUser(req);
    if (!req.user) return next(new ApiError(401, 'Authentication required'));
    next();
  } catch (error) { next(error); }
};

export const optionalProtect = async (req, res, next) => {
  try {
    req.user = await getUser(req);
    next();
  } catch (error) { next(error); }
};

export const admin = (req, res, next) => req.user?.role === 'admin'
  ? next() : next(new ApiError(403, 'Administrator privileges required'));
