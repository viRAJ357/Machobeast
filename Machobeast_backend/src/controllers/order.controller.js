import mongoose from 'mongoose';
import Razorpay from 'razorpay';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Order } from '../models/order.model.js';
import { Cart } from '../models/cart.model.js';
import { Product } from '../models/product.model.js';
import { ENV } from '../config/env.js';
import { ApiError } from '../utils/apiError.js';

const orderIdPattern = /^order_[A-Za-z0-9]+$/;
const paymentIdPattern = /^pay_[A-Za-z0-9]+$/;
const mongoIdPattern = /^[0-9a-f]{24}$/i;

export function quoteCheckout(lines, speed) {
  const items = lines.reduce((sum, {price, quantity}) => sum + Math.round(price * 100) * quantity, 0);
  const shipping = speed === 'priority' && items <= 99900 ? 4900 : 0;
  const discount = items > 199900 ? 20000 : 0;
  const amount = items + shipping - discount;
  if (!Number.isSafeInteger(amount) || amount < 100) throw new ApiError(400, 'Invalid checkout amount');
  return { amount, itemsPrice: items / 100, shippingPrice: shipping / 100, discountPrice: discount / 100, totalAmount: amount / 100 };
}

function validSignature(secret, data, signature) {
  return !!secret && typeof signature === 'string' && /^[0-9a-f]{64}$/i.test(signature) &&
    timingSafeEqual(createHmac('sha256', secret).update(data).digest(), Buffer.from(signature, 'hex'));
}

function getRazorpayInstance() {
  if (!ENV.RAZORPAY_KEY_ID || !ENV.RAZORPAY_KEY_SECRET ||
      (ENV.RAZORPAY_KEY_ID.startsWith('rzp_live_') && (process.env.RAZORPAY_LIVE_ENABLED !== 'true' || !process.env.RAZORPAY_WEBHOOK_SECRET))) {
    throw new ApiError(503, 'Online payments are not enabled');
  }
  return new Razorpay({ key_id: ENV.RAZORPAY_KEY_ID, key_secret: ENV.RAZORPAY_KEY_SECRET });
}

async function buildCheckout(req) {
  const { items, shippingAddress, deliverySpeed } = req.body;
  if (!Array.isArray(items) || !items.length || items.length > 50 || !['express', 'priority'].includes(deliverySpeed)) {
    throw new ApiError(400, 'Invalid checkout items or delivery speed');
  }
  const address = {};
  for (const field of ['fullName', 'phone', 'address', 'city', 'state', 'pincode']) {
    const value = shippingAddress?.[field];
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 300) throw new ApiError(400, 'Complete the shipping address');
    address[field] = value.trim();
  }
  if (!/^\d{6}$/.test(address.pincode)) throw new ApiError(400, 'Enter a valid six-digit PIN code');
  const ids = [...new Set(items.map((item) => item?.productId))];
  if (ids.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(id))) throw new ApiError(400, 'Invalid product identifier');
  const mongoIds = ids.filter(id => mongoIdPattern.test(id)).map(id => new mongoose.Types.ObjectId(id));
  const products = await Product.find({ isActive: true, inStock: true, $or: [{ _id: { $in: mongoIds } }, { id: { $in: ids } }] }).lean();
  const counts = new Map();
  const orderItems = items.map(({productId, variant, quantity}) => {
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100) throw new ApiError(400, 'Invalid item quantity');
    const matches = products.filter(p => String(p._id) === productId.toLowerCase() || p.id === productId);
    if (matches.length !== 1) throw new ApiError(409, 'A product is no longer available. Refresh your cart.');
    const product = matches[0];
    const key = String(product._id);
    counts.set(key, (counts.get(key) || 0) + quantity);
    if (!Number.isFinite(product.stockQuantity) || counts.get(key) > product.stockQuantity) throw new ApiError(409, 'Not enough stock for ' + product.name);
    const variants = product.variants || [];
    const match = variants.filter(v => [v.weight, v.flavor].join(', ') === variant);
    if (variants.length && (!match.length || match.some(v => v.price !== match[0].price))) throw new ApiError(409, 'A product variant changed. Refresh your cart.');
    const price = match[0]?.price ?? product.price;
    if (!Number.isSafeInteger(Math.round(price * 100)) || price <= 0) throw new ApiError(409, 'Product price unavailable');
    return { product: product._id, productId: product.id || key, name: product.name, image: product.image, price, quantity, variant: match.length ? variant : '' };
  });
  const { amount, ...prices } = quoteCheckout(orderItems, deliverySpeed);
  if (!Number.isSafeInteger(req.body.expectedAmount) || req.body.expectedAmount !== amount) throw new ApiError(409, 'Prices or delivery charges changed. Refresh your cart before paying.');
  return { amount, order: { ...prices, orderId: 'MB-' + randomUUID(), user: req.user?._id || null,
    guestEmail: req.user?.email || undefined, orderItems, shippingAddress: address } };
}

