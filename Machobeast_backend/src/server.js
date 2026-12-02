import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { ENV } from './config/env.js';
import { connectDB, pingDB } from './config/db.js';
import passport from './config/passport.js';
import authRoutes from './routes/auth.routes.js';
import productRoutes from './routes/product.routes.js';
import orderRoutes from './routes/order.routes.js';
import cartRoutes from './routes/cart.routes.js';
import { notFound, errorHandler } from './middlewares/error.middleware.js';

import { razorpayWebhook } from './controllers/order.controller.js';

const app = express();
app.post('/api/v1/orders/razorpay-webhook', express.raw({ type: 'application/json', limit: '256kb' }), razorpayWebhook);

// Middleware configuration
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());
app.use(passport.initialize());


app.use(
  cors({
    origin: (origin, callback) => {
      const allowed = new Set(ENV.CLIENT_URL.split(',').map(url => url.trim().replace(/\/+$/, '')));
      return callback(null, !origin || allowed.has(origin));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
  })
);

// Health check endpoint
app.get('/api/v1/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'MachoBeast API is running'
  });
});

app.get('/api/v1/ready', async (req, res) => {
  try {
    const result = await pingDB();
    res.status(result.status === 'connected' ? 200 : 503).json({ success: result.status === 'connected' });
  } catch { res.status(503).json({ success: false }); }
});

// Mount Routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/products', productRoutes);
app.use('/api/v1/orders', orderRoutes);
app.use('/api/v1/cart', cartRoutes);

// Error Handling Middlewares
app.use(notFound);
app.use(errorHandler);

const PORT = ENV.PORT;

// Start HTTP Server & Connect Database
app.listen(PORT, () => {
  console.log(`[MachoBeast Backend] Server running in ${ENV.NODE_ENV} mode on port ${PORT}`);
  connectDB().catch((err) => {
    console.error(`[MachoBeast DB Warning] MongoDB initial connection failed: ${err.message}`);
  });
});
