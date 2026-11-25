import crypto from 'crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import User from '../models/userModel.js';
import catchAsync from '../utils/catchAsync.js';
import AppError from '../utils/appError.js';
import { Email } from '../utils/email.js';
import { serializeProfile } from '../serializers/userSerializer.js';

const getClientUrl = () => {
  const clientUrl =
    process.env.CLIENT_URL ||
    (process.env.NODE_ENV === 'production'
      ? undefined
      : 'http://localhost:5173');

  if (!clientUrl) {
    throw new Error('CLIENT_URL must be configured for email links');
  }

  return clientUrl;
};

const signToken = (user) => {
  return jwt.sign(
    { id: user._id, tokenVersion: user.tokenVersion ?? 0 },
    process.env.JWT_SECRET,
    {
      expiresIn: process.env.JWT_EXPIRES_IN,
    },
  );
};

export const signup = catchAsync(async (req, res, next) => {
  const newUser = await User.create({
    email: req.body.email,
    password: req.body.password,
  });

  try {
    await new Email(
      newUser,
      new URL('/login', getClientUrl()).toString(),
    ).sendWelcome();
  } catch (error) {
    console.error('Welcome email could not be sent:', error.message);
  }

  res.status(201).json({
    status: 'success',
    message: 'User created successfully',
    data: {
      user: serializeProfile(newUser),
    },
  });
});

export const login = catchAsync(async (req, res, next) => {
  const { email, password } = req.body;

  // Check if email and password exist
  if (!email || !password) {
    return next(new AppError('Please provide  email and password!', 400));
  }

  // Check if user exists && password is correct
  const user = await User.findOne({ email }).select('+password +tokenVersion');

  if (!user || !(await user.correctPassword(password, user.password))) {
    return next(new AppError('Incorrect email or password', 401));
  }

  // Create and send token;
  const token = signToken(user);

  const cookieOptions = {
    expires: new Date(
      Date.now() +
        Number(process.env.JWT_COOKIE_EXPIRES_IN) * 24 * 60 * 60 * 1000,
    ),
    httpOnly: true,
  };

  if (process.env.NODE_ENV === 'production') cookieOptions.secure = true;

  res.cookie('jwt', token, cookieOptions);

  res.status(200).json({
    status: 'success',
    token,
  });
});

export const logout = catchAsync(async (req, res) => {
  req.user.tokenVersion = (req.user.tokenVersion ?? 0) + 1;
  await req.user.save({ validateBeforeSave: false });

  res.clearCookie('jwt', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
  });

  res.status(200).json({
    status: 'success',
    message: 'Logged out successfully.',
  });
});

export const onboarding = catchAsync(async (req, res, next) => {
  const { fullName, photo } = req.body;

  if (!fullName || !fullName.trim()) {
    return next(new AppError('Please provide your name', 400));
  }

  if (photo !== undefined && photo !== null) {
    if (typeof photo !== 'string' || !/^https:\/\/.+/.test(photo)) {
      return next(new AppError('photo must be an https URL', 400));
    }
  }

  const updates = { fullName: fullName.trim() };
  if (photo) updates.photo = photo;

  const user = await User.findByIdAndUpdate(req.user.id, updates, {
    new: true,
    runValidators: true,
  });

  res.status(200).json({
    status: 'success',
    data: { user: serializeProfile(user) },
  });
});

export const protect = catchAsync(async (req, res, next) => {
  // 1) Getting token and check if it's there
  let token;
  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer')
  ) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    return next(
      new AppError('You are not logged in! Please log in to get access.', 401),
    );
  }

  // 2) Verification token
  const decoded = await promisify(jwt.verify)(token, process.env.JWT_SECRET);

  // 3) Check if user still exists
  const currentUser = await User.findById(decoded.id).select(
    '+tokenVersion +passwordChangedAt',
  );
  if (!currentUser) {
    return next(
      new AppError(
        'The user belonging to this token does no longer exist.',
        401,
      ),
    );
  }

  if ((decoded.tokenVersion ?? 0) !== (currentUser.tokenVersion ?? 0)) {
    return next(
      new AppError('Your session has ended. Please log in again.', 401),
    );
  }

  // 4) Check if user changed password after the token was issued
  if (currentUser.changedPasswordAfter(decoded.iat)) {
    return next(
      new AppError('User recently changed password! Please log in again.', 401),
    );
  }

  // GRANT ACCESS TO PROTECTED ROUTE
  req.user = currentUser;

  next();
});

