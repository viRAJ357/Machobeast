import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import API from '../../services/api';
import { fetchUserCart, clearCartLocal } from './cartSlice';
import { clearOrders } from './orderSlice';
import { saveGuestLocation, inferCityFromPincode } from '../../utils/locationUtils';

const storedUser = JSON.parse(localStorage.getItem('machobeast_user') || 'null');
const storedToken = localStorage.getItem('machobeast_token') || null;

// ─── Thunks ───────────────────────────────────────────────────────────────────

export const updateDeliveryLocationThunk = createAsyncThunk(
  'auth/updateDeliveryLocation',
  async ({ pincode, city }, { rejectWithValue }) => {
    try {
      const resolvedCity = city || inferCityFromPincode(pincode);
      const token = localStorage.getItem('machobeast_token');
      
      // If user is authenticated, save directly to MongoDB database
      if (token) {
        const response = await API.put('/auth/location', { pincode, city: resolvedCity });
        const locationData = response.data || { deliveryPincode: pincode, deliveryCity: resolvedCity };
        
        // Update user in localStorage
        const currentUser = JSON.parse(localStorage.getItem('machobeast_user') || '{}');
        const updatedUser = {
          ...currentUser,
          deliveryPincode: locationData.deliveryPincode,
          deliveryCity: locationData.deliveryCity
        };
        localStorage.setItem('machobeast_user', JSON.stringify(updatedUser));
        
        return locationData;
      } else {
        // Guest user: save to localStorage
        const data = saveGuestLocation(pincode, resolvedCity);
        return { deliveryPincode: data.pincode, deliveryCity: data.city };
      }
    } catch (error) {
      console.error('Failed to sync location to database:', error);
      // Fallback save locally
      saveGuestLocation(pincode, city);
      return rejectWithValue(error.message);
    }
  }
);

export const fetchMeThunk = createAsyncThunk(
  'auth/fetchMe',
  async (_, { rejectWithValue }) => {
    try {
      const token = localStorage.getItem('machobeast_token');
      if (!token) return null;
      const response = await API.get('/auth/me');
      const userData = response?.data || response;
      if (userData?._id) {
        localStorage.setItem('machobeast_user', JSON.stringify(userData));
      }
      return userData;
    } catch (error) {
      return rejectWithValue(error.message);
    }
  }
);

export const loginUserThunk = createAsyncThunk(
  'auth/login',
  async (credentials, { dispatch, rejectWithValue }) => {
    try {
      const response = await API.post('/auth/login', credentials);
      if (response.success) {
        localStorage.setItem('machobeast_token', response.data.token);
        localStorage.setItem('machobeast_user', JSON.stringify(response.data.user));
        dispatch(fetchUserCart());
      }
      return response.data;
    } catch (error) {
      return rejectWithValue(error.message);
    }
  }
);

export const registerUserThunk = createAsyncThunk(
  'auth/register',
  async (userData, { dispatch, rejectWithValue }) => {
    try {
      const response = await API.post('/auth/register', userData);
      if (response.success) {
        localStorage.setItem('machobeast_token', response.data.token);
        localStorage.setItem('machobeast_user', JSON.stringify(response.data.user));
        dispatch(fetchUserCart());
      }
      return response.data;
    } catch (error) {
      return rejectWithValue(error.message);
    }
  }
);

export const logoutUserThunk = createAsyncThunk(
  'auth/logout',
  async (_, { dispatch, getState }) => {
    try {
      await API.post('/auth/logout');
    } catch (error) {
      console.error('Logout error:', error);
    } finally {
      localStorage.removeItem('machobeast_token');
      localStorage.removeItem('machobeast_user');
      // ⚠️ IMPORTANT: Only clear Redux + localStorage cart state on logout.
      // Do NOT call API.delete('/cart') — that would wipe the user's saved
      // cart from the database, destroying persistence across sessions.
      dispatch(clearCartLocal());
      dispatch(clearOrders());
      dispatch(clearAuth());
    }
  }
);

// Used by OAuthCallbackPage after redirect from backend
export const setOAuthUser = (user, token) => (dispatch) => {
  localStorage.setItem('machobeast_token', token);
  localStorage.setItem('machobeast_user', JSON.stringify(user));
  dispatch(authSlice.actions.setUser({ user, token }));
  dispatch(fetchUserCart());
};

// ─── Slice ────────────────────────────────────────────────────────────────────

const initialState = {
  user: storedUser,
  token: storedToken,
  isAuthenticated: !!storedToken,
  loading: false,
  error: null
};

const authSlice = createSlice({
  name: 'auth',
  initialState,
  reducers: {
    clearAuth: (state) => {
      state.user = null;
      state.token = null;
      state.isAuthenticated = false;
      state.loading = false;
      state.error = null;
    },
    clearAuthError: (state) => {
      state.error = null;
    },
    setUser: (state, action) => {
      state.user = action.payload.user;
      state.token = action.payload.token;
      state.isAuthenticated = true;
      state.loading = false;
      state.error = null;
    },
    setDeliveryLocation: (state, action) => {
      if (state.user) {
        state.user.deliveryPincode = action.payload.deliveryPincode;
        state.user.deliveryCity = action.payload.deliveryCity;
      }
    }
  },
  extraReducers: (builder) => {
    builder
      // Update delivery location in DB
      .addCase(updateDeliveryLocationThunk.fulfilled, (state, action) => {
        if (state.user) {
          state.user.deliveryPincode = action.payload.deliveryPincode;
          state.user.deliveryCity = action.payload.deliveryCity;
        }
      })
      // Login
      .addCase(loginUserThunk.pending, (state) => {
        state.loading = true;
        state.error = null;
      })
      .addCase(loginUserThunk.fulfilled, (state, action) => {
        state.loading = false;
        state.isAuthenticated = true;
        state.user = action.payload.user;
        state.token = action.payload.token;
      })
      .addCase(loginUserThunk.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload;
      })
      // Register
      .addCase(registerUserThunk.pending, (state) => {
        state.loading = true;
        state.error = null;
      })
      .addCase(registerUserThunk.fulfilled, (state, action) => {
        state.loading = false;
        state.isAuthenticated = true;
        state.user = action.payload.user;
        state.token = action.payload.token;
      })
      .addCase(registerUserThunk.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload;
      })
      // Refresh current user from MongoDB (keeps manual role edits synced)
      .addCase(fetchMeThunk.fulfilled, (state, action) => {
        if (action.payload?._id) {
          state.user = action.payload;
          state.isAuthenticated = true;
        }
      });
  }
});

export const { clearAuth, clearAuthError, setUser, setDeliveryLocation } = authSlice.actions;
export default authSlice.reducer;
