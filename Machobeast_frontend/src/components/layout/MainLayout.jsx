import React, { useEffect } from 'react';
import { Outlet } from 'react-router-dom';
import { useDispatch, useSelector } from 'react-redux';
import { Navbar } from './Navbar';
import { CategoryNav } from './CategoryNav';
import { Footer } from './Footer';
import { MobileBottomNav } from './MobileBottomNav';
import { FloatingCartDropZone } from '../cart/FloatingCartDropZone';
import { fetchProductsThunk, fetchCategoriesThunk } from '../../redux/slices/productSlice';
import { fetchUserCart } from '../../redux/slices/cartSlice';
import { clearAuth, fetchMeThunk } from '../../redux/slices/authSlice';

export const MainLayout = () => {
  const dispatch = useDispatch();
  const { isAuthenticated } = useSelector((state) => state.auth);

  useEffect(() => {
    const handleUnauthorized = () => {
      dispatch(clearAuth());
    };
    window.addEventListener('machobeast:unauthorized', handleUnauthorized);
    return () => window.removeEventListener('machobeast:unauthorized', handleUnauthorized);
  }, [dispatch]);

  useEffect(() => {
    dispatch(fetchProductsThunk());
    dispatch(fetchCategoriesThunk());
    if (isAuthenticated) {
      dispatch(fetchMeThunk());
      dispatch(fetchUserCart());
    }
  }, [dispatch, isAuthenticated]);

  return (
    <div className="min-h-screen flex flex-col bg-[#eaeded] pb-14 md:pb-0">
      <Navbar />
      <CategoryNav />
      <main className="flex-1">
        <Outlet />
      </main>
      <FloatingCartDropZone />
      <Footer />
      <MobileBottomNav />
    </div>
  );
};

export default MainLayout;
