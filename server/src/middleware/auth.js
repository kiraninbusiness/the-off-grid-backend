import jwt from 'jsonwebtoken';
import { pool } from '../db.js';

export function auth(req,res,next){
  const header=req.headers.authorization||'';
  const token=header.startsWith('Bearer ')?header.slice(7):null;
  if(!token) return res.status(401).json({message:'Authentication required'});
  try{
    const payload=jwt.verify(token,process.env.JWT_SECRET);
    // The short-lived pre-auth token issued between password and 2FA code is NOT a session.
    if(payload.stage) return res.status(401).json({message:'Invalid or expired token'});
    req.user=payload;next();
  }
  catch{return res.status(401).json({message:'Invalid or expired token'})}
}

// Role is re-checked against the database so a demoted or deleted admin loses access
// immediately instead of keeping it until their 7-day token expires.
export async function admin(req,res,next){
  if(req.user?.role!=='admin') return res.status(403).json({message:'Admin access required'});
  try{
    const { rows } = await pool.query('SELECT role FROM users WHERE id=$1',[req.user.id]);
    if(rows[0]?.role!=='admin') return res.status(403).json({message:'Admin access required'});
    next();
  }catch(e){
    console.error('admin check failed:',e.message);
    res.status(503).json({message:'Could not verify admin access. Please try again.'});
  }
}

/*
  STAFF ROLES
  Admins can do everything. Support and warehouse staff get only the permissions listed here, on the
  specific routes that call staff('<permission>'). Anything not listed (products, coupons, refunds,
  banners, analytics, customer data exports, role changes) stays admin-only.
*/
export const STAFF_ROLES = ['support', 'warehouse'];
export const STAFF_PERMISSIONS = {
  support: ['orders:read', 'returns:read', 'contact', 'qa'],
  warehouse: ['orders:read', 'orders:fulfil', 'returns:read', 'stock']
};

export function staff(permission) {
  return async function staffGuard(req, res, next) {
    const claimed = req.user?.role;
    const allowedFor = (role) => role === 'admin' || (STAFF_PERMISSIONS[role] || []).includes(permission);
    if (!allowedFor(claimed)) return res.status(403).json({ message: 'You do not have access to this.' });
    try {
      // Same rule as admin(): the database, not the token, decides, so removed staff lose access at once.
      const { rows } = await pool.query('SELECT role FROM users WHERE id=$1', [req.user.id]);
      const current = rows[0]?.role;
      if (!allowedFor(current)) return res.status(403).json({ message: 'You do not have access to this.' });
      req.user.role = current;
      next();
    } catch (e) {
      console.error('staff check failed:', e.message);
      res.status(503).json({ message: 'Could not verify access. Please try again.' });
    }
  };
}
