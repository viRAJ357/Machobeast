import express from 'express';
import {
  createRazorpayOrder,
  verifyRazorpayPayment,
  createCodOrder,
  getAllOrders,
  getMyOrders,
  getAdminDashboardStats,
  updateOrderStatusAndTracking
} from '../controllers/order.controller.js';
import { protect, optionalProtect, admin } from '../middlewares/auth.middleware.js';

const router = express.Router();

// Order creation routes (authenticated user or guest)
router.post('/razorpay-order', optionalProtect, createRazorpayOrder);
router.post('/verify-payment', optionalProtect, verifyRazorpayPayment);
router.post('/cod', optionalProtect, createCodOrder);

// Authenticated user order history
router.get('/my-orders', protect, getMyOrders);

// Admin-only routes
router.get('/admin/stats', protect, admin, getAdminDashboardStats);
router.patch('/:id/status', protect, admin, updateOrderStatusAndTracking);
router.put('/:id/status', protect, admin, updateOrderStatusAndTracking);
router.get('/', protect, admin, getAllOrders);

export default router;