export const createRazorpayOrder = async (req, res, next) => {
  try {
    const razorpay = getRazorpayInstance();
    const { amount, order } = await buildCheckout(req);
    const gateway = await razorpay.orders.create({ amount, currency: 'INR', receipt: order.orderId });
    await Order.create({ ...order, paymentMethod: 'Razorpay', paymentResult: { razorpayOrderId: gateway.id, status: 'Pending' }, orderStatus: 'Pending', isPaid: false });
    res.status(200).json({ success: true, data: { order: gateway, keyId: ENV.RAZORPAY_KEY_ID } });
  } catch (error) { next(error); }
};

async function reconcilePayment(order, paymentId) {
  if (order.isPaid) {
    if (order.paymentResult.razorpayPaymentId !== paymentId) throw new ApiError(409, 'Order already has a confirmed payment');
    return order;
  }
  const payment = await getRazorpayInstance().payments.fetch(paymentId);
  if (payment?.id !== paymentId || payment.order_id !== order.paymentResult.razorpayOrderId || payment.status !== 'captured' || payment.captured !== true || payment.currency !== 'INR' || payment.amount !== Math.round(order.totalAmount * 100)) {
    throw new ApiError(409, 'Payment is not yet confirmed. Do not retry if money was deducted.');
  }
  const paidAt = new Date();
  const updated = await Order.findOneAndUpdate({ _id: order._id, isPaid: false, orderStatus: 'Pending' }, { $set: {
    isPaid: true, paidAt, orderStatus: 'Confirmed', paymentMethod: payment.method === 'upi' ? 'UPI' : 'Razorpay',
    'paymentResult.razorpayPaymentId': paymentId, 'paymentResult.paidAt': paidAt, 'paymentResult.status': 'Captured'
  } }, { new: true });
  const confirmed = updated || await Order.findOne({ _id: order._id, isPaid: true, 'paymentResult.razorpayPaymentId': paymentId });
  if (!confirmed) throw new ApiError(409, 'Order payment changed. Contact support.');
  return confirmed;
}

export const verifyRazorpayPayment = async (req, res, next) => {
  try {
    getRazorpayInstance();
    const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;
    if (typeof razorpayOrderId !== 'string' || typeof razorpayPaymentId !== 'string' || !orderIdPattern.test(razorpayOrderId) || !paymentIdPattern.test(razorpayPaymentId) ||
        !validSignature(ENV.RAZORPAY_KEY_SECRET, razorpayOrderId + '|' + razorpayPaymentId, razorpaySignature)) throw new ApiError(400, 'Invalid payment verification details');
    const order = await Order.findOne({ 'paymentResult.razorpayOrderId': razorpayOrderId, user: req.user?._id || null });
    if (!order) throw new ApiError(404, 'Order not found');
    const confirmed = await reconcilePayment(order, razorpayPaymentId);
    res.status(200).json({ success: true, data: { orderId: confirmed.orderId, totalAmount: confirmed.totalAmount, paymentMethod: confirmed.paymentMethod, isPaid: true, orderStatus: confirmed.orderStatus } });
  } catch (error) { next(error); }
};

export const razorpayWebhook = async (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body) || !validSignature(process.env.RAZORPAY_WEBHOOK_SECRET, req.body, req.get('x-razorpay-signature'))) throw new ApiError(400, 'Invalid webhook signature');
    const event = JSON.parse(req.body.toString('utf8'));
    if (event.event === 'payment.captured') {
      const payment = event.payload?.payment?.entity;
      if (typeof payment?.order_id === 'string' && typeof payment?.id === 'string' && orderIdPattern.test(payment.order_id) && paymentIdPattern.test(payment.id)) {
        const order = await Order.findOne({ 'paymentResult.razorpayOrderId': payment.order_id });
        if (order) await reconcilePayment(order, payment.id);
      }
    }
    res.sendStatus(200);
  } catch (error) { next(error); }
};

