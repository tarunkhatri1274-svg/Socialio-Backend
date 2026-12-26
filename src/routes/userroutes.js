import express from "express";
import {
  sendOtp, verifyOtp, registerUser,
  loginUser, forgotPassword, resetPassword, getUserProfile,
  updateProfile, deleteAccount, changePassword, searchUsers,
  getUserById, unfollowUser, followUser,
  blockUser, unblockUser, getBlockedUsers, getPublicReels, resendOtp,
  googleLogin, googleSignup, logoutUser, refreshAccessToken,
  updateDeviceToken,
  getRecentSearches, addRecentSearch, removeRecentSearch, clearRecentSearches,
} from "../controllers/usercontroller.js";
import { protect } from "../middlewares/auth.middleware.js";
import { upload } from "../config/gridfs.js";

const UserRouter = express.Router();

// ================= AUTH ROUTES =================
// Send OTP for email verification
UserRouter.post("/send-otp", sendOtp);
// Verify OTP
UserRouter.post("/verify-otp", verifyOtp);
// Resend OTP for email verification
UserRouter.post("/resend-otp", resendOtp);
// Register user after OTP verification
UserRouter.post("/register", registerUser);
// Login user
UserRouter.post("/login", loginUser);
// Google OAuth login
UserRouter.post("/google-login", googleLogin);
// Google OAuth signup
UserRouter.post("/google-signup", googleSignup);
// Refresh an expired access token
UserRouter.post("/refresh-token", refreshAccessToken);
// Logout user
UserRouter.post("/logout", protect, logoutUser);

// ================= PASSWORD ROUTES =================
// Forgot password -> send OTP
UserRouter.post("/forgot-password", forgotPassword);
// Reset password after OTP verification
UserRouter.post("/reset-password", resetPassword);
// Change password when logged in
UserRouter.put("/change-password", protect, changePassword);

// ================= PROFILE ROUTES =================
// Get logged in user profile
UserRouter.get("/profile", protect, getUserProfile);
// Update profile
UserRouter.put(
  "/update-profile",
  protect,
  upload.fields([
    { name: "profilePic", maxCount: 1 },
    { name: "coverPic", maxCount: 1 },
  ]),
  updateProfile
);
// Delete account
UserRouter.delete("/delete-account", protect, deleteAccount);
// Search users by username
UserRouter.get("/search", protect, searchUsers);
// Get user by ID (for profile viewing)
UserRouter.get("/user/:userId", protect, getUserById);
// Get public reels
UserRouter.get("/public-reels", protect, getPublicReels);

// ================= RECENT SEARCHES =================
UserRouter.get("/recent-searches", protect, getRecentSearches);
UserRouter.delete("/recent-searches", protect, clearRecentSearches);
UserRouter.post("/recent-searches/:id", protect, addRecentSearch);
UserRouter.delete("/recent-searches/:id", protect, removeRecentSearch);

// ================= BLOCKING =================
UserRouter.post("/block/:id", protect, blockUser);
UserRouter.delete("/unblock/:id", protect, unblockUser);
UserRouter.get("/blocked-users", protect, getBlockedUsers);

// ================= DEVICE TOKEN =================
// Save / clear this device's FCM push token
UserRouter.put("/device-token", protect, updateDeviceToken);

export default UserRouter;