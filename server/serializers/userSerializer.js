// The one place users are turned into API responses. Fields are listed
// explicitly (allowlist), so anything new in the schema or the database stays
// private until it is added here. Never send a user document directly.

// Uploaded avatars are stored as paths; clients need an absolute URL
const photoUrl = (photo) =>
  photo?.startsWith('/') && process.env.SERVER_URL
    ? new URL(photo, process.env.SERVER_URL).toString()
    : photo;

// What a user sees about their own account
export const serializeProfile = (user) => ({
  _id: user._id,
  email: user.email,
  fullName: user.fullName,
  photo: photoUrl(user.photo),
});

// Extra fields for admin-only endpoints
export const serializeAdminUser = (user) => ({
  ...serializeProfile(user),
  role: user.role,
  createdAt: user.createdAt,
});