export const createCodOrder = async (req, res, next) => {
  try {
    const { order } = await buildCheckout(req);
    const created = await Order.create({ ...order, paymentMethod: 'COD', paymentResult: { status: 'Pending' }, isPaid: false, orderStatus: 'Confirmed' });
    if (req.user?._id) await Cart.findOneAndUpdate({ user: req.user._id }, { items: [] });
    res.status(201).json({ success: true, data: created });
  } catch (error) { next(error); }
};

// @desc    Get logged in user's personal orders
// @route   GET /api/v1/orders/my-orders
// @access  Protected
export const getMyOrders = async (req, res, next) => {
  try {
    const orders = await Order.find({
      $or: [
        { user: req.user._id },
        ...(req.user.email ? [{ guestEmail: req.user.email.toLowerCase() }] : [])
      ]
    }).sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      count: orders.length,
      data: orders
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get all orders (Admin or current user)
// @route   GET /api/v1/orders
// @access  Public / Authenticated
export const getAllOrders = async (req, res, next) => {
  try {
    const orders = await Order.find().sort({ createdAt: -1 });
    res.status(200).json({
      success: true,
      count: orders.length,
      data: orders
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get admin dashboard analytics & stats
// @route   GET /api/v1/orders/admin/stats
// @access  Admin
export const getAdminDashboardStats = async (req, res, next) => {
  try {
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const startOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);

    // 1. Overall revenue & order stats
    const overallStats = await Order.aggregate([
      {
        $group: {
          _id: null,
          totalRevenue: { $sum: { $cond: [{ $ne: ['$orderStatus', 'Cancelled'] }, '$totalAmount', 0] } },
          totalOrders: { $sum: 1 },
          deliveredOrders: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Delivered'] }, 1, 0] } },
          pendingOrders: { $sum: { $cond: [{ $in: ['$orderStatus', ['Confirmed', 'Processing']] }, 1, 0] } },
          shippedOrders: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Shipped'] }, 1, 0] } },
          cancelledOrders: { $sum: { $cond: [{ $eq: ['$orderStatus', 'Cancelled'] }, 1, 0] } }
        }
      }
    ]);

    // 2. This month vs last month revenue
    const thisMonthRevenue = await Order.aggregate([
      { $match: { createdAt: { $gte: startOfThisMonth }, orderStatus: { $ne: 'Cancelled' } } },
      { $group: { _id: null, revenue: { $sum: '$totalAmount' }, orders: { $sum: 1 } } }
    ]);
    const lastMonthRevenue = await Order.aggregate([
      { $match: { createdAt: { $gte: startOfLastMonth, $lte: endOfLastMonth }, orderStatus: { $ne: 'Cancelled' } } },
      { $group: { _id: null, revenue: { $sum: '$totalAmount' }, orders: { $sum: 1 } } }
    ]);

    // 3. Payment split
    const paymentSplit = await Order.aggregate([
      { $match: { orderStatus: { $ne: 'Cancelled' } } },
      {
        $group: {
          _id: '$paymentMethod',
          count: { $sum: 1 },
          revenue: { $sum: '$totalAmount' }
        }
      }
    ]);

    // 4. Daily sales for last 30 days
    const dailySales = await Order.aggregate([
      { $match: { createdAt: { $gte: thirtyDaysAgo }, orderStatus: { $ne: 'Cancelled' } } },
      {
        $group: {
          _id: {
            year: { $year: '$createdAt' },
            month: { $month: '$createdAt' },
            day: { $dayOfMonth: '$createdAt' }
          },
          revenue: { $sum: '$totalAmount' },
          orders: { $sum: 1 }
        }
      },
      { $sort: { '_id.year': 1, '_id.month': 1, '_id.day': 1 } }
    ]);

    // 5. Top products by revenue (from orderItems)
    const topProducts = await Order.aggregate([
      { $match: { orderStatus: { $ne: 'Cancelled' } } },
      { $unwind: '$orderItems' },
      {
        $group: {
          _id: { name: '$orderItems.name', productId: '$orderItems.productId' },
          unitsSold: { $sum: '$orderItems.quantity' },
          revenue: { $sum: { $multiply: ['$orderItems.price', '$orderItems.quantity'] } }
        }
      },
      { $sort: { revenue: -1 } },
      { $limit: 10 }
    ]);

    // 6. Top brands by revenue
    const topBrands = await Order.aggregate([
      { $match: { orderStatus: { $ne: 'Cancelled' } } },
      { $unwind: '$orderItems' },
      {
        $lookup: {
          from: 'products',
          let: { pId: '$orderItems.productId' },
          pipeline: [
            { $match: { $expr: { $or: [
              { $eq: ['$id', '$$pId'] },
              { $eq: [{ $toString: '$_id' }, '$$pId'] }
            ] } } },
            { $project: { brand: 1 } }
          ],
          as: 'productInfo'
        }
      },
      { $addFields: { brand: { $ifNull: [{ $arrayElemAt: ['$productInfo.brand', 0] }, 'Unknown'] } } },
      {
        $group: {
          _id: '$brand',
          unitsSold: { $sum: '$orderItems.quantity' },
          revenue: { $sum: { $multiply: ['$orderItems.price', '$orderItems.quantity'] } }
        }
      },
      { $sort: { revenue: -1 } },
      { $limit: 8 }
    ]);

    const stats = overallStats[0] || { totalRevenue: 0, totalOrders: 0, deliveredOrders: 0, pendingOrders: 0, shippedOrders: 0, cancelledOrders: 0 };
    const thisMonth = thisMonthRevenue[0] || { revenue: 0, orders: 0 };
    const lastMonth = lastMonthRevenue[0] || { revenue: 0, orders: 0 };
    const aov = stats.totalOrders > 0 ? Math.round(stats.totalRevenue / stats.totalOrders) : 0;

    return res.status(200).json({
      success: true,
      data: {
        totalRevenue: stats.totalRevenue,
        totalOrders: stats.totalOrders,
        deliveredOrders: stats.deliveredOrders,
        pendingOrders: stats.pendingOrders,
        shippedOrders: stats.shippedOrders,
        cancelledOrders: stats.cancelledOrders,
        aov,
        thisMonthRevenue: thisMonth.revenue,
        thisMonthOrders: thisMonth.orders,
        lastMonthRevenue: lastMonth.revenue,
        lastMonthOrders: lastMonth.orders,
        revenueGrowth: lastMonth.revenue > 0 ? Math.round(((thisMonth.revenue - lastMonth.revenue) / lastMonth.revenue) * 100) : null,
        paymentSplit,
        dailySales: dailySales.map((d) => ({
          date: `${d._id.year}-${String(d._id.month).padStart(2, '0')}-${String(d._id.day).padStart(2, '0')}`,
          revenue: d.revenue,
          orders: d.orders
        })),
        topProducts: topProducts.map((p) => ({
          name: p._id.name,
          productId: p._id.productId,
          unitsSold: p.unitsSold,
          revenue: p.revenue
        })),
        topBrands: topBrands.map((b) => ({
          brand: b._id,
          unitsSold: b.unitsSold,
          revenue: b.revenue
        }))
      }
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update order fulfillment status, courier partner & tracking number (Admin)
// @route   PATCH /api/v1/orders/:id/status
// @access  Admin
export const updateOrderStatusAndTracking = async (req, res, next) => {
  try {
    const { orderStatus, courierPartner, trackingNumber } = req.body;
    const rawId = req.params.id;
    const isMongoId = mongoose.Types.ObjectId.isValid(rawId) && /^[0-9a-fA-F]{24}$/.test(String(rawId));
    const order = isMongoId
      ? await Order.findById(rawId)
      : await Order.findOne({ orderId: rawId });

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (orderStatus) {
      order.orderStatus = orderStatus;
      if (orderStatus === 'Shipped' && !order.shippedAt) {
        order.shippedAt = new Date();
      }
      if (orderStatus === 'Delivered') {
        if (!order.deliveredAt) order.deliveredAt = new Date();
      }
    }

    if (courierPartner !== undefined) {
      order.courierPartner = courierPartner;
    }
    if (trackingNumber !== undefined) {
      order.trackingNumber = trackingNumber;
    }

    await order.save();

    return res.status(200).json({
      success: true,
      data: order,
      message: 'Order status & tracking updated successfully'
    });
  } catch (error) {
    next(error);
  }
};
