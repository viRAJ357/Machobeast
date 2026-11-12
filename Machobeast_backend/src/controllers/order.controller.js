import mongoose from 'mongoose';
import Razorpay from 'razorpay';
import crypto from 'crypto';
import { Order } from '../models/order.model.js';
import { Cart } from '../models/cart.model.js';
import { Product } from '../models/product.model.js';
import { ENV } from '../config/env.js';

// Helper to sanitize and link order items to products safely without BSON casting errors
const formatOrderItems = async (items = []) => {
  const formatted = [];
  for (const item of items) {
    const rawId = item.id || item._id || item.productId || '';
    const isMongoId = mongoose.Types.ObjectId.isValid(rawId) && /^[0-9a-fA-F]{24}$/.test(String(rawId));
    let productRef = isMongoId ? rawId : null;

    // If ID is a string slug (e.g. 'dn-l-carnitine'), check if product exists in MongoDB by name or slug
    if (!productRef && rawId) {
      try {
        const found = await Product.findOne({
          $or: [
            { name: item.name },
            { id: rawId }
          ]
        }).select('_id');
        if (found) {
          productRef = found._id;
        }
      } catch (err) {
        // Fallback gracefully
      }
    }

    formatted.push({
      product: productRef || null,
      productId: String(rawId),
      name: item.name || 'MachoBeast Product',
      image: item.image || '',
      price: Number(item.price) || 0,
      quantity: Math.max(1, Number(item.quantity) || 1),
      variant: item.variant || ''
    });
  }
  return formatted;
};

// Lazy-initialized Razorpay instance
const getRazorpayInstance = () => {
  if (!ENV.RAZORPAY_KEY_ID || !ENV.RAZORPAY_KEY_SECRET) {
    throw new Error('Razorpay API keys are not configured in environment variables.');
  }
  return new Razorpay({
    key_id: ENV.RAZORPAY_KEY_ID,
    key_secret: ENV.RAZORPAY_KEY_SECRET
  });
};

// @desc    Create Razorpay Order for client checkout
// @route   POST /api/v1/orders/razorpay-order
// @access  Public / Authenticated
export const createRazorpayOrder = async (req, res, next) => {
  try {
    const { amount } = req.body;

    if (!amount || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'A valid order amount is required'
      });
    }

    const razorpay = getRazorpayInstance();

    // Razorpay requires amount in paise (1 INR = 100 paise)
    const options = {
      amount: Math.round(Number(amount) * 100),
      currency: 'INR',
      receipt: `receipt_mb_${Date.now()}`
    };

    const razorpayOrder = await razorpay.orders.create(options);

    res.status(200).json({
      success: true,
      data: {
        order: razorpayOrder,
        keyId: ENV.RAZORPAY_KEY_ID
      }
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify Razorpay payment signature & persist order in MongoDB
// @route   POST /api/v1/orders/verify-payment
// @access  Public / Authenticated
export const verifyRazorpayPayment = async (req, res, next) => {
  try {
    const {
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      items,
      shippingAddress,
      totalAmount,
      guestEmail
    } = req.body;

    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return res.status(400).json({
        success: false,
        message: 'Missing Razorpay verification parameters'
      });
    }

    // Generate expected HMAC SHA256 signature
    const body = `${razorpayOrderId}|${razorpayPaymentId}`;
    const expectedSignature = crypto
      .createHmac('sha256', ENV.RAZORPAY_KEY_SECRET)
      .update(body.toString())
      .digest('hex');

    const isAuthentic = expectedSignature === razorpaySignature;

    if (!isAuthentic) {
      return res.status(400).json({
        success: false,
        message: 'Payment verification failed: Invalid transaction signature'
      });
    }

    // Unique MachoBeast Order ID
    const customOrderId = `MB-${new Date().getFullYear()}-${Math.floor(10000 + Math.random() * 90000)}`;

    // Persist verified order into MongoDB Atlas
    const orderItems = await formatOrderItems(items);

    const order = await Order.create({
      orderId: customOrderId,
      user: req.user?._id || null,
      guestEmail: guestEmail || (req.user ? req.user.email : 'guest@machobeast.com'),
      orderItems,
      shippingAddress,
      paymentMethod: req.body.paymentMethod || 'Razorpay',
      paymentResult: {
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        status: 'Captured',
        paidAt: new Date()
      },
      totalAmount: Number(totalAmount) || 0,
      itemsPrice: Number(totalAmount) || 0,
      shippingPrice: 0,
      isPaid: true,
      paidAt: new Date(),
      orderStatus: 'Confirmed'
    });

    // If user is authenticated, clear their persistent cart in MongoDB
    if (req.user?._id) {
      await Cart.findOneAndUpdate({ user: req.user._id }, { items: [] });
    }

    res.status(201).json({
      success: true,
      message: 'Payment verified and Order placed successfully!',
      data: order
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create Cash on Delivery (COD) Order
// @route   POST /api/v1/orders/cod
// @access  Public / Authenticated
export const createCodOrder = async (req, res, next) => {
  try {
    const { items, shippingAddress, totalAmount, guestEmail } = req.body;

    const customOrderId = `MB-${new Date().getFullYear()}-${Math.floor(10000 + Math.random() * 90000)}`;

    const orderItems = await formatOrderItems(items);

    const order = await Order.create({
      orderId: customOrderId,
      user: req.user?._id || null,
      guestEmail: guestEmail || (req.user ? req.user.email : 'guest@machobeast.com'),
      orderItems,
      shippingAddress,
      paymentMethod: 'COD',
      paymentResult: {
        status: 'Pending'
      },
      totalAmount: Number(totalAmount) || 0,
      itemsPrice: Number(totalAmount) || 0,
      shippingPrice: 0,
      isPaid: false,
      orderStatus: 'Confirmed'
    });

    // If user is authenticated, clear their persistent cart in MongoDB
    if (req.user?._id) {
      await Cart.findOneAndUpdate({ user: req.user._id }, { items: [] });
    }

    res.status(201).json({
      success: true,
      message: 'COD Order placed successfully!',
      data: order
    });
  } catch (error) {
    next(error);
  }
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