export const restrictTo = (...roles) => {
  return (req, res, next) => {
    // [admin] role
    if (!roles.includes(req.user.role)) {
      return next(
        new AppError('You do not have permission to perform this action', 403),
      );
    }
    next();
  };
};

const sendResetLink = async (email) => {
  const user = await User.findOne({ email });
  if (!user) return;

  // Generate the random reset token
  const resetToken = user.createResetPasswordToken();
  await user.save({ validateBeforeSave: false });

  try {
    const resetURL = new URL('/reset-password', getClientUrl());
    resetURL.searchParams.set('token', resetToken);
    await new Email(user, resetURL.toString()).sendPasswordReset();
  } catch (error) {
    user.passwordResetToken = undefined;
    user.passwordRestExpires = undefined;
    await user.save({ validateBeforeSave: false });
    throw error;
  }
};

export const forgotPassword = catchAsync(async (req, res, next) => {
  const email = req.body?.email;
  if (typeof email !== 'string' || !email.trim()) {
    return next(new AppError('Please provide your email address', 400));
  }

  // Same response, sent before the lookup, whether or not the account exists:
  // neither the status, the message nor the timing reveals who has an account.
  res.status(200).json({
    status: 'success',
    message: 'If that email has an account, a reset link is on its way.',
  });

  try {
    await sendResetLink(email.trim());
  } catch (error) {
    // The response is already sent, so failures can only be logged
    console.error('Password reset email could not be sent:', error.message);
  }
});

export const resetPassword = catchAsync(async (req, res, next) => {
  const { password, passwordConfirm } = req.body ?? {};

  // The model skips the match check when passwordConfirm is empty
  // (signup doesn't send it), so require it here.
  if (!password || !passwordConfirm) {
    return next(new AppError('Please provide a password and confirm it.', 400));
  }

  const hashedToken = crypto
    .createHash('sha256')
    .update(req.params.token)
    .digest('hex');

  const user = await User.findOne({
    passwordResetToken: hashedToken,
    passwordRestExpires: { $gt: Date.now() },
  }).select('+tokenVersion');

  if (!user) {
    return next(new AppError('Token is invalid or has expired', 400));
  }
  user.password = password;
  user.passwordConfirm = passwordConfirm;
  user.passwordResetToken = undefined;
  user.passwordRestExpires = undefined;
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  await user.save();

  let emailSent = true;
  try {
    const loginURL = new URL('/login', getClientUrl()).toString();
    await new Email(user, loginURL).sendPasswordChanged();
  } catch (error) {
    emailSent = false;
    console.error(
      'Password reset confirmation email could not be sent:',
      error.message,
    );
  }

  res.status(200).json({
    status: 'success',
    message: emailSent
      ? 'Password reset successfully. You can now log in with your new password.'
      : 'Password reset successfully. You can now log in with your new password, but we could not send the confirmation email.',
    emailSent,
  });
});

export const updatePassword = catchAsync(async (req, res, next) => {
  const { passwordCurrent, password, passwordConfirm } = req.body;

  if (!passwordCurrent || !password || !passwordConfirm) {
    return next(new AppError('Please provide all password fields.', 400));
  }

  const user = await User.findById(req.user.id).select(
    '+password +tokenVersion',
  );

  if (!user || !(await user.correctPassword(passwordCurrent, user.password))) {
    return next(new AppError('Your current password is wrong.', 401));
  }

  user.password = password;
  user.passwordConfirm = passwordConfirm;
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  await user.save();

  const token = signToken(user);

  res.status(200).json({
    status: 'success',
    token,
  });
});
